import "server-only";
import { beforeSavRecoveryCutoffSql, SAV_RECOVERY_REASON } from "../recovery-cutoff";
import { and, asc, eq, gte, isNull, lt, lte, or, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savSyncState } from "@/db/schema";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import type { CaseTx } from "./case-store";
import { v2HubspotOwnerId } from "./intake-boundary";
import { savV2OwnerHandoverEnabled } from "./owner-handover-config";

const PREFIX = "sav-v2-owner-handover:";
export const ownerHandoverMarkerKey = (ticketId: string) => PREFIX + ticketId;
export const OWNER_HANDOVER_DELAY_MS = 305_000;
const LEASE_MS = 300_000;
const RETRY_MS = 120_000;
const MAX_ATTEMPTS = 5;
/**
 * SAV-190 (Ugo 03/12, model r6 of 04/12): a handover the agent has not taken is never `complete` and never `failed`: it WAITS (`waiting:<cause>`, a read
 * error included), without consuming an attempt, and is checked again on every sweep once WAIT_RECHECK_MS has passed. Its active time is computed at
 * every check, never stored (`owner-handover-active-time.ts`); after OWNER_HANDOVER_MAX_WAIT_MS of it the ticket is handed back, and the hand-back WAITS
 * too (`waiting:handed_back_<reason>`) until HubSpot confirms its stage (`owner-handover.ts`): never a lost assignment.
 */
export const OWNER_HANDOVER_WAIT_RECHECK_MS = 120_000;
export const OWNER_HANDOVER_MAX_WAIT_MS = 3_600_000;
export const OWNER_HANDOVER_WAIT_PREFIX = "waiting:";
/** The cause a waiting marker carries (`waiting:<cause>`), or null. Codes only. */
export const ownerHandoverWaitCause = (lastError: string | null | undefined) =>
  lastError?.startsWith(OWNER_HANDOVER_WAIT_PREFIX) ? lastError.slice(OWNER_HANDOVER_WAIT_PREFIX.length) : null;
const CRM_ID = /^\d{1,30}$/;

export type OwnerEvent = {
  subscriptionType: string; propertyName?: string; objectId?: string | number; occurredAt?: number;
  portalId?: number; propertyValue?: string; changeSource?: string;
};
type Env = Record<string, string | undefined>;
type Marker = typeof savSyncState.$inferSelect;
export type OwnerHandoverTransition = { ticketId: string; ownerTransitionKey: string; observedAt: string };
type StartWake = (input: OwnerHandoverTransition, wakeAt: string) => Promise<unknown>;

// Mobile may report a CRM UI edit. Unknown sources can invalidate a pending handover but cannot start one.
export function isHumanOwnerChange(source: string | undefined) {
  return source === "CRM_UI" || source === "MOBILE";
}

function transitionOf(event: OwnerEvent, owner: string, now: Date) {
  const ticketId = String(event.objectId ?? ""), occurredAt = event.occurredAt;
  if (event.subscriptionType !== "ticket.propertyChange" || event.propertyName !== "hubspot_owner_id"
    || String(event.portalId) !== SAV_HUBSPOT_SUPPORT.portalId || !CRM_ID.test(ticketId)
    || occurredAt === undefined || !Number.isSafeInteger(occurredAt) || occurredAt <= 0 || occurredAt > now.getTime() + 300_000) return null;
  const ownerId = event.propertyValue || null;
  if (ownerId && !CRM_ID.test(ownerId)) return null;
  return {
    ticketId, ownerTransitionKey: `hubspot-owner:${ticketId}:${occurredAt}:${ownerId ?? "none"}`,
    observedAt: new Date(occurredAt).toISOString(), due: ownerId === owner && isHumanOwnerChange(event.changeSource),
  };
}

const startWake: StartWake = async (input, wakeAt) => {
  const [{ start }, { processSavV2OwnerHandoverWorkflow }] = await Promise.all([import("workflow/api"), import("@/workflows/sav-v2-case")]);
  return start(processSavV2OwnerHandoverWorkflow, [input, wakeAt]);
};

