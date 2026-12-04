import "server-only";
import { handoffRefusedSubmission } from "../case-smart-transfer-store";
import { requireDb } from "@/db";
import { containsPromptInjection } from "../../policy";
import { accessSkillKernelHits } from "../access-skill/access-skill-kernel";
import { readAccessSkillMode } from "../access-skill/access-skill-mode";
import type { AccessSkillReading } from "../access-skill/access-skill-judge";
import { caseAdmissionStatus } from "../admission-policy";
import { caseEffectHash, caseReplyPayloadHash, type CaseReplyProposal } from "../case-effects";
import { caseReplyEditableBody, prepareCaseReplyText, finalizeCaseReplyProposal } from "../case-reply-outbound";
import { decideCaseReply, submitCaseReplyProposal, type CaseReplyStoreDeps } from "../case-reply-store";
import { queueValidatedCaseReply } from "../case-runtime-effects";
import { judgeCurrentTicketOwner, type CaseTicketOwnerPort } from "../case-ticket-owner";
import { listCaseEvents, lockCaseForWrite, readCase, readCaseThreadlessSource, recordSmartTeamTask, transitionCaseOwner } from "../case-store";
import type { CaseEvent, CaseSnapshot } from "../case-types";
import { accessAutoReplyAuthorizer } from "../customer-return-store";
import { readAccessAutoApprovalConfig } from "../customer-return";
import { maskCaseCustomerText, SAV_CASE_CUSTOMER_CONTEXT_LIMITS, SAV_CASE_CUSTOMER_CONTEXT_NOTICE, SAV_CASE_CUSTOMER_CONTEXT_REVISION, type CaseCustomerContext } from "../investigation-customer-context";
import { caseAccessScopeStamp, readCaseDecisionScopes } from "../investigation-access-scope";
import { caseDecisionDraft } from "../investigation-intent";
import { readCaseInvestigationProgress } from "../investigation-record";
import { runCaseInvestigationRuntime, type CaseInvestigationRuntimeDeps } from "../investigation-runtime";
import { pilotProvenanceGate, readPilotReplyProvenance, type PilotProvenanceDeps } from "../pilot-passage-provenance";
import { savV2NewThreadAutoEnabled } from "../threadless-config";
import { threadlessInputKey } from "../threadless-provenance";
import { threadlessRequestId, threadlessTicketPlainDescription, threadlessTicketSourceRef, type ThreadlessTicketSource } from "../threadless-source";
import { smartFirstMailAutoProblem, smartFirstMailBlockProblem, smartFirstMailConfigProblem, threadlessAutoSendProblem } from "./first-mail-rights";
import { threadlessExpectedReplySubject, threadlessSmartFirstMail } from "../app-tickets-config";
import { SAV_SMART_ENTRY_FAMILY } from "../smart-entry-switch";
import { smartSupportStampInForce } from "../smart-support-scope";
import { smartAutonomyEnabled } from "../smart/smart-autonomy";
import { smartAdmission } from "../smart/smart-send-fence";
import { firstMailSkillPinned, SAV_FIRST_MAIL_PROMPT_SUFFIX } from "./first-mail-skill";

/*
 * SAV-96 B (Ugo 18/11): the FIRST mail of a HubSpot ticket that has no email thread, written by the V2 decision model on the normal V2 path,
 * framed by the first-mail skill, and sent without a click when the existing Access auto-reply authority covers it.
 *
 *   1. Sensitive first: SAV-97's kernel (no call). The admission already decided who owns the ticket, exactly like a mail: under `SAV_V2_ACCESS_SKILL=on`
 *      SAV-97's judge and counter-read (paid once, by the entry); otherwise the historical detectors and lexical veto. Here the stored reading is only READ
 *      again when the skill is `on` (never paid here: `SAV_V2_NEW_THREAD_AUTO` alone never causes a paid judgment); anything but « admit » → the team.
 *   2. The normal V2 investigation (`runCaseInvestigationRuntime`): knowledge cards, decision validator, call ledger and V2 budget. The ticket's
 *      own stored event is the input; its subject and description are the only customer text, as untrusted data; the CRM notes are never shown.
 *   3. The recorded decision becomes ONE proposal (`caseDecisionDraft`, SAV-94 layout, `finalizeCaseReplyProposal`, help line, signature, mention).
 *   4. Automated only when every right holds (`first-mail-rights.ts` + A's Access rule on facts read now); otherwise a person validates it.
 *
 * Anything the model path cannot prove returns `fallback`: the caller keeps today's fixed draft for a person (never a silent drop, never a send).
 */

