import { createSavKnowledgeVectorIndex, SAV_RETRIEVAL_EMBEDDING_DIMENSION } from "../../request-retrieval-db";
import { retrieveSavKnowledgeByRequest, savCustomerProcedureSteps, savRetrievalCardSizeFixOn, SAV_RETRIEVAL_LIMITS, type SavRetrievalBackend, type SavRetrievalCandidate, type SavRequestRetrievalResult } from "../../request-retrieval";
import type { SmartKnowledgePort } from "./smart-agent";
import type { SmartSource } from "./smart-checks";
import type { SmartEmbedPort } from "./smart-model";
import { smartLiveSearchPrecisionOn } from "../../smart-search-precision";
import type { SmartLiveSearch } from "./smart-live-search";
import { savKnowledgeRelatedOn } from "../../knowledge-related";

/*
 * Agent SAV intelligent, lot C (20/11): the knowledge of one turn through the EXISTING search, unchanged (`retrieveSavKnowledgeByRequest` and the
 * SAV vector index `createSavKnowledgeVectorIndex`): the SAV cards currently admissible (SAV articles, published, AI enabled, indexed, French,
 * support audience, checked within 90 days, valid, not expired), at most 39 today, 3 needs, 3 cards per need, 6 in all. The only difference is
 * who pays the query embedding: the shadow's own ledger (`embed` port), never V2's budget. No theme filter yet (lot C of the plan, later).
 */

/** The search requests of a reading: each need's search words (its ask when it has none), bounded like V1's. */
export function smartRetrievalRequests(needs: Parameters<SmartKnowledgePort>[0]) {
  return needs.map(need => ({ id: need.id, summary: (need.search?.trim() || need.ask.trim()).slice(0, 600) })).filter(request => request.summary.length >= 3);
}

export function preciseSmartRetrievalInput(needs: Parameters<SmartKnowledgePort>[0], fallback?: string) {
  const requests = needs.flatMap(need => {
    const summary = need.search?.trim().slice(0, 600) ?? "";
    return summary.length >= 3 ? [{ id: need.id, summary }] : [];
  });
  let fallbackRequestId: string | undefined;
  if (fallback && fallback.length >= 3 && requests.length < SAV_RETRIEVAL_LIMITS.requests) {
    const missing = needs.find(need => !requests.some(request => request.id === need.id));
    if (missing) {
      fallbackRequestId = requests.length ? missing.id : undefined;
      requests.push({ id: missing.id, summary: fallback });
    }
  }
  return { requests, smartPrecision: { fallback, fallbackRequestId } };
}

/** The cards of a retrieval result, with the needs each one was found for (a card of need A never supports need B). */
export function smartSourcesOf(result: SavRequestRetrievalResult): SmartSource[] {
  return result.sources.map(source => ({
    cardId: source.id, version: source.contentVersionId, title: source.title, content: source.content,
    // SAV_RETRIEVAL_CARD_SIZE_FIX on: a procedure card's customer steps, as the V1 planner reads them (never an internal step).
    steps: (savRetrievalCardSizeFixOn() ? savCustomerProcedureSteps(source.resolution) : null)
      ?? (Array.isArray(source.resolution?.steps) ? (source.resolution!.steps as unknown[]).filter((step): step is string => typeof step === "string") : []),
    needIds: [...source.requestIds],
    validUntil: typeof source.resolution?.validUntil === "string" && source.resolution.validUntil ? source.resolution.validUntil : null,
    ...(source.diagnosticQuestions?.length ? { diagnosticQuestions: source.diagnosticQuestions } : {}),
  }));
}

/** Closed codes of a retrieval result (statuses per need, then validity alerts), never a card's text. */
export function smartRetrievalCodes(result: SavRequestRetrievalResult): string[] {
  return [...new Set([...result.requests.map(row => `${row.requestId}:${row.status}`), ...result.requests.flatMap(row => row.limitations),
    ...result.alerts.map(alert => alert.code)])].slice(0, 30);
}

type SmartDbSearchOptions = Readonly<{ now: () => Date; embed: SmartEmbedPort; precision?: boolean; fallback?: string; compact?: boolean; related?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}>;