/** One high-water mark per ticket. Older deliveries cannot replace a newer transition, even after a wake has finished. */
export async function observeSavOwnerHandoverEvents(events: readonly OwnerEvent[], options: { env?: Env; now?: Date; start?: StartWake } = {}) {
  const env = options.env ?? process.env;
  if (!savV2OwnerHandoverEnabled(env)) return;
  const owner = v2HubspotOwnerId(env);
  if (!owner) return;
  const now = options.now ?? new Date();
  const byTicket = new Map<string, NonNullable<ReturnType<typeof transitionOf>>[]>();
  for (const event of events) {
    const transition = transitionOf(event, owner, now);
    if (transition) byTicket.set(transition.ticketId, [...(byTicket.get(transition.ticketId) ?? []), transition]);
  }
  for (const [ticketId, transitions] of byTicket) {
    const key = PREFIX + ticketId;
    const latestAt = transitions.map(transition => transition.observedAt).sort().at(-1)!;
    const latest = transitions.filter(transition => transition.observedAt === latestAt);
    const transition = latest[0]!;
    const due = latest.every(item => item.ownerTransitionKey === transition.ownerTransitionKey && item.due);
    const reserved = await requireDb().transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
      const [current] = await tx.select().from(savSyncState).where(eq(savSyncState.key, key)).for("update");
      const currentAt = current?.startedAt?.toISOString();
      if (currentAt && currentAt > latestAt) return false;
      if (currentAt === latestAt) {
        if (!due || current?.cursor !== transition.ownerTransitionKey) {
          await tx.update(savSyncState).set({ status: "ignored", updatedAt: now }).where(eq(savSyncState.key, key));
          await stampOwnerHandover(tx, key);
        }
        return false;
      }
      const values = { cursor: transition.ownerTransitionKey, status: due ? "pending" : "ignored", startedAt: new Date(latestAt),
        updatedAt: now, processedCount: 0, lastError: null, completedAt: null };
      await tx.insert(savSyncState).values({ key, ...values }).onConflictDoUpdate({ target: savSyncState.key, set: values });
      await stampOwnerHandover(tx, key);
      return due;
    });
    if (reserved) {
      const input = { ticketId, ownerTransitionKey: transition.ownerTransitionKey, observedAt: transition.observedAt };
      const wakeAt = new Date(Date.parse(input.observedAt) + OWNER_HANDOVER_DELAY_MS).toISOString();
      // The result of start may be uncertain. The due-row sweep is the fallback, with the same claim.
      await (options.start ?? startWake)(input, wakeAt).catch(() => console.warn("sav_v2_owner_handover", { status: "wake_start_failed" }));
    }
  }
}

function dueMarkers(now: Date) {
  return and(lte(savSyncState.startedAt, new Date(now.getTime() - OWNER_HANDOVER_DELAY_MS)),
    or(
      and(eq(savSyncState.status, "pending"), lt(savSyncState.processedCount, MAX_ATTEMPTS),
        or(eq(savSyncState.processedCount, 0), lte(savSyncState.updatedAt, new Date(now.getTime() - RETRY_MS)))),
      // Model r6 (review Astra r5, point 3): a claim whose lease expired is taken back whatever its attempt counter (a waiting handover gives its attempt
      // back at every check, so the counter no longer bounds it; it is never reset either).
      and(eq(savSyncState.status, "running"), lte(savSyncState.updatedAt, new Date(now.getTime() - LEASE_MS))),
      and(eq(savSyncState.status, "waiting"), lte(savSyncState.updatedAt, new Date(now.getTime() - OWNER_HANDOVER_WAIT_RECHECK_MS))),
    ));
}

/** Model r5/r6 (Ugo 04/12): per sweep, up to `limit` new handovers AND up to `limit` waiting ones (the least recently checked first): none is starved. */
export async function listDueOwnerHandovers(now: Date, limit = 5) {
  const db = requireDb(), mine = sql`${savSyncState.key} like ${PREFIX + "%"}`;
  const fresh = await db.select().from(savSyncState).where(and(mine, dueMarkers(now), sql`${savSyncState.status} <> 'waiting'`))
    .orderBy(asc(savSyncState.startedAt), asc(savSyncState.key)).limit(limit);
  const waiting = await db.select().from(savSyncState).where(and(mine, dueMarkers(now), eq(savSyncState.status, "waiting")))
    .orderBy(asc(savSyncState.updatedAt), asc(savSyncState.key)).limit(limit);
  return [...fresh, ...waiting];
}

