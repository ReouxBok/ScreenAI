// SAV-223 (Ugo 09/12): the exits RECORD a release request, in their own transaction when they have one. Nothing here calls HubSpot: the reconcile pass carries
// the requests out (`drainSetupReleaseRequests`, `setup-release.ts`), with its last read of the ticket (still Setup, still open), its note and its stage.
// One durable row per ticket in `sav.sync_state` (the table the owner handover poll uses for its per-ticket rows); the same row is the release's ledger, so an
// exit replayed, two exits on the same ticket or a request on a ticket being released never give a second note or a second stage.
import "server-only";
import { and, eq, inArray, like, lt, or, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savIntakeExecutions, savMessages, savSyncState, savThreads } from "@/db/schema";
import { readCase } from "./case-store";
import { caseHandoffMotive, setupReleaseMode, SETUP_RELEASE_HANDOFF_MS, type SetupReleaseMotive } from "./setup-release-rules";

type Env = Readonly<Record<string, string | undefined>>;
type Db = Pick<ReturnType<typeof requireDb>, "select" | "selectDistinct" | "insert">;

export const SETUP_RELEASE_TICKET_PREFIX = "sav-v2-setup-release.ticket:";
export const setupReleaseTicketKey = (ticketId: string) => SETUP_RELEASE_TICKET_PREFIX + ticketId;
/** The statuses of a release in progress (requested, or between its note and its stage). */
export const SETUP_RELEASE_OPEN: readonly string[] = ["requested", "note_pending", "note_written", "failing", "stage_uncertain"];
/** A ticket released (or found a person's: `not_applied`) less than this long ago is not requested again. Later, a new assignment to Setup is a new cycle. */
export const SETUP_RELEASE_HOLD_MS = 24 * 3_600_000;
const CRM_ID = /^\d{1,30}$/;
const MAX_TICKETS = 20;

/**
 * Records one request per ticket. A release in progress or parked is left as is; a ticket released or found a person's (`not_applied`) in the last 24 h is not
 * requested again; a request that ended (`dropped`: the automation took the dossier back; `not_applied` or `released` over 24 h ago) starts a new cycle. Off: writes nothing.
 */
export async function requestSetupRelease(db: Db, input: Readonly<{ ticketIds: readonly (string | null)[]; motive: SetupReleaseMotive; source: string; env?: Env; now?: Date }>) {
  if (setupReleaseMode(input.env ?? process.env) === "off") return 0;
  const now = input.now ?? new Date();
  const ids = [...new Set(input.ticketIds.filter((id): id is string => !!id && CRM_ID.test(id)))].slice(0, MAX_TICKETS);
  let recorded = 0;
  for (const ticketId of ids) {
    const set = { status: "requested", cursor: JSON.stringify({ motive: input.motive }), processedCount: 0, lastError: null, updatedAt: now, startedAt: now, completedAt: null };
    const rows = await db.insert(savSyncState).values({ key: setupReleaseTicketKey(ticketId), ...set }).onConflictDoUpdate({ target: savSyncState.key, set,
      // SAV-234: `not_applied` (a person's ticket) has the same 24 h hold as `released`: the hand-over sweep asks again every turn, never in a loop.
      setWhere: or(eq(savSyncState.status, "dropped"),
        and(inArray(savSyncState.status, ["released", "not_applied"]), lt(savSyncState.updatedAt, new Date(now.getTime() - SETUP_RELEASE_HOLD_MS)))) }).returning({ key: savSyncState.key });
    if (rows.length) {
      recorded++;
      console.info("sav_v2_setup_release", { status: "requested", ticketId, motive: input.motive, source: input.source });
    }
  }
  return recorded;
}

/** The tickets of mail threads: the thread's own link, and the ticket an execution of the agent de tri created or used (exit 2: linked only by its execution). */
export async function threadTicketIds(db: Db, threadIds: readonly string[]) {
  if (!threadIds.length) return [];
  const linked = await db.select({ ticketId: savThreads.hubspotTicketId }).from(savThreads).where(inArray(savThreads.id, [...threadIds]));
  const executed = await db.selectDistinct({ ticketId: savIntakeExecutions.ticketId }).from(savIntakeExecutions)
    .where(and(inArray(savIntakeExecutions.threadId, [...threadIds]), sql`${savIntakeExecutions.ticketId} is not null`)).limit(MAX_TICKETS);
  return [...linked, ...executed].map(row => row.ticketId);
}

/** Exit 1 (historical): a mail before the launch boundary is archived by the agent de tri; its thread's ticket, if Setup holds it, goes back to the team. */
export async function requestSetupReleaseForMessage(messageId: string, motive: SetupReleaseMotive, env: Env = process.env) {
  if (setupReleaseMode(env) === "off") return 0;
  const db = requireDb();
  const [message] = await db.select({ threadId: savMessages.threadId }).from(savMessages).where(eq(savMessages.id, messageId));
  if (!message) return 0;
  return requestSetupRelease(db, { ticketIds: await threadTicketIds(db, [message.threadId]), motive, source: "historical", env });
}

/**
 * Exits 3 and 4, from the V2 hand-over sweep: a case with the team (`handoff_pending`, no person yet) whose ticket stage will never be queued (attribution
 * pending, a qualification refusal, a hand-over before the activation date), or whose stage was queued more than an hour ago and is still not confirmed.
 */
export async function requestSetupReleaseForCase(caseId: string, input: Readonly<{ stageQueued: boolean; env: Env; now?: Date }>) {
  if (setupReleaseMode(input.env) === "off") return 0;
  const snapshot = await readCase(caseId);
  if (!snapshot || snapshot.owner !== "human" || snapshot.phase !== "handoff_pending" || !snapshot.body.handoff || snapshot.body.handoff.humanSince) return 0;
  const db = requireDb(), now = input.now ?? new Date();
  if (input.stageQueued) {
    const late = await db.select({ id: savCaseEffectExecutions.id }).from(savCaseEffectExecutions).where(and(eq(savCaseEffectExecutions.caseId, caseId),
      like(savCaseEffectExecutions.replyKey, `case-stage:${caseId}:handoff:%`), inArray(savCaseEffectExecutions.state, ["pending", "running", "waiting", "refused"]),
      lt(savCaseEffectExecutions.createdAt, new Date(now.getTime() - SETUP_RELEASE_HANDOFF_MS)))).limit(1);
    const done = await db.select({ id: savCaseEffectExecutions.id }).from(savCaseEffectExecutions).where(and(eq(savCaseEffectExecutions.caseId, caseId),
      like(savCaseEffectExecutions.replyKey, `case-stage:${caseId}:handoff:%`), eq(savCaseEffectExecutions.state, "confirmed"))).limit(1);
    if (!late.length || done.length) return 0;
  }
  return requestSetupRelease(db, { ticketIds: [snapshot.ticketId], motive: input.stageQueued ? "handoff_not_written" : caseHandoffMotive(snapshot.body.handoff.reason ?? null),
    source: input.stageQueued ? "handoff_stage_late" : "handoff_stage_refused", env: input.env, now });
}
