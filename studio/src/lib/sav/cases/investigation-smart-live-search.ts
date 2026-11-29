import { createCaseBudgetedRetrieval, type CaseBudgetedRetrievalDeps } from "./investigation-budgeted-retrieval";
import type { CaseInvestigationModelRequest } from "./investigation-runner";
import { searchSmartKnowledge } from "./smart/smart-knowledge";
import type { SmartLiveSearch } from "./smart/smart-live-search";
import { smartSearchFallbackText, smartSearchPrecisionOn } from "../smart-search-precision";
import { savKnowledgeRelatedOn } from "../knowledge-related";

/*
 * Live search (26/11): the circuit side of `chercher_fiches` in production. Kept OUT of `smart/`: it reaches the runner and the call ledger,
 * which the smart entry points (shadow, bench, self-test) must never import (`smart-imports.test.ts`). Wired by the V2 factory only.
 */

/**
 * Live search (26/11): `chercher_fiches` in production (`SAV_V2_SMART_LIVE_SEARCH=on`, smart-live-search.ts): the same engine on the circuit's budgeted search
 * of one case input (V2 index, V2 embedding budget, the input's call ledger). One budgeted retrieval per turn: a stop is final for it.
 */
export function smartCaseLiveSearch(deps: Omit<CaseBudgetedRetrievalDeps, "snapshot" | "inputKey"> & Readonly<{ scope: Readonly<{ locale: string; audience: "support" | "lead" }>; now: () => Date }>) {
  return (request: Pick<CaseInvestigationModelRequest, "snapshot" | "inputKey" | "customerContext">): SmartLiveSearch => {
    // Its own ledger subject (`<input>.knowledge.live`, 3 embeddings at most): the circuit's first search keeps all of its own keys, a relaunch included.
    const related = savKnowledgeRelatedOn();
    const retrieval = createCaseBudgetedRetrieval({ ...deps, snapshot: request.snapshot, inputKey: request.inputKey, subjectSuffix: ".live", related });
    const precision = smartSearchPrecisionOn();
    let first = true;
    return async needs => {
      const fallback = precision && first ? smartSearchFallbackText(request.customerContext?.latestMessage?.text) : undefined;
      first = false;
      try {
        const result = await searchSmartKnowledge(retrieval.backend, { ...deps.scope, now: deps.now() }, { precision, fallback, related })(needs);
        const stopped = retrieval.stop();
        if (stopped) return { status: "unavailable", sources: [], cards: [], codes: [`live_${stopped.reason}`] };
        return result;
      } catch {
        const stopped = retrieval.stop();
        return { status: "unavailable", sources: [], cards: [], codes: [stopped ? `live_${stopped.reason}` : "live_search_failed"] };
      }
    };
  };
}
