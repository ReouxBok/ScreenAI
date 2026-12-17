import "server-only";
import { intakeForwardNeedsOriginal } from "./message";
import { decryptSavPayload } from "../crypto";
import { releaseLegacyAiPauses } from "./legacy-pause";
import { intakeOtherQualificationFresh } from "./other-routing";
import { intakeForwardedOriginEvidence, intakeQuotedReplyEvidence, qualifyRuntimeOther } from "./other-routing-runtime";
import { assertSavIntakeCallPlan } from "./runtime-store";
import { createIntakeModelDispatcher } from "./model-dispatch";
import { prepareIntakeAttachments, intakeInputWithAttachments, finishIntakeAttachmentRead } from "./attachments";
import { intakeMessageHistorical, intakeLaunchMatches, parkLaunchedIntakeMessage } from "./launch-boundary";
import { recordAcceptedIntakeSemantics,reuseAcceptedIntakeSemantics,SAV_INTAKE_SEMANTIC_RECORD_REVISION } from "./semantic-records";
import { newReadRecovery, recoverableIntakeReads, intakeReadRetryable, intakeCrmTransientFailure, DEFAULT_INTAKE_READ_RECOVERY } from "./read-recovery";
import { publicIntakeSchemaIssues } from "./schema-diagnostics";
import type { EngineInput, MessageAnalysis } from "./engine-types";
import type { IntakeReadTrace } from "./hubspot-readers";
import { SAV_INTAKE_MODEL_REVISION } from "./model-readers";
import { planSavIntake } from "./engine";
import { intakeLastResortNote } from "./no-silent-end";
import { intakeAutomationAdapters } from "./automated-message";
import { SAV_INTAKE_NOISE_RESOURCE, savIntakeNoiseLogLine } from "./noise-filter";
import { evaluateIntakeNoise } from "./noise-filter-runtime";
import { decideIntakeRouting, intakeRoutingModelFromSemantics, intakeRoutingNatureFromSemantics, intakeRoutingPlanFacts, savIntakeRoutingLogLine } from "./routing-rules";
import { savIntakeAutoReplyMarker, savIntakeBoundedConversationEnabled, savIntakeCitationRepairEnabled, savIntakeDeliveryReport, savIntakeIdentifyAndRouteEnabled, savIntakeInternalForwardLogLine, savIntakeInternalForwardOrigin, savIntakeInternalForwardOutcome, savIntakeNoiseArchiveZero, savIntakeSafeArchiveEnabled, savIntakeSafeArchiveFacts, savIntakeSameSenderThread, savIntakeThreadAlwaysLinkEnabled, savIntakeToValidatePolicy, savIntakeZeroToValidateEnabled, savIntakeNoSilentEndEnabled } from "./to-validate-rules";
import type { IntakeLease } from "./runtime-store";
import { intakeCrmEvidenceFingerprint, recordIntakeCrmReads } from "./crm-evidence-fingerprint";
import { intakeResumeHoldReason, intakeResumeProof, newIntakeResumeObservation, observeIntakeReads } from "./resume-progress";
import { probeIntakeResumeForRun } from "./resume-progress-store";
import type { IntakeBudgetLimit } from "./budget-limit";
import { intakeTransientFailure, SAV_INTAKE_ANALYSIS_TIMING, SAV_INTAKE_DETERMINISTIC_ERRORS, SAV_INTAKE_DISPATCH_LANES } from "./attempt-policy";
import { readSavAgentPause } from "./agent-pause";
import { requireDb } from "@/db";
import { eq } from "drizzle-orm";
import { savIntakeRuns } from "@/db/schema";
import { intakeConfigForRun } from "./run-binding";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";
import { createSavIntakeSemanticReaders, type IntakeValidatedEvidence } from "./model-readers";
import { savAckClosureEnabled } from "./ack-closure-rules";
import { createSavIntakeSimpleReaders, memoizeIntakeCrmReaders, SAV_INTAKE_SIMPLE_REVISION } from "./simple-readers";
import { withSavAiBudget } from "../gemini-transport";
import { observeSavOther, readSavOtherConfiguration } from "../other-observation";
import { assertSavIntakeObservation, savIntakeRuntimeConfig, SAV_INTAKE_RUNTIME_REVISION,
  type IntakeRuntimeConfig, type IntakeRuntimePayload } from "./runtime-contract";
import { assertSavIntakeLease, catchupSavIntake, checkpointSavIntakeRun, claimSavIntakeRun, enqueueSavIntakeMessage, failSavIntakeRun,
  pendingSavIntakeRuns, pendingSavIntakeLastResortRuns, readSavIntakeBudget, reconcileConfinedIntakeUsage, reserveSavIntakeCall, saveSavIntakeResult, intakeTransientRetries, intakeCrmTransientRetries, SAV_INTAKE_CRM_RETRY_DELAYS, scheduleSavIntakeTransientRetry } from "./runtime-store";

