import { unifiedCaseEntryOn } from "./smart-entry-switch";
import { currentCaseMail } from "./current-case-mail";
import type { SmartRefusal } from "./smart/smart-refusal-store";
import type { SmartHandoffRefusal } from "./investigation-record";
import { caseDecisionProposalSchema } from "./decision-contract";
import type { CaseModelTransportDiagnostic } from "./investigation-transport-diagnostic";
import { assessSavKnowledgeValidity, savRetrievalCardSizeFixOn, savRetrievalModelCard, type SavRetrievalCandidate } from "../request-retrieval";
import { SAV_CASE_ACCESS_BLOCK_ID, SAV_CASE_HOLDS_KEEPING_TIMERS, type CaseEvent, type CaseSnapshot, type KnowledgeRef, type SourceRef } from "./case-types";
import { buildCaseDecisionContext, type CaseDecisionContextProblem } from "./decision-context";
import { caseAccessScopeStamp, caseStampBlockId, readCaseAccessScope, type CaseAccessScopeStamp, type CaseBlockScope } from "./investigation-access-scope";
import { caseAdmissionStatus } from "./admission-policy";
import { caseOpenBlockId, caseOpenBlockIds, caseRequestBlockId } from "./case-blocks";
import { caseSmartSupportOpen, SAV_SMART_SUPPORT_STAMP } from "./smart-support-scope";
import type { CaseDecisionProposal, CaseDecisionBlockScopes, CaseDecisionRejection, CaseDecisionValidation } from "./decision-contract";
import { caseDecisionRefusalKinds, classifyCaseDecisionRefusal, type CaseDecisionRefusal, type CaseDecisionRefusalKind } from "./decision-recovery";
import { caseModelLoginHistory, validateCaseDecision } from "./decision-validator";
import { caseClosureItems, caseClosurePlan, type CaseClosureCheck, type CaseClosureItem, type CaseClosurePlan } from "./investigation-closure";
import { caseCallSignal, type CaseCallSignal, type CaseCallSignalConfig } from "./investigation-call-signal";
import { caseInvestigationGate, type CaseInvestigationGateReason } from "./investigation-gate";
import { caseReplyTriggerOf } from "./investigation-intent";
import type { CaseKnowledgeCoverage } from "./decision-contract";
import type { CaseKnowledgeRead, CaseKnowledgeRequestProblem } from "./investigation-knowledge";
import type { CaseQualificationUnavailable } from "./qualification-diagnostic";
import { caseIncidentBindings, caseTemporaryKnowledgeRequestTexts, prioritizeCaseIncidentKnowledge, revalidateIncidentContext } from "./investigation-incidents";
import { arrangeCaseMultiBlockKnowledge, arrangeCaseScopedKnowledge, caseScopedRecordCoverage, trimCaseScopedKnowledge, type CaseScopedKnowledge } from "./investigation-knowledge-ranking";
import { INCIDENT_RUNTIME_LIMIT, type IncidentContext, type IncidentRead, type IncidentReader, type TemporaryKnowledgeLookup } from "./investigation-incidents-contract";
import { caseCustomerContextUnavailable, caseCustomerSearchText, type CaseCustomerContext } from "./investigation-customer-context";
import { SAV_SMART_LIVE_SEARCH_LIMITATION, smartContinuationSearchText, smartProposalKnowledgeRefs } from "./smart/smart-live-search";
import { smartSearchPrecisionOn } from "../smart-search-precision";

/*
 * SAV-7 investigation in observation (local sub-lot 1). The flow only: every read, lease, model
 * call and write goes through ports whose real adapters do not exist yet (see the SAV-7 report).
 * There is deliberately no effect port: an observed decision can never send, write CRM or post.
 * No retry engine and no budget of its own: deferral, transient retry and uncertain usage belong to
 * the existing intake ledger and dispatcher, reached through the `callModel` adapter.
 * Calls are counted per input (Ugo, 27/10/2026): only a new customer message, or the case given back to the
 * agent, opens a new budget; a CRM note or a timer bumps the case version but not the count.
 * Resumption is bounded, never a reset: the calls already made for this input (read from the `progress`
 * port) count against the same ceiling, and an uncertain call blocks any new one until verified.
 * Every wait is stored with its reason and start time, so that no case can wait unseen (see investigation-waits).
 * The V2 pause is read again before every model call. The same refusal twice in a row stops the corrections.
 * A closure gets a second, independent reading before it is planned (investigation-closure).
 */

/** At most three calls per input, the ceiling given by SAV-7. The closure reading uses one of them. */
export const SAV_CASE_INVESTIGATION_MAX_CALLS = 3;

export type CaseInvestigationMode = "off" | "observe";
export type CaseInvestigationCallPurpose = "decision" | "resolution_check";

/** What the model adapter receives: the case read, the knowledge, and the rejections of the previous call. */
type PendingReview = { draft: string; refusalCodes: string[]; refusalsUsed: number };

export type CaseInvestigationModelRequest = {
  purpose: CaseInvestigationCallPurpose;
  caseId: string; caseVersion: number; inputKey: string; call: number;
  /** Ledger subject of this input (`sav-case:<case>:<input>`): the shared ledger caps its calls, so a run that
   * crashed after a call and lost its progress still cannot exceed the ceiling. */
  subjectKey: string;
  /** This call within the subject (`<subject>:call<n>`). */
  callKey: string;
  /** Whole case (`sav-case:<case>`): the shared ledger also caps the calls of one case over a sliding window, so a
   * customer who writes many messages cannot multiply the per-input ceiling without bound (Ugo, 28/10). */
  caseBudgetKey: string;
  snapshot: CaseSnapshot; events: readonly CaseEvent[]; knowledge: SavRetrievalCandidate[];
  customerReportedLogin?: ReturnType<typeof caseModelLoginHistory>;
  /** SAV-92: the customer's latest mail, a dated thread excerpt and V1's CRM snapshot, masked and bounded (`investigation-customer-context.ts`).
   * Data for the model, never an instruction; absent when no reader is wired (the pre-SAV-92 prompt, unchanged). */
  customerContext?: CaseCustomerContext;
  /** SAV-92 (multi-block): the block of each open request, set only when they belong to several blocks (the prompt then shows each request with its block). */
  requestBlocks?: Readonly<Record<string, string>>;
  /** Per open request: the cards retrieved for it, or why there are none (`selectCaseKnowledge`). Null when the
   * knowledge port gives a plain list. A request `no_applicable_knowledge` calls for a targeted question or a handoff. */
  coverage: CaseKnowledgeCoverage[] | null;
  /** Separately approved temporary context, bound to exact canonical SAV projections. Never a published/indexed card or an action grant. */
  temporaryIncidents?: IncidentContext;
  /** Internal ledger receipt only; never serialized into the model payload. Also binds an empty incident read. */
  temporaryIncidentContext?: { fingerprint: string; applicable: boolean };
  /** Codes, paths and our own fixed labels of the previous rejections; never free text from the model. */
  reviewBlockReply?: boolean;
  refusalsUsed?: number;
  pendingReview?: PendingReview;
  feedback: Array<Pick<CaseDecisionRejection, "code" | "label" | "path" | "detail"> & { kind: CaseDecisionRefusalKind }>;
  /** `resolution_check` only: the requests the decision closes, with the quoted customer words. */
  closure: CaseClosureItem[];
  /** SAV-96 B: set only by the first-mail path (a HubSpot ticket with no thread yet): the decision prompt adds the first-mail skill. Absent: unchanged. */
  firstMail?: true;
};

export type CaseInvestigationModelResult =
  /** Budget unavailable before dispatch: nothing was consumed. */
  | { status: "deferred" }
  /** `handoffRefusal`: SAV-217, beside the output (never in it, never stored by the ledger). */
  | { status: "ok"; output: unknown; handoffRefusal?: SmartHandoffRefusal }
  | { status: "context_unproven" }
  /** `uncertain`: the provider may have run it; it is verified, never repeated. */
  | { status: "failed"; uncertain: boolean; diagnostic?: CaseModelTransportDiagnostic; pendingReview?: PendingReview }
  | { status: "input_rejected"; diagnostic: CaseModelTransportDiagnostic }
  /** The shared ledger already holds every call allowed for this subject (calls whose results were lost in a
   * crash): nothing was dispatched, and no further call is possible for this input. */
  | { status: "subject_exhausted" }
  /** The case reached its ceiling for the window: nothing was dispatched, the input keeps its calls until `retryAt`. */
  | { status: "case_budget_exhausted"; retryAt: string };

export type CaseInvestigationRevisions = { rules: string; playbookId: string; model: string; prompt: string };

/** One line per model call, kept so that a refusal recovered by a correction stays measurable. */
export type CaseInvestigationAttempt =
  | { call: number; result: "validated"; outcome: CaseDecisionValidation["outcome"]; kinds: CaseDecisionRefusalKind[]; codes: string[]; refusalsUsed?: number }
  | { call: number; result: "checked"; plan: CaseClosurePlan }
  | { call: number; result: "failed"; refusalsUsed?: number; purpose: CaseInvestigationCallPurpose; uncertain: boolean; diagnostic?: CaseModelTransportDiagnostic };

/**
 * Why an investigation is not progressing. `usage_uncertain`: the last call may have run at the provider,
 * nothing new until the ledger has verified it. `technical_exhausted`: every allowed call failed, only a person
 * can unblock it. `paused`: the V2 pause stopped it between two calls. `decision_refused`: the decision stayed
 * refused after the allowed corrections; it goes to the team with its report, never left with the agent.
 * `context_invalid`: the decision context could not be built from the case; no generation call is made and a person
 * looks at it. `problem` is the closed reason code (never a raw message); `embeddingCalls` the embedding calls the
 * knowledge search of that run already sent, when known. `knowledge_changed` (B5): the knowledge revision moved, or
 * could not be read, after the search; nothing was called or recorded on it, and the next run searches again. Its
 * `problem` is `revision_moved` or `revision_unreadable`, never a revision id.
 */
