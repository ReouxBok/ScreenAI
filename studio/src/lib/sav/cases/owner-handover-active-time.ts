import "server-only";
import { and, asc, desc, eq, gt, lte } from "drizzle-orm";
import { requireDb } from "@/db";
import { auditLogs } from "@/db/schema";
import { SAV_AGENT_PAUSE_AUDIT } from "../intake/agent-pause";

/**
 * SAV-190 model r6 (Ugo 04/12): the active time of an assignment is computed at every pass, never stored: now − the time of the assignment to Setup −
 * the time the agent was paused in between. The pauses are read from their history (one audit row per change, `agent-pause-admin.ts`, the only writer);
 * any level other than `running` (an unreadable one included) is a pause, never counted against the agent. The V2 pause is not settable (no history):
 * while it is set, every check waits (`relayPaused`). Nothing is kept between passes: a read error, a restart or a lost marker loses no minute.
 */
export type PauseTimeline = Readonly<{ sinceMs: number; pausedAtSince: boolean; changes: readonly { atMs: number; paused: boolean }[] }>;

const paused = (level: unknown) => level !== "running";

/** The intake agent's pauses from `sinceMs` to `untilMs`: whether it was paused at `sinceMs`, then each change in between (oldest first). */
export async function readPauseTimeline(sinceMs: number, untilMs: number): Promise<PauseTimeline> {
  const db = requireDb();
  const mine = and(eq(auditLogs.action, SAV_AGENT_PAUSE_AUDIT.action), eq(auditLogs.entityType, SAV_AGENT_PAUSE_AUDIT.entityType), eq(auditLogs.entityId, "intake"));
  const [before] = await db.select({ meta: auditLogs.technicalMetadata }).from(auditLogs).where(and(mine, lte(auditLogs.createdAt, new Date(sinceMs))))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(1);
  const rows = await db.select({ at: auditLogs.createdAt, meta: auditLogs.technicalMetadata }).from(auditLogs)
    .where(and(mine, gt(auditLogs.createdAt, new Date(sinceMs)), lte(auditLogs.createdAt, new Date(untilMs)))).orderBy(asc(auditLogs.createdAt), asc(auditLogs.id)).limit(500);
  // Before the first change in the window: the level the last earlier change set, or the level the first change in the window replaced; none: running.
  const pausedAtSince = before ? paused(before.meta.nextLevel) : rows[0] ? paused(rows[0].meta.previousLevel) : false;
  return { sinceMs, pausedAtSince, changes: rows.map(row => ({ atMs: row.at.getTime(), paused: paused(row.meta.nextLevel) })) };
}

/** The time not paused between `fromMs` and `toMs` (both within the timeline's span). Pure. */
export function activeMsBetween(timeline: PauseTimeline, fromMs: number, toMs: number): number {
  let state = timeline.pausedAtSince, at = Math.max(fromMs, timeline.sinceMs), active = 0;
  for (const change of timeline.changes) {
    if (change.atMs <= at) { state = change.paused; continue; }
    if (change.atMs >= toMs) break;
    if (!state) active += change.atMs - at;
    state = change.paused; at = change.atMs;
  }
  return active + (!state && toMs > at ? toMs - at : 0);
}

/** One assignment's active time now (one read of the pause history). */
export async function ownerHandoverActiveMs(assignedAtMs: number, nowMs: number) {
  return activeMsBetween(await readPauseTimeline(assignedAtMs, nowMs), assignedAtMs, nowMs);
}
