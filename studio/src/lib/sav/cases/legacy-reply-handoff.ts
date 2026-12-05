import { and, eq, ne } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCaseReplyValidations, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { readSavAgentPause, savAgentPauseCode } from "../intake/agent-pause";
import { executionJournal } from "../intake/execution-store";
import { caseReplyKey, type CaseReplyProposal } from "./case-effects";
import type { CaseEffectPayload } from "./case-reply-store";
import { lockCaseForWrite, recordSmartTeamTask, transitionCaseOwner, type CaseTx } from "./case-store";
import type { CaseSnapshot } from "./case-types";
import { SMART_UNSENT_TRANSFER } from "./smart/smart-autonomy";
import { smartAdmission } from "./smart/smart-send-fence";

const reason = "SAV_CASE_EFFECT_CANCELLED_LEGACY_REPLY";

// The CRM owner is checked before the transaction. The local takeover is read under the case lock.
function setupStillOwns(snapshot: CaseSnapshot, crmIsSetup: boolean) {
  return crmIsSetup && snapshot.owner === "agent" && !snapshot.body.handoff?.humanSince;
}

async function settleUnsent(tx: CaseTx, snapshot: CaseSnapshot, trigger: string, version: number, note: string, transfer: boolean) {
  const key = caseReplyKey(snapshot.caseId, trigger);
  const [engaged] = await tx.select({ id: savIntakeEffects.id }).from(savIntakeEffects)
    .where(and(eq(savIntakeEffects.businessKey, key), ne(savIntakeEffects.state, "planned"))).limit(1);
  if (engaged) return false;
  for (const agent of ["v2", "intake"] as const) {
    if (savAgentPauseCode(await readSavAgentPause(tx, agent))) return false;
  }
  if (!transfer) return true;
  const current = await recordSmartTeamTask(tx, snapshot.caseId,
    { kind: "customer_notice", inputKey: trigger, need: note }, { type: "hubspot_object", id: snapshot.ticketId });
  await transitionCaseOwner({ caseId: snapshot.caseId, expectedVersion: current.version,
    transition: "handoff", actor: { type: "agent" }, commandKey: `legacy-reply-v${version}`, reason: SMART_UNSENT_TRANSFER,
    smartTransfer: { inputKey: trigger, decisionVersion: version, sent: false, note, legacy: true } }, tx);
  return true;
}

function unsentNote(proposal: CaseReplyProposal) {
  return proposal.purpose === "reminder" ? "Relance J+2 préparée par l’ancienne version, jamais envoyée : à reprendre."
    : "Réponse préparée par l’ancienne version, jamais envoyée : à reprendre.";
}

/** The execution lock serializes this disposition with dispatch and recovery. No lease or receipt is reset. */
export async function handoffLegacyExecution(id: string, crmIsSetup: boolean) {
  return requireDb().transaction(async tx => {
    const [row] = await tx.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, id)).for("update");
    if (!row || !["waiting", "pending", "running"].includes(row.state) || row.leaseUntil && row.leaseUntil > new Date()) return false;
    const { proposal } = decryptSavPayload<CaseEffectPayload>(row.payloadCiphertext);
    if (!proposal || proposal.controlVersion === 1) return false;
    const snapshot = await lockCaseForWrite(tx, row.caseId);
    if (!smartAdmission(snapshot.admission) || snapshot.admissionInputVersion > proposal.caseVersion) return false;
    const transfer = setupStillOwns(snapshot, crmIsSetup);
    if (!await settleUnsent(tx, snapshot, proposal.triggerEventId, proposal.caseVersion, unsentNote(proposal), transfer)) return false;
    const disposition = transfer ? reason : "SAV_CASE_EFFECT_CANCELLED_OWNER_HUMAN";
    await tx.update(savCaseEffectExecutions).set({ state: "refused", reason: disposition, updatedAt: new Date() }).where(eq(savCaseEffectExecutions.id, id));
    await executionJournal(tx, id, "case_effect_cancelled", { state: "refused", reason: disposition });
    return disposition;
  });
}

/** A wake may find a questionnaire or an approval that never reached the execution queue. */
export async function handoffLegacyDraft(caseId: string, trigger: string, version: number, crmIsSetup: boolean, draftNote?: string) {
  return requireDb().transaction(async tx => {
    const snapshot = await lockCaseForWrite(tx, caseId);
    if (!setupStillOwns(snapshot, crmIsSetup) || !smartAdmission(snapshot.admission) || snapshot.admissionInputVersion > version) return false;
    const [approval] = await tx.select().from(savCaseReplyValidations)
      .where(and(eq(savCaseReplyValidations.replyKey, caseReplyKey(caseId, trigger)), eq(savCaseReplyValidations.state, "approved")));
    if (approval?.executionId) return false; // Its executor owns the send marker and settles the handoff.
    const proposal = approval && decryptSavPayload<CaseReplyProposal>(approval.proposalCiphertext);
    if (proposal?.controlVersion === 1 || !proposal && !draftNote) return false;
    return settleUnsent(tx, snapshot, trigger, version, proposal ? unsentNote(proposal) : draftNote!, true);
  });
}
