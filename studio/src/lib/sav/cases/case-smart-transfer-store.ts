import { refusalNoteReasons } from "./case-refusal-note";
import { replyTextHash } from "./smart/smart-reply-form";
import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { savIntakeEffects } from "@/db/schema";
import { archiveFinalRefusal, type RecordedReply } from "./case-final-refusal-store";
import { requireDb } from "@/db";
import { judgeCurrentTicketOwner, readCaseTicketId, type CaseTicketOwnerPort } from "./case-ticket-owner";
import { lockCaseForWrite, listCaseEvents, readCase, recordSmartTeamTask, transitionCaseOwner, updateCaseRecord, type CaseTx } from "./case-store";
import { caseReplyKey, caseEffectHash, type CaseReplyProposal } from "./case-effects";
import type { CaseDecisionProposal } from "./decision-contract";
import { caseReplyTriggerOf } from "./investigation-intent";
import { readCaseInvestigationProgress } from "./investigation-record";
import { smartAutonomyEnabled, SMART_PARTIAL_TRANSFER, SMART_PARTIAL_TRANSFER_MENTION, SMART_UNSENT_TRANSFER } from "./smart/smart-autonomy";

export type SmartReplyObligation = Readonly<{
  inputKey: string;
  decisionVersion: number;
  completeness?: "complete";
  reviewedTextHash?: string;
  transfer?: NonNullable<NonNullable<CaseDecisionProposal["smartAutonomy"]>["transfer"]>;
}>;
export const smartReplyTransferHash = (obligation?: SmartReplyObligation) => obligation?.transfer ? caseEffectHash(obligation) : undefined;
/** SAV-187: a reply sealed by an earlier release with a sensitive part (finance or cancellation passed to the team beside a partial answer) is never sent: the whole case goes to the team. */
export const smartReplySensitiveTransfer = (obligation?: SmartReplyObligation) => Boolean(obligation?.transfer?.parts.some(part => part.reason === "sensitive"));

/** Read the accepted decision under the case lock when sealing the parent and its approved text. */
export async function sealSmartReplyObligation(tx: CaseTx, proposal: CaseReplyProposal, env: Record<string, string | undefined>, humanCorrection = false): Promise<SmartReplyObligation | undefined> {
  if ((!smartAutonomyEnabled(env) && !proposal.text.includes(SMART_PARTIAL_TRANSFER_MENTION)) ||
      !["answer", "question", "handoff"].includes(proposal.purpose)) return;
  const events = await listCaseEvents(proposal.caseId, undefined, tx);
  const event = events.findLast(row => {
    if (row.kind !== "observation_recorded" || row.detail?.applied !== true) return false;
    const inputKey = (row.detail.record as { inputKey?: unknown } | undefined)?.inputKey;
    return typeof inputKey === "string" && caseReplyTriggerOf(events, inputKey) === proposal.triggerEventId;
  });
  if (!event) return;
  const inputKey = (event.detail!.record as { inputKey: string }).inputKey;
  const read = readCaseInvestigationProgress(events, inputKey);
  if (read.state !== "found" || read.caseVersion !== event.caseVersion) return;
  const record = read.record.decision;
  if (!record || record.caseVersion > proposal.caseVersion || record.actionsPaused || record.validation.outcome !== "accepted") return;
  const accepted = record.validation.decision;
  if (!accepted.smartAutonomy) {
    const review = accepted.reply?.finalReview;
    if (!humanCorrection && review?.completeness === "complete") return { inputKey, decisionVersion: read.caseVersion,
      completeness: review.completeness, reviewedTextHash: replyTextHash(review.text) };
    return;
  }
  const { transfer } = accepted.smartAutonomy;
  return { inputKey, decisionVersion: read.caseVersion, ...(!humanCorrection && accepted.smartAutonomy.reviewedTextHash ? { completeness: accepted.smartAutonomy.completeness, reviewedTextHash: accepted.smartAutonomy.reviewedTextHash } : {}), ...(transfer ? { transfer } : {}) };
}

export async function handoffRefusedSubmission(proposal: RecordedReply, inputKey: string, reason: string, ownerPort: CaseTicketOwnerPort | undefined) {
  const owner = await judgeCurrentTicketOwner(ownerPort, await readCaseTicketId(proposal.caseId));
  await requireDb().transaction(tx => handoffRefusedReply(tx, proposal, { inputKey, decisionVersion: proposal.caseVersion },
    reason, proposal.text, !owner.ok && owner.code === "owner_human"));
}

