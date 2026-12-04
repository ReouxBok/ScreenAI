import "server-only";
import { and, eq, gte, inArray, like, or } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCases, savIntakeEffects, savSyncState } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { readCase } from "./case-store";
import type { TicketStagePayload } from "./case-ticket-stage";
import { handoffNoteKeys } from "./case-ticket-stage-store";
import { stageIsOwnerHandBack } from "./case-ticket-stage-queue";
import { caseAwaitsV2Attribution } from "./case-types";
import { activeMsBetween, readPauseTimeline, type PauseTimeline } from "./owner-handover-active-time";
import { legacyUnfinishedMarkerKeys, ownerHandoverWaitCause } from "./owner-handover-markers";
import { TICKET_STAGE_LEGACY_CANCELLED } from "./case-ticket-stage";
import { OWNER_HANDOVER_POLL_SEEN_PREFIX } from "./owner-handover-poll";

/**
 * SAV-190 (Ugo 03/12, model r6 of 04/12): the regular reconciliation « tickets assigned to the Agent SAV ↔ cases », read only, codes only (a ticket id, a
 * closed code, an age): never a subject, an address or a text. Model r6 (review Astra r5, point 4): it is computed from the REAL state, not from counters:
 * - each open assignment (its marker) with its ACTIVE time computed now (`owner-handover-active-time.ts`): `waiting` under the hour, `due` over it (the
 *   ticket still with Setup, no hand-back requested yet), `team_requested` (handed back in Studio, the HubSpot stage not confirmed yet), `in_progress`/`gap`;
 * - each hand-back of an assignment the agent did not take, read from the case ledger whatever happened to its marker since (a webhook replacing it erases
 *   nothing): `stage_todo` (« Nouveau » not confirmed), `note_todo` (stage confirmed, its note not written: a note switched off shows here), `team` (both done);
 * - the finished assignments (`treated`, `team`, `closed`, `gap`), the admitted cases waiting for their V2 owner and the tickets the poll could not read.
 * `withoutIssueOverOneHour` (the production criterion): the TICKETS with `due`, or a gap, a requested hand-back or a stage or note to do for an hour or more.
 * Point 7 (Ugo 04/12, choice 1): a ticket without a case and without the right to open one stays `due` here, and the team takes it back by hand.
 * LIMIT (review Astra r6, not asked for now): the open assignments are listed from the markers (the webhook and the poll). An assignment both missed is not
 * listed: a zero here does not prove that no assignment was lost (`coverage`).
 */
const MARKER_PREFIX = "sav-v2-owner-handover:";
const WINDOW_MS = 30 * 86_400_000;
const HOUR_MS = 3_600_000;
const SCAN = 1_000;
type Issue = "treated" | "waiting" | "due" | "team" | "team_requested" | "stage_todo" | "note_todo" | "human_takeover" | "closed" | "in_progress" | "gap";
type Row = { ticketId: string; source: "assignment" | "handback" | "case" | "poll"; issue: Issue; code: string; ageHours: number };

const TREATED = new Set(["relayed", "awaiting_customer", "started", "queued"]);
// What HubSpot itself showed (a person took the ticket), a case the agent keeps, or a hand-back the code ends only once HubSpot confirmed it (model r6).
// `owner_transition_changed` means a later assignment to Setup the markers never saw: Setup still has the ticket, so it is a gap, never « team ».
const TEAM = new Set(["owner_changed", "case_preserved"]);
const hours = (ms: number) => Math.floor(ms / HOUR_MS);

function assignmentIssue(status: string, lastError: string | null, activeMs: number): { issue: Issue; code: string } {
  if (status === "waiting") {
    const cause = ownerHandoverWaitCause(lastError) || "unknown";
    if (cause.startsWith("handed_back_")) return { issue: "team_requested", code: cause };
    // Model r6: due as soon as its active time reaches the hour, until the hand-back is requested; never hidden among the waiting ones.
    return { issue: activeMs >= HOUR_MS ? "due" : "waiting", code: cause };
  }
  // Left by the code before model r5 only (taken back by the sweep as `waiting:read_failed`).
  if (status === "failed") return { issue: "gap", code: "read_or_relay_failed" };
  if (status === "pending" || status === "running") return { issue: activeMs > HOUR_MS ? "gap" : "in_progress", code: status };
  const outcome = lastError?.startsWith("outcome:") ? lastError.slice("outcome:".length) : "outcome_unknown";
  if (TREATED.has(outcome)) return { issue: "treated", code: outcome };
  if (outcome.startsWith("handed_back_") || outcome === "human_wait" || TEAM.has(outcome)) return { issue: "team", code: outcome };
  if (outcome === "ticket_closed") return { issue: "closed", code: outcome };
  // Ended with no agent and no team notice (a refused stage, a switch off before SAV-190...): visible, never hidden.
  return { issue: "gap", code: outcome };
}

const COVERAGE = "markers_only: an assignment missed by both the webhook and the poll is not listed (no HubSpot search)";

