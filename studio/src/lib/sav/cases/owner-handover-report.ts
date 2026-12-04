import "server-only";
import { and, eq, gte, inArray, like, or } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCases, savSyncState } from "@/db/schema";
import { readCase } from "./case-store";
import { caseAwaitsV2Attribution } from "./case-types";
import { readOwnerHandoverWait } from "./owner-handover-markers";
import { OWNER_HANDOVER_POLL_SEEN_PREFIX } from "./owner-handover-poll";

/**
 * SAV-190 (Ugo 03/12): the regular reconciliation « tickets assigned to the Agent SAV ↔ cases », read only, codes only (a ticket id, a closed code, an age):
 * never a subject, an address or a text. Every assignment the markers hold ends in one issue: `treated` (the agent took it), `waiting` (its cause), `team`
 * (a person took the ticket, or the hand-back CONFIRMED in HubSpot: « Nouveau », the owner untouched), `team_requested` (handed back in Studio, the HubSpot
 * stage not confirmed yet; over an hour it counts as without issue), `closed`, or `gap`: lost, failed, or with no issue for more than an hour. Admitted cases still
 * waiting for their V2 owner and the tickets the poll could not read are gaps too. `withoutIssueOverOneHour` is the production criterion of SAV-190.
 */
const MARKER_PREFIX = "sav-v2-owner-handover:";
const WINDOW_MS = 30 * 86_400_000;
const HOUR_MS = 3_600_000;
const SCAN = 1_000;
type Issue = "treated" | "waiting" | "due" | "team" | "team_requested" | "closed" | "in_progress" | "gap";
type Row = { ticketId: string; source: "assignment" | "case" | "poll"; issue: Issue; code: string; ageHours: number };

const TREATED = new Set(["relayed", "awaiting_customer", "started", "queued"]);
// Review Astra 04/12 r3 (point 3): only what HubSpot itself showed (a person took the ticket) or a case the agent keeps. A threadless `human_wait` is a
// hand-back REQUESTED (confirmed by its stage, like `handed_back_*`); `owner_transition_changed` means a later assignment to Setup the markers never saw:
// Setup still has the ticket, so it is a gap (counted from the outcome), never « team ».
const TEAM = new Set(["owner_changed", "case_preserved"]);

function assignmentIssue(status: string, lastError: string | null, age: number): { issue: Issue; code: string } {
  if (status === "waiting") {
    // Model r5 (Ugo 04/12): its hour of active waiting over, the hand-back is DUE until done (its reason as code): never hidden among the waiting ones.
    const wait = readOwnerHandoverWait(lastError);
    return wait?.due ? { issue: "due", code: wait.due } : { issue: "waiting", code: wait?.cause || "unknown" };
  }
  // Left by the code before model r5 only (taken back by the sweep as `waiting:read_failed`).
  if (status === "failed") return { issue: "gap", code: "read_or_relay_failed" };
  if (status === "pending" || status === "running") return { issue: age > HOUR_MS ? "gap" : "in_progress", code: status };
  const outcome = lastError?.startsWith("outcome:") ? lastError.slice("outcome:".length) : "outcome_unknown";
  if (TREATED.has(outcome)) return { issue: "treated", code: outcome };
  // SAV-190 (review Astra 04/12, point 2): a hand-back is only requested until its HubSpot stage is confirmed (`confirmHandBacks`).
  if (outcome.startsWith("handed_back_") || outcome === "human_wait") return { issue: "team_requested", code: outcome };
  if (outcome === "owner_transition_changed") return { issue: "gap", code: outcome };
  if (TEAM.has(outcome)) return { issue: "team", code: outcome };
  if (outcome === "ticket_closed") return { issue: "closed", code: outcome };
  // Ended with no agent and no team notice (a pause or a right before SAV-190 and not resumed yet, a switch off...): visible, never hidden.
  return { issue: "gap", code: outcome };
}