export type CaseInvestigationWaitReason = "deferred_budget" | "case_budget" | "technical_wait" | "usage_uncertain" | "technical_exhausted" | "paused" | "decision_refused" | "context_invalid" | "knowledge_request_invalid" | "knowledge_changed";
export type CaseKnowledgeChangedProblem = "revision_moved" | "revision_unreadable";
export type CaseInvestigationWait = { reason: CaseInvestigationWaitReason; since: string; caseVersion: number; problem?: CaseDecisionContextProblem | CaseKnowledgeChangedProblem; embeddingCalls?: number; diagnostic?: CaseModelTransportDiagnostic;
  temporaryIncidentProblem?: "invalid" | "conflict" | "scope_limit" | "read_failed" };

/** Calls already made for one input, as stored between runs. No customer text beyond the last proposal. */
export type CaseInvestigationProgress = {
  modelCalls: number; attempts: CaseInvestigationAttempt[];
  /** Null while progressing; otherwise the current wait, kept with its first start time. */
  waiting: CaseInvestigationWait | null;
  /** Last model proposal and the version it was made on: re-validated on every run, never trusted as is. */
  proposal: { output: unknown; proposedOn: number; temporaryIncidentFingerprint?: string } | null;
  pendingReview?: PendingReview;
  last: CaseDecisionValidation | null;
  /** Second reading of the accepted closure, so that it is not paid twice. */
  closure: CaseClosureCheck | null;
  /** Case version the decision of this input was recorded at; after that, a run for the same input never calls. */
  recordedOn: number | null;
};

export type CaseInvestigationFlags = {
  /** The model found a finance/cancellation/sensitive request the intake classification missed: a V1 miss to count. */
  sensitiveFoundByModel: boolean;
  /** Never used for any future learning. */
  learningExcluded: boolean;
  /** Corrections stopped because the same refusal came back twice in a row. */
  sameRefusalRepeated: boolean;
  /** 30/11 (`SAV_V2_SMART_INVESTIGATE_FIRST`): the brain's draft stayed refused for a quality reason on a first contact; the fixed diagnostic question was decided instead. */
  firstContactQuestion?: true;
};

export type CaseInvestigationRecord = {
  caseId: string; caseVersion: number; inputKey: string; leaseToken: string; mode: "observe";
  validation: CaseDecisionValidation; refusal: CaseDecisionRefusal | null; closure: CaseClosureCheck | null;
  flags: CaseInvestigationFlags; attempts: CaseInvestigationAttempt[];
  modelCalls: number; revisions: CaseInvestigationRevisions;
  knowledge: Array<{ knowledgeId: string; contentVersionId: string }>;
  /** Provenance of the knowledge: the revision searched and, per request, what was found (null: plain list given). */
  knowledgeRevision: string | null;
  /** `limitations`: fixed codes only (why a request was `not_searched`, e.g. `subject_unavailable`), for the console. */
  coverage: Array<Pick<CaseKnowledgeCoverage, "requestId" | "status" | "knowledge" | "limitations">> | null;
  temporaryIncidents?: IncidentContext;
  /** Pilot ACCÈS: the scope this decision was validated under. Absent: no pilot scope (a pilot consumer then refuses it). */
  accessScope?: CaseAccessScopeStamp;
  /** SAV-92 (review of batch 2, finding 1): the requests of this mail left to the team when the decision was taken (`caseTeamPartRequests`). The team's notice
   * for them is keyed on this record's input and is never cancelled by a later mail, so the part reaches the team even after the admission in force moved on. */
  teamParts?: string[];
  /** SAV-92 (multi-block): every block scope this decision was validated under, sorted by block (`accessScope` is one of them). Absent: one block. */
  blockScopes?: CaseAccessScopeStamp[];
  /**
   * Decided while V2 actions were paused (the claim's reading under lock, or any reading during the run): this decision
   * may not become an effect while the pause lasts. It is a trace for the console and the executor, not a permission:
   * whoever acts re-reads the pause live (`assertSavAgentActionsAllowed`), since it may be set after the decision.
   */
  actionsPaused: boolean;
  /** P1 (Ugo 28/10, option c): calls of this case over the window, flagged above the threshold, never blocking. Null when not configured. */
  callSignal: CaseCallSignal | null;
  /**
   * Ugo (14/11): the validator refused the decision of this input at least twice (`SAV_CASE_REFUSALS_BEFORE_HANDOFF`): the case goes to the team with
   * the verified facts and the refusal reasons, through the existing handoff (owner transition + team notice), never a silent wait. Absent otherwise.
   * Never a customer effect. `codes`: the last refusal's closed codes.
   */
  refusalHandoff?: { reason: typeof SAV_CASE_REFUSAL_HANDOFF_REASON; refusals: number; codes: string[] };
  /** SAV-217: the real reason of a smart hand-over after a refused draft (`smartHandoffRefusalSchema`). Display only. Absent otherwise. */
  handoffRefusal?: SmartHandoffRefusal;
};

/** Validator refusals of one input after which the case is handed to the team instead of waiting (Ugo, 14/11). */
export const SAV_CASE_REFUSALS_BEFORE_HANDOFF = 2;
export const SAV_CASE_REFUSAL_HANDOFF_REASON = "decision_refused" as const;
/**
 * Whether a recorded refusal hands the case to the team: refused at least twice for this input. A stale read (the case moved: re-read, not a
 * failure) never does; a technical one is never recorded. Read from the stored attempts, so a resumed run counts the refusals of earlier runs.
 */
export function caseRefusalHandoff(refusal: CaseDecisionRefusal | null, attempts: readonly CaseInvestigationAttempt[], exhausted = false): CaseInvestigationRecord["refusalHandoff"] | undefined {
  if (!refusal || refusal.kind === "stale" || refusal.kind === "technical") return undefined;
  const refusals = attempts.findLast(row => row.result !== "checked")?.refusalsUsed ?? attempts.filter(row => row.result === "validated" && row.outcome === "needs_review").length;
  return refusals >= SAV_CASE_REFUSALS_BEFORE_HANDOFF || exhausted ? { reason: SAV_CASE_REFUSAL_HANDOFF_REASON, refusals, codes: [...refusal.codes] } : undefined;
}

export type CaseInvestigationPauseLevel = "running" | "actions_paused" | "fully_paused";
/** Fail closed: only these two levels let an analysis run. */
export const caseInvestigationAnalysisAllowed = (level: string) => level === "running" || level === "actions_paused";
const analysisAllowed = caseInvestigationAnalysisAllowed;