/** Enqueue only: ingestion never invokes CRM/model or marks a mail processed. */
export async function enqueueConfiguredSavIntake(messageId: string) {
  const launch=await parkLaunchedIntakeMessage(messageId);
  if (launch && "archived" in launch) return launch;
  const config = savIntakeRuntimeConfig();
  if (!config) return launch ?? { skipped: "off" as const };
  if (await intakeMessageHistorical(messageId)) {
    // SAV-223 (exit 1): a historical mail stays outside the automation; a ticket Setup still holds goes back to the team (off: nothing written). Never blocks.
    try { await (await import("../cases/setup-release-request")).requestSetupReleaseForMessage(messageId, "intake_historical"); }
    catch (error) { console.warn("sav_v2_setup_release", { status: "request_failed", source: "historical", error: error instanceof Error ? error.name : "unknown" }); }
    return { archived: true as const };
  }
  if (!await intakeLaunchMatches(config)) throw Error("SAV_INTAKE_LAUNCH_MISMATCH");
  const runId=await enqueueSavIntakeMessage(messageId, config);
  // The run is committed; the wake is a non-throwing hint, cron stays the fallback.
  if (runId) await (await import("./event-dispatch")).requestSavIntakeWake(runId);
  return !runId && launch ? launch : {runId};
}
async function analyseSavIntakeRuntimeWithinBudget(runId: string, config: IntakeRuntimeConfig,
  deps: { env?: () => Record<string, string | undefined>; network?: typeof fetch; downloadAttachments?: Parameters<typeof prepareIntakeAttachments>[3]; authenticateOther?: Parameters<typeof qualifyRuntimeOther>[3]; authenticateRelay?: Parameters<typeof intakeForwardedOriginEvidence>[2]; startReadRecovery?: (runId:string)=>Promise<unknown>; deadlineMs?: number;
    /** V2 (11/11): when the caller (a wake step) must be done; a V2 reply queued on this mail may then be sent at once. Absent in the shared worker. */
    v2ImmediateDeadlineMs?: number;
    /** SAV-128: the acknowledgement-into-ticket fact (`ack-ticket-store.ts`); injectable for tests. */
    acknowledgementTicket?: typeof import("./ack-ticket-store").intakeAcknowledgementTicketFact } = {}) {
  const env = deps.env ?? (() => process.env), network = deps.network ?? fetch;
  const held: { cause?: Parameters<typeof intakeResumeHoldReason>[0] } = {};
  // SAV-195: a run bound to today's configuration (switch on) is worked under its own configuration hash.
  const activeHash = config.configHash;
  if (config.releaseBinding) {
    const [run] = await requireDb().select({ configHash: savIntakeRuns.configHash }).from(savIntakeRuns).where(eq(savIntakeRuns.id, runId));
    if (run) config = await intakeConfigForRun(requireDb(), run, config);
  }
  const lease = await claimSavIntakeRun(runId, config, new Date(), {
    probe: (proof, check) => probeIntakeResumeForRun(proof, { env, network, check }), onHold: cause => { held.cause = cause; },
    ...(savIntakeNoSilentEndEnabled(env()) ? { noSilentEnd: true } : {}),
  });
  if (!lease) return { skipped: held.cause ? intakeResumeHoldReason(held.cause) : "not_claimed" };
  const previous = decryptSavPayload<IntakeRuntimePayload>(lease.run.payloadCiphertext);
  if (lease.recoveringRead && previous.input && !lease.automation) lease.input = structuredClone(previous.input) as EngineInput;
  const repairMalformedOutput = lease.run.attempts > 1 && ["SAV_INTAKE_MODEL_OUTPUT_REJECTED", "SAV_INTAKE_RUNTIME_CALL_ALREADY_CONSUMED"].includes(previous.reason ?? "");
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), SAV_INTAKE_ANALYSIS_TIMING.analysisMs);
  const traces: unknown[] = [];
  let semanticFailureReason: string | undefined, readerBudgetLimit: IntakeBudgetLimit | undefined;
  // The sub-limit is kept only beside the very code it explains.
  const budgetLimit = () => { const limit = dispatcher?.budgetLimit ?? readerBudgetLimit;
    if (payload.reason === "SAV_INTAKE_RUNTIME_BUDGET_EXHAUSTED" && limit) payload.budgetLimit = limit; else delete payload.budgetLimit; };
  let readFailure: IntakeReadTrace | undefined;
  let dispatcher: ReturnType<typeof createIntakeModelDispatcher> | undefined;
  const payload: IntakeRuntimePayload = {configuration: { configHash: config.configHash, resourcesHash: config.resourcesHash, policyHash: config.policyHash, codeRevision: config.codeRevision, model: config.model }, semantics:{revision:SAV_INTAKE_SEMANTIC_RECORD_REVISION,validatorRevision:SAV_INTAKE_MODEL_REVISION,records:[]},provenance:[...lease.provenance], revision: SAV_INTAKE_RUNTIME_REVISION, input: lease.input, traces, effects: "not_connected" };
  // Fixed at run creation: a switch flip never changes an analysis, repair or resume in flight.
  const pipeline = previous.pipeline === "simple" ? "simple" as const : "current" as const;
  if (pipeline === "simple") payload.pipeline = "simple";
  if (pipeline === "simple") payload.semantics!.validatorRevision = SAV_INTAKE_SIMPLE_REVISION;
  payload.readRecovery = lease.recoveringRead ? structuredClone(previous.readRecovery!) : newReadRecovery(config,lease.sourceHash);
  if (lease.recoveringRead) { payload.semantics=structuredClone(previous.semantics!);payload.attachments=structuredClone(previous.attachments); }
  // SAV-92: a recovered read reuses the accepted analysis, so it keeps the request quotes captured with it.
  if (lease.recoveringRead && previous.requestQuotes) payload.requestQuotes = structuredClone(previous.requestQuotes);
  const live = async () => {
    const current = savIntakeRuntimeConfig(env());
    if (!current || current.configHash !== activeHash || controller.signal.aborted) throw Error("SAV_INTAKE_RUNTIME_CONTEXT_CHANGED");
    await assertSavIntakeLease(lease, current);
    if(payload.other&&!intakeOtherQualificationFresh(payload.other,env().SAV_INTAKE_OTHER_RULES_JSON))throw Error("SAV_INTAKE_OTHER_AUTHORITY_EXPIRED");
  };
  // Callback checkpoints are serialized and drained before terminal persistence.
  let checkpoints = Promise.resolve();
  const writeCheckpoint = () => { const snapshot=structuredClone(payload);if(!lease.recoveringRead)delete snapshot.readRecovery;return checkpointSavIntakeRun(lease,snapshot); };
  const checkpoint = () => { checkpoints = checkpoints.then(writeCheckpoint); checkpoints.catch(() => {}); };
  try {
    await live();
    // SAV-242: the one last resort of a dead end: no model, no CRM read, a team ticket with the real reason (the V1 executor writes it, under the
    // existing authority). No routing decision: nothing is forwarded or archived from it.
    if (lease.lastResort) {
      traces.push({ phase: "last_resort", modelCalled: false });
      const toValidate = { ...savIntakeToValidatePolicy(env(), { threadTicketId: lease.threadTicketId }), lastResort: intakeLastResortNote(lease.lastResort, lease.threadTicketId) };
      const plan = await planSavIntake(lease.input, intakeAutomationAdapters(lease.input.message.id), { ...config.policy, toValidate }, { timeoutMs: 10_000 }, () => new Date());
      // One open ticket per client (Ugo 16/12): the thread's ticket takes the mail when the executor finds it usable; finance and cancellation: team ticket.
      payload.plan = lease.threadTicketId && !lease.lastResortTeamOnly ? { ...plan, lastResortTicketId: lease.threadTicketId } : plan;
      assertSavIntakeObservation(payload.plan);
      payload.reason = "SAV_INTAKE_LAST_RESORT";
      delete payload.readRecovery;
      await saveSavIntakeResult(lease, config, payload, "observed");
      return { runId, state: "observed" as const };
    }
    // V1 cost filter, replay and resume included: an automation proven by the stored Gmail headers
    // never reaches a reservation, a CRM or Gmail read, or a model call. The disposition depends on the notice kind.
    const automation = lease.automation;
    if (automation || intakeForwardNeedsOriginal(lease.input.message)) {
      traces.push(automation ? { phase: "automation_gate", ...automation, modelCalled: false } : { phase: "forwarded_origin_gate", modelCalled: false });
      const policy = automation?.kind === "automatic_reply"
        ? { ...config.policy, automatedReply: { messageId: lease.run.messageId, sourceHash: lease.sourceHash, signals: automation.signals } }
        : config.policy;
      payload.plan = await planSavIntake(lease.input, intakeAutomationAdapters(lease.input.message.id), policy, { timeoutMs: 10_000 }, () => new Date());
      assertSavIntakeObservation(payload.plan);
      payload.reason = lease.input.priorRequestReview ? "SAV_INTAKE_PRIOR_REQUEST_PENDING" : automation?.code ?? "SAV_INTAKE_FORWARDED_ORIGIN_UNVERIFIED";
      const state = payload.plan.decision.disposition.kind === "collect_context" && payload.plan.progress.kind !== "human_choice" ? "waiting" : "observed";
      if (lease.recoveringRead) { payload.readRecovery!.state = state === "waiting" ? "invalidated" : "complete"; payload.readRecovery!.cache = []; }
      else delete payload.readRecovery;
      await saveSavIntakeResult(lease, config, payload, state);
      return { runId, state };
    }
    // SAV-92 noise filter. Off (absent): nothing computed, nothing read. Observe: verdict stored on the run and logged
    // (message id and codes only), zero change to the analysis. On: a "noise" verdict goes to Autre without any model call.
    if (config.noiseFilter && !lease.recoveringRead) {
      const verdict = await evaluateIntakeNoise(lease, config.mailboxId);
      // Only a strong rule yields "noise"; weak rules are stored and logged for measurement, never routed.
      const routed = config.noiseFilter === "on" && verdict.verdict === "noise" && verdict.strength === "strong";
      payload.noise = { ...verdict, mode: config.noiseFilter, messageId: lease.run.messageId, routed };
      if (!routed) console.info(savIntakeNoiseLogLine(config.noiseFilter, lease.run.messageId, verdict, false));
      if (routed) {
        traces.push({ phase: "noise_filter", reason: verdict.reason, signals: verdict.signals, modelCalled: false });
        await live();
        payload.plan = await planSavIntake(lease.input, intakeAutomationAdapters(lease.input.message.id),
          { ...config.policy, noiseFilter: { messageId: lease.run.messageId, sourceHash: lease.sourceHash, reason: verdict.reason!, signals: verdict.signals, resource: { ...SAV_INTAKE_NOISE_RESOURCE } } },
          { timeoutMs: 10_000 }, () => new Date());
        assertSavIntakeObservation(payload.plan);
        if (payload.plan.progress.kind === "qualified_other") {
          payload.reason = "SAV_INTAKE_NOISE_FILTERED";
          console.info(savIntakeNoiseLogLine(config.noiseFilter, lease.run.messageId, verdict, true));
          delete payload.readRecovery;
          await saveSavIntakeResult(lease, config, payload, "observed");
          return { runId, state: "observed" as const };
        }
        // The engine refused (a person's choice, an override, an incomplete history): never a vague wait,
        // the mail continues on the normal path exactly as without the filter.
        delete payload.plan; payload.noise = { ...payload.noise!, routed: false };
        console.info(savIntakeNoiseLogLine(config.noiseFilter, lease.run.messageId, verdict, false));
        traces.push({ phase: "noise_filter", refused: true, modelCalled: false });
      }
    }
    const other = observeSavOther({ mailboxId: config.mailboxId, fromEmail: lease.input.message.fromEmail,
      subject: lease.provenance.get(lease.run.messageId)!.subject, gmailMessageId: "stored", body: lease.body,
      protectedContext: lease.input.conversation.data.length > 1 }, readSavOtherConfiguration(env().SAV_OTHER_OBSERVATION_RULES_JSON).registry);
    // This is a candidate only. It grants no routing permission or qualifiedOther.
    if (other) traces.push({ otherCandidate: other, qualified: false });
    let otherEvaluation: Awaited<ReturnType<typeof qualifyRuntimeOther>> = { state: "catalogue_unavailable" };
    if(other || env().SAV_INTAKE_OTHER_RULES_JSON) {
      try { otherEvaluation=await qualifyRuntimeOther(lease,live,env(),deps.authenticateOther); }
      catch { await live(); otherEvaluation = { state: "evidence_unavailable" }; }
    }
    const qualifiedOther = otherEvaluation.state === "qualified" ? otherEvaluation.qualification : null;
    if(qualifiedOther) payload.other=qualifiedOther;
    traces.push({otherQualification:otherEvaluation.state, qualified:Boolean(qualifiedOther)});
    // SAV-90: a reply quoting a mail of the mailbox is never accepted as Other (engine rule); no evidence when unreadable.
    // Orientation (17/11): a reply quoting the mailbox or a colleague is never handed off automatically as a new commercial lead.
    const quoted = await intakeQuotedReplyEvidence(lease, config.mailboxId).catch(() => ({ mailbox: false, team: false }));
    const quotedMailboxReply = quoted.mailbox, quotedTeamReply = quoted.team;
    if (quotedMailboxReply) traces.push({ phase: "support_thread_reply", quotedMailbox: true });
    if (quotedTeamReply) traces.push({ phase: "team_thread_reply", quotedTeam: true });
    // SAV-235: off computes nothing; observe stores and logs the outcome only (closed codes, never an address); on gives the engine the
    // customer a team member relayed, only when Gmail authenticated the team sender (dkim=pass and dmarc=pass), else main's path.
    const forwardMode = savIntakeInternalForwardOrigin(env());
    const relayed = forwardMode === "off" ? undefined
      : await intakeForwardedOriginEvidence(lease, config.mailboxId, deps.authenticateRelay).catch(() => ({ state: "not_internal" as const, authenticated: false }));
    if (forwardMode !== "off" && relayed && relayed.state !== "not_internal") {
      const outcome = savIntakeInternalForwardOutcome(relayed);
      const authCause = relayed.authenticated ? undefined : relayed.authCause ?? "unreadable";
      payload.internalForward = { mode: forwardMode, outcome, headerOutcome: relayed.state, authenticated: relayed.authenticated, ...(authCause ? { authCause } : {}) };
      traces.push({ phase: "internal_forward_origin", mode: forwardMode, outcome, headerOutcome: relayed.state, authenticated: relayed.authenticated, ...(authCause ? { authCause } : {}) });
      console.info(savIntakeInternalForwardLogLine(forwardMode, lease.run.messageId, relayed));
    }
    const forwardedOrigin = forwardMode === "on" && relayed && relayed.state !== "not_internal" && relayed.authenticated
      ? (relayed.state === "single" ? { state: relayed.state, address: relayed.address, relayedBy: relayed.relayedBy } : { state: relayed.state, relayedBy: relayed.relayedBy })
      : undefined;
    await writeCheckpoint();
    const retryOrdinal = await intakeTransientRetries(lease.run.messageId);
    // SAV-92: the single-call reader (simple pipeline, never at_receipt) runs exactly as the comparison's simple side.
    const singlePassWhenEligible = pipeline === "simple" && lease.input.mode !== "at_receipt";
    dispatcher = createIntakeModelDispatcher({ config, live, retryOrdinal, singlePassWhenEligible, reserve: (hash, size) => reserveSavIntakeCall(lease, config, hash, new Date(), size), preflight: (hashes, sizes) => assertSavIntakeCallPlan(lease.run.messageId, config, hashes, sizes), signal: controller.signal, env, network });
    const { call, pending } = dispatcher;
    const attachments = lease.recoveringRead ? null : await prepareIntakeAttachments(lease, config.model, live, deps.downloadAttachments, { pdf: config.pdfReading === true });
    if (attachments) {
      payload.attachments = attachments.state;
      // Complete image selections become visual inputs; durable unread files of a complete
      // text become explicit unread attachments. Anything else leaves the input unchanged.
      const next = intakeInputWithAttachments(lease.input, lease.sourceHash, attachments.state, attachments.prepared);
      if (next !== lease.input) { lease.input = next; payload.input = lease.input; }
      await writeCheckpoint();
    }
    const crm = createSavIntakeHubspotReaders({ includeContactCreatedAt: savIntakeZeroToValidateEnabled(env()) || savIntakeThreadAlwaysLinkEnabled(env()),
      includeFailureCode: savIntakeZeroToValidateEnabled(env()), onRead: trace => { if(trace.status!=="complete")readFailure=trace;traces.push(trace); checkpoint(); }, network: async (url, init) => {
      await live();
      const signal = AbortSignal.any([controller.signal, ...(init?.signal ? [init.signal] : [])]);
      return network(url, { ...init, signal, redirect: "error", headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: `Bearer ${env().HUBSPOT_ACCESS_TOKEN}` } });
    } });
    const readPending:Promise<unknown>[]=[];
    const observation=newIntakeResumeObservation();
    const recorded=recordIntakeCrmReads(recoverableIntakeReads(crm,payload.readRecovery!,{reuse:Boolean(lease.recoveringRead),checkpoint,pending:readPending})),recoverable=observeIntakeReads(recorded.readers,observation);
    // The simple reader reads the CRM before its single call; the engine then sees the very same answers.
    const reads = pipeline === "simple" ? memoizeIntakeCrmReaders(recoverable) : recoverable;
    const priorAnalysis=lease.recoveringRead?payload.semantics!.records.find(r=>r.method==="analyseMessage")?.result as MessageAnalysis|undefined:undefined;
    // The single-call reader may show the model CRM context later than receipt: never used for at_receipt analyses.
    const simple = pipeline === "simple" && lease.input.mode !== "at_receipt";
    if (pipeline === "simple" && !simple) {
      traces.push({ pipeline: "simple", reader: "current", cause: "at_receipt_not_supported" });
      if (!lease.recoveringRead) payload.semantics!.validatorRevision = SAV_INTAKE_MODEL_REVISION;
    }
    // SAV-92: the ticket of the Gmail thread (or a person's choice) keeps the larger history share.
    const historyPriorityTicketIds = [lease.threadTicketId, lease.input.humanResolution?.ticketId];
    const semanticReader = simple ? createSavIntakeSimpleReaders({ model: config.model, call, crm: reads, policy: config.policy, provenance: lease.provenance, historyPriorityTicketIds,
      ...(savIntakeThreadAlwaysLinkEnabled(env()) ? { threadTicketId: lease.threadTicketId ?? null } : {}),
      zeroToValidate: savIntakeZeroToValidateEnabled(env()),
      ...(config.routing || savIntakeZeroToValidateEnabled(env()) ? { routing: true, ...(savIntakeSafeArchiveEnabled(env()) || savIntakeZeroToValidateEnabled(env()) ? { routingSafeArchive: true, ...(savIntakeNoiseArchiveZero(env()) === "on" ? { routingNoiseArchive: true } : {}) } : {}) } : {}),
      ...(savIntakeCitationRepairEnabled(env()) ? { citationRepair: true } : {}), ...(savIntakeBoundedConversationEnabled(env()) ? { boundedConversation: true } : {}),
      ...(attachments?.complete ? { attachments: { prepared: attachments.prepared, onRead: observations => {
        attachments.state.read = { ...attachments.state.read, observations, state: "complete", completedAt: new Date().toISOString() };
        payload.attachments = attachments.state; checkpoint();
      } } } : {}),
      onTrace: trace => { semanticFailureReason = trace.errorCode ?? undefined; if (trace.budgetLimit) readerBudgetLimit = trace.budgetLimit; traces.push(trace); checkpoint(); },
      onJudgement: judgement => { traces.push({ phase: "simple_judgement", ...judgement }); checkpoint(); } })
      : createSavIntakeSemanticReaders({ planCalls: dispatcher.plan, repairMalformedOutput, historyPriorityTicketIds,
      repairIssues:publicIntakeSchemaIssues((previous.traces?.findLast(t=>(t as {validationFailure?:unknown})?.validationFailure) as {validationFailure?:{issues?:unknown}}|undefined)?.validationFailure?.issues),
      ...(priorAnalysis?.attachmentObservations?{acceptedImages:priorAnalysis.attachmentObservations}:{}), ...(attachments?.complete ? { attachments: { prepared: attachments.prepared, onRead: observations => {
      attachments.state.read = { ...attachments.state.read, observations, state: "complete", completedAt: new Date().toISOString() };
      payload.attachments = attachments.state;
      checkpoint();
    } } } : {}), ...(savAckClosureEnabled(env()) ? { ackClosure: true } : {}), ...(config.routing || savIntakeZeroToValidateEnabled(env()) ? { routing: true, ...(savIntakeSafeArchiveEnabled(env()) || savIntakeZeroToValidateEnabled(env()) ? { routingSafeArchive: true, ...(savIntakeNoiseArchiveZero(env()) === "on" ? { routingNoiseArchive: true } : {}) } : {}) } : {}),
      ...(savIntakeCitationRepairEnabled(env()) ? { citationRepair: true } : {}), model: config.model, call, provenance: lease.provenance, onValidatedEvidence: evidence => captureRequestQuotes(payload, evidence), onTrace: trace => {
      semanticFailureReason = trace.errorCode ?? undefined;
      if (trace.budgetLimit) readerBudgetLimit = trace.budgetLimit;
      traces.push(trace); checkpoint();
    } });
    const reuse=lease.recoveringRead?reuseAcceptedIntakeSemantics(semanticReader,payload.semantics!,method=>{traces.push({method,phase:"accepted_semantics",accepted:true,cached:true});checkpoint();}):semanticReader;
    const semantic=recordAcceptedIntakeSemantics(reuse,payload.semantics!,checkpoint, failure => {
      semanticFailureReason = failure.errorCode;
      traces.push({ ...failure, phase: "accepted_semantics", accepted: false }); checkpoint();
    });
    const otherPolicy = qualifiedOther ? {...config.policy,qualifiedOther:{...(qualifiedOther.family==="authenticated_newsletter"?{family:"authenticated_newsletter" as const}:{}),resource:qualifiedOther.resource,evidenceSource:"private_rule" as const}} : { ...config.policy,
      otherRuleStatus: otherEvaluation.state === "qualified" ? undefined : otherEvaluation.state };
    // SAV-128: an acknowledgement goes into its thread's ticket unless `SAV_ACK_CLOSE=on` or V2 owns the thread/ticket; unreadable: today's path.
    const acknowledgementTicket = await (deps.acknowledgementTicket ?? (await import("./ack-ticket-store")).intakeAcknowledgementTicketFact)(
      { threadId: lease.input.message.threadId, threadTicketId: lease.threadTicketId }, env()).catch(() => undefined);
    // SAV-139: the « À valider » switches and the thread facts they need (absent with every switch off: today's engine).
    const toValidateSwitches = savIntakeToValidatePolicy(env());
    const zeroToValidate = toValidateSwitches?.zeroToValidate === true;
    const crmRetriesExhausted = zeroToValidate && await intakeCrmTransientRetries(lease.run.messageId) >= SAV_INTAKE_CRM_RETRY_DELAYS.length;
    const toValidateFacts = toValidateSwitches && savIntakeToValidatePolicy(env(), { threadTicketId: lease.threadTicketId,
      ...(zeroToValidate ? { deliveryReport: savIntakeDeliveryReport(payload.noise, lease.run.messageId), sourceSubject: lease.provenance.get(lease.run.messageId)?.subject ?? undefined } : {}),
      ...(toValidateSwitches.autoReplyStrict ? { autoReplyMarker: savIntakeAutoReplyMarker(lease.body.headers, lease.provenance.get(lease.run.messageId)?.subject) } : {}),
      threadV2Case: (toValidateSwitches.threadAck || toValidateSwitches.threadAlwaysLink || toValidateSwitches.zeroToValidate) ? await (await import("./ack-ticket-store")).intakeThreadV2CaseFact({ threadId: lease.input.message.threadId, threadTicketId: lease.threadTicketId }) : false });
    const toValidate = crmRetriesExhausted ? { ...toValidateFacts, crmRetriesExhausted: true as const } : toValidateFacts;
    const verifyAcknowledgementCase = toValidate?.threadV2Case && (toValidate.threadAlwaysLink || zeroToValidate)
      ? async (signal: AbortSignal) => (await import("./ack-ticket-store")).verifyIntakeAcknowledgementCase(lease.input.message, reads, signal) : undefined;
    payload.plan = await withSavAiBudget(() => planSavIntake(lease.input, { ...reads, ...semantic, verifyAcknowledgementCase }, { ...otherPolicy, ...(quotedMailboxReply ? { quotedMailboxReply: true as const } : {}), ...(quotedTeamReply ? { quotedTeamReply: true as const } : {}),
      ...(forwardedOrigin ? { forwardedOrigin } : {}), ...(acknowledgementTicket ? { acknowledgementTicket } : {}), ...(toValidate ? { toValidate } : {}) },
      // SAV-92: CRM reads keep 10 s each; the model gets the whole shared AI allowance, exactly like the comparison campaign.
      { timeoutMs: 10_000, modelTimeoutMs: SAV_INTAKE_ANALYSIS_TIMING.modelMs }, () => new Date()));
    assertSavIntakeObservation(payload.plan);
    payload.crmEvidence = intakeCrmEvidenceFingerprint(payload.plan, recorded.snapshots());
    // Cancellation may finish after the pure planner's per-call timeout.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([Promise.allSettled([...pending,...readPending]), new Promise<never>((_, reject) => { drainTimer = setTimeout(() => reject(Error("SAV_INTAKE_RUNTIME_SETTLEMENT_UNCERTAIN")), SAV_INTAKE_ANALYSIS_TIMING.settlementMs); })]); }
    finally { if (drainTimer) clearTimeout(drainTimer); }
    await checkpoints;
    if (dispatcher.uncertain) throw Error("SAV_INTAKE_RUNTIME_USAGE_UNCERTAIN");
    await live();
    payload.reason = readFailure?.reason ?? dispatcher.failureReason ?? semanticFailureReason;
    budgetLimit();
    finishIntakeAttachmentRead(payload.attachments,attachmentFailureReason(payload.reason,dispatcher.uncertain));
    const state = payload.plan.decision.disposition.kind === "collect_context" && payload.plan.progress.kind !== "human_choice" ? "waiting" : "observed";
    const crmTransient = zeroToValidate && !crmRetriesExhausted && state === "waiting" && readFailure && intakeCrmTransientFailure(readFailure.reason)
      && payload.plan.decision.disposition.kind === "collect_context"
      && payload.plan.decision.disposition.reasons.some(reason => ["contact_lookup_failed", "contact_lookup_incomplete", "association_incomplete", "ticket_search_incomplete", "history_incomplete"].includes(reason));
    if (!crmTransient && state==="waiting" && readFailure && intakeReadRetryable(readFailure.reason) && payload.semantics?.records.some(r=>r.method==="analyseMessage")) {
      const recovery=payload.readRecovery!, limits=config.readRecovery??DEFAULT_INTAKE_READ_RECOVERY;
      recovery.operation=readFailure.operation;recovery.code=readFailure.reason!;
      recovery.retryAt=new Date(Date.now()+limits.delayMs*2**recovery.attempts).toISOString();
      recovery.state=recovery.attempts<limits.maxAttempts&&Date.parse(recovery.retryAt)<Date.parse(recovery.expiresAt)?"scheduled":"exhausted";
    } else if(lease.recoveringRead) {payload.readRecovery!.state=state==="waiting"?"invalidated":"complete";payload.readRecovery!.cache=[];}
    else delete payload.readRecovery;
    // The wait ends on an incomplete CRM read that the read-recovery path does not own (it keeps its own bounded retries and never needs this): remember what was read, so a resume can tell whether the CRM moved.
    if (state === "waiting" && readFailure && !payload.readRecovery && !crmTransient) {
      const proof = intakeResumeProof(observation, { configHash: config.configHash, sourceHash: lease.sourceHash, incomplete: readFailure.reason ?? readFailure.operation });
      if (proof) payload.resumeProof = proof;
    }
    // V1 routing (23/11). Off: nothing computed. Shadow and live: the decision is stored on the run and logged; it never changes this analysis. Only the
    // live effect (`routing-store.ts`, after the projection) may forward or archive, and it re-reads every fact first.
    if (config.routing) routeIntakeAnalysis(payload, lease, config.routing, state, Boolean(quotedMailboxReply || quotedTeamReply),
      savIntakeSafeArchiveEnabled(env()) || zeroToValidate, zeroToValidate,
      Boolean(quotedMailboxReply || toValidate?.threadV2Case || lease.input.conversation.data.some(message => message.direction === "outbound")), savIntakeIdentifyAndRouteEnabled(env()),
      savIntakeNoiseArchiveZero(env()) === "on");
    await saveSavIntakeResult(lease, config, payload, state);
    if (payload.routing) await (await import("./routing-store")).recordIntakeRoutingDecision(payload.routing).catch(() => undefined);
    // A provider outage is retried automatically at a durable due time, not left to wait.
    const transientRetry = crmTransient && !dispatcher.uncertain ? await scheduleSavIntakeTransientRetry(runId, readFailure!.reason!, new Date(), "crm")
      : state === "waiting" && !dispatcher.uncertain && payload.readRecovery?.state !== "scheduled" && intakeTransientFailure(payload.reason)
      ? await scheduleSavIntakeTransientRetry(runId, payload.reason!) : null;
    if(payload.readRecovery?.state==="scheduled")await (await import("./read-recovery-wake")).requestReadRecoveryWake(runId,{env:env(),start:deps.startReadRecovery});
    const retryFormat = state === "waiting" && lease.run.attempts === 1 && attachments?.complete
      && attachments.prepared.uniqueImages.length > 0 && payload.reason === "SAV_INTAKE_MODEL_OUTPUT_REJECTED";
    return { runId, state, ...(retryFormat ? { retryFormat: true as const } : {}), retryAt: transientRetry?.retryAt.toISOString() };
  } catch (error) {
    controller.abort();
    // An expired routing authority must never leave a publishable Other plan.
    if(payload.other&&!intakeOtherQualificationFresh(payload.other,env().SAV_INTAKE_OTHER_RULES_JSON)){delete payload.plan;delete payload.other;}
    payload.reason = error instanceof Error && /^SAV_[A-Z0-9_]+$/.test(error.message) ? error.message : "SAV_INTAKE_RUNTIME_INTERRUPTED";
    budgetLimit();
    if(lease.recoveringRead)payload.readRecovery!.state="invalidated";else delete payload.readRecovery;
    finishIntakeAttachmentRead(payload.attachments,attachmentFailureReason(payload.reason,Boolean(dispatcher?.uncertain)));
    await failSavIntakeRun(lease, payload, Boolean(dispatcher?.uncertain) || payload.reason === "SAV_INTAKE_RUNTIME_SETTLEMENT_UNCERTAIN",
      { deterministic: SAV_INTAKE_DETERMINISTIC_ERRORS.has(payload.reason ?? "") });
    const uncertain = Boolean(dispatcher?.uncertain) || payload.reason === "SAV_INTAKE_RUNTIME_SETTLEMENT_UNCERTAIN";
    const transientRetry = !uncertain && intakeTransientFailure(payload.reason) ? await scheduleSavIntakeTransientRetry(runId, payload.reason!).catch(() => null) : null;
    return { runId, state: dispatcher?.uncertain ? "uncertain" : "waiting", reason: payload.reason, retryAt: transientRetry?.retryAt.toISOString() };
  } finally { controller.abort(); clearTimeout(timer); }
}
export async function analyseSavIntakeRuntime(...args: Parameters<typeof analyseSavIntakeRuntimeWithinBudget>) {
  // V2 entry, before any claim, read or model call on every path. Off, nothing of V2 is even loaded: V1 as it always was.
  const entryEnv = (args[2]?.env ?? (() => process.env))();
  if (entryEnv.SAV_V2_ENTRY === "on" && entryEnv.SAV_CASE_RECORDING === "on") {
    const immediate = args[2]?.v2ImmediateDeadlineMs;
    const stopped = await (await import("../cases/v2-entry")).customerReturnGate(args[0], { env: entryEnv, ...(immediate === undefined ? {} : { immediateDeadlineMs: immediate }) });
    if (stopped) return stopped as Extract<Awaited<ReturnType<typeof analyseSavIntakeRuntimeWithinBudget>>, { skipped: string }>;
  }
  const first = await withSavAiBudget(() => analyseSavIntakeRuntimeWithinBudget(...args));
  if (!("retryFormat" in first) || !first.retryFormat) return first;
  const deadline = args[2]?.deadlineMs;
  if (deadline !== undefined && (!Number.isFinite(deadline) || deadline - Date.now() < SAV_INTAKE_ANALYSIS_TIMING.startMarginMs)) return first;
  // A new lease increments the unchanged two-attempt bound, rechecks pause,
  // latest message and uncertain usage, and retains the same durable ledger.
  const second = await withSavAiBudget(() => analyseSavIntakeRuntimeWithinBudget(...args));
  return "skipped" in second ? first : second;
}
/** Cron reconciliation: normally four queued messages and one analysis per pass. SAV-92 fix 4: when more
 * runs are eligible (a backlog, typically after a pause) it takes up to ten, recent mail first, and keeps
 * analysing while each new analysis still fits the start margin of the pass deadline. A full agent pause
 * dispatches nothing. It runs alongside V0 observation and never acquires action/send capabilities. */
