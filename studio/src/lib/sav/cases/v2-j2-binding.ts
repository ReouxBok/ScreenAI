import { handoffLegacyDraft } from "./legacy-reply-handoff";
import { storeFinalReplyRefusal } from "./smart/smart-refusal-store";
import { incompleteSmartReply } from "./smart/smart-reply-form";
import { reviewedReplyBody } from "./case-reply-outbound";
import { finalizeSmartTransfer } from "./case-smart-transfer-store";
import { lockCaseForWrite } from "./case-store";
import { savSharedSpendAvailable } from "../shared-spend";
import "server-only";
import { smartCloseEnabled } from "./case-terminal-reply";
import { and, eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCaseReplyValidations, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { readSavAgentPause } from "../intake/agent-pause";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "../intake/execution-policy";
import type { AdmissionPolicyRecord } from "./admission-runtime";
import { caseReplyKey, caseReplyPayloadHash, j2TriggerEventId, readCaseEffectsMode, type CaseReplyProposal } from "./case-effects";
import { submitCaseReplyProposal, decideCaseReply, type CaseReplyStoreDeps } from "./case-reply-store";
import { queueValidatedCaseReply } from "./case-runtime-effects";
import { readJ2ReminderText, j2AutoGate, readJ2Origin } from "./j2-auto-reminder";
import { accessAutoReplyAuthorizer } from "./customer-return-store";
import { ACCESS_AUTO_APPROVAL_BASIS, readAccessAutoApprovalConfig } from "./customer-return";
import { caseSmartSupportOpen, smartSwitchProblem } from "./smart-support-scope";
import { smartAdmission } from "./smart/smart-send-fence";
import { judgeCurrentTicketOwner, readCaseTicketId } from "./case-ticket-owner";
import { caseAdmissionStatus } from "./admission-policy";
import { readCase } from "./case-store";
import { nextSweepPage } from "./case-sweep-cursor";
import { createCaseTicketOwnerPort } from "./case-v2-wake-ports";
import { caseProvenanceReaders } from "./investigation-pilot-readers";
import { readCaseV2SpendDay, readCaseV2SpendPolicy } from "./investigation-v2-spend";
import { pilotProvenanceGate } from "./pilot-passage-provenance";
import type { J2ReminderEffect, J2Timer } from "./timer-lifecycle";
import { revalidateJ2Timer, runDueJ2Pass, type J2Ports } from "./timer-store";
import { savV2EntryEnabled } from "./v2-entry";
import { immediateSendDeadline, type ImmediateCaseReplyOutcome, type ImmediateCaseReplySend } from "./immediate-send-budget";

type Env = Record<string, string | undefined>;
/** `sendNow` (11/11): the immediate sender for a reminder this tick queued; absent, the real one; null, none (the effects catch-up sends it). */
type Tick = { env: Env; deadlineMs: number; network?: typeof fetch; sendNow?: ImmediateCaseReplySend | null };

export async function readJ2ReminderEffect(timer: Pick<J2Timer,"caseId"|"id">): Promise<J2ReminderEffect> {
  const key = caseReplyKey(timer.caseId, j2TriggerEventId(timer.id)), db = requireDb();
  const [effect] = await db.select({ kind: savIntakeEffects.kind, state: savIntakeEffects.state })
    .from(savIntakeEffects).where(eq(savIntakeEffects.businessKey, key));
  if (effect) {
    if (effect.kind !== "reply_send") return "uncertain";
    switch (effect.state) {
      case "planned": case "dispatched": case "confirmed": case "failed": return effect.state;
      default: return "uncertain";
    }
  }
  // The parent can be durably enqueued before its executor writes the effect row.
  const [parent] = await db.select({ id: savCaseEffectExecutions.id }).from(savCaseEffectExecutions)
    .where(and(eq(savCaseEffectExecutions.caseId,timer.caseId),eq(savCaseEffectExecutions.replyKey,key)));
  return parent ? "planned" : "none";
}

export async function j2BudgetAvailable(env: Env, now: Date) {
  const read = readCaseV2SpendPolicy(env);
  if (!read.ok) return false;
  for (const purpose of ["model","embedding"] as const) {
    const day = await readCaseV2SpendDay(purpose,now.toISOString().slice(0,10));
    const section = read.policy[purpose], held = day?.heldMicroUsd ?? 0, settled = day?.settledMicroUsd ?? 0;
    if (![held,settled].every(n=>Number.isSafeInteger(n)&&n>=0) || held+settled+section.reserveMicroUsdPerCall>section.dailyCapMicroUsd) return false;
  }
  return savSharedSpendAvailable((read.policy.model.reserveMicroUsdPerCall + read.policy.embedding.reserveMicroUsdPerCall) * 1000, now);
}

export async function enqueueApprovedJ2(timer: Pick<J2Timer,"id"|"caseId">, caseVersion: number,
  policy: {id:string;hash:string}, deps: CaseReplyStoreDeps, onQueued?: (executionId: string) => void) {
  const trigger = j2TriggerEventId(timer.id), key = caseReplyKey(timer.caseId,trigger);
  const [row] = await requireDb().select().from(savCaseReplyValidations).where(and(eq(savCaseReplyValidations.replyKey,key),
    eq(savCaseReplyValidations.caseId,timer.caseId),eq(savCaseReplyValidations.state,"approved")));
  if (!row) return "reminder_approval_missing";
  const proposal = decryptSavPayload<CaseReplyProposal>(row.proposalCiphertext);
  if (!proposal.controlVersion && !row.executionId) {
    const owner = await judgeCurrentTicketOwner(deps.readTicketOwner, await readCaseTicketId(timer.caseId));
    if (!owner.ok) return owner.code;
    if (await handoffLegacyDraft(timer.caseId, trigger, row.caseVersion, owner.ok)) return "legacy_reply_handed_off";
  }
  if (proposal.purpose !== "reminder" || proposal.triggerEventId !== trigger || proposal.caseId !== timer.caseId ||
      proposal.caseVersion !== caseVersion || row.caseVersion !== caseVersion) return "reminder_approval_stale";
  const result = await queueValidatedCaseReply({validationId:row.id,policy,deps});
  if (result.ok && result.created) onQueued?.(result.executionId);
  return result.ok ? (result.created ? "queued" : "already_queued") : result.code;
}

/** Authors the deterministic reminder, through the normal durable proposal, rule and queue. */
export async function produceAutoJ2(timer: Pick<J2Timer,"id"|"caseId">, caseVersion: number, deps: CaseReplyStoreDeps) {
  // SAV-123: a case the smart entry admitted is gated by the smart switches and block (`j2AutoGate`), as its reply is.
  const blocked = await j2AutoGate(deps.env(), undefined, (await readCase(timer.caseId))?.admission);
  if (blocked) return blocked;
  const config = readAccessAutoApprovalConfig(deps.env());
  if (config.mode !== "on") return "j2_auto_off";
  const origin = await readJ2Origin(timer.caseId, j2TriggerEventId(timer.id), await deps.currentPolicyRevision(), new Date(), deps.env());
  if (!origin) return "reminder_origin_unproven";
  if (!origin.controlVersion && smartAdmission((await readCase(timer.caseId))?.admission) && incompleteSmartReply(reviewedReplyBody(origin.text))) {
    await requireDb().transaction(async tx => {
      await lockCaseForWrite(tx, timer.caseId);
      await finalizeSmartTransfer(tx, origin, { inputKey: origin.triggerEventId, decisionVersion: origin.caseVersion }, false, false, "texte_incomplet");
    });
    await storeFinalReplyRefusal(origin, "texte_incomplet", "equipe");
    return "texte_incomplet";
  }
  const text = await readJ2ReminderText(timer.caseId, j2TriggerEventId(timer.id), deps.env(), origin);
  if (!text) return "reminder_origin_unproven";
  const proposal: CaseReplyProposal = { caseId: timer.caseId, caseVersion, triggerEventId: j2TriggerEventId(timer.id), purpose: "reminder",
    inboundMessageId: origin.inboundMessageId, recipient: origin.recipient, subject: origin.subject, text };
  const proposed = await submitCaseReplyProposal(proposal, deps);
  if (!proposed.ok) return proposed.code;
  if (proposed.state === "approved") return "approved";
  const decided = await decideCaseReply({ action: "approve", validationId: proposed.id, approverId: config.approverId,
    seen: { payloadHash: caseReplyPayloadHash(proposal), caseVersion, recipient: proposal.recipient }, expectedCaseVersion: caseVersion, deps,
    authorizer: accessAutoReplyAuthorizer({ env: deps.env(), readFacts: async () => {
      const snapshot = await readCase(timer.caseId);
      if (!snapshot || await j2AutoGate(deps.env(), undefined, snapshot.admission)) return null;
      if (!await readJ2Origin(timer.caseId, proposal.triggerEventId, await deps.currentPolicyRevision(), new Date(), deps.env())) return null;
      const owner = await judgeCurrentTicketOwner(deps.readTicketOwner, snapshot.ticketId);
      // Smart only while admitted by the smart entry, every open request of its block, and the smart switches on for a rule's approval (same gates as its reply).
      const smartSupport = smartAdmission(snapshot.admission) && caseSmartSupportOpen(snapshot)
        && !smartSwitchProblem({ env: deps.env(), admission: snapshot.admission, basis: ACCESS_AUTO_APPROVAL_BASIS, approvedBy: config.approverId });
      return { case: { owner: snapshot.owner, sensitivity: snapshot.sensitivity, admitted: caseAdmissionStatus(snapshot, await deps.currentPolicyRevision()).admitted },
        openFamilies: snapshot.body.openRequests.filter(r => r.status === "open").map(r => r.family), decision: null, ownerNow: owner.ok ? "v2" : "unknown",
        ...(smartSupport ? { smartSupport: true } : {}) };
    } }) });
  return decided.ok ? "approved" : decided.code;
}

/** A due wake authors and approves a reminder only under the dedicated opt-in and Access rule. */
export async function reconcileCaseJ2({env,deadlineMs,network,sendNow}:Tick) {
  if (!savV2EntryEnabled(env) || env.SAV_V2_J2 !== "on" || readCaseEffectsMode(env).mode !== "supervised") return { skipped:"j2_off" };
  if (env.SAV_V2_J2_AUTO !== "on") return { skipped: "j2_auto_off" };
  const expired = () => !Number.isFinite(deadlineMs) || Date.now() >= deadlineMs;
  if (expired()) return { skipped:"deadline" };
  const limit = Number(env.SAV_V2_J2_BATCH);
  if (!Number.isInteger(limit) || limit<1 || limit>200) return { skipped:"j2_batch_unconfigured" };
  const config = intakeExecutionConfig(env);
  if (!config) return { skipped:"execution_off" };
  for (const id of ["intake","v2"] as const) {
    const pause = await readSavAgentPause(requireDb(),id);
    if (pause.invalid || pause.level!=="running") return { skipped:"paused" };
  }
  const {policy} = await readIntakeExecutionAuthority(config);
  if (policy.admission.kind!=="automatic" || !policy.mutations.includes("send_case_reply")) return { skipped:"reminder_not_granted" };
  const readPolicyRecord = async (): Promise<AdmissionPolicyRecord|null> => {
    const raw = env.SAV_V2_ADMISSION_POLICY_JSON;
    if (!raw || raw.length>65536) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  const provenance = caseProvenanceReaders({env:()=>env,readPolicyRecord});
  const revision = await provenance.currentPolicyRevision();
  if (!revision) return { skipped:"admission_policy_missing" };
  const budgetAvailable = ()=>j2BudgetAvailable(env,new Date());
  if (!await budgetAvailable()) return { skipped:"v2_budget_unavailable" };
  const deps:CaseReplyStoreDeps={env:()=>env,currentPolicyRevision:provenance.currentPolicyRevision,
    readTicketOwner:createCaseTicketOwnerPort({env:()=>env,network}),pilotProvenance:pilotProvenanceGate(provenance)};
  const outcomes: {timerId:string;status:string}[] = [];
  const observed = new Set<string>(), queued: string[] = [];
  const ports:J2Ports={smartClose:smartCloseEnabled(env),reminderEffect:readJ2ReminderEffect,budgetAvailable,
    onConditionsMet:async ({timer,caseVersion})=>{
      const produced = expired() ? "deadline" : await produceAutoJ2(timer, caseVersion, deps);
      const status=produced === "approved" ? await enqueueApprovedJ2(timer,caseVersion,{id:config.policyId,hash:config.policyHash},deps,id=>queued.push(id)) : produced;
      outcomes.push({timerId:timer.id,status});
    }};
  for(let i=0;i<limit&&!expired();i++) {
    const pass=await runDueJ2Pass({now:new Date(),maxEvents:1,currentPolicyRevision:revision,ports});
    for(const outcome of pass.outcomes) {
      observed.add(outcome.timerId);
      if(!outcomes.some(x=>x.timerId===outcome.timerId)) outcomes.push({timerId:outcome.timerId,status:outcome.revalidation.status});
    }
    if(!pass.outcomes[0]?.fired) break;
  }
  // The reminders this tick queued leave at once, as they did when the effects ran in this worker, within the worker's budget (after the timer
  // transactions, never inside one). Short of budget, or on any refusal, they stay queued for the effects catch-up.
  const sentNow = await sendQueuedJ2Now(queued, { env, deadlineMs, sendNow });
  // A fired timer survives a crash after its transaction. Scan only the timer still named by each
  // current waiting case; the durable cursor advances even when an earlier case still lacks approval.
  if(!expired()) {
    const page=await nextSweepPage({name:"j2_reminder",since:new Date(policy.createdAfter),limit});
    let handled=0;
    for(const id of page.ids) {
      if(expired()) break;
      const timerId=(await readCase(id))?.body.waiting?.timerId;
      if(timerId&&!observed.has(timerId)) {
        const result=await revalidateJ2Timer({timerId,caseId:id,currentPolicyRevision:revision,now:new Date(),ports});
        if(result.status!=="not_fired"&&!outcomes.some(x=>x.timerId===timerId)) outcomes.push({timerId,status:result.status});
      }
      handled++;
    }
    await page.commit(handled);
  }
  return {outcomes,deadlineReached:expired(),...(sentNow.length?{sentNow}:{})};
}

/** Immediate send of the reminders a J2 tick queued, one after the other, each only while the caller's budget allows a full send (`immediateSendDeadline`).
 * Never throws: what is not sent stays queued for the effects catch-up. */
export async function sendQueuedJ2Now(executionIds: readonly string[], input: { env: Env; deadlineMs: number; sendNow?: ImmediateCaseReplySend | null }) {
  const out: { executionId: string; outcome: ImmediateCaseReplyOutcome }[] = [];
  if (!executionIds.length || input.sendNow === null) return out;
  let sendNow = input.sendNow;
  for (const executionId of executionIds) {
    if (immediateSendDeadline(input.deadlineMs) === null) { out.push({ executionId, outcome: { skipped: "caller_budget" } }); continue; }
    try {
      sendNow ??= (await import("./v2-effects-binding")).sendQueuedCaseReplyNow;
      out.push({ executionId, outcome: await sendNow({ env: input.env, executionId, callerDeadlineMs: input.deadlineMs }) });
    } catch { out.push({ executionId, outcome: { failed: "SAV_V2_IMMEDIATE_SEND_THREW" } }); }
  }
  return out;
}
