import { readSmartRefusals, storeSmartRefusal } from "./smart/smart-refusal-store";
import { smartHandoffProposal } from "./smart/smart-case-provider";
import { markSavCaseCallDispatched, releaseSavCaseCall, reserveSavCaseCall, settleSavCaseCall } from "./case-calls";
import { caseBudgetedKnowledge, type CaseEmbeddingSpendPort, type CaseEmbeddingTransport, type CaseKnowledgeVectorSearch } from "./investigation-budgeted-retrieval";
import { caseCallLedgerAdapter, type CaseCallLedgerAdapterOptions, type CaseCallLedgerPort } from "./investigation-call-ledger";
import { runCaseInvestigation, SAV_CASE_INVESTIGATION_MAX_CALLS, type CaseInvestigationPorts, type CaseInvestigationReport } from "./investigation-runner";
import { caseInvestigationStorePorts, type CaseInvestigationStoreDeps } from "./investigation-store-ports";

/*
 * SAV-7/SAV-11: the one assembled V2 investigation path, local and OFF. A confirmed V1 mail relayed into pole A's case
 * store → B's runner on A's store ports → the budgeted per-request knowledge search (embedding paid only through the
 * ledger and the spend port) → the model through the same ledger and ROOT's money gate → the decision stored as the
 * claim's observation. Nothing calls it in production; every port that reaches outside the database (ticket owner,
 * qualification, vector index, embedding transport, spend, money, model) is injected, and a missing one stops the run
 * before any read or write. No transport, price, budget, cap, role or owner is defined here.
 */

/** Pole A's call ledger (`case-calls.ts`), as the ledger port of both the model and the embedding calls. */
export const caseCallLedgerOnStore: CaseCallLedgerPort = {
  reserve: input => reserveSavCaseCall(input),
  markDispatched: input => markSavCaseCallDispatched(input),
  settle: input => settleSavCaseCall(input),
  release: input => releaseSavCaseCall(input),
};

export type CaseInvestigationRuntimeDeps = {
  /** Only `observe` runs; anything else is OFF. */
  mode: "observe" | "off";
  holder: string;
  scope: { locale: string; audience: "support" | "lead" };
  now: () => Date;
  /** Ledger lease of a call, and the longest an embedding call may take before it is held uncertain. */
  leaseSeconds: number;
  ttlSeconds?: number;
  pauseState: CaseInvestigationPorts["pauseState"];
  callSignal?: CaseInvestigationPorts["callSignal"];
  readTicketOwner?: CaseInvestigationPorts["readTicketOwner"];
  /** Pilot ACCÈS scope of sources (approved policy datum). Absent: closed, so no `access` case is searched or answered. */
  accessScope?: CaseInvestigationPorts["accessScope"];
  /** SAV-123 (N8): `SAV_V2_ENTRY_SMART=on`, read at each run; absent, no smart case is decided without a scope (unchanged). */
  smartSupport?: CaseInvestigationPorts["smartSupport"];
  smartAutonomy?: CaseInvestigationPorts["smartAutonomy"];
  /** Live search (26/11): the smart brain's live search (switch read at each run, live cards by call key); absent: unchanged. */
  smartLiveSearch?: CaseInvestigationPorts["smartLiveSearch"];
  temporaryIncidents?: CaseInvestigationPorts["temporaryIncidents"];
  temporaryKnowledge?: CaseInvestigationPorts["temporaryKnowledge"];
  admissionPolicyRevision?: CaseInvestigationStoreDeps["admissionPolicyRevision"];
  qualify?: CaseInvestigationStoreDeps["qualify"];
  customerTexts?: CaseInvestigationPorts["customerTexts"];
  /** SAV-92: optional; absent, the model sees no customer context and the search uses V1's subjects only (as before). */
  customerContext?: CaseInvestigationPorts["customerContext"];
  revisions?: CaseInvestigationPorts["revisions"];
  /** SAV-96 B: the ticket input of a case with no thread (first mail only); absent, the customer-mail input as before. */
  threadlessInput?: CaseInvestigationPorts["threadlessInput"];
  ledger?: CaseCallLedgerPort;
  knowledge: { vectors?: CaseKnowledgeVectorSearch; embed?: CaseEmbeddingTransport; spend?: CaseEmbeddingSpendPort };
  model: { preflight?: CaseCallLedgerAdapterOptions["preflight"]; provider?: CaseCallLedgerAdapterOptions["provider"]; money?: CaseCallLedgerAdapterOptions["money"]; releaseMoney?: CaseCallLedgerAdapterOptions["releaseMoney"] };
};

export type CaseInvestigationRuntimeReport = CaseInvestigationReport | { status: "not_wired"; caseId: string; missing: string[]; modelCalls: 0 };

