import "server-only";
import { listCaseEvents, readCase, recordSmartTeamTask, transitionCaseOwner, type CaseTx } from "./case-store";
import { caseEffectHash, type CaseReplyProposal } from "./case-effects";
import type { CaseDecisionProposal } from "./decision-contract";
import { caseReplyTriggerOf } from "./investigation-intent";
import { readCaseInvestigationProgress } from "./investigation-record";
import { smartAutonomyEnabled, SMART_PARTIAL_TRANSFER, SMART_PARTIAL_TRANSFER_MENTION, SMART_UNSENT_TRANSFER } from "./smart/smart-autonomy";

export type SmartReplyObligation = Readonly<{
  inputKey: string;
  decisionVersion: number;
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
  if (!accepted.smartAutonomy) return;
  const { transfer } = accepted.smartAutonomy;
  return { inputKey, decisionVersion: read.caseVersion, ...(!humanCorrection && accepted.smartAutonomy.reviewedTextHash ? { reviewedTextHash: accepted.smartAutonomy.reviewedTextHash } : {}), ...(transfer ? { transfer } : {}) };
}

/** Settle the obligation stored with the reply. A confirmed send survives later inputs and switch changes. */
export async function finalizeSmartTransfer(tx: CaseTx, proposal: CaseReplyProposal, seal: SmartReplyObligation | undefined, sent: boolean, preserveOwner = false, refusal?: string) {
  if (!seal || sent && !seal.transfer) return null;
  const snapshot = await readCase(proposal.caseId, tx);
  if (!snapshot) return null;
  const { inputKey, decisionVersion, transfer } = seal;
  const events = await listCaseEvents(proposal.caseId, undefined, tx);
  const sourceRef = events.find(row => caseReplyTriggerOf([row], `in:${row.id}`) === proposal.triggerEventId)?.sourceRef
    ?? { type: "hubspot_object" as const, id: snapshot.ticketId };
  const note = sent && transfer ? [transfer.note, ...transfer.parts.map(part => part.need)].join("\n").slice(0, 2400)
    : refusal ? `Réponse arrêtée : ${refusal}. Reprendre la demande du client.` : "La réponse de l'Agent SAV n'a pas été envoyée. Reprendre le message et prévenir le client par e-mail.";
  const current = await recordSmartTeamTask(tx, proposal.caseId,
    sent ? { kind: "transferred_request", inputKey, need: note } : { kind: "customer_notice", inputKey: proposal.triggerEventId, need: note }, sourceRef);
  const commandKey = `smart-transfer-v${decisionVersion}`;
  if (events.some(event => event.dedupeKey === `cmd:${commandKey}`)) return current;
  const humanIntervened = events.some(event => event.caseVersion > decisionVersion &&
    (event.kind === "human_command" || event.direction === "human_outbound" ||
      event.kind === "owner_changed" && (event.detail?.transition === "human_takeover" || event.detail?.transition === "hand_back" || (event.detail?.actor as { type?: string } | undefined)?.type === "human")));
  if (preserveOwner || current.owner !== "agent" || humanIntervened || !sent && current.admissionInputVersion > proposal.caseVersion) {
    return current;
  }
  const moved = await transitionCaseOwner({ caseId: proposal.caseId, expectedVersion: current.version,
    transition: "handoff", actor: { type: "agent" }, commandKey, reason: sent ? SMART_PARTIAL_TRANSFER : SMART_UNSENT_TRANSFER,
    smartTransfer: { inputKey, decisionVersion, note, sent },
    ...(sent && transfer ? { handedRequestIds: transfer.parts.flatMap(part => part.requestIds) } : {}),
  }, tx);
  return moved.case;
}