type Env = Record<string, string | undefined>;

export type ThreadlessFirstMailDeps = Readonly<{
  env: () => Env;
  /** The V2 investigation's ports (`createCaseInvestigationV2Deps`); the ticket input, text and context are set here. */
  investigation: CaseInvestigationRuntimeDeps;
  provenance: PilotProvenanceDeps;
  /** C's owner port (the CRM read now). */
  readTicketOwner: CaseTicketOwnerPort;
  /** The approved execution policy an automated first mail is queued under; null: a person validates it. */
  executionPolicy: Readonly<{ id: string; hash: string }> | null;
  /** SAV-97's STORED reading of the ticket (written by the entry's admission under `SAV_V2_ACCESS_SKILL=on`); never computed here. */
  accessSkill: (source: ThreadlessTicketSource) => Promise<AccessSkillReading>;
}>;

export type ThreadlessFirstMailResult =
  | Readonly<{ status: "fallback"; reason: string }>
  | Readonly<{ status: "team"; reason: string }>
  | Readonly<{ status: "awaiting_person"; validationId: string; reasons: readonly string[] }>
  | Readonly<{ status: "queued"; validationId: string; executionId: string }>;

/** The ticket as the model may read it: subject and description only, masked and bounded, flagged when they look like an instruction. Never a note. */
export function threadlessFirstMailContext(source: ThreadlessTicketSource, observedAt: string): CaseCustomerContext {
  const L = SAV_CASE_CUSTOMER_CONTEXT_LIMITS;
  const description = maskCaseCustomerText(threadlessTicketPlainDescription(source)), subject = maskCaseCustomerText(source.subject);
  return {
    revision: SAV_CASE_CUSTOMER_CONTEXT_REVISION, notice: SAV_CASE_CUSTOMER_CONTEXT_NOTICE,
    latestMessage: { at: observedAt, from: "customer", text: description.slice(0, L.latestMessageChars), truncated: description.length > L.latestMessageChars,
      subject: subject.slice(0, L.subjectChars), instructionLikeText: containsPromptInjection(`${source.subject}\n${description}`) },
    thread: [], threadOmitted: 0, crm: null, missing: [],
  };
}

/** Hands the whole ticket to the team (same transition as the B entry's wait), nothing for the customer. Idempotent on the command key. */
export async function handThreadlessFirstMailToTeam(caseId: string, reason: string, env = process.env) { await handToTeam(caseId, reason, env); }
async function handToTeam(caseId: string, reason: string, env = process.env) {
  await requireDb().transaction(async tx => {
    const snapshot = await lockCaseForWrite(tx, caseId);
    if (snapshot.owner !== "agent" || snapshot.threadIds.length) return;
    await transitionCaseOwner({ caseId, expectedVersion: snapshot.version, transition: "handoff", actor: { type: "agent" },
      commandKey: `first-mail-team.${caseId}`, reason: reason.slice(0, 80) }, tx);
    if (smartAutonomyEnabled(env) && smartAdmission(snapshot.admission)) {
      const stored = await readCaseThreadlessSource(tx, caseId);
      if (stored) await recordSmartTeamTask(tx, caseId, { kind: "customer_notice", inputKey: `ticket:${stored.eventId}`,
        need: "Reprendre la demande et prévenir le client par e-mail que l'équipe prend le relais." }, threadlessTicketSourceRef(stored.source));
    }
  });
}