export async function runCaseInvestigationRuntime(caseId: string, deps: CaseInvestigationRuntimeDeps): Promise<CaseInvestigationRuntimeReport> {
  if (deps.mode !== "observe") return { status: "off", caseId, modelCalls: 0 };
  const required = {
    readTicketOwner: deps.readTicketOwner, admissionPolicyRevision: deps.admissionPolicyRevision, qualify: deps.qualify, customerTexts: deps.customerTexts,
    revisions: deps.revisions, ledger: deps.ledger, "knowledge.vectors": deps.knowledge.vectors, "knowledge.embed": deps.knowledge.embed,
    "knowledge.spend": deps.knowledge.spend, "model.provider": deps.model.provider, "model.money": deps.model.money,
  };
  const missing = Object.entries(required).filter(([, port]) => port === undefined).map(([name]) => name);
  if (missing.length) return { status: "not_wired", caseId, missing, modelCalls: 0 };
  const ledger = deps.ledger!;
  let readCase: CaseInvestigationPorts["readCase"] | null = null;
  const callModel = caseCallLedgerAdapter({ ledger, ...(deps.model.preflight ? { preflight: deps.model.preflight } : {}), money: deps.model.money!, ...(deps.model.releaseMoney ? { releaseMoney: deps.model.releaseMoney } : {}), provider: deps.model.provider!, holder: deps.holder,
      leaseSeconds: deps.leaseSeconds, maxPerSubject: SAV_CASE_INVESTIGATION_MAX_CALLS });
  const ports = caseInvestigationStorePorts({
    holder: deps.holder, scope: deps.scope, now: deps.now, pauseState: deps.pauseState, readTicketOwner: deps.readTicketOwner!,
    ...(deps.ttlSeconds === undefined ? {} : { ttlSeconds: deps.ttlSeconds }), ...(deps.callSignal === undefined ? {} : { callSignal: deps.callSignal }),
    admissionPolicyRevision: deps.admissionPolicyRevision!, qualify: deps.qualify!, customerTexts: deps.customerTexts!, revisions: deps.revisions!,
    knowledge: (snapshot, context) => caseBudgetedKnowledge({
      holder: deps.holder, leaseSeconds: deps.leaseSeconds, scope: deps.scope, now: deps.now,
      vectors: deps.knowledge.vectors!, embed: deps.knowledge.embed!, spend: deps.knowledge.spend!, ledger,
      pauseState: deps.pauseState, readTicketOwner: deps.readTicketOwner!, readCase: id => readCase!(id),
    })(snapshot, context),
    callModel: async request => {
      const result = await callModel(request);
      if (result.status !== "failed" || request.purpose !== "decision" || !deps.smartAutonomy?.()) return result;
      // A crashed provider may never return its counter. Its refusal was committed before dispatching the rewrite.
      const { drafts } = await readSmartRefusals(request.caseId);
      const refusal = drafts.findLast(row => row.inputKey === request.inputKey && row.call === request.call && row.next === "reecriture");
      if (!refusal) return result;
      const cause = refusal.problems.map(problem => problem.code).join(", ");
      return { status: "ok", output: {
        ...smartHandoffProposal(request, { reason: "repeated_failure", note: null, noteText: `Réécriture interrompue après le refus : ${cause}.` }),
        smartAutonomy: { revision: "sav-smart-autonomy.v2", silentHandoff: true, refusalsUsed: refusal.pass },
      } };
    },
  });
  // The freshness check of the budgeted search reads the case the same way the runner does.
  readCase = ports.readCase;
  const readExact = deps.knowledge.vectors!.readExact?.bind(deps.knowledge.vectors);
  return runCaseInvestigation(caseId, "observe", { ...ports, refused: storeSmartRefusal, accessScope: deps.accessScope ?? (async () => null),
    ...(deps.temporaryIncidents ? { temporaryIncidents: deps.temporaryIncidents } : {}),
    ...(deps.temporaryKnowledge ? { temporaryKnowledge: deps.temporaryKnowledge } : {}),
    ...(deps.customerContext ? { customerContext: deps.customerContext } : {}),
    ...(deps.threadlessInput ? { threadlessInput: deps.threadlessInput } : {}),
    ...(deps.smartSupport ? { smartSupport: deps.smartSupport } : {}),
    ...(deps.smartAutonomy ? { smartAutonomy: deps.smartAutonomy } : {}),
    ...(deps.smartLiveSearch ? { smartLiveSearch: deps.smartLiveSearch } : {}),
    // Scope-first knowledge (11/11): the exact-version read of the block's scope sources, and the transport's own preflight to fit the input.
    ...(readExact ? { readScopeCards: readExact } : {}), ...(deps.model.preflight ? { preflight: deps.model.preflight } : {}) });
}