export async function reconcileSavIntakeRuntime(options: { deadlineMs?: number } = {}) {
  const config = savIntakeRuntimeConfig(); if (!config) return { skipped: "off" as const };
  await (await import("./read-recovery-store")).expireIntakeReadRecoveries(config);
  await (await import("./read-recovery-wake")).dispatchPendingReadRecoveryWakes({env:process.env});
  if (options.deadlineMs && options.deadlineMs - Date.now() < SAV_INTAKE_ANALYSIS_TIMING.startMarginMs) return { skipped: "deadline" as const };
  const operatorResume = await (await import("./operator-resume")).reconcileOperatorResumes();
  if (operatorResume) return { mode: "observe", operatorResume };
  await reconcileConfinedIntakeUsage(config);
  // Before catch-up, so a customer reply on a legacy-paused thread is analysed in this pass.
  const legacyPauses = await releaseLegacyAiPauses(config);
  const queued = await catchupSavIntake(config);
  // A full pause dispatches nothing (each claim would refuse anyway): no candidate list, no attempt.
  const paused = (await readSavAgentPause(requireDb())).level === "fully_paused";
  const runs = paused ? [] : await pendingSavIntakeRuns(config, new Date(), undefined, SAV_INTAKE_DISPATCH_LANES.catchUpBatch);
  const catchUp = runs.length > SAV_INTAKE_DISPATCH_LANES.normalBatch;
  let result: Awaited<ReturnType<typeof analyseSavIntakeRuntime>> | null = null, analysed = 0;
  for (const run of runs) {
    // Every analysis after the first needs the full start margin, so the pass ends within its budget.
    if (analysed && (!options.deadlineMs || options.deadlineMs - Date.now() < SAV_INTAKE_ANALYSIS_TIMING.startMarginMs)) break;
    const next = await analyseSavIntakeRuntime(run.id, config, { deadlineMs: options.deadlineMs });
    if ("skipped" in next) { if (!analysed) result = next; continue; }
    result = next; analysed++;
    if (!catchUp) break;
  }
  // SAV-242: dead ends the normal selection leaves out get their one last resort (2 per pass, after the normal work, within the deadline).
  let lastResort = 0;
  if (!paused && savIntakeNoSilentEndEnabled(process.env)) for (const run of await pendingSavIntakeLastResortRuns(config)) {
    if (analysed + lastResort && (!options.deadlineMs || options.deadlineMs - Date.now() < SAV_INTAKE_ANALYSIS_TIMING.startMarginMs)) break;
    const next = await analyseSavIntakeRuntime(run.id, config, { deadlineMs: options.deadlineMs });
    if (!("skipped" in next)) { result ??= next; lastResort++; }
  }
  return { mode: "observe", queued, legacyPauses, result, ...(catchUp ? { catchUp: { candidates: runs.length, analysed } } : {}), ...(lastResort ? { lastResort } : {}), budget: await readSavIntakeBudget(config) };
}

