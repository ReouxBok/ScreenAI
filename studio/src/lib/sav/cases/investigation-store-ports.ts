import { smartCloseEnabled } from "./case-terminal-reply";
import { isSmartSupportStamp } from "./smart-support-scope";
import { smartAdmission } from "./smart/smart-send-fence";
import { smartAutonomyEnabled } from "./smart/smart-autonomy";
import { caseReplyTriggerOf } from "./investigation-intent";
import { readSmartTeamTask } from "./case-smart-team-tasks";
import { hasMultiQuestionWait, reconcileCaseQuestionAnswers } from "./case-question-followup";
import { requireDb } from "@/db";
import { caseHandoffStageEnabled } from "./customer-return";
import type { CaseAdmissionInput } from "./admission-policy";
import {
  CaseVersionStaleError, claimCaseForDecision, listCaseEvents, listCaseIdsForPolicyRevalidation, readCase, recordCaseObservation, reevaluateCaseAdmission,
  recordSmartTeamTask, releaseCaseClaim, revalidateCaseAdmissionForPolicy, transitionCaseOwner,
} from "./case-store";
import { SAV_CASE_SENSITIVE_FAMILIES, type CaseEvent, type CaseSnapshot, type SourceRef } from "./case-types";
import { caseInvestigationObservationRecord, caseTechnicalHandoffWait, investigationHandoffCommand, readCaseInvestigationProgress } from "./investigation-record";
import { isCaseQualificationUnavailable, serializeCaseQualificationUnavailable, type CaseQualificationUnavailable } from "./qualification-diagnostic";
import type { CaseAdmissionSweepPorts } from "./investigation-policy-sweep";
import type { CaseInvestigationClaimRefusal, CaseInvestigationPorts, CaseInvestigationProgress, CaseInvestigationRecord } from "./investigation-runner";

/*
 * SAV-7 ports on the pole A case store (contract v6): case read, admission re-evaluation, claim, and the single
 * observation that ends a claim. No table, no ledger and no copy of the case of its own. Everything outside the
 * store (pause, knowledge, customer texts, revisions, the model dispatcher, the clock) is passed in as is.
 * One ports object per run: it keeps the claim's pending progress and decision until `release` writes them.
 */

export type CaseInvestigationStoreDeps = Pick<CaseInvestigationPorts, "scope" | "pauseState" | "knowledge" | "customerTexts" | "revisions" | "callModel" | "now" | "callSignal" | "readTicketOwner"> & {
  /** Claim holder code, e.g. `sav-v2-investigation`. */
  holder: string;
  ttlSeconds?: number;
  admissionPolicyRevision(): Promise<string | null>;
  /**
   * Q10: the qualification of the latest input by the approved rules (`qualified_rule` provenance), with the policy
   * and the source it is decided on; null when no approved rule qualifies it, which hands the case to the team. A rule
   * that cannot run (CRM unreadable...) must throw, never answer null. It reads the case only: it is never given a
   * model output, so no model can admit a case.
   */
  qualify(snapshot: CaseSnapshot, events: readonly CaseEvent[]): Promise<{ admission: CaseAdmissionInput; sourceRef: SourceRef } | null>;
  /**
   * Optional, after the claim's one observation that carried a DECISION is persisted: the only trigger of the human handoff notice (`case-handoff-notice-store.ts`
   * `enqueueHandoffNotice`, which re-reads the stored case and decides for itself whether this decision is a final handoff). It runs after the write, outside it, and a failure
   * is swallowed: the decision is already durable, and the notice sweep (`enqueueHandoffNotices`) admits whatever this hook missed. Absent: nothing changes.
   */
  afterDecisionRecorded?(caseId: string): Promise<void>;
};

/** Pole A refusals, as the runner reads them. Everything about admission keeps the case with the team. */
const CLAIM_REFUSALS: Record<string, CaseInvestigationClaimRefusal> = {
  claimed_elsewhere: "busy", inbound_settling: "settling", agent_paused: "paused",
  owner_not_agent: "admission", no_admission: "admission", not_admitted: "admission", input_newer: "admission", policy_missing: "admission", policy_changed: "admission",
};

async function readJournal(caseId: string) {
  const events: CaseEvent[] = [];
  for (let page = await listCaseEvents(caseId, { limit: 500 }); page.length; page = await listCaseEvents(caseId, { afterVersion: page.at(-1)!.caseVersion, limit: 500 })) {
    events.push(...page);
    if (page.length < 500) break;
  }
  return events;
}

