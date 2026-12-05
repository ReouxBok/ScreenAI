import { and, eq, gt, desc, sql } from "drizzle-orm";
import { savCaseEvents, savCaseTimers, savCaseEffectExecutions, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import type { CaseTx } from "./case-store";
import type { CaseEffectPayload } from "./case-reply-store";
import { SAV_CASE_INVESTIGATION_RECORD_KIND, type CaseInvestigationStoredRecord } from "./investigation-record";

/** A persisted reading belongs to one mail. A later request in the same case starts a separate decision. */
export async function smartReadingForTrigger(db: Pick<CaseTx, "select">, caseId: string, trigger: string): Promise<"no_need" | "legacy_questionnaire" | null> {
  if (trigger.startsWith("timer:")) {
    if (!/^timer:[a-f0-9-]{36}$/i.test(trigger)) return null;
    const [parent] = await db.select({ ciphertext: savCaseEffectExecutions.payloadCiphertext }).from(savCaseTimers)
      .innerJoin(savIntakeEffects, sql`${savIntakeEffects.id}::text = ${savCaseTimers.questionEffectId}`)
      .innerJoin(savCaseEffectExecutions, eq(savCaseEffectExecutions.id, savIntakeEffects.executionId))
      .where(and(eq(savCaseTimers.caseId, caseId), eq(savCaseTimers.id, trigger.slice(6)), eq(savCaseEffectExecutions.caseId, caseId)));
    if (!parent) return null;
    trigger = decryptSavPayload<CaseEffectPayload>(parent.ciphertext).proposal.triggerEventId;
  }
  if (!trigger.startsWith("inbound:")) return null;
  const [mail] = await db.select({ id: savCaseEvents.id, version: savCaseEvents.caseVersion }).from(savCaseEvents)
    .where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "inbound_confirmed"), eq(savCaseEvents.dedupeKey, trigger)));
  if (!mail) return null;
  const key = `in:${mail.id}`;
  const observations = await db.select({ ciphertext: savCaseEvents.payloadCiphertext }).from(savCaseEvents)
    .where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "observation_recorded"), gt(savCaseEvents.caseVersion, mail.version))).orderBy(desc(savCaseEvents.caseVersion));
  for (const event of observations) {
    const { detail } = decryptSavPayload<{ detail?: { applied?: boolean; record?: CaseInvestigationStoredRecord } }>(event.ciphertext);
    const record = detail?.record;
    if (!detail?.applied || record?.kind !== SAV_CASE_INVESTIGATION_RECORD_KIND || record.inputKey !== key) continue;
    const decision = record.decision;
    if (decision?.validation.outcome !== "accepted") continue;
    const proposal = decision.validation.decision;
    if (proposal.smartWait || proposal.smartClosure || proposal.smartAutonomy?.noNeed) return "no_need";
    return decision.flags?.firstContactQuestion ? "legacy_questionnaire" : null;
  }
  return null;
}
