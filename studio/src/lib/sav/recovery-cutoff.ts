import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import type { CaseTx } from "./cases/case-store";
import { auditLogs, savCases, savCaseEffectExecutions } from "@/db/schema";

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

/** Compare the case and the customer input sealed by this work. An email on the same
 * thread that arrived later cannot make an earlier effect eligible again. */
export async function caseBeforeRecovery(tx: Pick<CaseTx, "select">, caseId: string,
  source: { messageId?: string | null; version?: number; createdAt?: Date } = {}) {
  const received = source.messageId ? sql`(select received_at from sav.messages where id = ${source.messageId})`
    : sql`(select occurred_at from sav.case_events where case_id = ${savCases.id} and kind = 'inbound_confirmed'
        and case_version <= ${source.version ?? 2147483647}
        ${source.createdAt ? sql`and created_at <= ${source.createdAt.toISOString()}::timestamptz` : sql``}
        order by case_version desc limit 1)`;
  const birth = sql`least(${savCases.createdAt}, ${received}, ${source.createdAt?.toISOString() ?? null}::timestamptz)`;
  return (await tx.select({ id: savCases.id }).from(savCases).where(and(eq(savCases.id, caseId), beforeSavRecoveryCutoffSql(birth)))).length > 0;
}

export async function parkCaseEffect(tx: CaseTx, row: typeof savCaseEffectExecutions.$inferSelect, source: { messageId?: string | null; version?: number }) {
  if (!await caseBeforeRecovery(tx, row.caseId, { ...source, createdAt: row.createdAt })) return false;
  await tx.update(savCaseEffectExecutions).set({ state: "refused", reason: SAV_RECOVERY_REASON, leaseToken: null, leaseUntil: null, updatedAt: new Date() })
    .where(eq(savCaseEffectExecutions.id, row.id));
  return true;
}