/** A6's closed fields of a refusal A6 itself made, or null: an unclassified error, or a branded one A6's serializer refuses. */
function typedQualificationRefusal(error: unknown): CaseQualificationUnavailable | null {
  if (!isCaseQualificationUnavailable(error)) return null;
  try { return serializeCaseQualificationUnavailable(error); } catch { return null; }
}

/** SAV-224: the hand-over's ticket stage, queued right after the hand-over committed. Switch off: nothing loaded, nothing read. Never throws: the sweep stays the safety net. */
async function handoffStageNow(caseId: string) {
  if (!caseHandoffStageEnabled(process.env)) return;
  try { await (await import("./case-handoff-stage")).enqueueHandoffStageNow(caseId); }
  catch (error: unknown) { console.warn("sav_v2_handoff_stage_now", { status: "failed", error: error instanceof Error ? error.name : "unknown" }); }
}

export function caseInvestigationStorePorts(deps: CaseInvestigationStoreDeps): CaseInvestigationPorts {
  let policyRevision: string | null = null;
  let pending: { inputKey: string; progress: CaseInvestigationProgress } | null = null, decision: CaseInvestigationRecord | null = null;
  return {
    scope: deps.scope, pauseState: deps.pauseState, knowledge: deps.knowledge, customerTexts: deps.customerTexts, revisions: deps.revisions, callModel: deps.callModel, now: deps.now,
    ...(deps.callSignal === undefined ? {} : { callSignal: deps.callSignal }),
    ...(deps.readTicketOwner === undefined ? {} : { readTicketOwner: deps.readTicketOwner }),
    readCase: async caseId => {
      const snapshot = await readCase(caseId);
      return snapshot ? { snapshot, events: await readJournal(caseId) } : null;
    },
    admissionPolicyRevision: async () => (policyRevision = await deps.admissionPolicyRevision()),
    reevaluateAdmission: async snapshot => {
      const events = await readJournal(snapshot.caseId);
      // OBS1: a rule that cannot run is a technical gap, never « unqualified »: no handoff, no admission write, nothing kept.
      // B7: pole A6's typed refusal is passed on through A6's own guard and serializer; the error itself never is.
      let qualified: Awaited<ReturnType<CaseInvestigationStoreDeps["qualify"]>>;
      try { qualified = await deps.qualify(snapshot, events); } catch (error) { return { unavailable: typedQualificationRefusal(error) }; }
      try {
        if (qualified) {
          const decided = await reevaluateCaseAdmission({ caseId: snapshot.caseId, expectedVersion: snapshot.version, ...qualified });
          // SAV-224: a withdrawn admission gives the ticket back now, not at the sweep's next lap.
          if (snapshot.owner === "agent" && decided.owner !== "agent") await handoffStageNow(snapshot.caseId);
          return "reevaluated";
        }
        // Q10: what no approved rule qualifies is out of scope and goes to the team, once per version (the command key
        // dedupes a replay). A pole A exit reason, counted as a business transfer in the Q11 measure.
        await transitionCaseOwner({ caseId: snapshot.caseId, expectedVersion: snapshot.version, transition: "handoff", actor: { type: "agent" },
          commandKey: `q10-unqualified-${snapshot.caseId}-v${snapshot.version}`, reason: "out_of_scope" });
        await handoffStageNow(snapshot.caseId);
        return "handed_off";
      } catch (error) {
        if (error instanceof CaseVersionStaleError) return "version_moved";
        throw error;
      }
    },
    handOffLegacyDraft: async (snapshot, events, inputKey) => {
      const previous = readCaseInvestigationProgress(events, inputKey);
      if (previous.state !== "found") return false;
      const decision = previous.record.decision;
      if (!isSmartSupportStamp(decision?.accessScope) || decision?.validation.outcome !== "accepted") return false;
      const draft = decision.validation.decision;
      const note = decision.flags.firstContactQuestion ? "Questionnaire préparé par l’ancienne version : à reprendre."
        : draft.reply && !draft.smartAutonomy?.reviewedTextHash
          ? "Réponse de l’ancienne version à reprendre (jugement absent : completeness)." : undefined;
      const trigger = note && caseReplyTriggerOf(events, inputKey);
      if (!trigger) return false;
      const { handoffLegacyDraft } = await import("./legacy-reply-handoff");
      return handoffLegacyDraft(snapshot.caseId, trigger, decision.caseVersion, true, note);
    },
    handOffSensitive: async snapshot => {
      try {
        await requireDb().transaction(async tx => {
          const moved = await transitionCaseOwner({ caseId: snapshot.caseId, expectedVersion: snapshot.version, transition: "handoff", actor: { type: "agent" },
            commandKey: `sensitive-handoff-v${snapshot.version}`, reason: "sensitive_family" }, tx);
          // As a sensitive mail at entry (`case-store.ts`): one task per open sensitive request, then the team prevents the customer (no automatic mail, Q2 of SAV-187).
          if (!moved.replayed && smartAutonomyEnabled(process.env) && smartAdmission(snapshot.admission)) {
            const sourceRef: SourceRef = { type: "hubspot_object", id: snapshot.ticketId };
            for (const request of snapshot.body.openRequests) {
              const family = SAV_CASE_SENSITIVE_FAMILIES.find(value => value === request.family);
              if (family && request.status !== "resolved")
                await recordSmartTeamTask(tx, snapshot.caseId, { kind: "sensitive_request", requestId: request.id, family, need: request.subject?.status === "available" ? request.subject.text : request.summary }, sourceRef);
            }
            // One « prevent the customer » task per case: an earlier one (an entry that already left the mail to the team) is not doubled.
            if (!(await listCaseEvents(snapshot.caseId, undefined, tx)).some(event => readSmartTeamTask(event)?.kind === "customer_notice"))
              await recordSmartTeamTask(tx, snapshot.caseId, { kind: "customer_notice", inputKey: `sensitive-handoff-v${snapshot.version}`,
                need: "Prévenir le client par e-mail que l'équipe reprend sa demande." }, sourceRef);
          }
        });
        await handoffStageNow(snapshot.caseId);
        return "handed_off";
      } catch (error) {
        if (error instanceof CaseVersionStaleError) return "version_moved";
        throw error;
      }
    },
    claim: async (caseId, caseVersion) => {
      try {
        const claimed = await claimCaseForDecision({ caseId, expectedVersion: caseVersion, holder: deps.holder, currentPolicyRevision: policyRevision, ttlSeconds: deps.ttlSeconds ?? 300, now: deps.now() });
        if (claimed.claimed) return { token: claimed.claim.token, actionsPaused: claimed.actionsPaused };
        return { refused: CLAIM_REFUSALS[claimed.reason] ?? "admission", ...(claimed.retryAt === undefined ? {} : { retryAt: claimed.retryAt }) };
      } catch (error) {
        if (error instanceof CaseVersionStaleError) return { refused: "busy" };
        throw error;
      }
    },
    progress: {
      load: async (caseId, inputKey) => {
        const read = readCaseInvestigationProgress(await readJournal(caseId), inputKey);
        // Never a fresh start over an unreadable record: the run fails and stays visible.
        if (read.state === "unreadable") throw Error("SAV_CASE_INVESTIGATION_PROGRESS_UNREADABLE");
        return read.state === "found" ? read.record.progress : null;
      },
      save: async (_caseId, inputKey, progress) => { pending = { inputKey, progress: structuredClone(progress) }; },
    },
    record: async record => { decision = structuredClone(record); },
    // The claim ends with exactly one observation carrying progress and decision; with nothing to keep, a plain release.
    release: async (caseId, token) => {
      const kept = pending;
      pending = null;
      if (!kept) { await releaseCaseClaim({ caseId, claimToken: token }); return; }
      const record = caseInvestigationObservationRecord(kept.inputKey, kept.progress, decision);
      const decided = decision !== null;
      const action = decision?.validation.outcome === "accepted" ? decision.validation.decision.nextAction : null;
      // An accepted handoff, or (Ugo 14/11) a decision the validator refused twice: the same durable transfer to the team, then the same notice.
      // Ugo (25/11): a technical dead end (no decision, no automatic retry) goes to the team the same way, the wait code as reason, never left with the agent.
      const accepted = decision?.validation.outcome === "accepted" ? decision.validation.decision : null;
      const transferThanks = Boolean(accepted?.smartAutonomy?.transferThanks || accepted?.smartClosure && decision?.closure?.plan === "no_close_transfer_thanks" && decision.closure.reason === "checked");
      const handoffReason = transferThanks ? "thanks_for_transfer" : action?.kind === "handoff" ? action.reason : decision?.validation.outcome === "needs_review" ? decision.refusalHandoff?.reason ?? null
        : decision ? null : caseTechnicalHandoffWait(kept.progress);
      decision = null;
      try {
        const snapshot = accepted ? await readCase(caseId) : null;
        let body = snapshot && accepted ? reconcileCaseQuestionAnswers(snapshot.body, accepted, await readJournal(caseId)) : null;
        const batchWait = body && hasMultiQuestionWait(body);
        const hadBatchWait = snapshot && hasMultiQuestionWait(snapshot.body);
        const heldSmartWait = smartCloseEnabled(process.env) && snapshot?.phase === "queued" && smartAdmission(snapshot.admission)
          && snapshot.body.waiting?.kind === "customer" && Boolean(snapshot.body.waiting.timerId);
        const smartWait = heldSmartWait && !accepted?.smartAutonomy?.noNeed && accepted?.smartWait === true && accepted.nextAction.kind === "observe_only";
        const noNeed = Boolean(accepted?.smartClosure || accepted?.smartAutonomy?.noNeed);
        if ((noNeed || heldSmartWait && !smartWait && !hadBatchWait) && body) body = { ...body, waiting: null };
        const phase = smartWait ? "awaiting_customer" as const : noNeed ? "queued" as const : hadBatchWait && accepted?.nextAction.kind === "observe_only" ? batchWait ? "awaiting_customer" as const : "queued" as const
          : hadBatchWait && (accepted?.nextAction.kind === "ask" || accepted?.nextAction.kind === "answer") ? "queued" as const : undefined;
        const observation = { caseId, claimToken: token, currentPolicyRevision: policyRevision, observation: { record, ...(body ? { body } : {}), ...(phase ? { phase } : {}) } };
        if (handoffReason) {
          // The team owns the case even when Slack is off or unavailable. A stale or replayed
          // observation must never take the case away from its current owner.
          await requireDb().transaction(async tx => {
            const saved = await recordCaseObservation({ ...observation, requireLiveClaimAt: deps.now }, tx);
            if (saved.applied && !saved.replayed) {
              await transitionCaseOwner({ caseId, expectedVersion: saved.case.version, transition: "handoff",
                actor: { type: "agent" }, commandKey: investigationHandoffCommand(saved.case.version), reason: handoffReason }, tx);
              if (!transferThanks && smartAutonomyEnabled(process.env) && smartAdmission(saved.case.admission) && handoffReason !== "decision_refused" && !(accepted?.smartAutonomy?.silentHandoff && handoffReason === "repeated_failure")) {
                const events = await listCaseEvents(caseId, undefined, tx);
                const trigger = caseReplyTriggerOf(events, kept.inputKey);
                const source = events.find(row => row.id === kept.inputKey.slice(kept.inputKey.indexOf(":") + 1));
                const waitForModelReply = Boolean(accepted?.reply && trigger?.startsWith("inbound:") && saved.case.sensitivity === "none");
                await recordSmartTeamTask(tx, caseId, {
                  kind: "customer_notice", inputKey: trigger ?? kept.inputKey,
                  need: "Reprendre la demande. Vérifier si le client a été prévenu par e-mail et lui annoncer la reprise par l'équipe si nécessaire.",
                  ...(waitForModelReply ? { waitForModelReply: true as const } : {}),
                }, source?.sourceRef ?? { type: "hubspot_object", id: saved.case.ticketId });
              }
            }
          });
        } else {
          await recordCaseObservation(observation);
        }
      } catch (error) {
        // Pole A clears the claim when the case leaves the agent (a person takes it, a hold, a withdrawal, a full memory):
        // nothing may be written then, and the runner has already seen the version move. The calls stay in the ledger.
        // Any other lost claim (an expired TTL) stays a visible failure.
        if (error instanceof Error && error.message === "SAV_CASE_CLAIM_LOST" && (await readCase(caseId))?.owner !== "agent") return;
        throw error;
      }
      // SAV-224: the investigation's own hand-over queues its stage now too (refused while a hand-over reply is still due: its receipt queues it).
      if (handoffReason) await handoffStageNow(caseId);
      if ((decided || handoffReason) && deps.afterDecisionRecorded) {
        try { await deps.afterDecisionRecorded(caseId); } catch { /* the decision is durable; the notice sweep admits it later */ }
      }
    },
  };
}

/**
 * Ports of the policy-change sweep on the pole A store (contract v8): its list of agent cases admitted under another
 * revision, its case read, and its revalidation, which re-decides with the recorded qualification under lock. The
 * pause, the policy pointer, the approved policy and the switch are passed in.
 */
export function caseAdmissionSweepStorePorts(deps: Omit<CaseAdmissionSweepPorts, "listCases" | "readCase" | "revalidate">): CaseAdmissionSweepPorts {
  return {
    ...deps,
    listCases: listCaseIdsForPolicyRevalidation,
    readCase,
    revalidate: async (snapshot, policy) => {
      try {
        return (await revalidateCaseAdmissionForPolicy({ caseId: snapshot.caseId, expectedVersion: snapshot.version, policy })).revalidated ? "revalidated" : "refused";
      } catch (error) {
        if (error instanceof CaseVersionStaleError) return "version_moved";
        throw error;
      }
    },
  };
}
