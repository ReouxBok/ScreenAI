import { smartAutonomyEnabled } from "./smart/smart-autonomy";
import { smartInvestigateFirstOn } from "./smart/smart-switch";
import { smartFirstContactQuestion } from "./smart/smart-case-provider";
import "server-only";
import { readConfirmedV1Context } from "./admission-context-reader";
import { savV2EntrySmartOn } from "./smart-entry-switch";
import { savV2SmartRequalifyOn } from "./smart-requalify";
import { readSmartSentReplies, smartCaseTraceStore } from "./smart/smart-trace-store";
import { smartCaseLiveSearch } from "./investigation-smart-live-search";
import { createSmartLiveFoundRegistry, savV2SmartLiveSearchOn } from "./smart/smart-live-search";
import { readCase } from "./case-store";
import { caseInvestigationQualify, type CaseApprovedRulePort } from "./admission-investigation-ports";
import { caseTicketOwnerPortFromTransport } from "./admission-owner-reader";
import type { AdmissionPolicyRecord, V1AdmissionAdapterPolicy } from "./admission-runtime";
import type { CaseReplyStoreDeps } from "./case-reply-store";
import type { CaseTicketOwnerPort } from "./case-ticket-owner";
import { SAV_CASE_DECISION_CONTRACT_REVISION } from "./decision-contract";
import { readCaseDecisionGeneration } from "./investigation-decision-generation";
import { caseProvenanceReaders } from "./investigation-pilot-readers";
import { bindCaseInvestigationToReplyPlan, type CaseReplyPassageDeps, type CaseReplyPlanBinding } from "./investigation-reply-passage";
import { caseInvestigationReturnAwareQualify, caseReturnContentRule } from "./investigation-return-qualify";
import { caseReturnRulesForAccessSkill } from "./access-skill/access-skill-return";
import { caseCallLedgerOnStore, type CaseInvestigationRuntimeDeps } from "./investigation-runtime";
import {
  caseCustomerTextsReader, caseGeminiDecisionPreflight, caseGeminiDecisionProvider, caseGeminiEmbeddingTransport, caseHubspotOwnerReadTransport, caseKnowledgeVectorSearch,
  caseV2PauseState, caseV2ProviderConfigProblems, caseInvestigationPromptRevision, SAV_V2_MODEL_ENV, type CaseV2Network,
} from "./investigation-v2-providers";
import { caseV2EmbeddingSpend, caseV2ModelSpend, readCaseV2SpendPolicy, readCaseV2TransportPolicy } from "./investigation-v2-spend";
import { pilotProvenanceGate, type PilotProvenanceDeps } from "./pilot-passage-provenance";
import { readSavV2QualificationScope } from "./qualification-scope";
import { caseAttachmentMediaMode } from "./investigation-customer-attachments-reader";
import { caseCustomerContextReader } from "./investigation-customer-context-reader";
import { runtimeTemporaryKnowledgeLookup } from "@/lib/knowledge/temporary-incidents-runtime";
import { temporaryKnowledgeEnabled } from "@/lib/knowledge/temporary-knowledge";
import { smartSearchPrecisionOn } from "../smart-search-precision";

/*
 * B (4/11, LOCAL and OFF): the concrete factory of the V2 investigation, for A's trigger and the wake. One real adapter per port, nothing
 * mocked on the normal path: the V2 vector index, Gemini embedding and generation over `network`, A's call ledger, the V2 spend register
 * (embedding and model budgets, never V1's), the global pause, the HubSpot owner read, the stored customer texts, the return-aware
 * qualification and the configured access scope. Any missing proof (switch, policy reader, key, model, spend policy) is a precise refusal
 * and nothing is built: no call can be paid without an approved V2 amount.
 */

type Env = Readonly<Record<string, string | undefined>>;
export const SAV_V2_INVESTIGATION_ENV = "SAV_V2_INVESTIGATION";

export type CaseInvestigationV2Input = Readonly<{
  /** Read at each call, never frozen. */
  env: () => Env;
  /**
   * SAV-80: may V2 still spend on THIS case (the qualification scope, read now)? Composed into the pause port, so the runner and the
   * retrieval read it at the start, before every embedding, after every dispatch mark and before every model call: false, or a failed read, is a
   * full pause for this case only. Absent: the global pause alone, as before.
   */
  caseAllowed?: () => Promise<boolean>;
  /** A's approved admission policy record: REQUIRED, no default (none exists in the repository). */
  readPolicyRecord: (() => Promise<AdmissionPolicyRecord | null>) | null | undefined;
  network?: CaseV2Network;
  now?: () => Date;
  holder?: string;
  leaseSeconds?: number;
  scope?: Readonly<{ locale: string; audience: "support" | "lead" }>;
  /** The owner port the wake already built (C `createCaseTicketOwnerPort`); absent, the GET-only HubSpot read here. */
  readTicketOwner?: CaseTicketOwnerPort;
  /** A's D-a adapter policy; absent, null: V1's identity stays out of V2 admission. */
  adapterPolicy?: () => Promise<V1AdmissionAdapterPolicy | null>;
  /** A's approved V1 rules; absent, V1 hints only (nobody admitted on them). */
  approvedRules?: CaseApprovedRulePort;
  /** The return rule's id and revision AS APPROVED in the policy; absent, nobody is admitted on a customer return. */
  returnRule?: Readonly<{ ruleId: string; revision: string }>;
}>;