/** V1 routing (23/11): the decision of this analysed mail, stored on the run and logged (codes, class and team recipient only). Pure apart from the log
 * line; never throws (a failure only leaves the routing absent, i.e. today's path). */
function routeIntakeAnalysis(payload: IntakeRuntimePayload, lease: Pick<IntakeLease, "run" | "input" | "threadTicketId" | "provenance">, mode: "shadow" | "live", state: "observed" | "waiting", quotedReply: boolean, safeArchiveOn = false, zeroToValidate = false, supportReply = false, identifyAndRoute = false, noiseArchive = false) {
  try {
    const messageId = lease.run.messageId, input = lease.input;
    const model = intakeRoutingModelFromSemantics(payload.semantics, messageId);
    // SAV-139: server-checked safe-archive facts, only with `SAV_INTAKE_SAFE_ARCHIVE=on` (absent: today's rule).
    const safeArchive = safeArchiveOn ? savIntakeSafeArchiveFacts({ plan: payload.plan, message: { ...input.message, subject: lease.provenance.get(messageId)?.subject ?? null }, routing: model,
      deliveryReport: savIntakeDeliveryReport(payload.noise, messageId), ...(noiseArchive ? { noiseArchive, nature: intakeRoutingNatureFromSemantics(payload.semantics, messageId) } : {}) }) : null;
    // SAV-222: only with `SAV_INTAKE_NOISE_ARCHIVE_ZERO=on` (off and observe: main's routing facts exactly; observe logs from the engine).
    const sameSenderThread = noiseArchive && input.conversation.status === "complete" && savIntakeSameSenderThread(input.conversation.data, messageId, input.message.fromEmail);
    const decision = decideIntakeRouting({ messageId, analysisWaiting: state !== "observed", ...(safeArchive ? { safeArchive } : {}), ...(zeroToValidate ? { zeroToValidate: true } : {}),
      ...(zeroToValidate && identifyAndRoute ? { identifyAndRoute: true } : {}),
      model, plan: intakeRoutingPlanFacts(payload.plan),
      thread: { conversationLength: input.conversation.status === "complete" ? input.conversation.data.length : Number.POSITIVE_INFINITY,
        ticketId: lease.threadTicketId ?? null, quotedReply, ...(zeroToValidate ? { supportReply } : {}), ...(sameSenderThread ? { sameSenderThread } : {}),
        humanContext: Boolean(input.message.operatorInformation || input.humanResolution || input.priorRequestReview || lease.run.humanChoiceCiphertext) } });
    payload.routing = { ...decision, mode, performed: false };
    console.info(savIntakeRoutingLogLine(mode, decision));
  } catch { delete payload.routing; }
}

