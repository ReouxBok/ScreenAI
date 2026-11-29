import { z } from "zod";
import { SAV_RETRIEVAL_EMBEDDING_DIMENSION } from "../../request-retrieval-db";
import { smartSearchFallbackText, smartLiveSearchPrecisionOn } from "../../smart-search-precision";
import { emptyCaseBody } from "../case-types";
import { selectCaseKnowledge } from "../investigation-knowledge";
import { casePromptCompactOn } from "../investigation-prompt-compact";
import { caseCustomerSearchText } from "../investigation-customer-context";
import { SAV_SMART_MAX_EMBED_CALLS, type SmartKnowledgePort } from "./smart-agent";
import { runSmartBenchSearchTurn } from "./smart-bench-search";
import { smartCaseKnowledge } from "./smart-case-provider";
import { searchSmartKnowledge, smartDbRetrievalBackend } from "./smart-knowledge";
import { savV2SmartLiveSearchOn, smartLiveKnowledge, type SmartLiveSearch } from "./smart-live-search";
import { smartGeminiEmbed, smartGeminiModel, smartInputCap, type SmartModelPort } from "./smart-model";
import type { CaseV2Network } from "../investigation-v2-providers";
import { savKnowledgeRelatedOn } from "../../knowledge-related";
import { smartCircuitQuestions, smartDiagnosticQuestionsView } from "./smart-diagnostic-questions";

export const smartSearchQuestionSchema = z.string().trim().min(3).max(4_000);
const measurementRow = z.object({
  question: smartSearchQuestionSchema,
  expected: z.union([z.literal("aucune"), z.array(z.uuid()).min(1).max(30)]),
}).strict();
type MeasurementRow = z.infer<typeof measurementRow>;
type Env = Readonly<Record<string, string | undefined>>;
type SearchReading = { status: "ok" | "unavailable"; rankedLists: string[][]; transmitted: string[] };
export type SearchQuestion = (question: string) => Promise<SearchReading>;

export function parseSmartSearchDataset(text: string): MeasurementRow[] {
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) throw Error("SAV_SEARCH_DATASET_EMPTY");
  return lines.map((line, index) => {
    try { return measurementRow.parse(JSON.parse(line)); }
    catch { throw Error(`SAV_SEARCH_DATASET_ROW_${index + 1}`); }
  });
}

/** Search-only Smart turn on the SAV index, with a synthetic case and no trace or persistent bench report. */
export function privateSmartSearchQuestion(deps: {
  env?: Env; now?: () => Date; model?: SmartModelPort; network?: CaseV2Network;
  search?: (question: string, at: Date) => Promise<SmartKnowledgePort>;
} = {}): SearchQuestion {
  const env = deps.env ?? process.env, now = deps.now ?? (() => new Date());
  return async question => {
    const at = now();
    if (!deps.model && smartInputCap(env, at) === null) return { status: "unavailable", rankedLists: [], transmitted: [] };
    const model = deps.model ?? smartGeminiModel({ env: () => env, now, timeoutMs: 15_000, network: deps.network });
    const transmitted = new Set<string>(), rankedLists: string[][] = [];
    let searchUnavailable = false, sendAttempted = false;
    const observedModel: SmartModelPort = async call => {
      // Only IDs from the actual decide payload are observed. A tool result can be cut by the turn's byte limit.
      const result = await model(call);
      if (call.kind !== "decide" || (result.status !== "ok" && !result.sent)) return result;
      sendAttempted = true;
      const payload = call.payload as { cards: { cardId: string }[]; toolResults?: { cards?: { cardId: string }[] }[] };
      for (const card of payload.cards) transmitted.add(card.cardId);
      for (const tool of payload.toolResults ?? []) for (const card of tool.cards ?? []) transmitted.add(card.cardId);
      return result;
    };
    try {
      const knowledge = await (deps.search ?? searchQuestionKnowledge(env, deps.network))(question, at);
      const result = await runSmartBenchSearchTurn({ subject: "", body: question, thread: [] }, { now: at, env, model: observedModel, knowledge: async needs => {
        const found = await knowledge(needs);
        if (found.status !== "ok" || found.codes.some(code => /^live_search_(?:timeout|failed|unavailable)$/.test(code))) searchUnavailable = true;
        for (const need of needs) rankedLists.push(found.sources.filter(card => card.needIds.includes(need.id)).map(card => card.cardId));
        return found;
      } });
      const status = searchUnavailable || !result.reading || (rankedLists.length > 0 && !sendAttempted) ? "unavailable" : "ok";
      return { status, rankedLists, transmitted: [...transmitted] };
    } catch {
      return { status: "unavailable", rankedLists: [], transmitted: [] };
    }
  };
}