/**
 * SAV-190 (review Astra 03/12, point 7): the TICKETS (not the lines: one ticket may be in several sources) with a gap of one hour or more. A ticket the
 * poll could not read a few minutes ago is not counted yet.
 */
export function ticketsWithoutIssueOverOneHour(rows: readonly Pick<Row, "ticketId" | "issue" | "ageHours">[]) {
  // A due hand-back is always counted: its hour of active waiting is already over (model r5, review Astra r4 point 4).
  return new Set(rows.filter(row => row.issue === "due" || ((row.issue === "gap" || row.issue === "team_requested") && row.ageHours >= 1)).map(row => row.ticketId)).size;
}

type Tally = { total: number; reasons: Record<string, number> };
/**
 * Model r5 (Ugo 04/12): the assignments the agent did not take, in four SEPARATE counters, each with its reasons: `waiting` (its cause), `due` (the hour
 * over, the hand-back not written yet), `requested` (handed back in Studio, the HubSpot stage not confirmed yet) and `confirmed` (« Nouveau » read back).
 * The entry reason of a ticket born with the team is kept (`handed_back_<reason>`); `threadless_not_taken` is the outcome of the code before model r5 only.
 * This must stay rare: each reason is a missing right, tool or piece of knowledge to fix.
 */
export function assignmentsNotTaken(rows: readonly Pick<Row, "source" | "issue" | "code">[]) {
  const tally = (): Tally => ({ total: 0, reasons: {} });
  const counters = { waiting: tally(), due: tally(), requested: tally(), confirmed: tally() };
  const add = (counter: Tally, reason: string) => { counter.total++; counter.reasons[reason] = (counter.reasons[reason] ?? 0) + 1; };
  for (const row of rows) {
    if (row.source !== "assignment") continue;
    if (row.issue === "waiting" || row.issue === "due") { add(counters[row.issue], row.code); continue; }
    if (row.issue !== "team" && row.issue !== "team_requested") continue;
    const reason = row.code.startsWith("handed_back_") ? row.code.slice("handed_back_".length) : row.code === "human_wait" ? "threadless_not_taken" : null;
    if (reason) add(row.issue === "team" ? counters.confirmed : counters.requested, reason);
  }
  return counters;
}

/**
 * SAV-190 (review Astra 04/12, point 2): a hand-back requested in Studio is `team` only once HubSpot confirms it: the case's hand-over stage queued after the
 * assignment is `confirmed` (« Nouveau » read back; the owner of a returned assignment is never touched, Ugo 04/12), or cancelled because Setup no longer had the ticket (a person took it). Otherwise it stays
 * `team_requested`, its age counted from the request: a stage switched off, held, refused or failing shows here instead of being called « rendu à l'équipe ».
 */
async function confirmHandBacks(rows: Row[], dates: Map<Row, { assignedAt: Date; requestedAt: Date }>, now: Date) {
  const requested = rows.filter(row => row.issue === "team_requested");
  if (!requested.length) return;
  const db = requireDb();
  const cases = await db.select({ id: savCases.id, ticketId: savCases.ticketId }).from(savCases).where(inArray(savCases.ticketId, [...new Set(requested.map(row => row.ticketId))]));
  const stages = cases.length ? await db.select({ caseId: savCaseEffectExecutions.caseId, state: savCaseEffectExecutions.state, reason: savCaseEffectExecutions.reason,
    createdAt: savCaseEffectExecutions.createdAt }).from(savCaseEffectExecutions)
    .where(and(inArray(savCaseEffectExecutions.caseId, cases.map(row => row.id)), like(savCaseEffectExecutions.replyKey, "case-stage:%:handoff:%"))) : [];
  for (const row of requested) {
    const caseIds = new Set(cases.filter(one => one.ticketId === row.ticketId).map(one => one.id));
    const { assignedAt, requestedAt } = dates.get(row)!;
    const mine = stages.filter(stage => caseIds.has(stage.caseId) && stage.createdAt >= assignedAt).sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0];
    if (mine?.state === "confirmed") Object.assign(row, { issue: "team" });
    else if (mine?.state === "refused" && /CANCELLED_OWNER_CHANGED/.test(mine.reason ?? "")) Object.assign(row, { issue: "team", code: "owner_changed_before_handback" });
    else row.ageHours = Math.floor((now.getTime() - requestedAt.getTime()) / HOUR_MS);
  }
}

