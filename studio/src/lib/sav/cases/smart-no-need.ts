import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { savCaseEvents, savCaseTimers, savCaseEffectExecutions, savIntakeEffects, savSyncState } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import type { CaseTx } from "./case-store";
import type { CaseEffectPayload } from "./case-reply-store";
import { SAV_CASE_INVESTIGATION_RECORD_KIND, type CaseInvestigationStoredRecord } from "./investigation-record";
import { smartTraceKey } from "./smart/smart-trace-store";
import type { SmartCaseTrace } from "./smart/smart-trace";

/** A persisted reading belongs to one mail. A later request in the same case starts a separate decision. */
export async function smartNoNeedForTrigger(db: Pick<CaseTx, "select">, caseId: string, trigger: string): Promise<boolean> {
  if (trigger.startsWith("timer:")) {
    if (!/^timer:[a-f0-9-]{36}$/i.test(trigger)) return false;
    const [parent] = await db.select({ ciphertext: savCaseEffectExecutions.payloadCiphertext }).from(savCaseTimers)
      .innerJoin(savIntakeEffects, sql`${savIntakeEffects.id}::text = ${savCaseTimers.questionEffectId}`)
      .innerJoin(savCaseEffectExecutions, eq(savCaseEffectExecutions.id, savIntakeEffects.executionId))
      .where(and(eq(savCaseTimers.caseId, caseId), eq(savCaseTimers.id, trigger.slice(6)), eq(savCaseEffectExecutions.caseId, caseId)));
    if (!parent) return false;
    trigger = decryptSavPayload<CaseEffectPayload>(parent.ciphertext).proposal.triggerEventId;
  }
  if (!trigger.startsWith("inbound:")) return false;
  const [mail] = await db.select({ id: savCaseEvents.id, version: savCaseEvents.caseVersion }).from(savCaseEvents)
    .where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "inbound_confirmed"), eq(savCaseEvents.dedupeKey, trigger)));
  if (!mail) return false;
  const key = `in:${mail.id}`;
  const observations = await db.select({ ciphertext: savCaseEvents.payloadCiphertext }).from(savCaseEvents)
    .where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "observation_recorded"), gt(savCaseEvents.caseVersion, mail.version)));
  for (const event of observations) {
    const { detail } = decryptSavPayload<{ detail?: { applied?: boolean; record?: CaseInvestigationStoredRecord } }>(event.ciphertext);
    const record = detail?.record;
    if (!detail?.applied || record?.kind !== SAV_CASE_INVESTIGATION_RECORD_KIND || record.inputKey !== key) continue;
    const decision = record.decision;
    if (decision?.validation.outcome !== "accepted") continue;
    const proposal = decision.validation.decision;
    if (proposal.smartWait || proposal.smartClosure || proposal.smartAutonomy?.noNeed) return true;
    if (!decision.flags?.firstContactQuestion) continue;
    // The old fixed question replaced the proposal and dropped noNeed. The first reading is stored under the same input and call.
    const keys = decision.attempts.filter(attempt => attempt.result === "validated").map(attempt => smartTraceKey({ caseId, inputKey: key, call: attempt.call }));
    if (!keys.length) continue;
    const rows = await db.select({ cursor: savSyncState.cursor }).from(savSyncState).where(inArray(savSyncState.key, keys));
    if (rows.some(row => {
      if (!row.cursor) return false;
      const trace = decryptSavPayload<SmartCaseTrace>(row.cursor);
      return trace.v === 1 && trace.kind === "turn" && trace.caseId === caseId && trace.inputKey === key &&
        trace.needs.length === 0 && trace.reasons.includes("understand:no_need");
    })) return true;
  }
  return false;
}
