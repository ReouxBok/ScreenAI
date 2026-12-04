import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { savCaseEffectExecutions, savCaseTimers, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../../crypto";
import type { CaseTx } from "../case-store";
import type { CaseEffectPayload } from "../case-reply-store";
import { reviewedReplyBody } from "../case-reply-outbound";
import { incompleteSmartReply } from "./smart-reply-form";

export function finalTextProblem(payload: Pick<CaseEffectPayload, "proposal" | "smartReply">) {
  const body = reviewedReplyBody(payload.proposal.text);
  if (!payload.smartReply?.reviewedTextHash && incompleteSmartReply(body)) return "CANCELLED_TEXTE_INCOMPLET";
  if (payload.smartReply?.reviewedTextHash && createHash("sha256").update(body).digest("hex") !== payload.smartReply.reviewedTextHash)
    return "CANCELLED_TEXTE_MODIFIE";
  return null;
}

export async function smartReplyOrOriginProblem(db: Pick<CaseTx, "select">, payload: CaseEffectPayload) {
  const current = finalTextProblem(payload);
  if (current) return current;
  const origin = await confirmedReminderOrigin(db, payload.proposal);
  return origin ? finalTextProblem(origin) : null;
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