export async function composeThreadlessFirstMail(caseId: string, deps: ThreadlessFirstMailDeps): Promise<ThreadlessFirstMailResult> {
  const env = deps.env();
  const stored = await readCaseThreadlessSource(requireDb(), caseId);
  const opened = await readCase(caseId);
  // SAV-138 (Ugo 25/11): an app ticket case (its key's marker), mode `live`, admitted by the smart entry: the smart brain writes the first mail, under the
  // smart reply's own rights (`smartFirstMailAutoProblem`), as on a mail. Any other ticket: SAV-96 B's Access first mail, unchanged.
  const smart = Boolean(stored && opened && smartAdmission(opened.admission) && threadlessSmartFirstMail(env, stored.ownerTransitionKey));
  if (!smart && !savV2NewThreadAutoEnabled(env)) return { status: "fallback", reason: "new_thread_auto_off" };
  if (!firstMailSkillPinned()) return { status: "fallback", reason: "first_mail_skill_unpinned" };
  if (!stored?.source.contact || !opened || opened.owner !== "agent" || opened.threadIds.length) return { status: "fallback", reason: "case_not_first_mail" };
  const source = stored.source, request = opened.body.openRequests.find(row => row.status === "open");
  if (!request || opened.body.openRequests.filter(row => row.status === "open").length !== 1) return { status: "fallback", reason: "request_unproven" };

  // 1. Sensitive first. The kernel needs no call; the judge and its counter-read are SAV-97's, on the ticket's own words.
  // A smart case is judged like a mail's: the smart brain reads sensitivity itself and hands it to the team (no word list at the door, contract V1 -> V2).
  if (!smart && accessSkillKernelHits(source.subject, threadlessTicketPlainDescription(source)).length) {
    await handToTeam(caseId, "sensitive_request");
    return { status: "team", reason: "kernel_phrase" };
  }
  if (request.id !== threadlessRequestId(source)) return { status: "fallback", reason: "request_unproven" };
  if (!smart && readAccessSkillMode(env) === "on") {
    const reading = await deps.accessSkill(source)
      .catch((): AccessSkillReading => ({ status: "unavailable", reason: "store_failed" }));
    if (reading.status !== "ready" || reading.verdict.outcome !== "admit" || reading.verdict.requests[request.id] !== "access") {
      const reason = reading.status !== "ready" ? `access_skill_${reading.reason}` : reading.verdict.outcome === "team" ? `access_skill_${reading.verdict.reasons[0]}` : "access_skill_not_access";
      await handToTeam(caseId, reason);
      return { status: "team", reason };
    }
  }

  // Review 25/11: a smart first mail that could never leave automatically (no draft mode for app tickets) costs no model call: the ticket goes to the team now.
  if (smart) {
    const blocked = smartFirstMailConfigProblem(env, opened.admission, stored.ownerTransitionKey) ?? await smartFirstMailBlockProblem(requireDb(), env);
    if (blocked) {
      await handToTeam(caseId, `smart_first_mail_${blocked}`.toLowerCase().replace(/[^a-z_]+/g, "_"));
      return { status: "team", reason: blocked };
    }
  }

  // 2. The normal V2 investigation, the ticket as its input.
  const inputKey = threadlessInputKey(stored.eventId), sourceRef = threadlessTicketSourceRef(source);
  const ticketText = `${source.subject}\n${threadlessTicketPlainDescription(source)}`;
  const base = deps.investigation;
  const investigation: CaseInvestigationRuntimeDeps = {
    ...base,
    threadlessInput: (snapshot: CaseSnapshot, events: readonly CaseEvent[]) =>
      !snapshot.threadIds.length && events.some(event => event.id === stored.eventId && event.kind === "crm_observed") ? { inputKey, sourceRef } : null,
    customerContext: async () => threadlessFirstMailContext(source, stored.observedAt),
    customerTexts: async (_caseId, refs) => Object.fromEntries(refs.filter(ref => ref.type === sourceRef.type && ref.id === sourceRef.id).map(ref => [`${ref.type}:${ref.id}`, ticketText])),
    revisions: async () => { const revisions = await base.revisions!(); return { ...revisions, prompt: `${revisions.prompt}${SAV_FIRST_MAIL_PROMPT_SUFFIX}` }; },
    model: { ...base.model,
      ...(base.model.preflight ? { preflight: request => base.model.preflight!({ ...request, firstMail: true }) } : {}),
      ...(base.model.provider ? { provider: request => base.model.provider!({ ...request, firstMail: true }) } : {}) },
  };
  const run = await runCaseInvestigationRuntime(caseId, investigation);
  if (run.status !== "recorded" && run.status !== "already_recorded") return { status: "fallback", reason: `investigation_${run.status}` };

  // 3. The recorded decision, under the scope in force, as ONE proposal.
  const events = await listCaseEvents(caseId), read = readCaseInvestigationProgress(events, inputKey);
  if (read.state !== "found" || !read.record.decision) return { status: "fallback", reason: "decision_missing" };
  const decision = read.record.decision;
  if (!decision.revisions.prompt.endsWith(SAV_FIRST_MAIL_PROMPT_SUFFIX)) return { status: "fallback", reason: "decision_not_first_mail" };
  if (decision.validation.outcome === "accepted" && decision.validation.decision.nextAction.kind === "handoff") {
    await handToTeam(caseId, "first_mail_handoff");
    return { status: "team", reason: "decision_handoff" };
  }
  // A smart decision has no block scope: its stamp is in force while the smart entry is on (`smart-support-scope.ts`), as on a mail.
  const scope = smart ? null : await readCaseDecisionScopes(deps.provenance.accessScope, await deps.provenance.currentPolicyRevision(), decision);
  const draft = caseDecisionDraft(caseId, read.record, events, { accessScope: !scope ? smartSupportStampInForce(env) : scope.ok ? caseAccessScopeStamp(scope.scope) : null }, env);
  if (!draft?.reply || draft.triggerEventId !== `ticket:${stored.eventId}`) return { status: "fallback", reason: draft?.replyLimit ?? "decision_not_accepted" };
  const reply = draft.reply;
  // OUR text never carries a kernel phrase: refused, the ticket goes to the team, nothing is proposed. A smart text gets the smart send fence instead.
  if (!smart && accessSkillKernelHits(caseReplyEditableBody(reply.text)).length) {
    await handToTeam(caseId, "reply_sensitive_wording");
    return { status: "team", reason: "reply_sensitive_wording" };
  }
  const snapshot = await readCase(caseId);
  if (!snapshot || snapshot.owner !== "agent" || snapshot.threadIds.length) return { status: "fallback", reason: "case_moved" };
  const shape: Omit<CaseReplyProposal, "text"> = {
    caseId, caseVersion: snapshot.version, triggerEventId: draft.triggerEventId, inboundMessageId: null,
    ticketSource: { kind: "hubspot_ticket", version: caseEffectHash(source), origin: "model" }, purpose: reply.purpose,
    ...(reply.purpose === "question" && reply.question ? { question: reply.question } : {}),
    recipient: source.contact!.email, subject: threadlessExpectedReplySubject(stored),
  };

  // 4. Automated only on every proof, read now; otherwise a person validates the same text under the human mention.
  const store: CaseReplyStoreDeps = { env: deps.env, currentPolicyRevision: deps.provenance.currentPolicyRevision, readTicketOwner: deps.readTicketOwner,
    pilotProvenance: pilotProvenanceGate(deps.provenance) };
  const automated = draft.reviewedBlockReply || draft.smartAutonomy?.reviewedTextHash
    ? { ...shape, text: prepareCaseReplyText(reply.text, "unknown", "automated", reply.purpose, { reviewed: true }) }
    : finalizeCaseReplyProposal({ ...shape, text: reply.text }, { language: "unknown", validation: "automated" });
  const reasons = await autoReasons(snapshot, automated, deps, smart, stored.ownerTransitionKey);
  const proposal = reasons.length ? finalizeCaseReplyProposal({ ...shape, text: reply.text }, { language: "unknown", validation: "human" }) : automated;
  const refuse = async (reason: string): Promise<ThreadlessFirstMailResult> => {
    await handoffRefusedSubmission({ ...proposal, text: reply.text }, draft.inputKey, reason, deps.readTicketOwner);
    return { status: "team", reason };
  };
  const submitted = await submitCaseReplyProposal(proposal, store);
  if (!submitted.ok) return refuse(submitted.detail ?? submitted.code);
  if (reasons.length) return { status: "awaiting_person", validationId: submitted.id, reasons };
  const config = readAccessAutoApprovalConfig(env);
  if (config.mode !== "on" || !deps.executionPolicy) return { status: "awaiting_person", validationId: submitted.id, reasons: ["auto_off"] };
  if (submitted.state === "proposed") {
    const decided = await decideCaseReply({ action: "approve", validationId: submitted.id, approverId: config.approverId, deps: store,
      seen: { payloadHash: submitted.storedPayloadHash ?? caseReplyPayloadHash(proposal), caseVersion: proposal.caseVersion, recipient: proposal.recipient },
      authorizer: firstMailAuthorizer(caseId, proposal, deps, smart, stored.ownerTransitionKey) });
    if (!decided.ok) return refuse(decided.detail ?? decided.code);
  } else if (submitted.state !== "approved") return refuse(`validation_${submitted.state}`);
  const queued = await queueValidatedCaseReply({ validationId: submitted.id, policy: deps.executionPolicy, deps: store });
  if (!queued.ok) return refuse(("detail" in queued && queued.detail) || queued.code);
  return { status: "queued", validationId: submitted.id, executionId: queued.executionId };
}