/** The TICKETS (one ticket may be in several sources) with `due`, or a gap, a requested hand-back or a stage or note to do for an hour or more. */
export function ticketsWithoutIssueOverOneHour(rows: readonly Pick<Row, "ticketId" | "issue" | "ageHours">[]) {
  const late = new Set<Issue>(["gap", "team_requested", "stage_todo", "note_todo"]);
  return new Set(rows.filter(row => row.issue === "due" || (late.has(row.issue) && row.ageHours >= 1)).map(row => row.ticketId)).size;
}

type Tally = { total: number; reasons: Record<string, number> };
/**
 * Model r6 (Ugo 04/12): the hand-backs of the assignments the agent did not take, read from the ledger, in SEPARATE counters with their reasons: `stageTodo`,
 * `noteTodo`, `done`, `humanTakeover` (a person took the ticket before the write: nothing written, never « done »); plus the open assignments `waiting` and
 * `due`. Review Astra r6 (point 4): a hand-back requested whose stage is not even queued yet (stages switched off) has no ledger row: its assignment counts
 * in `stageTodo`. This must stay rare: each reason is a missing right, tool or piece of knowledge to fix.
 */
export function assignmentsNotTaken(rows: readonly (Pick<Row, "source" | "issue" | "code"> & { ticketId?: string })[]) {
  const tally = (): Tally => ({ total: 0, reasons: {} });
  const counters = { waiting: tally(), due: tally(), stageTodo: tally(), noteTodo: tally(), done: tally(), humanTakeover: tally() };
  const add = (counter: Tally, reason: string) => { counter.total++; counter.reasons[reason] = (counter.reasons[reason] ?? 0) + 1; };
  const inLedger = new Set(rows.filter(row => row.source === "handback").map(row => row.ticketId));
  for (const row of rows) {
    if (row.source === "assignment" && (row.issue === "waiting" || row.issue === "due")) add(counters[row.issue], row.code);
    if (row.source === "assignment" && row.issue === "team_requested" && !inLedger.has(row.ticketId)) add(counters.stageTodo, row.code.replace(/^handed_back_/, ""));
    if (row.source !== "handback") continue;
    if (row.issue === "stage_todo") add(counters.stageTodo, row.code);
    if (row.issue === "note_todo") add(counters.noteTodo, row.code);
    if (row.issue === "team") add(counters.done, row.code);
    if (row.issue === "human_takeover") add(counters.humanTakeover, row.code);
  }
  return counters;
}

/**
 * Model r6 (review Astra r5, point 4): every hand-back of an assignment the agent did not take (`ownerHandBack` in its stage payload) since `since`, from the
 * ledger: its stage and its note, each confirmed or not. A refusal because a person took the ticket is theirs (`human_takeover`, never « done »).
 */
async function handBackRows(since: Date, now: Date): Promise<{ rows: Row[]; full: boolean }> {
  const db = requireDb();
  const executions = await db.select({ id: savCaseEffectExecutions.id, caseId: savCaseEffectExecutions.caseId, ticketId: savCases.ticketId, state: savCaseEffectExecutions.state,
    reason: savCaseEffectExecutions.reason, createdAt: savCaseEffectExecutions.createdAt, payload: savCaseEffectExecutions.payloadCiphertext })
    .from(savCaseEffectExecutions).innerJoin(savCases, eq(savCases.id, savCaseEffectExecutions.caseId))
    .where(and(like(savCaseEffectExecutions.replyKey, "case-stage:%:handoff:%"), gte(savCaseEffectExecutions.createdAt, since))).limit(SCAN);
  // SAV-190 r8 (review Astra r7, point 2): a stage queued by `main` has no flag; its provenance is read on the case, as the executor does.
  // r9: a stage of `main` cancelled before its re-evaluation is no hand-back (the re-evaluation's own stage, or its assignment, is what counts).
  const decrypted = executions.filter(execution => execution.reason !== TICKET_STAGE_LEGACY_CANCELLED).map(execution => ({ ...execution, payload: decryptSavPayload<TicketStagePayload>(execution.payload) })).filter(execution => execution.payload);
  const mine: (typeof decrypted[number] & { handoffReason: string })[] = [];
  for (const execution of decrypted) {
    const snapshot = await readCase(execution.caseId).catch(() => null);
    if (await stageIsOwnerHandBack(db, execution.caseId, snapshot?.threadIds ?? [], execution.payload)) mine.push({ ...execution, handoffReason: snapshot?.body.handoff?.reason ?? "unknown" });
  }
  const effects = mine.length ? await db.select({ executionId: savIntakeEffects.executionId, businessKey: savIntakeEffects.businessKey, state: savIntakeEffects.state })
    .from(savIntakeEffects).where(inArray(savIntakeEffects.executionId, mine.map(execution => execution.id))) : [];
  const rows: Row[] = [];
  for (const execution of mine) {
    const reason = execution.handoffReason;
    const confirmed = (key: string | undefined) => effects.some(effect => effect.executionId === execution.id && effect.businessKey === key && effect.state === "confirmed");
    const noteKey = handoffNoteKeys(execution.payload, execution.caseId, [])?.associate;
    const base = { ticketId: execution.ticketId, source: "handback" as const, ageHours: hours(now.getTime() - execution.createdAt.getTime()) };
    if (execution.state === "refused") rows.push({ ...base, ...(/OWNER_CHANGED/.test(execution.reason ?? "") ? { issue: "human_takeover", code: "owner_changed" } : { issue: "gap", code: "handoff_stage_refused" }) });
    // Review Astra r7 (point 4): a stage HELD says why (`HOLD_NOTE_NOT_GRANTED`, `HOLD_REPLY_NOTE_OFF`...), rather than the hand-back's first reason.
    else if (!confirmed(execution.payload.intent.key)) rows.push({ ...base, issue: "stage_todo", code: /HOLD_[A-Z0-9_]+/.exec(execution.reason ?? "")?.[0] ?? reason });
    else rows.push({ ...base, issue: noteKey && !confirmed(noteKey) ? "note_todo" : "team", code: reason });
  }
  return { rows, full: executions.length === SCAN };
}