/** A recorded reply cannot be rewritten. Archive and transfer together before any send marker. */
export async function handoffRefusedReply(tx: CaseTx, proposal: RecordedReply, seal: SmartReplyObligation, code: string,
  body: string, preserveOwner = false) {
  await lockCaseForWrite(tx, proposal.caseId);
  const [engaged] = await tx.select({ id: savIntakeEffects.id }).from(savIntakeEffects).where(and(
    eq(savIntakeEffects.businessKey, caseReplyKey(proposal.caseId, proposal.triggerEventId)), ne(savIntakeEffects.state, "planned"))).limit(1);
  if (engaged) return;
  await archiveFinalRefusal(tx, proposal, code, "equipe", body);
  await finalizeSmartTransfer(tx, proposal, seal, false, preserveOwner, code);
}

/** Settle the obligation stored with the reply. A confirmed send survives later inputs and switch changes. */
export async function finalizeSmartTransfer(tx: CaseTx, proposal: RecordedReply, seal: SmartReplyObligation | undefined, sent: boolean, preserveOwner = false, refusal?: string) {
  if (!seal || sent && !seal.transfer) return null;
  const snapshot = await readCase(proposal.caseId, tx);
  if (!snapshot) return null;
  const { inputKey, decisionVersion, transfer } = seal;
  const events = await listCaseEvents(proposal.caseId, undefined, tx);
  const sourceRef = events.find(row => caseReplyTriggerOf([row], `in:${row.id}`) === proposal.triggerEventId)?.sourceRef
    ?? { type: "hubspot_object" as const, id: snapshot.ticketId };
  const note = sent && transfer ? [transfer.note, ...transfer.parts.map(part => part.need)].join("\n").slice(0, 2400)
    : refusal ? `La réponse de l'Agent SAV n'a pas été envoyée (${refusalNoteReasons([refusal])[0] ?? "la réponse préparée doit être vérifiée"}). Reprendre la demande du client.` : "La réponse de l'Agent SAV n'a pas été envoyée. Reprendre le message et prévenir le client par e-mail.";
  const humanIntervened = events.some(event => event.caseVersion > decisionVersion &&
    (event.kind === "human_command" || event.direction === "human_outbound" ||
      event.kind === "owner_changed" && (event.detail?.transition === "human_takeover" || event.detail?.transition === "hand_back" || (event.detail?.actor as { type?: string } | undefined)?.type === "human")));
  if (refusal && (humanIntervened || snapshot.body.handoff?.humanSince)) return snapshot;
  const current = refusal && preserveOwner ? snapshot : await recordSmartTeamTask(tx, proposal.caseId,
    sent ? { kind: "transferred_request", inputKey, need: note } : { kind: "customer_notice", inputKey: proposal.triggerEventId, need: note }, sourceRef);
  const commandKey = `smart-transfer-v${decisionVersion}`;
  if (events.some(event => event.dedupeKey === `cmd:${commandKey}`)) return current;
  // The recorded decision may already have handed off, pending its customer acknowledgement.
  // Its existing stage then carries the refusal note and may proceed without that mail.
  if (refusal && proposal.purpose === "handoff" && current.phase === "handoff_pending" && current.body.handoff &&
      !current.body.handoff.smartTransfer && current.admissionInputVersion <= proposal.caseVersion) {
    return updateCaseRecord({ caseId: current.caseId, expectedVersion: current.version, actor: { type: "system" },
      body: { ...current.body, handoff: { ...current.body.handoff, smartTransfer: { inputKey: proposal.triggerEventId, decisionVersion, note, sent: false } } } }, tx);
  }
  if (preserveOwner && !refusal || current.owner !== "agent" || humanIntervened || !sent && current.admissionInputVersion > proposal.caseVersion) {
    return current;
  }
  const moved = await transitionCaseOwner({ caseId: proposal.caseId, expectedVersion: current.version,
    transition: "handoff", actor: { type: "agent" }, commandKey, reason: sent ? SMART_PARTIAL_TRANSFER : SMART_UNSENT_TRANSFER,
    smartTransfer: { inputKey, decisionVersion, note, sent },
    ...(sent && transfer ? { handedRequestIds: transfer.parts.flatMap(part => part.requestIds) } : {}),
  }, tx);
  return moved.case;
}