export function ownerHandoverFromMarker(row: Marker): OwnerHandoverTransition {
  return { ticketId: row.key.slice(PREFIX.length), ownerTransitionKey: row.cursor!, observedAt: row.startedAt!.toISOString() };
}

export async function claimOwnerHandover(input: OwnerHandoverTransition, now: Date) {
  return await requireDb().transaction(async tx => {
    const sameTransition = and(eq(savSyncState.key, PREFIX + input.ticketId), eq(savSyncState.cursor, input.ownerTransitionKey),
      eq(savSyncState.startedAt, new Date(input.observedAt)), dueMarkers(now));
    const parked = await tx.update(savSyncState).set({ status: "ignored", lastError: SAV_RECOVERY_REASON, updatedAt: now })
      .where(and(sameTransition, beforeSavRecoveryCutoffSql(savSyncState.startedAt))).returning({ key: savSyncState.key });
    if (parked.length) return null;
    const [claimed] = await tx.update(savSyncState).set({
      status: "running", processedCount: sql`${savSyncState.processedCount} + 1`, updatedAt: now,
    }).where(sameTransition).returning();
    if (claimed) await stampOwnerHandover(tx, claimed.key);
    return claimed ?? null;
  });
}

function sameClaim(row: Marker) {
  return and(eq(savSyncState.key, row.key), eq(savSyncState.cursor, row.cursor!), eq(savSyncState.status, "running"),
    eq(savSyncState.processedCount, row.processedCount));
}

export async function ownerHandoverClaimIsCurrent(row: Marker, tx?: CaseTx) {
  const [current] = await (tx ?? requireDb()).select({ key: savSyncState.key }).from(savSyncState).where(sameClaim(row)).for("share");
  return !!current;
}

/** SAV-99 (19/11): a finished handover now keeps WHY it ended (`outcome:<status>`), so a later reading never has to guess it. */
export const ownerHandoverOutcome = (status: string) => `outcome:${status.replace(/[^a-z0-9_]/gi, "_").slice(0, 60)}`;

export async function finishOwnerHandover(row: Marker, now: Date, outcome: string, waits = false) {
  await requireDb().transaction(async tx => {
    // SAV-190: a wait gives the claim's attempt back; the cause stays readable (model r6: nothing else is kept, the active time is computed at every check).
    const [done] = await tx.update(savSyncState).set(waits ? {
      status: "waiting", lastError: OWNER_HANDOVER_WAIT_PREFIX + ownerHandoverOutcome(outcome).slice("outcome:".length),
      updatedAt: now, completedAt: null,
      processedCount: sql`greatest(${savSyncState.processedCount} - 1, 0)`,
    } : { status: "complete", lastError: ownerHandoverOutcome(outcome), updatedAt: now, completedAt: now }).where(sameClaim(row)).returning({ key: savSyncState.key });
    if (done) await stampOwnerHandover(tx, done.key);
  });
}

/**
 * SAV-190 r9 (review Astra r8, stopping rule on the old stock): the new code never trusts an assignment state `main` (74aa794f) left unfinished. Every
 * write of a marker by this code stamps it, in the same transaction (`sav-v2-owner-handover-gen:<ticket>`: the fingerprint of the state it wrote); a
 * marker whose state is not the stamped one was written last by `main` (created there, or touched there after: a rollback). At its first
 * encounter (`adoptLegacyOwnerHandovers`, the sweep), an unfinished one, whatever its status, outcome or attempt counter, is stamped and made a waiting
 * check (`waiting:legacy_reevaluation`, its counter untouched, never reset): the ticket is then evaluated from zero by the r8 rules (`checkOwnerHandover`:
 * owner read again, active time since the assignment, hand-back re-planned if due). One path, once per marker. Finished for good, never reopened: taken
 * by the agent, the case kept, the thread paused by a person, the ticket closed or another owner. Only from the poll's floor, at most `limit` per sweep.
 */
const GENERATION_PREFIX = "sav-v2-owner-handover-gen:";
export const ownerHandoverGenerationKey = (ticketId: string) => GENERATION_PREFIX + ticketId;
export const OWNER_HANDOVER_LEGACY_CAUSE = "legacy_reevaluation";
export const OWNER_HANDOVER_LEGACY_FINISHED = ["relayed", "awaiting_customer", "started", "queued", "case_preserved", "thread_paused", "owner_changed",
  "ticket_closed", "owner_transition_changed"] as const;