export type CaseInvestigationV2Factory =
  | Readonly<{ ok: true; deps: CaseInvestigationRuntimeDeps; provenance: PilotProvenanceDeps }>
  | Readonly<{ ok: false; refusals: readonly string[] }>;

/**
 * SAV-80. The global pause; then a closed qualification scope (expired, not open, invalid, JSON without the mode), read from the env at every
 * look and without any database read, is a full pause for every caller; then, when given, the per-case permission (thread bound, configuration
 * unchanged), whose false or failed read is a full pause for this case.
 */
function casePauseState(global: CaseInvestigationRuntimeDeps["pauseState"], env: () => Env, now: () => Date, caseAllowed: CaseInvestigationV2Input["caseAllowed"]): CaseInvestigationRuntimeDeps["pauseState"] {
  return async () => {
    const level = await global();
    if (level === "fully_paused" || readSavV2QualificationScope(env(), now()).mode === "closed") return "fully_paused";
    if (!caseAllowed) return level;
    return await caseAllowed().catch(() => false) ? level : "fully_paused";
  };
}

/** The V2 investigation's runtime ports and provenance readers, or every precise reason why none is built. */
export function createCaseInvestigationV2Deps(input: CaseInvestigationV2Input): CaseInvestigationV2Factory {
  const env = input.env(), refusals: string[] = [];
  if (env[SAV_V2_INVESTIGATION_ENV] !== "observe") refusals.push("v2_investigation_off");
  if (typeof input.readPolicyRecord !== "function") refusals.push("admission_policy_reader_absent");
  refusals.push(...caseV2ProviderConfigProblems(env));
  const spend = readCaseV2SpendPolicy(env);
  if (!spend.ok) refusals.push(spend.reason);
  try { if (spend.ok) readCaseV2TransportPolicy(env, input.now?.() ?? new Date()); } catch { refusals.push("v2_transport_policy_invalid"); }
  // SAV-92 idée 3: a mistyped generation flag stops the V2 here, with its precise code, before any knowledge search (no embedding paid).
  // The decision preflight keeps the same check as a second barrier (env read again at each call).
  const generation = readCaseDecisionGeneration(env, env[SAV_V2_MODEL_ENV] ?? "");
  if (!generation.ok) refusals.push(generation.problem);
  if (refusals.length) return { ok: false, refusals };
  const now = input.now ?? (() => new Date()), readPolicyRecord = input.readPolicyRecord!, scope = input.scope ?? { locale: "fr-FR", audience: "support" as const };
  const spendDeps = { env: input.env, now }, model = caseV2ModelSpend(spendDeps);
  const provenance = caseProvenanceReaders({ readPolicyRecord, env: input.env, now, locale: scope.locale, audience: scope.audience });
  const vectors = caseKnowledgeVectorSearch({ ...scope, now, env: input.env });
  const embeddingSpend = caseV2EmbeddingSpend(spendDeps), embed = caseGeminiEmbeddingTransport({ env: input.env, ...(input.network ? { network: input.network } : {}) });
  const readTicketOwner = input.readTicketOwner
    ?? (snapshot => caseTicketOwnerPortFromTransport({ transport: caseHubspotOwnerReadTransport({ env: input.env, ...(input.network ? { network: input.network } : {}) }), env: input.env() })(snapshot));
  const pauseState = casePauseState(caseV2PauseState(), input.env, now, input.caseAllowed), holder = input.holder ?? "sav-v2-investigation", leaseSeconds = input.leaseSeconds ?? 90;
  /*
   * Live search (`SAV_V2_SMART_LIVE_SEARCH=on`, read at each call and each run): `chercher_fiches` on the circuit's own budgeted search (the same index, embedding
   * transport, V2 embedding budget and call ledger as the first search; pause, owner and case version read before each embedding). Only the case version
   * of `readCase` is read by that fence. The cards found go from the provider to the runner of the same run by call key.
   */
  const liveFound = createSmartLiveFoundRegistry();
  const liveVectors = caseKnowledgeVectorSearch({ ...scope, now, env: input.env, precision: smartSearchPrecisionOn });
  const liveSearch = smartCaseLiveSearch({ holder, leaseSeconds, vectors: liveVectors, embed, spend: embeddingSpend, ledger: caseCallLedgerOnStore, pauseState, readTicketOwner, scope, now,
    readCase: async caseId => { const snapshot = await readCase(caseId); return snapshot ? { snapshot, events: [] } : null; } });
  const v1Qualify = caseInvestigationQualify({ readConfirmedContext: readConfirmedV1Context, adapterPolicy: input.adapterPolicy ?? (async () => null), readPolicyRecord, now,
    ...(input.approvedRules ? { approvedRules: input.approvedRules } : {}) });
  const deps: CaseInvestigationRuntimeDeps = {
    temporaryIncidents: provenance.readTemporaryIncidents,
    ...(temporaryKnowledgeEnabled(env) ? { temporaryKnowledge: runtimeTemporaryKnowledgeLookup(input.env) } : {}),
    mode: "observe", holder, scope, now, leaseSeconds,
    pauseState, readTicketOwner, accessScope: provenance.accessScope, admissionPolicyRevision: provenance.currentPolicyRevision,
    // SAV-123 (N8): a smart case is decided without a pilot scope while the smart entry is on (read at each run).
    smartSupport: () => savV2EntrySmartOn(input.env()),
    smartAutonomy: () => smartAutonomyEnabled(input.env()),
    // 30/11 (`SAV_V2_SMART_INVESTIGATE_FIRST`): off: null, today's ending.
    smartFirstContactQuestion: question => smartInvestigateFirstOn(input.env()) ? smartFirstContactQuestion(question) : null,
    smartLiveSearch: { on: () => savV2SmartLiveSearchOn(input.env()), take: liveFound.take },
    // SAV-97: `SAV_V2_ACCESS_SKILL=on` requalifies a return with the Access skill, `shadow` compares it in the logs; `off`: exactly the legacy rule, or none.
    qualify: caseInvestigationReturnAwareQualify(v1Qualify, { readPolicyRecord, now, smartSupport: () => savV2EntrySmartOn(input.env()), smartRequalify: () => savV2SmartRequalifyOn(input.env()), ...((rules => rules ? { returnRules: rules } : {})(
      caseReturnRulesForAccessSkill(input.env, now, input.returnRule ? caseReturnContentRule(input.returnRule, now) : undefined))) }),
    customerTexts: caseCustomerTextsReader(),
    // SAV-92: the customer's mails and V1's CRM snapshot, read only from the database (no HubSpot call), masked and bounded.
    customerContext: caseCustomerContextReader({ env: input.env }),
    // What the decision rests on, read now: the contract, the active knowledge revision, the configured model and this prompt.
    revisions: async () => ({ rules: SAV_CASE_DECISION_CONTRACT_REVISION, playbookId: await vectors.readRevision(), model: input.env()[SAV_V2_MODEL_ENV] ?? "",
      prompt: caseInvestigationPromptRevision(caseAttachmentMediaMode(input.env()) !== "off", input.env()) }),
    ledger: caseCallLedgerOnStore,
    knowledge: { vectors, embed, spend: embeddingSpend },
    model: { preflight: caseGeminiDecisionPreflight(input.env), money: model.money, releaseMoney: model.release, provider: model.provider(caseGeminiDecisionProvider({ env: input.env, ...(input.network ? { network: input.network } : {}),
      // Recording only: the trace of each real smart turn, encrypted with the case (`smart-trace-store.ts`); never changes a decision.
      trace: smartCaseTraceStore({ env: input.env, now }), liveSearch, liveFound: liveFound.put,
      // `SAV_V2_SMART_NO_REPEAT=on` only (read only, never called when off): the case's confirmed reply mails, so the brain never sends one again.
      sentReplies: readSmartSentReplies })) },
  };
  return { ok: true, deps, provenance };
}

/**
 * The whole V2 path for A's trigger and the wake: the factory above, then f4df98c3's binding with C's store ports (`store`, built by the
 * wake: env, owner port, policy revision) and the approved execution policy. Refusals of the factory are returned as missing ports.
 */
export function createCaseInvestigationToReplyPlan(input: CaseInvestigationV2Input & Readonly<{
  store: Pick<CaseReplyStoreDeps, "env" | "readTicketOwner"> & Partial<Pick<CaseReplyStoreDeps, "currentPolicyRevision" | "pilotProvenance">>;
  executionPolicy: CaseReplyPassageDeps["policy"];
  language?: CaseReplyPassageDeps["language"];
}>): CaseReplyPlanBinding | Readonly<{ ok: false; refusals: readonly string[] }> {
  const built = createCaseInvestigationV2Deps(input);
  if (!built.ok) return built;
  return bindCaseInvestigationToReplyPlan({ investigation: built.deps, provenance: built.provenance, policy: input.executionPolicy,
    store: { currentPolicyRevision: built.provenance.currentPolicyRevision, pilotProvenance: pilotProvenanceGate(built.provenance), ...input.store },
    ...(input.language ? { language: input.language } : {}) });
}