export async function readOwnerHandoverReport(input: { limit: number }, now = new Date()) {
  const db = requireDb(), since = new Date(now.getTime() - WINDOW_MS);
  const markers = await db.select().from(savSyncState).where(and(like(savSyncState.key, `${MARKER_PREFIX}%`),
    or(gte(savSyncState.startedAt, since), inArray(savSyncState.status, ["pending", "running", "waiting", "failed"])))).limit(SCAN);
  const rows: Row[] = [], handBackDates = new Map<Row, { assignedAt: Date; requestedAt: Date }>();
  for (const marker of markers) {
    if (marker.status === "ignored" || !marker.startedAt) continue;
    const age = now.getTime() - marker.startedAt.getTime();
    const row: Row = { ticketId: marker.key.slice(MARKER_PREFIX.length), source: "assignment", ...assignmentIssue(marker.status, marker.lastError, age), ageHours: Math.floor(age / HOUR_MS) };
    rows.push(row);
    if (row.issue === "team_requested") handBackDates.set(row, { assignedAt: marker.startedAt, requestedAt: marker.completedAt ?? marker.updatedAt });
    // Its age is the time since the outcome: the poll normally observes the later assignment within minutes, replacing this marker.
    if (row.code === "owner_transition_changed") row.ageHours = Math.floor((now.getTime() - (marker.completedAt ?? marker.updatedAt).getTime()) / HOUR_MS);
  }
  await confirmHandBacks(rows, handBackDates, now);
  const unread = await db.select().from(savSyncState).where(and(like(savSyncState.key, `${OWNER_HANDOVER_POLL_SEEN_PREFIX}%`), eq(savSyncState.status, "skipped"))).limit(SCAN);
  for (const seen of unread) rows.push({ ticketId: seen.key.slice(OWNER_HANDOVER_POLL_SEEN_PREFIX.length), source: "poll", issue: "gap", code: "owner_history_unreadable",
    ageHours: Math.floor((now.getTime() - seen.updatedAt.getTime()) / HOUR_MS) });
  const waitingCases = await db.select({ id: savCases.id }).from(savCases)
    .where(and(eq(savCases.owner, "human"), eq(savCases.phase, "handoff_pending"), eq(savCases.admissionTarget, "agent"))).limit(SCAN);
  let awaitingAttribution = 0;
  for (const { id } of waitingCases) {
    const current = await readCase(id).catch(() => null);
    if (!current || !caseAwaitsV2Attribution(current)) continue;
    awaitingAttribution++;
    const age = now.getTime() - Date.parse(current.createdAt);
    rows.push({ ticketId: current.ticketId, source: "case", issue: age > HOUR_MS ? "gap" : "in_progress", code: "awaiting_v2_attribution", ageHours: Math.floor(age / HOUR_MS) });
  }
  const counts = rows.reduce<Record<string, number>>((all, row) => ({ ...all, [row.issue]: (all[row.issue] ?? 0) + 1 }), {});
  const order: Record<Issue, number> = { gap: 0, due: 1, team_requested: 2, waiting: 3, in_progress: 4, team: 5, closed: 6, treated: 7 };
  rows.sort((left, right) => order[left.issue] - order[right.issue] || right.ageHours - left.ageHours || left.ticketId.localeCompare(right.ticketId));
  return {
    readAt: now.toISOString(), windowDays: WINDOW_MS / 86_400_000, counts, awaitingAttribution,
    withoutIssueOverOneHour: ticketsWithoutIssueOverOneHour(rows),
    notTaken: assignmentsNotTaken(rows),
    truncated: markers.length === SCAN || unread.length === SCAN || waitingCases.length === SCAN,
    rows: rows.slice(0, input.limit),
  };
}