export function smartDbRetrievalBackend(deps: SmartDbSearchOptions, now: Date): SavRetrievalBackend {
  const index = createSavKnowledgeVectorIndex({ locale: "fr-FR", audience: "support", now, compact: deps.compact ?? !deps.precision, precision: deps.precision });
  const vectors = deps.related ? new Map<string, number[]>() : null;
  return {
    readRevision: () => index.readRevision(),
    async search(queries, limit) {
      if (!queries.length) return [];
      if (!(await index.available())) return queries.map(() => []);
      const embedded = await deps.embed(queries);
      if (embedded.status !== "ok") throw Error(`SMART_EMBED_${embedded.problem}`);
      if (embedded.vectors.some(vector => vector.length !== SAV_RETRIEVAL_EMBEDDING_DIMENSION)) throw Error("SMART_EMBED_INVALID");
      if (vectors) {
        queries.forEach((query, offset) => vectors.set(query, embedded.vectors[offset]!));
        return index.searchByVectors(queries, embedded.vectors, limit, { canonicalSupport: true });
      }
      return index.searchByVectors(queries, embedded.vectors, limit);
    },
    ...(vectors ? { async searchRelated(query: string, itemIds: readonly string[], limit: number) {
      const vector = vectors.get(query);
      if (!vector) return [];
      const [cards] = await index.searchByVectors([query], [vector], limit, { canonicalSupport: true, itemIds });
      return cards ?? [];
    } } : {}),
  };
}

/** The production index and search, with query embedding through the caller's port. */
export function searchSmartKnowledge(backend: SavRetrievalBackend, scope: { locale: string; audience: "support" | "lead"; now: Date },
  options: { precision?: boolean; fallback?: string; related?: boolean } = {}): SmartLiveSearch {
  return async needs => {
    const plan = options.precision ? preciseSmartRetrievalInput(needs, options.fallback) : { requests: smartRetrievalRequests(needs) };
    if (!plan.requests.length) return { status: "ok", sources: [], cards: [], codes: ["no_searchable_need"] };
    const keyOf = (card: Pick<SavRetrievalCandidate, "id" | "contentVersionId">) => `${card.id}:${card.contentVersionId}`;
    const returned = new Map<string, SavRetrievalCandidate>();
    const smartRelated = options.related ? { typedRequestIds: new Set(needs.filter(need => (need.search?.trim().length ?? 0) >= 3).map(need => need.id)) } : undefined;
    const result = await retrieveSavKnowledgeByRequest({ ...plan, ...scope, smartRelated }, {
      readRevision: () => backend.readRevision(),
      async search(queries, limit) {
        const batches = await backend.search(queries, limit);
        for (const batch of batches) for (const card of batch) returned.set(keyOf(card), card);
        return batches;
      },
      ...(backend.searchRelated ? { async searchRelated(query: string, itemIds: readonly string[], limit: number) {
        const cards = await backend.searchRelated!(query, itemIds, limit);
        for (const card of cards) if (!returned.has(keyOf(card))) returned.set(keyOf(card), card);
        return cards;
      } } : {}),
    });
    const sources = smartSourcesOf(result);
    return { status: result.revision === null ? "unavailable" : "ok", sources, codes: smartRetrievalCodes(result),
      cards: result.sources.flatMap(source => {
        const card = returned.get(keyOf(source));
        return card ? [card] : [];
      }) };
  };
}

export function smartDbKnowledge(deps: SmartDbSearchOptions): SmartKnowledgePort {
  const options = { ...deps, precision: deps.precision ?? smartLiveSearchPrecisionOn(deps.env), related: deps.related ?? savKnowledgeRelatedOn(deps.env) };
  return async needs => {
    try {
      const now = deps.now();
      if (!smartRetrievalRequests(needs).length) return { status: "ok", sources: [], codes: ["no_searchable_need"] };
      const { status, sources, codes } = await searchSmartKnowledge(smartDbRetrievalBackend(options, now), { locale: "fr-FR", audience: "support", now }, options)(needs);
      return { status, sources, codes };
    } catch { return { status: "unavailable", sources: [], codes: ["search_failed"] }; }
  };
}