const KEY_START = sql.raw(String(PREFIX.length + 1));
/** The state of a marker row as this code wrote it (`row`: the SQL name of the row); the time as microseconds, whatever the session's time zone. */
const fingerprint = (row: string) => sql.raw(`md5(concat_ws('|', ${row}.cursor, ${row}.status, coalesce(${row}.last_error, ''), ${row}.processed_count, (extract(epoch from ${row}.updated_at) * 1000000)::bigint))`);

/** Stamps the marker `key` as this code just wrote it (same transaction as the write). */
export async function stampOwnerHandover(tx: Pick<CaseTx, "execute">, key: string) {
  await tx.execute(sql`insert into sav.sync_state (key, cursor, status, updated_at)
    select ${GENERATION_PREFIX} || substr(m.key, ${KEY_START}), ${fingerprint("m")}, 'r9', now() from sav.sync_state m where m.key = ${key}
    on conflict (key) do update set cursor = excluded.cursor, updated_at = excluded.updated_at`);
}

/** The markers `main` left (no stamp for their transition), unfinished, from `floor`: SQL condition. */
function legacyUnfinished(now: Date, floor: Date) {
  const finished = OWNER_HANDOVER_LEGACY_FINISHED.map(ownerHandoverOutcome);
  return and(sql`${savSyncState.key} like ${PREFIX + "%"}`, gte(savSyncState.startedAt, floor), sql`not (${beforeSavRecoveryCutoffSql(savSyncState.startedAt)})`, sql`${savSyncState.status} <> 'ignored'`,
    // The outer row named in full: inside the subquery an unqualified column would be the stamp's own.
    sql`not exists (select 1 from sav.sync_state g where g.key = ${GENERATION_PREFIX} || substr(sav.sync_state.key, ${KEY_START}) and g.cursor = ${fingerprint("sav.sync_state")})`,
    // A claim of `main` still running is left to its lease.
    or(sql`${savSyncState.status} <> 'running'`, lte(savSyncState.updatedAt, new Date(now.getTime() - LEASE_MS))),
    or(sql`${savSyncState.status} <> 'complete'`, isNull(savSyncState.lastError), sql`${savSyncState.lastError} not in (${sql.join(finished.map(outcome => sql`${outcome}`), sql`, `)})`));
}

/** Whether this marker is one `main` left unfinished and not adopted yet (the report counts it as a gap until its re-evaluation). */
export async function legacyUnfinishedMarkerKeys(now: Date, floor: Date) {
  const rows = await requireDb().select({ key: savSyncState.key }).from(savSyncState).where(legacyUnfinished(now, floor)).limit(1_000);
  return new Set(rows.map(row => row.key));
}

export async function adoptLegacyOwnerHandovers(now: Date, floor: Date, limit = 5) {
  const db = requireDb();
  const rows = await db.select().from(savSyncState).where(legacyUnfinished(now, floor)).orderBy(asc(savSyncState.startedAt), asc(savSyncState.key)).limit(limit);
  let adopted = 0;
  for (const row of rows) {
    const done = await db.transaction(async tx => {
      // Only if nobody touched the row since it was read; due at once for the sweep that follows.
      const [moved] = await tx.update(savSyncState).set({ status: "waiting", lastError: OWNER_HANDOVER_WAIT_PREFIX + OWNER_HANDOVER_LEGACY_CAUSE, completedAt: null,
        updatedAt: new Date(now.getTime() - OWNER_HANDOVER_WAIT_RECHECK_MS) })
        .where(and(eq(savSyncState.key, row.key), eq(savSyncState.cursor, row.cursor!), eq(savSyncState.status, row.status), eq(savSyncState.processedCount, row.processedCount),
          row.lastError === null ? isNull(savSyncState.lastError) : eq(savSyncState.lastError, row.lastError)))
        .returning({ key: savSyncState.key });
      if (!moved) return false;
      await stampOwnerHandover(tx, row.key);
      return true;
    });
    if (done) adopted++;
  }
  return adopted;
}