/** Why the first mail may not be approved automatically now (empty: every proof holds). Facts read now, never from the caller. */
async function autoReasons(snapshot: CaseSnapshot, proposal: CaseReplyProposal, deps: ThreadlessFirstMailDeps, smart: boolean, ownerTransitionKey: string): Promise<string[]> {
  const env = deps.env(), reasons: string[] = [];
  const rights = smart ? smartFirstMailAutoProblem : threadlessAutoSendProblem;
  const problem = await rights(requireDb(), env, { proposal, decidedBy: null, admissionRecord: snapshot.admission, ownerTransitionKey });
  if (problem) reasons.push(problem);
  if (!deps.executionPolicy) reasons.push("execution_policy_absent");
  if (!caseAdmissionStatus(snapshot, await deps.provenance.currentPolicyRevision()).admitted) reasons.push("case_not_admitted");
  if (snapshot.sensitivity !== "none") reasons.push("sensitive");
  const open = snapshot.body.openRequests.filter(row => row.status === "open");
  const family = smart ? SAV_SMART_ENTRY_FAMILY : "access";
  if (!open.length || open.some(row => row.family !== family)) reasons.push("not_access_only");
  const owner = await judgeCurrentTicketOwner(deps.readTicketOwner, snapshot.ticketId);
  if (!owner.ok) reasons.push(owner.code);
  let proven = false;
  try { proven = (await readPilotReplyProvenance(proposal, deps.provenance, { reminderInputKey: threadlessInputKey(proposal.triggerEventId.slice("ticket:".length)) })).status === "proven"; }
  catch { proven = false; }
  if (!proven) reasons.push("provenance_unproven");
  return reasons;
}