export type CaseInvestigationPorts = {
  handOffLegacyDraft?(snapshot: CaseSnapshot, events: readonly CaseEvent[], inputKey: string): Promise<boolean>;
  refused?: (draft: SmartRefusal) => Promise<void>;
  /** SAV-217: the real reason of a silent hand-over, read back from the trace of the call that proposed it (a resumed run). Never throws; null if unknown. */
  handoffRefusal?(call: { caseId: string; inputKey: string; call: number; caseVersion: number }): Promise<SmartHandoffRefusal | null>;
  /** Knowledge scope used for validity, as for intake retrieval. */
  scope: { locale: string; audience: string };
  /**
   * SAV agent pause for V2, with the levels of `sav-agent-pause.v1:v2` (`intake/agent-pause.ts`); an unreadable setting
   * must answer `fully_paused`, as that reader does. `actions_paused`: the analysis goes on, but no admission write and
   * no external effect; `fully_paused`: no claim, no call. Any other value is read as `fully_paused`.
   */
  pauseState(): Promise<CaseInvestigationPauseLevel>;
  readCase(caseId: string): Promise<{ snapshot: CaseSnapshot; events: CaseEvent[] } | null>;
  /** Revision of the approved admission policy, null when none is approved (then nobody is admitted). The freshness
   * rule itself is pole A's `caseAdmissionStatus`, applied here to the snapshot and again under lock by the claim. */
  admissionPolicyRevision(): Promise<string | null>;
  /**
   * Q10 (Ugo, 28/10): after a new input, the admission is re-evaluated automatically by the approved rules, with no
   * repeated human validation (pole A `reevaluateCaseAdmission` on `snapshot.version`). The qualification comes from
   * approved rules only, never from a model output: this port receives no proposal. A case they do not admit (sensitive,
   * out of scope, unproven) is withdrawn to the team by pole A with its reason. Called only for an agent-owned case
   * staled by a newer input: a human owner stays human, a policy change is the sweep's (`investigation-policy-sweep.ts`).
   * `handed_off`: no approved rule qualifies this input, so it is out of the agent's scope: the port handed the case to
   * the team (`out_of_scope`) instead of leaving it with the agent, stale and unseen. `version_moved`: re-queue.
   * `qualification_unavailable` (B5, OBS1): the approved rules could not run (the qualification threw): a technical
   * gap, never « unqualified »; nothing was written, no handoff, and the case is retried on a later run. `unavailable`
   * (B7): the same, with pole A6's closed fields when A6 typed the refusal (null otherwise).
   */
  reevaluateAdmission(snapshot: CaseSnapshot): Promise<"reevaluated" | "handed_off" | "version_moved" | "qualification_unavailable" | { unavailable: CaseQualificationUnavailable | null }>;
  /**
   * SAV-187: a case the agent still owns although its gate is closed as sensitive (an earlier release's mixed admission, `admitted_smart_mixed`, read by this code)
   * goes to the team once, with no model call, instead of staying with the agent untreated. `version_moved`: re-queue. Absent: nothing is written (as before).
   */
  handOffSensitive?(snapshot: CaseSnapshot): Promise<"handed_off" | "version_moved">;
  /** Exclusive lease on this case version (pole A `claimCaseForDecision`), or why it was refused. */
  /** `actionsPaused`: pole A's own pause reading, under the case lock, when it granted the claim. */
  claim(caseId: string, caseVersion: number): Promise<{ token: string; actionsPaused: boolean } | { refused: CaseInvestigationClaimRefusal; retryAt?: string }>;
  release(caseId: string, token: string): Promise<void>;
  /**
   * Published, applicable knowledge for the case: a plain list, or the per-request selection (`selectCaseKnowledge`).
   * `unavailable` (search down, revision moving): a technical wait, no model call; a failed search is never an absence.
   * `stopped` (budgeted search): the pause, the owner, a newer version, the budget or an uncertain paid call stopped it
   * before or instead of an embedding call. `context.inputKey` is the input the search is paid for.
   */
  knowledge(snapshot: CaseSnapshot, context?: { inputKey: string; customerWords?: string | null; lexicalRecall?: boolean; deferToSmart?: boolean }): Promise<SavRetrievalCandidate[] | CaseKnowledgeRead>;
  /**
   * SAV-92: the customer's own context, read from what V1 stored (mails, CRM snapshot), masked and bounded. Must not throw; if it does, the
   * run goes on with a context that says it could not be read. Absent: no context, no customer-words query (pre-SAV-92 behaviour).
   * `customerWords` (its latest message) is also the knowledge search's second query.
   */
  customerContext?(snapshot: CaseSnapshot, events: readonly CaseEvent[]): Promise<CaseCustomerContext>;
  /** Concrete canonical projection reader in the runtime. Absent preserves the legacy no-incident flow. */
  temporaryIncidents?: IncidentReader;
  temporaryKnowledge?: TemporaryKnowledgeLookup;
  /** Texts of these customer messages keyed `type:id`, for resolution quote checks; an unreadable one is simply absent. */
  customerTexts(caseId: string, refs: SourceRef[]): Promise<Record<string, string>>;
  revisions(): Promise<CaseInvestigationRevisions>;
  callModel(request: CaseInvestigationModelRequest): Promise<CaseInvestigationModelResult>;
  /** Calls already made for this input; a new input starts empty. Saved after every call and every wait. */
  progress: {
    load(caseId: string, inputKey: string): Promise<CaseInvestigationProgress | null>;
    save(caseId: string, inputKey: string, progress: CaseInvestigationProgress): Promise<void>;
  };
  /** Stores the observed decision, idempotent per case version. Never moves the case to `acting`, never plans an effect. */
  record(record: CaseInvestigationRecord): Promise<void>;
  now(): Date;
  /** P1 (option c): window and threshold of the per-case call signal; absent, nothing is measured. Never stops a call. */
  callSignal?: CaseCallSignalConfig;
  /**
   * Ugo (31/10): a ticket a person owns is not handled by V2, and a new mail does not free it. The HubSpot owner of the
   * case's ticket, read just now, outside any database lock: `v2` (the configured V2 owner), `human`, `none`, or
   * `unknown`. Read before any write or lease on an agent case, again once the lease is held (before any search), before
   * every model call and before the decision is recorded. Only `v2` lets the run go on: an absent port, a failed read and any other answer stop it.
   * A change made in HubSpot just after a read is not seen by that read; the effect executor keeps its own fence.
   */
  readTicketOwner?(snapshot: CaseSnapshot): Promise<CaseInvestigationTicketOwner>;
  /**
   * Pilot ACCÈS (3/11): the approved scope of sources that may support what is shown to the customer
   * (`investigation-access-scope.ts`), read once per run and bound to the admission policy in force. When wired, this is
   * the pilot: `access` is the only admissible family, so a case with any other open request, or with no valid scope, is
   * refused before any lease, search or call, and every source shown to the customer is checked against the scope.
   * Not wired: unchanged (the runtime wires it closed by default).
   */
  accessScope?(): Promise<unknown>;
  /**
   * SAV-123 (N8): true while `SAV_V2_ENTRY_SMART=on`. A case admitted by the smart entry whose open requests are all of the smart block
   * (`caseSmartSupportOpen`) is then decided without a pilot scope (the smart brain has no source list): the validator's general checks apply, and the
   * decision carries the smart stamp (`smart-support-scope.ts`), in force only while the switch is on. Absent or false: unchanged.
   */
  smartSupport?(): boolean;
  smartAutonomy?(): boolean;
  /**
   * Scope-first knowledge (11/11): the block's scope sources the search did not return, read at their exact version (the knowledge base's
   * active version only; the runner keeps a card only if it is that exact version and valid now). Absent: only retrieved scope cards are sent.
   */
  readScopeCards?(refs: KnowledgeRef[]): Promise<SavRetrievalCandidate[]>;
  /**
   * Live search (26/11): the smart brain's live search (`SAV_V2_SMART_LIVE_SEARCH=on`, read by `on` at each run). On a smart case only: the first search also reads
   * the exchange before the latest reply (`smartContinuationSearchText`), and the cards `chercher_fiches` found during a call (`take`, by call key)
   * join the knowledge once read again here at their exact version (`readScopeCards`). Absent or off: unchanged.
   */
  smartLiveSearch?: Readonly<{ on(): boolean; take(callKey: string): KnowledgeRef[] }>;
  /** The model transport's own preflight (no network, no cost): used only to drop out-of-scope cards before a request too large to send. */
  preflight?(request: CaseInvestigationModelRequest): CaseModelTransportDiagnostic | null;
  /**
   * SAV-96 B: the input of a case opened from a HubSpot ticket with no thread (`threadless-first-mail.ts`), or null when it has none any more.
   * Given, it REPLACES the customer-mail input (`latestInvestigationInput`) and the "admission names the latest mail" check: the ticket's own
   * stored event is the input, its text the only customer text. Absent: unchanged.
   */
  threadlessInput?(snapshot: CaseSnapshot, events: readonly CaseEvent[]): Readonly<{ inputKey: string; sourceRef: SourceRef }> | null;
};

/**
 * `busy`: another worker holds the case or its version moved. `settling`: a customer message was recorded less than
 * 5 minutes ago (pole A quiet period), retried at `retryAt`. `paused`: the V2 pause. `admission`: the store refused the
 * admission it re-checks under lock (input newer, policy changed...): the case stays with the team until re-evaluated.
 * None of them is stored as a wait: each is read live from the case or the pause.
 */
export type CaseInvestigationClaimRefusal = "busy" | "settling" | "paused" | "admission";

export type CaseInvestigationTicketOwner = "v2" | "human" | "none" | "unknown";

export type CaseInvestigationOwnerStop = { reason: "ticket_owner_human" | "ticket_owner_unverified"; detail: string };

export type CaseInvestigationSkipReason = CaseInvestigationGateReason | "no_customer_input" | CaseInvestigationOwnerStop["reason"] | "pilot_family_not_access" | "access_scope_missing"
  /** Treatment blocks (11/11): the case's block (other than Access) has no valid scope for the policy in force, or one of another family. */
  | "block_scope_missing"
  | "admission_not_current_input" | "legacy_reply_handed_off";

/** Fail closed: only a read that answers the V2 owner lets the run go on. */
export async function ticketOwnerStop(ports: Pick<CaseInvestigationPorts, "readTicketOwner">, snapshot: CaseSnapshot): Promise<CaseInvestigationOwnerStop | null> {
  if (!ports.readTicketOwner) return { reason: "ticket_owner_unverified", detail: "owner_read_unavailable" };
  let owner: unknown;
  try { owner = await ports.readTicketOwner(snapshot); } catch { return { reason: "ticket_owner_unverified", detail: "owner_read_failed" }; }
  if (owner === "v2") return null;
  if (owner === "human") return { reason: "ticket_owner_human", detail: "human" };
  return { reason: "ticket_owner_unverified", detail: owner === "none" || owner === "unknown" ? owner : "owner_read_invalid" };
}

export type CaseInvestigationReport =
  | { status: "off" | "case_missing"; caseId: string; modelCalls: 0 }
  | { status: "claim_refused"; caseId: string; reason: Exclude<CaseInvestigationClaimRefusal, "paused">; retryAt?: string; modelCalls: 0 }
  /** Before the first read, or between two calls of a running investigation. */
  | { status: "paused"; caseId: string; modelCalls: number }
  | { status: "skipped"; caseId: string; caseVersion: number; reason: CaseInvestigationSkipReason; detail?: string; modelCalls: 0 }
  /** The ticket left the V2 owner (or could not be read) during the run: no further call, nothing recorded, calls already made kept. */
  | { status: "ticket_owner_stop"; caseId: string; caseVersion: number; reason: CaseInvestigationOwnerStop["reason"]; detail: string; modelCalls: number }
  | { status: "context_invalid"; caseId: string; caseVersion: number; problem: CaseDecisionContextProblem; detail?: string; modelCalls: 0; embeddingCalls?: number }
  | { status: "knowledge_request_invalid"; caseId: string; caseVersion: number; problem: CaseKnowledgeRequestProblem; modelCalls: number }
  /** No attempt consumed when the first call was deferred. */
  | { status: "deferred_budget"; caseId: string; caseVersion: number; modelCalls: number }
  /** The case-wide ceiling of the window is reached: no call consumed, automatic retry from `retryAt`. */
  | { status: "case_budget_exhausted"; caseId: string; caseVersion: number; retryAt: string; modelCalls: number }
  | { status: "technical_wait" | "usage_uncertain" | "technical_exhausted"; caseId: string; caseVersion: number; modelCalls: number }
  /** A newer case version appeared during the investigation: nothing recorded, to be re-queued. */
  | { status: "stale_requeue"; caseId: string; caseVersion: number; currentVersion: number | null; modelCalls: number }
  /** OBS1: the qualification threw before any claim; nothing written (`persisted: false`), retried later. */
  | { status: "qualification_unavailable"; caseId: string; caseVersion: number; admissionInputVersion: number; inputKey: string | null; persisted: false; modelCalls: 0;
      /** B7: pole A6's closed refusal, when A6 typed it and it names this read; null otherwise (generic gap). */
      qualification: CaseQualificationUnavailable | null }
  /** The knowledge moved since the search (null: unreadable): no call on it, nothing recorded on it; the next pass searches again. */
  | { status: "knowledge_requeue"; caseId: string; caseVersion: number; searchedRevision: string; currentRevision: string | null; modelCalls: number }
  /** A recorded decision's incident proof changed: its immutable receipt stays, a person reviews the held reply. */
  | { status: "incident_context_review"; caseId: string; caseVersion: number; modelCalls: number }
  | { status: "recorded"; caseId: string; caseVersion: number; outcome: CaseDecisionValidation["outcome"]; refusal: CaseDecisionRefusal | null; closure: CaseClosurePlan | null; modelCalls: number; actionsPaused: boolean; callSignal: CaseCallSignal | null }
  /** The decision of this input was already recorded: re-checked on today's read, no call, nothing written. A timer or a
   * CRM note can run the investigation again, never pay for it. `outcome` is today's re-check, for information only:
   * the effect executor re-checks again before any effect (SAV-10), discounting changes the decision itself caused. */
  | { status: "already_recorded"; caseId: string; caseVersion: number; recordedOn: number; outcome: CaseDecisionValidation["outcome"]; modelCalls: number };