function attachmentFailureReason(reason:string|undefined,uncertain:boolean):import("../attachment-contract").SavAttachmentObservation["reason"] {
  if(uncertain)return "outcome_uncertain";
  if(reason==="SAV_INTAKE_MODEL_OUTPUT_REJECTED")return "validation_failed";
  if(reason?.includes("BUDGET"))return "budget_exhausted";
  if(reason?.includes("TIMEOUT"))return "timeout";
  if(reason?.includes("CONTEXT")||reason?.includes("REVALIDATION"))return "context_changed";
  return reason?"provider_failed":"context_incomplete";
}

/** SAV-92: the request quotes of the current reader's validated analysis, kept beside the accepted record (the reader drops them before the engine). Passive:
 * a malformed value captures nothing, and the latest validated analysis of the message wins (a repair replaces an earlier answer). Inherited requests are
 * not kept: their words belong to an older message. */
function captureRequestQuotes(payload: IntakeRuntimePayload, evidence: IntakeValidatedEvidence) {
  if (evidence.reader !== "current" || evidence.kind !== "analysis") return;
  const value = evidence.value as { messageId?: unknown; requests?: unknown } | null;
  if (!value || typeof value.messageId !== "string" || !Array.isArray(value.requests)) return;
  const requests = value.requests.flatMap(row => {
    const request = row as { id?: unknown; quote?: unknown; originMessageId?: unknown } | null;
    return request && typeof request.id === "string" && typeof request.quote === "string" && request.quote.trim() && request.originMessageId === undefined
      ? [{ id: request.id, quote: request.quote }] : [];
  });
  payload.requestQuotes = { messageId: value.messageId, requests };
}