/**
 * The only authorizer that may approve a first mail without a person: the text-and-switch rights (`first-mail-rights.ts`), then A's Access rule
 * (`accessAutoReplyAuthorizer`, `auto_access.v1`) on facts read now: admitted agent case, access only, the recorded decision accepted on THIS ticket
 * input, every shown source proven, the CRM owner V2.
 */
function firstMailAuthorizer(caseId: string, proposal: CaseReplyProposal, deps: ThreadlessFirstMailDeps, smart: boolean, ownerTransitionKey: string) {
  return async (request: Parameters<ReturnType<typeof accessAutoReplyAuthorizer>>[0]) => {
    const snapshot = await readCase(caseId);
    if (!snapshot) return { allowed: false as const, reason: "case_missing" };
    const reasons = await autoReasons(snapshot, proposal, deps, smart, ownerTransitionKey);
    if (reasons.length) return { allowed: false as const, reason: reasons[0]! };
    return accessAutoReplyAuthorizer({ env: deps.env(), readFacts: async () => {
      const events = await listCaseEvents(caseId), read = readCaseInvestigationProgress(events, threadlessInputKey(proposal.triggerEventId.slice("ticket:".length)));
      const decision = read.state === "found" ? read.record.decision : null;
      if (!decision || decision.validation.outcome !== "accepted") return null;
      const owner = await judgeCurrentTicketOwner(deps.readTicketOwner, snapshot.ticketId);
      return { case: { owner: snapshot.owner, sensitivity: snapshot.sensitivity, admitted: caseAdmissionStatus(snapshot, await deps.provenance.currentPolicyRevision()).admitted },
        openFamilies: snapshot.body.openRequests.filter(row => row.status === "open").map(row => row.family),
        decision: { accepted: true, scopeCurrent: true, shownSourcesVerified: true, nextAction: decision.validation.decision.nextAction.kind },
        ownerNow: owner.ok ? "v2" : "unknown", ...(smart ? { smartSupport: true } : {}) };
    } })(request);
  };
}