type Dispatched = { output: unknown; handoffRefusal?: SmartHandoffRefusal } | { stop: CaseInvestigationReport } | { lastCallFailed: true };

export async function runCaseInvestigation(caseId: string, mode: CaseInvestigationMode, ports: CaseInvestigationPorts): Promise<CaseInvestigationReport> {
  // Off means off: not even a read.
  if (mode !== "observe") return { status: "off", caseId, modelCalls: 0 };
  const pauseAtStart = await ports.pauseState();
  if (!analysisAllowed(pauseAtStart)) return { status: "paused", caseId, modelCalls: 0 };
  let actionsPaused = pauseAtStart === "actions_paused";
  let read = await ports.readCase(caseId);
  if (!read) return { status: "case_missing", caseId, modelCalls: 0 };
  const policyRevision = await ports.admissionPolicyRevision();
  // Exclusions and admission before any lease, retrieval or model call.
  let admission = caseAdmissionStatus(read.snapshot, policyRevision);
  const autonomy = ports.smartAutonomy?.() === true;
  let gate = caseInvestigationGate(read.snapshot, admission);
  // Q10: one automatic re-evaluation per run, only when a newer input is the sole reason the gate is closed (the
  // sensitive and owner reasons come first in the gate), then a fresh read. Not while actions are paused: the pause
  // contract stops admission writes too, so the case stays visibly stale until the pause ends.
  // Pilot (review d70a, contract A-B): an open gate on an admission decided for an older mail (a customer return that copied the
  // former qualification) is stale too; the latest mail is qualified again, its own words deciding, before anything answers it.
  const namesLatest = (snapshot: CaseSnapshot, events: readonly CaseEvent[]) =>
    ports.threadlessInput ? ports.threadlessInput(snapshot, events) !== null : caseAdmissionNamesLatestInput(snapshot, events);
  const pilotStale = Boolean(ports.accessScope) && gate.open && !namesLatest(read.snapshot, read.events);
  const reevaluate = ((!gate.open && gate.reason === "admission_stale" && gate.detail === "input_newer") || pilotStale) && !actionsPaused;
  // Ugo (31/10): the ticket's owner is read before anything is done on an agent case, the re-evaluation write included.
  // Nothing is written on a stop: taking the case from the agent is the CRM observation's.
  if (gate.open || reevaluate) {
    const stop = await ticketOwnerStop(ports, read.snapshot);
    if (stop) return { status: "skipped", caseId, caseVersion: read.snapshot.version, ...stop, modelCalls: 0 };
  }
  if (reevaluate) {
    const reevaluated = await ports.reevaluateAdmission(read.snapshot);
    if (reevaluated === "version_moved") return { status: "claim_refused", caseId, reason: "busy", modelCalls: 0 };
    // Before any claim there is no fenced write for B: the gap is reported, typed and closed, and not persisted (INTERFACE_OBS1).
    if (reevaluated === "qualification_unavailable" || typeof reevaluated === "object") {
      const inputKey = latestInvestigationInput(read.events), view = typeof reevaluated === "object" ? reevaluated.unavailable : null;
      // A6's fields are kept only when they name this very read (same admission input version and input key): never two inputs mixed.
      const qualification = view && view.inputVersion === read.snapshot.admissionInputVersion && view.inputKey === inputKey
        ? { code: view.code, nature: view.nature, inputKey: view.inputKey, inputVersion: view.inputVersion, causeCode: view.causeCode } : null;
      return { status: "qualification_unavailable", caseId, caseVersion: read.snapshot.version, admissionInputVersion: read.snapshot.admissionInputVersion,
        inputKey, persisted: false, modelCalls: 0, qualification };
    }
    // Re-admitted, withdrawn by pole A or handed to the team: the fresh read says which.
    read = await ports.readCase(caseId);
    if (!read) return { status: "case_missing", caseId, modelCalls: 0 };
    admission = caseAdmissionStatus(read.snapshot, policyRevision);
    gate = caseInvestigationGate(read.snapshot, admission);
  }
  const { snapshot, events } = read, caseVersion = snapshot.version;
  // SAV-187: never left with the agent in silence. The ticket's owner is read first, as before any write on an agent case; not while actions are paused.
  if (!gate.open && gate.reason === "excluded_sensitive" && snapshot.owner === "agent" && !actionsPaused && ports.handOffSensitive) {
    const stop = await ticketOwnerStop(ports, snapshot);
    if (stop) return { status: "skipped", caseId, caseVersion, ...stop, modelCalls: 0 };
    if (await ports.handOffSensitive(snapshot) === "version_moved") return { status: "claim_refused", caseId, reason: "busy", modelCalls: 0 };
  }
  if (!gate.open) return { status: "skipped", caseId, caseVersion, reason: gate.reason, ...(gate.detail === undefined ? {} : { detail: gate.detail }), modelCalls: 0 };
  const threadless = ports.threadlessInput ? ports.threadlessInput(snapshot, events) : null;
  const inputKey = ports.threadlessInput ? threadless?.inputKey ?? null : latestInvestigationInput(events);
  if (!inputKey) return { status: "skipped", caseId, caseVersion, reason: "no_customer_input", modelCalls: 0 };
  // Pilot ACCÈS (ROOT 3/11): `access` is the only admissible family, whatever the policy admits, and its sources are never
  // widened; then no approved scope for the policy in force, no search (the scope is the proof its answers stay low risk).
  let accessScope: CaseBlockScope | undefined;
  let blockScopes: CaseDecisionBlockScopes | undefined;
  const smartCase = ports.smartSupport?.() === true && caseSmartSupportOpen(snapshot, autonomy ? events : undefined);
  if (smartCase) {
    if (ports.accessScope && !namesLatest(snapshot, events)) return { status: "skipped", caseId, caseVersion, reason: "admission_not_current_input", modelCalls: 0 };
  } else if (ports.accessScope) {
    if (!namesLatest(snapshot, events)) return { status: "skipped", caseId, caseVersion, reason: "admission_not_current_input", modelCalls: 0 };
    // Treatment blocks (11/11): a case whose open requests all belong to ONE other block is checked against that block's own scope, of its
    // own family. Anything else (Access, no request, a request without a block) keeps the Access pilot's checks, unchanged.
    // SAV-92 (15/11): open requests of SEVERAL blocks (each one named by its admission) are decided together, each block on its own scope, all read now.
    const blockId = caseOpenBlockId(snapshot), blockIds = caseOpenBlockIds(snapshot);
    if (blockIds.length > 1 && !blockIds.includes(null)) {
      const scopes: Record<string, CaseBlockScope> = {}, requestBlocks: Record<string, string> = {};
      for (const id of blockIds as string[]) {
        const scope = await readCaseAccessScope(() => ports.accessScope!(), policyRevision, id);
        if (!scope.ok) return { status: "skipped", caseId, caseVersion, reason: "block_scope_missing", detail: `${id}:${scope.problem}`, modelCalls: 0 };
        scopes[id] = scope.scope;
      }
      for (const row of snapshot.body.openRequests.filter(request => request.status === "open")) {
        const id = caseRequestBlockId(snapshot, row)!;
        if (row.family !== scopes[id]!.family) return { status: "skipped", caseId, caseVersion, reason: "block_scope_missing", detail: `${id}:scope_family_mismatch`, modelCalls: 0 };
        requestBlocks[row.id] = id;
      }
      blockScopes = { scopes, requestBlocks };
      // The pilot flag and the record's primary stamp: Access when it is one of the blocks, else the first block. Every block's stamp is recorded too.
      accessScope = scopes[SAV_CASE_ACCESS_BLOCK_ID] ?? scopes[blockIds[0]!]!;
    } else if (blockId !== null && blockId !== SAV_CASE_ACCESS_BLOCK_ID) {
      const scope = await readCaseAccessScope(() => ports.accessScope!(), policyRevision, blockId);
      if (!scope.ok) return { status: "skipped", caseId, caseVersion, reason: "block_scope_missing", detail: `${blockId}:${scope.problem}`, modelCalls: 0 };
      if (snapshot.body.openRequests.some(row => row.status === "open" && row.family !== scope.scope.family))
        return { status: "skipped", caseId, caseVersion, reason: "block_scope_missing", detail: `${blockId}:scope_family_mismatch`, modelCalls: 0 };
      accessScope = scope.scope;
    } else {
      const others = [...new Set(snapshot.body.openRequests.filter(row => row.status === "open" && row.family !== "access").map(row => row.family))].sort();
      if (others.length) return { status: "skipped", caseId, caseVersion, reason: "pilot_family_not_access", detail: others.join(","), modelCalls: 0 };
      const scope = await readCaseAccessScope(() => ports.accessScope!(), policyRevision);
      if (!scope.ok) return { status: "skipped", caseId, caseVersion, reason: "access_scope_missing", detail: scope.problem, modelCalls: 0 };
      accessScope = scope.scope;
    }
  }

  if (smartCase && !actionsPaused && await ports.handOffLegacyDraft?.(snapshot, events, inputKey))
    return { status: "skipped", caseId, caseVersion, reason: "legacy_reply_handed_off", modelCalls: 0 };
  const lease = await ports.claim(caseId, caseVersion);
  if ("refused" in lease) {
    if (lease.refused === "paused") return { status: "paused", caseId, modelCalls: 0 };
    return { status: "claim_refused", caseId, reason: lease.refused, ...(lease.retryAt === undefined ? {} : { retryAt: lease.retryAt }), modelCalls: 0 };
  }
  // Pole A read the pause under the case lock: its answer wins over the earlier unlocked reading.
  if (lease.actionsPaused) actionsPaused = true;
  try {
    // The owner may have changed while the lease was taken: no search, text read or progress either, the lease is released.
    const leaseOwnerStop = await ticketOwnerStop(ports, snapshot);
    if (leaseOwnerStop) return { status: "ticket_owner_stop", caseId, caseVersion, ...leaseOwnerStop, modelCalls: 0 };
    // The stored progress is read before the search: an uncertain call is verify-only and pays no embedding either.
    const prior = await ports.progress.load(caseId, inputKey);
    let modelCalls = prior?.modelCalls ?? 0;
    const attempts = [...(prior?.attempts ?? [])];
    if (smartCase && !actionsPaused && prior?.recordedOn === null && prior.waiting?.reason === "technical_exhausted") {
      await ports.progress.save(caseId, inputKey, prior);
      return { status: "technical_exhausted", caseId, caseVersion, modelCalls };
    }
    if (prior?.waiting?.reason === "usage_uncertain") return { status: "usage_uncertain", caseId, caseVersion, modelCalls };
    // A wait keeps the time it started, so a case retried every hour still shows how long it has been stuck.
    const wait = (reason: CaseInvestigationWaitReason, extra: Pick<CaseInvestigationWait, "problem" | "embeddingCalls" | "diagnostic" | "temporaryIncidentProblem"> = {}): CaseInvestigationWait =>
      ({ reason, since: prior?.waiting?.since ?? ports.now().toISOString(), caseVersion, ...extra });
    // The stored progress is kept as is (proposal, calls); after a recorded decision nothing is written over it.
    const keep = async (waiting: CaseInvestigationWait) => {
      if (prior?.recordedOn == null) await ports.progress.save(caseId, inputKey, { modelCalls, attempts, waiting,
        ...(prior?.pendingReview ? { pendingReview: prior.pendingReview } : {}),
        proposal: prior?.proposal ?? null, last: prior?.last ?? null, closure: prior?.closure ?? null, recordedOn: null });
    };
    // SAV-92: read before the search, whose second query is the customer's own words. A failed read never stops the case.
    const customerContext = ports.customerContext
      ? await Promise.resolve().then(() => ports.customerContext!(snapshot, events)).catch(() => caseCustomerContextUnavailable()) : undefined;
    const liveSearch = smartCase && ports.smartLiveSearch?.on() === true ? ports.smartLiveSearch : null;
    const deferToSmart = Boolean(liveSearch) && smartSearchPrecisionOn();
    const customerWords = deferToSmart ? null : (liveSearch ? smartContinuationSearchText(customerContext) : null) ?? caseCustomerSearchText(customerContext);
    // 25/11: the smart brain's case (no block scope) keeps the cards its words hold when the floor would leave it none (`selectCaseKnowledge`).
    const fetched = await ports.knowledge(snapshot, { inputKey, ...(customerWords ? { customerWords } : {}),
      ...(deferToSmart ? { deferToSmart: true } : smartCase ? { lexicalRecall: true } : {}) });
    if (!Array.isArray(fetched) && fetched.status === "stopped") {
      const stop = fetched.stop;
      switch (stop.reason) {
        case "knowledge_owner_stop": return { status: "ticket_owner_stop", caseId, caseVersion, ...stop.owner, modelCalls };
        case "knowledge_stale": return { status: "stale_requeue", caseId, caseVersion, currentVersion: stop.currentVersion, modelCalls };
        case "knowledge_paused": await keep(wait("paused")); return { status: "paused", caseId, modelCalls };
        case "knowledge_budget_deferred": await keep(wait("deferred_budget")); return { status: "deferred_budget", caseId, caseVersion, modelCalls };
        case "knowledge_usage_uncertain": await keep(wait("usage_uncertain")); return { status: "usage_uncertain", caseId, caseVersion, modelCalls };
        case "knowledge_calls_exhausted": await keep(wait("technical_exhausted")); return { status: "technical_exhausted", caseId, caseVersion, modelCalls };
        // Another run holds the embedding key under a live lease: nothing was sent by this one, which tries again later.
        case "knowledge_busy": await keep(wait("technical_wait")); return { status: "technical_wait", caseId, caseVersion, modelCalls };
        // A search asked outside its bounds: refused before any cost; a defect of the caller, so a person looks at it.
        case "knowledge_request_invalid": await keep(wait("knowledge_request_invalid")); return { status: "knowledge_request_invalid", caseId, caseVersion, problem: stop.problem, modelCalls };
      }
    }
    const selection = Array.isArray(fetched) ? { revision: null, cards: fetched, coverage: null } : fetched.status === "ready" ? fetched.selection : null;
    if (!selection) {
      // A search outage is a technical wait, never a gap of knowledge nor a call.
      await keep(wait("technical_wait"));
      return { status: "technical_wait", caseId, caseVersion, modelCalls };
    }
    let knowledge = selection.cards, coverage = selection.coverage;
    // Scope-first, ranked, filtered by relevance (K3, 12/11): on a pilot block, its relevant scope cards first and its template card always
    // (read at its exact version when the search missed it), then the other cards only when relevant (`investigation-knowledge-ranking.ts`).
    // No block scope: unchanged.
    let scoped: CaseScopedKnowledge | null = null;
    if (accessScope && coverage) {
      const pool = "pool" in selection ? selection.pool ?? [] : [];
      const returned = (source: { knowledgeId: string; contentVersionId: string }) => [...knowledge, ...pool.map(entry => entry.card)]
        .some(card => card.id === source.knowledgeId && card.contentVersionId === source.contentVersionId);
      // Only the template is read when the search did not return it: another scope card the search never returned is not relevant.
      const sources = blockScopes ? Object.values(blockScopes.scopes).flatMap(scope => scope.sources) : accessScope.sources;
      const missing = [...new Map(sources.filter(source => source.use === "answer" && source.firstReply !== undefined && !returned(source))
        .map(source => [`${source.knowledgeId}:${source.contentVersionId}`, { knowledgeId: source.knowledgeId, contentVersionId: source.contentVersionId }])).values()];
      let fetchedCards: SavRetrievalCandidate[] = [];
      if (missing.length && ports.readScopeCards) {
        try {
          const read = await ports.readScopeCards(missing), at = ports.now();
          fetchedCards = read.filter(card => missing.some(ref => ref.knowledgeId === card.id && ref.contentVersionId === card.contentVersionId)
            && assessSavKnowledgeValidity(card, ports.scope.locale, ports.scope.audience, at).eligible)
            // SAV_RETRIEVAL_CARD_SIZE_FIX on: an exact scope read is bounded like a retrieved card, never sent raw.
            .map(card => savRetrievalCardSizeFixOn() ? savRetrievalModelCard(card) : card);
        } catch {
          // An unread scope source is never silently left out: the case waits, nothing is sent.
          await keep(wait("technical_wait"));
          return { status: "technical_wait", caseId, caseVersion, modelCalls };
        }
      }
      const arrangement = { cards: knowledge, coverage, relevance: "relevance" in selection ? selection.relevance ?? [] : [], fetched: fetchedCards,
        pool, blockOf: (row: CaseKnowledgeCoverage) => caseRequestBlockId(snapshot, { id: row.requestId, family: row.family }) };
      scoped = blockScopes ? arrangeCaseMultiBlockKnowledge({ ...arrangement, scopes: blockScopes.scopes }) : arrangeCaseScopedKnowledge({ ...arrangement, scope: accessScope });
      knowledge = scoped.knowledge; coverage = scoped.coverage;
    }
    let temporaryIncidents: IncidentContext | undefined;
    if (ports.temporaryIncidents) {
      // SAV-92 (multi-block): each request's bindings under its own block's scope only.
      const bindings = blockScopes && coverage ? Object.entries(blockScopes.scopes).flatMap(([id, scope]) => caseIncidentBindings(snapshot, knowledge,
        coverage!.filter(row => blockScopes!.requestBlocks[row.requestId] === id), scope, ports.scope.locale, ports.scope.audience, ports.now()))
        : caseIncidentBindings(snapshot, knowledge, coverage, accessScope, ports.scope.locale, ports.scope.audience, ports.now());
      const texts = caseTemporaryKnowledgeRequestTexts(snapshot);
      let extraCards: SavRetrievalCandidate[] = [];
      let read: IncidentRead;
      try {
        if (scoped && accessScope && texts.size && ports.temporaryKnowledge && ports.readScopeCards) {
          const candidates = scoped.coverage.flatMap(row => {
            const scope = blockScopes ? blockScopes.scopes[blockScopes.requestBlocks[row.requestId]!] : accessScope;
            if (!scope || row.family !== scope.family || !texts.has(row.requestId)) return [];
            return scope.sources.filter(ref => ref.use === "answer").map(({ knowledgeId, contentVersionId }) => (
              { requestId: row.requestId, family: row.family, knowledgeId, contentVersionId }));
          });
          const matchRef = (a: KnowledgeRef, b: KnowledgeRef) => a.knowledgeId === b.knowledgeId && a.contentVersionId === b.contentVersionId;
          const matches = (await ports.temporaryKnowledge(candidates, ports.now(), texts))
            .filter(match => !bindings.some(bound => bound.requestId === match.requestId && matchRef(bound, match)));
          if (matches.length > INCIDENT_RUNTIME_LIMIT) throw Error("SAV_TEMPORARY_KNOWLEDGE_SCOPE_LIMIT");
          const refs = [...new Map(matches.map(({ knowledgeId, contentVersionId }) => [`${knowledgeId}:${contentVersionId}`, { knowledgeId, contentVersionId }])).values()];
          if (refs.length) extraCards = (await ports.readScopeCards(refs)).filter(card =>
            assessSavKnowledgeValidity(card, ports.scope.locale, ports.scope.audience, ports.now()).eligible);
          bindings.push(...matches.filter(match => extraCards.some(card => card.id === match.knowledgeId && card.contentVersionId === match.contentVersionId)));
        }
        read = await ports.temporaryIncidents(bindings, ports.now(), texts);
      } catch (error) {
        read = { ok: false, problem: error instanceof Error && error.message === "SAV_TEMPORARY_KNOWLEDGE_SCOPE_LIMIT" ? "scope_limit" : "read_failed" };
      }
      if (!read.ok) { await keep(wait("technical_wait", { temporaryIncidentProblem: read.problem })); return { status: "technical_wait", caseId, caseVersion, modelCalls }; }
      temporaryIncidents = read.context;
      if (scoped && temporaryIncidents.entries.some(entry => entry.priority)) {
        scoped = prioritizeCaseIncidentKnowledge(scoped, temporaryIncidents, extraCards);
        knowledge = scoped.knowledge; coverage = scoped.coverage;
      }
    }
    const incidentFingerprint = temporaryIncidents?.fingerprint;
    // A cached proposal was generated on THIS exact incident context, never on a newly approved/revoked replacement.
    const staleIncidentProposal = prior?.proposal?.temporaryIncidentFingerprint !== undefined
      ? prior.proposal.temporaryIncidentFingerprint !== incidentFingerprint : Boolean(temporaryIncidents?.entries.length);
    if (prior?.proposal && staleIncidentProposal) {
      if (prior.recordedOn !== null) return { status: "incident_context_review", caseId, caseVersion, modelCalls };
      // Invalidate the stale proposal/closure, keeping every spent call and attempt. Next pass uses the NEXT ledger key.
      await ports.progress.save(caseId, inputKey, { modelCalls, attempts, waiting: wait("knowledge_changed", { problem: "revision_moved" }), proposal: null, last: null, closure: null, recordedOn: null });
      return { status: "knowledge_requeue", caseId, caseVersion, searchedRevision: prior.proposal.temporaryIncidentFingerprint ?? "temporary_scope_absent", currentRevision: incidentFingerprint ?? null, modelCalls };
    }
    // B4 (night 01/11): the cards were read at one knowledge revision; a model call or a record on them is only made while
    // that revision is still the current one. Unreadable is not unchanged. A plain list has no revision to compare.
    const currentRevision = !Array.isArray(fetched) && fetched.status === "ready" ? fetched.currentRevision : undefined;
    const knowledgeMoved = async (): Promise<CaseInvestigationReport | null> => {
      if (temporaryIncidents && !await revalidateIncidentContext(temporaryIncidents, ports.temporaryIncidents, ports.now()))
        return { status: "knowledge_requeue", caseId, caseVersion, searchedRevision: temporaryIncidents.fingerprint, currentRevision: null, modelCalls };
      const searchedRevision = selection.revision;
      if (searchedRevision === null) return null;
      let now: string | null = null;
      try { now = currentRevision ? await currentRevision() : null; } catch { now = null; }
      return now === searchedRevision ? null : { status: "knowledge_requeue", caseId, caseVersion, searchedRevision, currentRevision: now, modelCalls };
    };
    // B5: the same stop as a stored wait, saved through the progress of this claim (written at its fenced release), with
    // the run's own calls and proposal; a closed code, never the revision ids.
    const knowledgeChanged = (moved: CaseInvestigationReport) =>
      wait("knowledge_changed", { problem: moved.status === "knowledge_requeue" && moved.currentRevision === null ? "revision_unreadable" : "revision_moved" });
    const customerTexts = await ports.customerTexts(caseId, threadless ? [threadless.sourceRef] : events.filter(event => event.direction === "customer_inbound").map(event => event.sourceRef));
    let built = buildCaseDecisionContext({ snapshot, events, knowledge, coverage, locale: ports.scope.locale, audience: ports.scope.audience, admission, customerTexts, smartAutonomy: autonomy });
    if (!built.ok) {
      // Never a silent return: the case waits for a person with the closed reason code, and no generation call is made.
      // Embedding calls the search already sent are counted, never hidden behind « no call ».
      const embeddingCalls = !Array.isArray(fetched) && fetched.status === "ready" ? fetched.embeddingCalls : undefined;
      await keep(wait("context_invalid", { problem: built.problem, ...(embeddingCalls === undefined ? {} : { embeddingCalls }) }));
      return { status: "context_invalid", caseId, caseVersion, problem: built.problem, ...(built.detail === undefined ? {} : { detail: built.detail }), modelCalls: 0,
        ...(embeddingCalls === undefined ? {} : { embeddingCalls }) };
    }
    // The stored proposal is re-checked against today's read (knowledge, owner, trials, readable texts may have changed);
    // it is never trusted as is. Same input, so a proposal that echoed its own version is checked on the current one;
    // one that echoed a wrong version keeps that error.
    const customerReportedLogin = caseModelLoginHistory(built.context);
    // Over the model's input bound (measured by the transport's own preflight on the first decision request): the lowest-ranked
    // out-of-scope cards go first, never a scope card. What is dropped is what neither the model nor the validator reads.
    if (scoped && ports.preflight) {
      const subjectKey = `sav-case:${caseId}:${inputKey}`, call = modelCalls + 1, preflight = ports.preflight;
      const fits = (cards: SavRetrievalCandidate[], rows: CaseKnowledgeCoverage[]) => {
        try {
          return preflight({ purpose: "decision", caseId, caseVersion, inputKey, call, subjectKey, callKey: `${subjectKey}:call${call}`, caseBudgetKey: `sav-case:${caseId}`,
            snapshot, events, knowledge: cards, coverage: rows, customerReportedLogin, ...(customerContext ? { customerContext } : {}), feedback: [], closure: [],
            ...(blockScopes ? { requestBlocks: blockScopes.requestBlocks } : {}),
            ...(temporaryIncidents?.entries.length ? { temporaryIncidents } : {}),
            ...(temporaryIncidents ? { temporaryIncidentContext: { fingerprint: temporaryIncidents.fingerprint, applicable: temporaryIncidents.entries.length > 0 } } : {}) })?.code !== "input_too_large";
        } catch { return true; }
      };
      const trimmed = trimCaseScopedKnowledge(scoped, fits);
      if (trimmed !== scoped) {
        scoped = trimmed; knowledge = trimmed.knowledge; coverage = trimmed.coverage;
        built = { ok: true, context: { ...built.context, knowledge, coverage } };
      }
    }
    if (scoped && (scoped.dropped.length || scoped.added.length || scoped.unavailable.length || scoped.scopeLeftOut.length))
      // Ids and codes only, never a card's content.
      console.info("sav_v2_knowledge_selection", { caseId, caseVersion, sent: knowledge.map(card => card.id), scope: [...scoped.scopeKeys],
        dropped: scoped.dropped, added: scoped.added, scopeUnavailable: scoped.unavailable, scopeLeftOut: scoped.scopeLeftOut });
    let decisionContext = temporaryIncidents?.entries.some(entry => entry.priority)
      ? { ...built.context, usesTemporaryKnowledge: true as const }
      : built.context;
    /*
     * Live search (26/11): the cards the smart brain's live search found during a call, read again at their exact version with the search's filters
     * (`readScopeCards`, the same proof as a scope card) and valid now, join the knowledge the validator and the record read, and each open request's
     * coverage (the brain may use a card for any need of its mail, as the circuit's cards). A coverage status never changes. A card not proven: ignored.
     */
    const adoptLiveCards = async (refs: readonly KnowledgeRef[], output: unknown) => {
      const same = (card: SavRetrievalCandidate, ref: KnowledgeRef) => card.id === ref.knowledgeId && card.contentVersionId === ref.contentVersionId;
      const parsed = decisionContext.smartAutonomy ? caseDecisionProposalSchema.safeParse(output) : null;
      const bindings = parsed?.success ? parsed.data.smartAutonomy?.liveBindings : undefined;
      const eligible = decisionContext.smartAutonomy ? bindings ?? [] : refs;
      const wanted = [...new Map(eligible.filter(ref => !knowledge.some(card => same(card, ref))).map(ref => [`${ref.knowledgeId}:${ref.contentVersionId}`, ref])).values()].slice(0, 6);
      if (!wanted.length || !ports.readScopeCards) return;
      let read: SavRetrievalCandidate[] = [];
      try { read = await ports.readScopeCards(wanted); } catch { return; }
      const at = ports.now();
      const proven = [...new Map(read.filter(card => wanted.some(ref => same(card, ref)) && assessSavKnowledgeValidity(card, ports.scope.locale, ports.scope.audience, at).eligible)
        // SAV_RETRIEVAL_CARD_SIZE_FIX on: a card found live is bounded like a retrieved or scope card, never sent raw.
        .map(card => [`${card.id}:${card.contentVersionId}`, savRetrievalCardSizeFixOn() ? savRetrievalModelCard(card) : card])).values()];
      if (!proven.length) return;
      const added = proven.map(card => ({ knowledgeId: card.id, contentVersionId: card.contentVersionId }));
      knowledge = [...knowledge, ...proven];
      coverage = coverage?.map(row => {
        const matched = !decisionContext.smartAutonomy ? added : added.filter(ref => bindings?.some(binding =>
          binding.knowledgeId === ref.knowledgeId && binding.contentVersionId === ref.contentVersionId && binding.requestIds.includes(row.requestId)));
        return matched.length ? { ...row, knowledge: [...row.knowledge, ...matched], limitations: [...new Set([...row.limitations, SAV_SMART_LIVE_SEARCH_LIMITATION])] } : row;
      }) ?? coverage;
      decisionContext = { ...decisionContext, knowledge, coverage };
    };
    let proposal = prior?.proposal ?? null;
    // SAV-217: the real reason given beside this run's proposal; a proposal read back (stored, or replayed by the ledger) has none: see `handoffRefusal` below.
    let proposalRefusal: SmartHandoffRefusal | null = null;
    const validate = (stored: { output: unknown; proposedOn: number }) => {
      const output = stored.output, echoed = typeof output === "object" && output !== null && (output as { caseVersion?: unknown }).caseVersion === stored.proposedOn;
      return validateCaseDecision(echoed ? { ...output, caseVersion } : output, accessScope ? { ...decisionContext, accessScope, ...(blockScopes ? { blockScopes } : {}) } : decisionContext, ports.now());
    };
    // Live search (26/11): a stored proposal (a resumed run, a call the ledger already knew) may cite a card found live: it is proven again before the check.
    if (proposal && liveSearch) await adoptLiveCards(smartProposalKnowledgeRefs(proposal.output), proposal.output);
    let validation = proposal ? validate(proposal) : undefined;
    let closure = validation?.outcome === "accepted" ? prior?.closure ?? null : null;
    // Decided once per input: what follows a recorded decision (a timer, a note, our own question now pending) is
    // never a reason to call again. Only a new customer message or a hand-back opens a new input.
    if (prior?.recordedOn != null && validation)
      return { status: "already_recorded", caseId, caseVersion, recordedOn: prior.recordedOn, outcome: validation.outcome, modelCalls };
    const refusal = () => validation?.outcome === "needs_review" ? classifyCaseDecisionRefusal(validation.rejections) : null;
    let pendingReview = prior?.pendingReview;
    let recordedOn: number | null = null;
    const save = (waiting: CaseInvestigationWait | null) => ports.progress.save(caseId, inputKey, { modelCalls, attempts, waiting, proposal, ...(pendingReview ? { pendingReview } : {}), last: validation ?? null, closure, recordedOn });

    // One call through the single model port: pause read first, a deferral consumes nothing, a failure is stored as a wait.
    const previousAttempt = attempts.findLast(row => row.result !== "checked");
    // Older progress has one entry per validator call and the last smart proposal records its internal rewrite.
    let refusalsUsed = previousAttempt?.refusalsUsed ?? (attempts.filter(row => row.result === "validated" && row.outcome === "needs_review").length
      + Number((proposal?.output as CaseDecisionProposal | null)?.smartAutonomy?.rewritten === true));
    const dispatch = async (purpose: CaseInvestigationCallPurpose, feedback: CaseInvestigationModelRequest["feedback"], items: CaseClosureItem[]): Promise<Dispatched> => {
      // The pause is read before every call, not only at the start: a full pause set mid-investigation stops the next
      // call; an actions pause lets it run and marks the decision.
      const level = await ports.pauseState();
      if (level === "actions_paused") actionsPaused = true;
      if (!analysisAllowed(level)) {
        await save(wait("paused"));
        return { stop: { status: "paused", caseId, modelCalls } };
      }
      // The owner may have changed while searching or waiting: no further call. What is already saved stays as it is.
      const ownerStop = await ticketOwnerStop(ports, snapshot);
      if (ownerStop) return { stop: { status: "ticket_owner_stop", caseId, caseVersion, ...ownerStop, modelCalls } };
      const moved = await knowledgeMoved();
      if (moved) { await save(knowledgeChanged(moved)); return { stop: moved }; }
      const call = modelCalls + 1, subjectKey = `sav-case:${caseId}:${inputKey}`;
      const result = await ports.callModel({ purpose, caseId, caseVersion, inputKey, call, subjectKey, callKey: `${subjectKey}:call${call}`, caseBudgetKey: `sav-case:${caseId}`, snapshot, events, knowledge, coverage, customerReportedLogin, ...(customerContext ? { customerContext } : {}), feedback, closure: items,
        ...(blockScopes ? { requestBlocks: blockScopes.requestBlocks } : {}),
        ...(temporaryIncidents?.entries.length ? { temporaryIncidents } : {}),
        ...(temporaryIncidents ? { temporaryIncidentContext: { fingerprint: temporaryIncidents.fingerprint, applicable: temporaryIncidents.entries.length > 0 } } : {}), refusalsUsed, ...(pendingReview ? { pendingReview } : {}), reviewBlockReply: decisionContext.reviewBlockReply });
      if (result.status === "input_rejected") {
        await save(wait("technical_wait", { diagnostic: result.diagnostic }));
        return { stop: { status: "technical_wait", caseId, caseVersion, modelCalls } };
      }
      if (result.status === "deferred") {
        await save(wait("deferred_budget"));
        return { stop: { status: "deferred_budget", caseId, caseVersion, modelCalls } };
      }
      if (result.status === "case_budget_exhausted") {
        await save(wait("case_budget"));
        return { stop: { status: "case_budget_exhausted", caseId, caseVersion, retryAt: result.retryAt, modelCalls } };
      }
      // The ledger is the authority on calls spent: the local count catches up, nothing is paid again.
      if (result.status === "subject_exhausted") {
        modelCalls = SAV_CASE_INVESTIGATION_MAX_CALLS;
        if (validation && !(purpose === "decision" && (pendingReview || validation.outcome === "needs_review"))) {
          await save(null);
          return { lastCallFailed: true };
        }
        await save(wait("technical_exhausted"));
        return { stop: { status: "technical_exhausted", caseId, caseVersion, modelCalls } };
      }
      modelCalls = call;
      if (result.status === "context_unproven") {
        proposal = null; validation = undefined; closure = null; proposalRefusal = null;
        await save(wait("knowledge_changed", { problem: "revision_moved" }));
        return { stop: { status: "knowledge_requeue", caseId, caseVersion, searchedRevision: "incident_context_unproven", currentRevision: incidentFingerprint ?? null, modelCalls } };
      }
      if (result.status === "ok") { if (liveSearch) await adoptLiveCards([...liveSearch.take(`${subjectKey}:call${call}`), ...smartProposalKnowledgeRefs(result.output)], result.output); return { output: result.output, ...(result.handoffRefusal ? { handoffRefusal: result.handoffRefusal } : {}) }; }
      if (result.pendingReview) {
        pendingReview = result.pendingReview;
        refusalsUsed = Math.max(refusalsUsed, result.pendingReview.refusalsUsed);
      }
      attempts.push({ call, result: "failed", purpose, uncertain: result.uncertain, refusalsUsed,
        ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) });
      if (purpose === "decision" && (pendingReview || validation?.outcome === "needs_review")) {
        const status = call < SAV_CASE_INVESTIGATION_MAX_CALLS ? "technical_wait" : "technical_exhausted";
        await save(wait(status, result.diagnostic ? { diagnostic: result.diagnostic } : {}));
        return { stop: { status, caseId, caseVersion, modelCalls } };
      }
      if (!result.uncertain && validation && (call >= SAV_CASE_INVESTIGATION_MAX_CALLS || refusalsUsed > 0)) {
        await save(null);
        return { lastCallFailed: true };
      }
      const status = result.uncertain ? "usage_uncertain" : call < SAV_CASE_INVESTIGATION_MAX_CALLS ? "technical_wait" : "technical_exhausted";
      await save(wait(status, result.diagnostic ? { diagnostic: result.diagnostic } : {}));
      return { stop: { status, caseId, caseVersion, modelCalls } };
    };

    // A rejected validated proposal, including one read on wake, consumes the same allowance as the brain's rewrite.
    // A correctable refusal gets a bounded correction call with its exact codes; a case-level stop gets none.
    while (modelCalls < SAV_CASE_INVESTIGATION_MAX_CALLS && validation?.outcome !== "accepted" &&
      (validation === undefined || refusal()?.correctable || decisionContext.smartAutonomy && refusal()?.kind !== "technical") &&
      refusalsUsed < SAV_CASE_REFUSALS_BEFORE_HANDOFF) {
      const current = validation?.outcome === "needs_review" ? validation.rejections : [];
      const feedback = current.map(({ code, label, path, detail }) => ({ code, label, path, ...(detail === undefined ? {} : { detail }), kind: caseDecisionRefusalKinds[code] }));
      const sent = await dispatch("decision", feedback, []);
      if ("stop" in sent) return sent.stop;
      if ("lastCallFailed" in sent) break;
      pendingReview = undefined;
      proposal = { output: sent.output, proposedOn: caseVersion, ...(incidentFingerprint ? { temporaryIncidentFingerprint: incidentFingerprint } : {}) };
      proposalRefusal = sent.handoffRefusal ?? null;
      validation = validate(proposal);
      closure = null;
      const latest = refusal();
      const brain = (sent.output as CaseDecisionProposal | null)?.smartAutonomy;
      refusalsUsed = Math.max(refusalsUsed, brain?.refusalsUsed ?? Number(brain?.rewritten === true)) + Number(validation.outcome === "needs_review");
      attempts.push({ call: modelCalls, result: "validated", refusalsUsed, outcome: validation.outcome, kinds: latest?.kinds ?? [], codes: latest?.codes ?? [] });
      if (decisionContext.smartAutonomy && validation.outcome === "needs_review" && ports.refused) {
        const reply = (sent.output as Partial<CaseDecisionProposal> | null)?.reply?.text;
        if (typeof reply === "string") await ports.refused({ caseId, inputKey, call: modelCalls, pass: refusalsUsed, body: reply,
          control: "validateur", next: refusalsUsed >= SAV_CASE_REFUSALS_BEFORE_HANDOFF ? "equipe" : "reecriture",
          problems: validation.rejections.map(row => ({ code: row.detail ?? row.code, sentence: row.path === "reply.text" ? reply : "" })),
          sources: knowledge.map(card => ({ cardId: card.id, version: card.contentVersionId })) });
      }
      await save(null);
    }
    if (!validation || modelCalls >= SAV_CASE_INVESTIGATION_MAX_CALLS && refusalsUsed < SAV_CASE_REFUSALS_BEFORE_HANDOFF &&
        (pendingReview || validation.outcome === "needs_review" && (prior?.waiting?.reason === "technical_wait" || attempts.some(row => row.result === "failed")))) {
      await save(wait("technical_exhausted"));
      return { status: "technical_exhausted", caseId, caseVersion, modelCalls };
    }

    // A closure is planned only after a second, independent reading of the customer's words.
    if (validation.outcome === "accepted" && !closure) {
      const items = caseClosureItems(validation.decision, decisionContext);
      if (items.length) {
        if (modelCalls >= SAV_CASE_INVESTIGATION_MAX_CALLS) closure = { plan: "ask_confirmation", verdicts: [], reason: "no_call_left" };
        else {
          const sent = await dispatch("resolution_check", [], items);
          if ("stop" in sent) return sent.stop;
          closure = "lastCallFailed" in sent ? { plan: "ask_confirmation", verdicts: [], reason: "no_call_left" } : caseClosurePlan(items, sent.output);
          if ("output" in sent) attempts.push({ call: modelCalls, result: "checked", plan: closure.plan });
        }
        await save(null);
      }
    }

    // Freshness: a decision on an outdated version is dropped, not recorded.
    const current = await ports.readCase(caseId);
    if (!current || current.snapshot.version !== caseVersion)
      return { status: "stale_requeue", caseId, caseVersion, currentVersion: current?.snapshot.version ?? null, modelCalls };

    const decided = validation, refused = refusal();
    // Our own read failed (a message text could not be read): a technical wait, retried on the stored proposal at no
    // call cost, never a team need. Nothing is recorded as a decision.
    if (refused?.kind === "technical") {
      await save(wait("technical_wait"));
      return { status: "technical_wait", caseId, caseVersion, modelCalls };
    }
    // Last check before the decision becomes a proposal: the calls and the proposal stay in the progress, nothing is recorded.
    const ownerStop = await ticketOwnerStop(ports, current.snapshot);
    if (ownerStop) return { status: "ticket_owner_stop", caseId, caseVersion, ...ownerStop, modelCalls };
    // The proposal and its calls stay in the progress; the next pass re-validates it on a fresh search.
    const moved = await knowledgeMoved();
    if (moved) { await save(knowledgeChanged(moved)); return moved; }
    const sameRefusalRepeated = sameRefusalTwice(attempts);
    const sensitiveFoundByModel = refused?.codes.includes("sensitive_requires_human") ?? false;
    // Measured on the journal read at the start plus this run's own calls: a flag for the team, decided after the fact.
    const callSignal = caseCallSignal(events, ports.now(), ports.callSignal, modelCalls - (prior?.modelCalls ?? 0));
    const refusalHandoff = caseRefusalHandoff(refused, attempts, attempts.at(-1)?.result === "failed" && refusalsUsed > 0 ||
      Boolean(decisionContext.smartAutonomy && modelCalls >= SAV_CASE_INVESTIGATION_MAX_CALLS));
    // SAV-217: a silent smart hand-over keeps its real reason; on a resumed run it is read back from the trace of the call that proposed it.
    const silentRepeated = decided.outcome === "accepted" && decided.decision.nextAction.kind === "handoff" && decided.decision.nextAction.reason === "repeated_failure"
      && decided.decision.smartAutonomy?.silentHandoff === true;
    const proposedBy = attempts.findLast(row => row.result === "validated")?.call;
    const handoffRefusal = !silentRepeated ? null : proposalRefusal ?? (ports.handoffRefusal && proposal && proposedBy !== undefined
      ? await ports.handoffRefusal({ caseId, inputKey, call: proposedBy, caseVersion: proposal.proposedOn }) : null);
    await ports.record({
      caseId, caseVersion, inputKey, leaseToken: lease.token, mode: "observe", validation: decided, refusal: refused, closure,
      flags: { sensitiveFoundByModel, learningExcluded: sensitiveFoundByModel, sameRefusalRepeated }, attempts, modelCalls,
      revisions: await ports.revisions(), knowledge: knowledge.map(card => ({ knowledgeId: card.id, contentVersionId: card.contentVersionId })),
      knowledgeRevision: selection.revision, coverage: (scoped ? caseScopedRecordCoverage(scoped) : coverage)?.map(({ requestId, status, knowledge: refs, limitations }) => ({ requestId, status, knowledge: refs, limitations: [...limitations] })) ?? null, actionsPaused, callSignal,
      ...(temporaryIncidents ? { temporaryIncidents } : {}),
      ...(accessScope ? { accessScope: caseAccessScopeStamp(accessScope) } : smartCase ? { accessScope: { ...SAV_SMART_SUPPORT_STAMP } } : {}),
      ...(decisionContext.teamParts?.length && !(decided.outcome === "accepted" && decided.decision.smartAutonomy?.transfer) ? { teamParts: decisionContext.teamParts.map(row => row.id) } : {}),
      ...(blockScopes ? { blockScopes: Object.values(blockScopes.scopes).map(caseAccessScopeStamp).sort((a, b) => caseStampBlockId(a).localeCompare(caseStampBlockId(b))) } : {}),
      ...(refusalHandoff ? { refusalHandoff } : {}),
      ...(handoffRefusal ? { handoffRefusal } : {}),
    });
    // A refused decision is never left with the agent: it stays listed until the team takes it. Refused twice, the store hands it to the team
    // when it persists this record (`refusalHandoff`), and the team notice follows (`case-handoff-notice.ts`).
    recordedOn = caseVersion;
    await save(refused && !refusalHandoff ? wait("decision_refused") : null);
    return { status: "recorded", caseId, caseVersion, outcome: decided.outcome, refusal: refused, closure: closure?.plan ?? null, modelCalls, actionsPaused, callSignal };
  } finally {
    await ports.release(caseId, lease.token);
  }
}

