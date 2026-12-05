import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import type { CaseTx } from "./cases/case-store";
import { auditLogs, savCases, savCaseEffectExecutions, savMessages } from "@/db/schema";

export const SAV_RECOVERY_CUTOFF = "2026-12-04T07:19:17Z";
export const SAV_RECOVERY_REASON = "mis de côté : avant la pause";

// The previous binary committed the audit and the setting together. Its setting.updated_at
// is the exact setAt. audit.created_at, however, defaults to the database transaction clock.
const pauseTransition = sql`${auditLogs.action} = 'sav_agent_pause_set'
  and ${auditLogs.entityType} = 'sav_agent_pause' and ${auditLogs.entityId} = 'intake'
  and ${auditLogs.technicalMetadata}->>'previousLevel' = 'running'
  and ${auditLogs.technicalMetadata}->>'nextLevel' in ('actions_paused', 'fully_paused')
  and (${auditLogs.createdAt} = ${SAV_RECOVERY_CUTOFF}::timestamptz
    or exists (select 1 from sav.sync_state setting where setting.key = 'sav-agent-pause.v1:intake'
      and setting.updated_at = ${SAV_RECOVERY_CUTOFF}::timestamptz and setting.xmin = "audit_logs".xmin)
    or exists (select 1 from public.audit_logs change where change.action = 'sav_agent_pause_set'
      and change.entity_type = 'sav_agent_pause' and change.entity_id = 'intake'
      and change.technical_metadata->>'priorRecoveryPauseId' = ${auditLogs.id}::text))`;

export async function recoveryPauseId(db: Pick<CaseTx, "select">) {
  const [transition] = await db.select({ id: auditLogs.id }).from(auditLogs).where(pauseTransition).limit(1);
  return transition?.id;
}

export async function recoveryPauseRecorded(db: Pick<CaseTx, "select">) {
  return Boolean(await recoveryPauseId(db));
}

export const recoveryResumeSql = sql`(select min(resume.created_at) from public.audit_logs resume
      where resume.action = 'sav_agent_pause_set' and resume.entity_type = 'sav_agent_pause' and resume.entity_id = 'intake'
        and resume.technical_metadata->>'nextLevel' = 'running' and resume.created_at >= ${SAV_RECOVERY_CUTOFF}::timestamptz)`;

/** Only this pause's arrivals receive the temporary FIFO priority. */
export function recoveryArrivalSql(at: SQLWrapper) {
  return sql`(${at} >= ${SAV_RECOVERY_CUTOFF}::timestamptz and exists (select 1 from ${auditLogs} where ${pauseTransition})
    and ${at} < coalesce(${recoveryResumeSql}, 'infinity'::timestamptz))`;
}

export async function beforeSavRecoveryCutoff(at: Date, db: Pick<CaseTx, "select">) {
  if (!(at.getTime() < Date.parse(SAV_RECOVERY_CUTOFF))) return false;
  const [decision] = await db.select({ parked: beforeSavRecoveryCutoffSql(sql`${at.toISOString()}::timestamptz`) })
    .from(sql`(values (1)) as candidate(n)`);
  return decision.parked === true;
}

export function beforeSavRecoveryCutoffSql(at: SQLWrapper) {
  return sql`(${at} < ${SAV_RECOVERY_CUTOFF}::timestamptz and exists
    (select 1 from ${auditLogs} where ${pauseTransition}))`;
}