function searchQuestionKnowledge(env: Env, network?: CaseV2Network) {
  return async (question: string, now: Date): Promise<SmartKnowledgePort> => {
    const live = savV2SmartLiveSearchOn(env), precision = smartLiveSearchPrecisionOn(env);
    const related = savKnowledgeRelatedOn(env);
    const scope = { locale: "fr-FR", audience: "support" as const, now };
    const transport = smartGeminiEmbed({ env: () => env, now: () => now, dimension: SAV_RETRIEVAL_EMBEDDING_DIMENSION, network });
    let embeds = 0;
    const backend = smartDbRetrievalBackend({ now: () => now, precision, compact: !precision && casePromptCompactOn(env), related,
      embed: texts => ++embeds <= SAV_SMART_MAX_EMBED_CALLS ? transport(texts) : Promise.resolve({ status: "failed", problem: "call_budget", sent: false }),
    }, now);
    const baseline = precision ? null : await selectCaseKnowledge({ body: { ...emptyCaseBody(),
      openRequests: [{ id: "r1", family: "other", status: "open", summary: "Demande de mesure", openedAt: now.toISOString() }],
    } }, backend, { ...scope, customerWords: caseCustomerSearchText({ latestMessage: { subject: "", text: question } }), lexicalRecall: true, related });
    const selection = baseline?.status === "ready" ? baseline.selection : null;
    const circuitCards = selection?.cards ?? [];
    const circuitPort = baseline && !selection ? async () => ({ status: "unavailable" as const, sources: [], codes: ["search_failed"] })
      : smartCaseKnowledge({ knowledge: circuitCards, coverage: selection?.coverage });
    const questions = related ? smartCircuitQuestions(circuitCards) : undefined;
    const circuit: SmartKnowledgePort = !questions ? circuitPort : async needs => {
      const found = await circuitPort(needs);
      return { ...found, sources: found.sources.map(card => ({ ...card, ...smartDiagnosticQuestionsView(card, questions) })) };
    };
    if (!live) return circuit;
    let initial = true;
    const search: SmartLiveSearch = needs => {
      const fallback = initial && precision ? smartSearchFallbackText(question) : undefined;
      initial = false;
      return searchSmartKnowledge(backend, scope, { precision, fallback, related })(needs);
    };
    return smartLiveKnowledge({ circuit, circuitCards, search, precision }).port;
  };
}

export async function verifySmartFicheSearch(itemId: string, questions: readonly string[], search: SearchQuestion) {
  const results = [];
  for (const [index, question] of questions.entries()) {
    const result = await search(question);
    const ranks = result.rankedLists.map(ids => ids.indexOf(itemId) + 1).filter(rank => rank > 0);
    const bestRank = ranks.length ? Math.min(...ranks) : null;
    results.push({ questionNumber: index + 1, status: result.status, rank: bestRank, inTop3: bestRank !== null && bestRank <= 3 });
  }
  return { itemId, allInTop3: results.every(row => row.status === "ok" && row.inTop3), results };
}

export async function measureSmartSearch(rows: readonly MeasurementRow[], search: SearchQuestion) {
  let evaluated = 0, unavailable = 0, positives = 0, negatives = 0, top1 = 0, top3 = 0, empty = 0, sent = 0, irrelevant = 0;
  for (const row of rows) {
    const result = await search(row.question);
    if (result.status !== "ok") { unavailable++; continue; }
    evaluated++;
    const expected = new Set(row.expected === "aucune" ? [] : row.expected);
    sent += result.transmitted.length;
    irrelevant += result.transmitted.filter(id => !expected.has(id)).length;
    if (row.expected === "aucune") {
      negatives++;
      if (!result.transmitted.length) empty++;
    } else {
      positives++;
      if (result.rankedLists.some(ids => ids[0] && expected.has(ids[0]))) top1++;
      if (result.rankedLists.some(ids => ids.slice(0, 3).some(id => expected.has(id)))) top3++;
    }
  }
  const pct = (count: number, total: number) => total ? 100 * count / total : null;
  return { evaluated, unavailable, positives, negatives, top1, top3, empty, sent, irrelevant,
    percent: { top1: pct(top1, positives), top3: pct(top3, positives), irrelevant: pct(irrelevant, sent), noneWithoutCard: pct(empty, negatives) } };
}