/** The same refusal on the last two validated proposals: a third call would most likely repeat it, so it is not paid. Read from the stored attempts, so a resumed run respects it too. */
function sameRefusalTwice(attempts: readonly CaseInvestigationAttempt[]) {
  const [before, last] = attempts.filter(row => row.result === "validated").slice(-2);
  const key = (row: typeof last) => row?.result === "validated" && row.codes.length ? [...row.codes].sort().join("|") : null;
  return Boolean(before && last && key(before) !== null && key(before) === key(last));
}

/**
 * Key of the input that opens an investigation budget: the latest customer message, or the case given back to the
 * agent after it by a person. CRM notes, timers, holds, the release of a hold that kept the J2 and the V2 attribution
 * never count.
 */
export function latestInvestigationInput(events: readonly CaseEvent[]): string | null {
  const ordered = [...events].sort((a, b) => a.caseVersion - b.caseVersion);
  const mail = unifiedCaseEntryOn() ? currentCaseMail(ordered, true) : ordered.findLast(event => event.direction === "customer_inbound");
  if (!mail) return null;
  let last = mail;
  let hold: unknown;
  for (const event of ordered) {
    if (event === mail) last = mail;
    if (event.kind !== "owner_changed") continue;
    const transition = event.detail?.transition;
    // A hold is not an input. Q9 (Ugo 28/10, pole A cfa2c37): the end of a technical or organisational hold is not new
    // information either: the case resumes the same input, with its J2 and its calls, and pays nothing again.
    if (event.detail?.to === "system_hold") { hold = transition; continue; }
    // v9 (pole A f16d477, D4): the relay giving a waiting case to the agent on V1's verified owner effect is not new
    // information either: the input stays the customer's mail, with its budget.
    if (transition === "v2_attribution") continue;
    const keptThrough = transition === "hold_release" && (SAV_CASE_HOLDS_KEEPING_TIMERS as readonly unknown[]).includes(hold);
    hold = undefined;
    if (!keptThrough) last = event;
  }
  return `${last.direction === "customer_inbound" ? "in" : "back"}:${last.id}`;
}