// A case can serve several customer mails. Resolve the trigger frozen by the caller.
type RecoverySource = { messageId?: string | null; version?: number; createdAt?: Date; timerId?: string; inboundKey?: string; snapshotAt?: Date; inputVersion?: number };
export async function caseBeforeRecovery(tx: Pick<CaseTx, "select">, caseId: string, source: RecoverySource) {
  const fallback = sql`${source.createdAt?.toISOString() ?? null}::timestamptz`;
  let origin: SQLWrapper = fallback;
  if (source.timerId) {
    origin = sql`coalesce((select created_at from sav.case_timers where case_id = ${savCases.id} and id = ${source.timerId}), ${fallback})`;
  } else if (source.messageId) {
    origin = sql`coalesce((select received_at from sav.messages where id = ${source.messageId}), ${fallback})`;
  } else if (source.inputVersion !== undefined) {
    origin = sql`coalesce((select case when kind = 'inbound_confirmed' then occurred_at else created_at end
      from sav.case_events where case_id = ${savCases.id} and case_version = ${source.inputVersion}), ${fallback})`;
  } else if (source.inboundKey) {
    origin = sql`coalesce((select occurred_at from sav.case_events where case_id = ${savCases.id}
      and kind = 'inbound_confirmed' and dedupe_key = ${source.inboundKey}), ${fallback})`;
  } else if (source.messageId !== null && (source.version !== undefined || source.snapshotAt)) {
    origin = sql`coalesce((select occurred_at from sav.case_events where case_id = ${savCases.id} and kind = 'inbound_confirmed'
      ${source.version === undefined ? sql`` : sql`and case_version <= ${source.version}`}
      ${source.snapshotAt ? sql`and created_at <= ${source.snapshotAt.toISOString()}::timestamptz` : sql``}
      order by case_version desc limit 1), ${fallback})`;
  }
  return (await tx.select({ id: savCases.id }).from(savCases).where(and(eq(savCases.id, caseId), beforeSavRecoveryCutoffSql(origin)))).length > 0;
}

export async function parkCaseEffect(tx: CaseTx, row: typeof savCaseEffectExecutions.$inferSelect, source: RecoverySource & { replyKey?: string }) {
  const replyPrefix = `reply:${row.caseId}:`;
  const key = source.replyKey ?? row.replyKey;
  const trigger = key.startsWith(replyPrefix) ? key.slice(replyPrefix.length) : "";
  const timerId = trigger.startsWith("timer:") ? trigger.slice("timer:".length) : undefined;
  const inboundKey = trigger.startsWith("inbound:") ? trigger : undefined;
  if (!await caseBeforeRecovery(tx, row.caseId, { ...source, timerId, inboundKey, createdAt: row.createdAt })) return false;
  await tx.update(savCaseEffectExecutions).set({ state: "refused", reason: SAV_RECOVERY_REASON, leaseToken: null, leaseUntil: null, updatedAt: new Date() })
    .where(eq(savCaseEffectExecutions.id, row.id));
  return true;
}

export const UNCERTAIN_THREAD_REASON = "action ancienne incertaine sur ce fil, à vérifier";

// Only a still-held thread and an unverified ticket creation require this review.
export function uncertainRecoveryThreadSql(messageId: SQLWrapper, scope: "unverified_ticket" | "all" = "unverified_ticket") {
  return sql`exists(select 1 from sav.messages fresh
    join sav.intake_occupations o on o.key = 'thread:' || fresh.thread_id::text and o.owner_kind = 'intake'
    join sav.intake_executions x on x.id = o.owner_id and x.thread_id = fresh.thread_id
    join sav.messages origin on origin.id = x.message_id
    where fresh.id = ${messageId} and fresh.direction = 'inbound'
      ${scope === "unverified_ticket" ? sql`and x.ticket_id is null` : sql``}
      and fresh.received_at >= ${SAV_RECOVERY_CUTOFF}::timestamptz and ${beforeSavRecoveryCutoffSql(sql`origin.received_at`)}
      and exists(select 1 from sav.intake_effects e where e.execution_id = x.id
        ${scope === "unverified_ticket" ? sql`and e.kind = 'ticket_create'` : sql``}
        and e.state in ('dispatched','acked','uncertain')))`;
}

export async function mailOnUncertainRecoveryThread(db: Pick<CaseTx, "select">, messageId: string) {
  const rows = await db.select({ id: savMessages.id }).from(savMessages)
    .where(and(eq(savMessages.id, messageId), uncertainRecoveryThreadSql(savMessages.id))).limit(1);
  return rows.length > 0;
}
