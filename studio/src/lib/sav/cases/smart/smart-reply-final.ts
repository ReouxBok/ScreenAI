import { replyJudgmentProblem } from "./smart-reply-form";
import { and, eq, sql } from "drizzle-orm";
import { savCaseEffectExecutions, savCaseTimers, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../../crypto";
import type { CaseTx } from "../case-store";
import type { CaseEffectPayload } from "../case-reply-store";

export function finalTextProblem(payload: Pick<CaseEffectPayload, "proposal" | "smartReply">) {
  const reason = replyJudgmentProblem(payload.proposal.text, payload.smartReply);
  if (reason === "jugement absent : completeness") return "CANCELLED_JUGEMENT_ABSENT_COMPLETENESS";
  if (reason === "texte_modifie") return "CANCELLED_TEXTE_MODIFIE";
  if (reason === "texte_incomplet") return "CANCELLED_TEXTE_INCOMPLET";
  return null;
}

export async function smartReplyOrOriginProblem(db: Pick<CaseTx, "select">, payload: CaseEffectPayload) {
  if (payload.proposal.purpose !== "reminder") return finalTextProblem(payload);
  // J+2 uses a deterministic template. Only the original customer reply was model-reviewed.
  const origin = await confirmedReminderOrigin(db, payload.proposal);
  if (origin?.proposal.purpose === "question" && origin.proposal.controlVersion === undefined) return null;
  return origin && finalTextProblem(origin);
}

export async function confirmedReminderOrigin(db: Pick<CaseTx, "select">, proposal: Pick<CaseEffectPayload["proposal"], "caseId" | "triggerEventId" | "purpose">) {
  const { caseId, triggerEventId, purpose } = proposal;
  if (purpose !== "reminder" || !/^timer:[a-f0-9-]{36}$/i.test(triggerEventId)) return null;
  const [origin] = await db.select({ ciphertext: savCaseEffectExecutions.payloadCiphertext }).from(savCaseTimers)
    .innerJoin(savIntakeEffects, sql`${savIntakeEffects.id}::text = ${savCaseTimers.questionEffectId}`)
    .innerJoin(savCaseEffectExecutions, eq(savCaseEffectExecutions.id, savIntakeEffects.executionId))
    .where(and(eq(savCaseTimers.caseId, caseId), eq(savCaseTimers.id, triggerEventId.slice(6)), eq(savCaseEffectExecutions.caseId, caseId),
      eq(savIntakeEffects.kind, "reply_send"), eq(savIntakeEffects.state, "confirmed")));
  return origin ? decryptSavPayload<CaseEffectPayload>(origin.ciphertext) : null;
}