type Event = Pick<CaseEvent, "id" | "kind" | "direction" | "caseVersion" | "occurredAt" | "sourceRef" | "detail">;

/** The latest customer mail the investigation would answer, and whether V2 consumed it before V1 (a customer return). */
export function caseLatestCustomerMail(events: readonly Event[]) {
  const inputKey = latestInvestigationInput(events as readonly CaseEvent[]);
  if (!inputKey) return null;
  const trigger = caseReplyTriggerOf(events, inputKey);
  if (!trigger) return null;
  const gmail = trigger.slice("inbound:".length);
  const event = events.find(row => row.direction === "customer_inbound" && row.sourceRef.type === "email" && row.sourceRef.id === gmail);
  if (!event) return null;
  const relay = event.detail?.relay as { kind?: unknown; messageId?: unknown } | undefined;
  return { inputKey, gmail, event, customerReturn: relay?.kind === "v2_customer_return" };
}

/**
 * Whether the admission in force was decided on the latest customer mail (review d70a, contract A-B): a mail V1 relayed is ordered by the
 * admission input version; a customer return V2 consumed before V1 needs rules that read it (dated on or after it). The qualification an older
 * mail had, copied onto the return, never lets the agent answer the new one, even when that older mail was an access request.
 */
export function caseAdmissionNamesLatestInput(snapshot: Pick<CaseSnapshot, "admission">, events: readonly Event[]): boolean {
  const latest = caseLatestCustomerMail(events), requests = snapshot.admission?.qualification.requests ?? [];
  if (!latest || !requests.length) return false;
  // A mail V1 relayed: its admission input version already orders the admission after it (the gate's `input_newer`).
  if (!latest.customerReturn) {
    if (!unifiedCaseEntryOn()) return true;
    const input = events.find(event => event.caseVersion === snapshot.admission?.inputVersion);
    return input?.direction !== "customer_inbound" || input.id === latest.event.id;
  }
  const ruled = requests.flatMap(request => request.provenance.kind === "qualified_rule" ? [Date.parse(request.provenance.at)] : []);
  const mailAt = Date.parse(latest.event.occurredAt);
  return ruled.length > 0 && Number.isFinite(mailAt) && ruled.every(at => Number.isFinite(at) && at >= mailAt);
}
