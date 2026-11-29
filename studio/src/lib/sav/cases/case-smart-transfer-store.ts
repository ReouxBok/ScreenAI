import "server-only";
import { listCaseEvents, readCase, transitionCaseOwner, type CaseTx } from "./case-store";
import type { CaseReplyProposal } from "./case-effects";
import { caseReplyTriggerOf } from "./investigation-intent";
import { readCaseInvestigationProgress } from "./investigation-record";
import { smartAutonomyEnabled, SMART_PARTIAL_TRANSFER, SMART_UNSENT_TRANSFER } from "./smart/smart-autonomy";
import { smartAdmission } from "./smart/smart-send-fence";


/** The reply's executor owns the lock. A confirmed receipt or a proven cancellation advances this exact input once. */
export async function finalizeSmartTransfer(tx: CaseTx, proposal: CaseReplyProposal, sent: boolean, env: Record<string, string | undefined>) {
  if (!smartAutonomyEnabled(env) || !["answer", "question"].includes(proposal.purpose)) return null;
  const snapshot = await readCase(proposal.caseId, tx);
  if (snapshot?.owner !== "agent" || !smartAdmission(snapshot.admission) || snapshot.admissionInputVersion > proposal.caseVersion) return null;
  const events = [];
  for (let afterVersion = 0; events.length < 5000;) {
    const page = await listCaseEvents(proposal.caseId, { afterVersion, limit: 500 }, tx);
    events.push(...page);
    if (page.length < 500) break;
    afterVersion = page.at(-1)!.caseVersion;
  }
  if (events.length >= 5000) return null;
  const latest = events.findLast(event => event.kind === "observation_recorded");
  const inputKey = (latest?.detail?.record as { inputKey?: unknown } | undefined)?.inputKey;
  if (typeof inputKey !== "string" || latest?.detail?.applied !== true || caseReplyTriggerOf(events, inputKey) !== proposal.triggerEventId) return null;
  const read = readCaseInvestigationProgress(events, inputKey);
  if (read.state !== "found" || read.caseVersion !== latest.caseVersion) return null;
  const record = read.record.decision;
  if (record?.caseVersion !== proposal.caseVersion || events.some(event => event.caseVersion > read.caseVersion &&
      ["human_command", "owner_changed", "inbound_confirmed"].includes(event.kind))) return null;
  const accepted = record && !record.actionsPaused && record.validation.outcome === "accepted" ? record.validation.decision : null;
  if (!accepted?.smartAutonomy) return null;
  const transfer = accepted.smartAutonomy.transfer;
  if (sent && !transfer) return null;
  const note = sent && transfer
    ? [transfer.note, ...transfer.parts.map(part => part.need)].join("\n").slice(0, 2400)
    : "La réponse de l'Agent SAV n'a pas été envoyée. Reprendre le message et répondre au client.";
  const moved = await transitionCaseOwner({ caseId: proposal.caseId, expectedVersion: snapshot.version,
    transition: "handoff", actor: { type: "agent" }, commandKey: `smart-transfer-v${read.caseVersion}`, reason: sent ? SMART_PARTIAL_TRANSFER : SMART_UNSENT_TRANSFER,
    smartTransfer: { inputKey, decisionVersion: read.caseVersion, note, sent }, ...(sent && transfer ? { handedRequestIds: transfer.parts.flatMap(part => part.requestIds) } : {}),
  }, tx);
  return moved.case;
}
