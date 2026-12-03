import "server-only";
import { and, eq, gte, inArray, like, or } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCases, savSyncState } from "@/db/schema";
import { readCase } from "./case-store";
import { caseAwaitsV2Attribution } from "./case-types";
import { OWNER_HANDOVER_WAIT_PREFIX } from "./owner-handover-markers";
import { OWNER_HANDOVER_POLL_SEEN_PREFIX } from "./owner-handover-poll";

/**
 * SAV-190 (Ugo 03/12): the regular reconciliation « tickets assigned to the Agent SAV ↔ cases », read only, codes only (a ticket id, a closed code, an age):
 * never a subject, an address or a text. Every assignment the markers hold ends in one issue: `treated` (the agent took it), `waiting` (its cause), `team`
 * (handed back with its reason, or a person took the ticket), `closed`, or `gap`: lost, failed, or with no issue for more than an hour. Admitted cases still
 * waiting for their V2 owner and the tickets the poll could not read are gaps too. `withoutIssueOverOneHour` is the production criterion of SAV-190.
 */
const MARKER_PREFIX = "sav-v2-owner-handover:";
const WINDOW_MS = 30 * 86_400_000;
const HOUR_MS = 3_600_000;
const SCAN = 1_000;
type Issue = "treated" | "waiting" | "team" | "closed" | "in_progress" | "gap";
type Row = { ticketId: string; source: "assignment" | "case" | "poll"; issue: Issue; code: string; ageHours: number };

const TREATED = new Set(["relayed", "awaiting_customer", "started", "queued"]);
// `human_wait`: a ticket without mail handed back by the threadless entry (review Astra 03/12, point 7).
const TEAM = new Set(["owner_changed", "owner_transition_changed", "case_preserved", "human_wait"]);

function assignmentIssue(status: string, lastError: string | null, age: number): { issue: Issue; code: string } {
  if (status === "waiting") return { issue: "waiting", code: (lastError ?? "").slice(OWNER_HANDOVER_WAIT_PREFIX.length) || "unknown" };
  if (status === "failed") return { issue: "gap", code: "read_or_relay_failed" };
  if (status === "pending" || status === "running") return { issue: age > HOUR_MS ? "gap" : "in_progress", code: status };
  const outcome = lastError?.startsWith("outcome:") ? lastError.slice("outcome:".length) : "outcome_unknown";
  if (TREATED.has(outcome)) return { issue: "treated", code: outcome };
  if (outcome.startsWith("handed_back_") || TEAM.has(outcome)) return { issue: "team", code: outcome };
  if (outcome === "ticket_closed") return { issue: "closed", code: outcome };
  // Ended with no agent and no team notice (a pause or a right before SAV-190 and not resumed yet, a switch off...): visible, never hidden.
  return { issue: "gap", code: outcome };
}

/**
 * SAV-190 (review Astra 03/12, point 7): the TICKETS (not the lines: one ticket may be in several sources) with a gap of one hour or more. A ticket the
 * poll could not read a few minutes ago is not counted yet.
 */
export function ticketsWithoutIssueOverOneHour(rows: readonly Pick<Row, "ticketId" | "issue" | "ageHours">[]) {
  return new Set(rows.filter(row => row.issue === "gap" && row.ageHours >= 1).map(row => row.ticketId)).size;
}

export async function readOwnerHandoverReport(input: { limit: number }, now = new Date()) {
  const db = requireDb(), since = new Date(now.getTime() - WINDOW_MS);
  const markers = await db.select().from(savSyncState).where(and(like(savSyncState.key, `${MARKER_PREFIX}%`),
    or(gte(savSyncState.startedAt, since), inArray(savSyncState.status, ["pending", "running", "waiting", "failed"])))).limit(SCAN);
  const rows: Row[] = [];
  for (const marker of markers) {
    if (marker.status === "ignored" || !marker.startedAt) continue;
    const age = now.getTime() - marker.startedAt.getTime();
    rows.push({ ticketId: marker.key.slice(MARKER_PREFIX.length), source: "assignment", ...assignmentIssue(marker.status, marker.lastError, age), ageHours: Math.floor(age / HOUR_MS) });
  }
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
  const order: Record<Issue, number> = { gap: 0, waiting: 1, in_progress: 2, team: 3, closed: 4, treated: 5 };
  rows.sort((left, right) => order[left.issue] - order[right.issue] || right.ageHours - left.ageHours || left.ticketId.localeCompare(right.ticketId));
  return {
    readAt: now.toISOString(), windowDays: WINDOW_MS / 86_400_000, counts, awaitingAttribution,
    withoutIssueOverOneHour: ticketsWithoutIssueOverOneHour(rows),
    truncated: markers.length === SCAN || unread.length === SCAN || waitingCases.length === SCAN,
    rows: rows.slice(0, input.limit),
  };
}
