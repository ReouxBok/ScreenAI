import "server-only";
import { requireDb } from "@/db";
import { confirmedReminderOrigin, finalTextProblem } from "./smart/smart-reply-final";
import type { CaseReplyProposal } from "./case-effects";
import { listCaseEvents, type CaseTx } from "./case-store";
import { caseReplyTriggerOf } from "./investigation-intent";
import { readCaseInvestigationProgress } from "./investigation-record";
import { reviewedReplyBody } from "./case-reply-outbound";
import { insertSmartRefusal, withinArchiveDeadline, type SmartRefusal } from "./smart/smart-refusal-store";

export function storeFinalReplyRefusal(proposal: CaseReplyProposal, code: string, next: SmartRefusal["next"]) {
  return withinArchiveDeadline(proposal.caseId, () => requireDb().transaction(tx => archiveFinalRefusal(tx, proposal, code, next)));
}

export type RecordedReply = Pick<CaseReplyProposal, "caseId" | "triggerEventId" | "caseVersion" | "purpose" | "text" | "procedures">;

export async function archiveFinalRefusal(tx: CaseTx, proposal: RecordedReply, code: string, next: SmartRefusal["next"], body = reviewedReplyBody(proposal.text)) {
  if (proposal.purpose === "reminder") {
    const origin = await confirmedReminderOrigin(tx, proposal);
    if (origin && origin.proposal.purpose !== "reminder" && finalTextProblem(origin)) {
      await archiveFinalRefusal(tx, origin.proposal, code, next);
      await insertSmartRefusal(tx, { caseId: proposal.caseId, inputKey: proposal.triggerEventId, call: null, caseVersion: proposal.caseVersion, pass: 1,
        control: "derniere_porte", body, problems: [{ code: `origine_${code}`, sentence: reviewedReplyBody(origin.proposal.text) }], next, sources: [] }, new Date());
      return;
    }
  }
  let sources = (proposal.procedures ?? []).map(({ procedure }) => ({ cardId: procedure.knowledgeId, version: procedure.contentVersionId }));
  try {
    const events = await listCaseEvents(proposal.caseId, undefined, tx);
    const input = events.find(event => caseReplyTriggerOf([event], `in:${event.id}`) === proposal.triggerEventId);
    if (input) {
      const reading = readCaseInvestigationProgress(events.filter(event => event.caseVersion <= proposal.caseVersion + 1), `in:${input.id}`);
      if (reading.state === "found" && reading.record.decision) sources = reading.record.decision.knowledge.map(card => ({ cardId: card.knowledgeId, version: card.contentVersionId }));
    }
  } catch { console.warn("sav_smart_refusal_sources_unavailable", { caseId: proposal.caseId }); }
  await insertSmartRefusal(tx, { caseId: proposal.caseId, inputKey: proposal.triggerEventId, call: null, caseVersion: proposal.caseVersion, pass: 1,
    control: "derniere_porte", body, problems: [{ code, sentence: body }], next, sources }, new Date());
}