export async function readOwnerHandoverReport(input: { limit: number }, now = new Date()) {
  const db = requireDb(), since = new Date(now.getTime() - WINDOW_MS);
  const markers = await db.select().from(savSyncState).where(and(like(savSyncState.key, `${MARKER_PREFIX}%`),
    or(gte(savSyncState.startedAt, since), inArray(savSyncState.status, ["pending", "running", "waiting", "failed"])))).limit(SCAN);
  const open = markers.filter(marker => marker.startedAt && marker.status !== "ignored");
  const earliest = Math.min(since.getTime(), ...open.map(marker => marker.startedAt!.getTime()));
  const pauses: PauseTimeline = await readPauseTimeline(earliest, now.getTime());
  const rows: Row[] = [];
  // SAV-190 r9 (review Astra r8): what `main` left unfinished is never read for its meaning: a gap until its re-evaluation (`adoptLegacyOwnerHandovers`).
  const legacy = await legacyUnfinishedMarkerKeys(now, new Date(0));
  for (const marker of open) {
    const activeMs = activeMsBetween(pauses, marker.startedAt!.getTime(), now.getTime());
    const issue = legacy.has(marker.key) ? { issue: "gap" as const, code: "legacy_not_reevaluated" }
      : assignmentIssue(marker.status, marker.lastError, activeMs);
    // An open assignment's age is its ACTIVE time; a finished one's, the time since its outcome.
    const finishedAt = marker.completedAt ?? marker.updatedAt;
    rows.push({ ticketId: marker.key.slice(MARKER_PREFIX.length), source: "assignment", ...issue,
      ageHours: hours(["pending", "running", "waiting"].includes(marker.status) ? activeMs : now.getTime() - finishedAt.getTime()) });
  }
  const handBacks = await handBackRows(since, now);
  rows.push(...handBacks.rows);
  const unread = await db.select().from(savSyncState).where(and(like(savSyncState.key, `${OWNER_HANDOVER_POLL_SEEN_PREFIX}%`), eq(savSyncState.status, "skipped"))).limit(SCAN);
  for (const seen of unread) rows.push({ ticketId: seen.key.slice(OWNER_HANDOVER_POLL_SEEN_PREFIX.length), source: "poll", issue: "gap", code: "owner_history_unreadable",
    ageHours: hours(now.getTime() - seen.updatedAt.getTime()) });
  const waitingCases = await db.select({ id: savCases.id }).from(savCases)
    .where(and(eq(savCases.owner, "human"), eq(savCases.phase, "handoff_pending"), eq(savCases.admissionTarget, "agent"))).limit(SCAN);
  let awaitingAttribution = 0;
  for (const { id } of waitingCases) {
    const current = await readCase(id).catch(() => null);
    if (!current || !caseAwaitsV2Attribution(current)) continue;
    awaitingAttribution++;
    const age = now.getTime() - Date.parse(current.createdAt);
    rows.push({ ticketId: current.ticketId, source: "case", issue: age > HOUR_MS ? "gap" : "in_progress", code: "awaiting_v2_attribution", ageHours: hours(age) });
  }
  const counts = rows.reduce<Record<string, number>>((all, row) => ({ ...all, [row.issue]: (all[row.issue] ?? 0) + 1 }), {});
  const order: Record<Issue, number> = { gap: 0, due: 1, stage_todo: 2, note_todo: 3, team_requested: 4, waiting: 5, in_progress: 6, human_takeover: 7, team: 8, closed: 9, treated: 10 };
  rows.sort((left, right) => order[left.issue] - order[right.issue] || right.ageHours - left.ageHours || left.ticketId.localeCompare(right.ticketId));
  return {
    readAt: now.toISOString(), windowDays: WINDOW_MS / 86_400_000, coverage: COVERAGE, counts, awaitingAttribution,
    withoutIssueOverOneHour: ticketsWithoutIssueOverOneHour(rows),
    notTaken: assignmentsNotTaken(rows),
    truncated: markers.length === SCAN || handBacks.full || unread.length === SCAN || waitingCases.length === SCAN,
    rows: rows.slice(0, input.limit),
  };
}
