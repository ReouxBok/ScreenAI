import type { SavRetrievalCandidate } from "../../request-retrieval";
import type { KnowledgeRef } from "../case-types";
import type { CaseCustomerContext } from "../investigation-customer-context";
import type { SmartKnowledgePort, SmartKnowledgeResult } from "./smart-agent";
import { smartSearchPrecisionOn } from "../../smart-search-precision";
export { SAV_V2_SMART_LIVE_SEARCH_ENV, savV2SmartLiveSearchOn } from "../../smart-search-precision";

/*
 * Live search (26/11, behind `SAV_V2_SMART_LIVE_SEARCH=on`): in production, `chercher_fiches` really searches with the words the model wrote.
 * Before, the production port (`smartCaseKnowledge`) gave back the circuit's first cards whatever the query (real case 26/11: « agents créés
 * depuis Limova 3 », the agent could not reach the card « agent téléphonique ou chatbot » and asked its question again).
 *
 * Same engine as the shadow and the bench (`retrieveSavKnowledgeByRequest`, `smartSourcesOf`: `smartCaseLiveSearch`, investigation-smart-live-search.ts), on the circuit's OWN search ports: the V2 vector
 * index (published, AI enabled, support audience, valid, not expired: the same filters as the first search), the V2 embedding budget and the call
 * ledger of the input (`createCaseBudgetedRetrieval`: pause, owner and case version read before every embedding; live searches on their OWN ledger
 * subject `<input>.knowledge.live`, at most 3 embeddings per input, so the circuit's first search keeps its own keys; a query already paid is reused
 * at no cost). Never the model's reservation: no `reservationExceeded` from a search.
 * Bounds of one turn: 2 live searches, 3 new cards each, 8 s each (past it the turn goes on). A card already in hand is not given twice.
 * Initial precision failures stop the turn. Later searches keep the circuit fallback for a timeout or thrown error.
 * The cards found are proven again by the runner at their exact version (`readScopeCards`) before the validator reads them.
 */

export const SAV_SMART_LIVE_SEARCH_LIMITS = Object.freeze({ searchesPerTurn: 2, cardsPerSearch: 3, timeoutMs: 8_000, foundPerTurn: 6 });
/** The coverage limitation the runner adds when it adopts a card found by a live search. */
export const SAV_SMART_LIVE_SEARCH_LIMITATION = "smart_live_search";

export type SmartLiveSearchResult = SmartKnowledgeResult & Readonly<{ cards: readonly SavRetrievalCandidate[] }>;
export type SmartLiveSearch = (needs: Parameters<SmartKnowledgePort>[0]) => Promise<SmartLiveSearchResult>;

/**
 * The first call uses the circuit's cards, or the live search with precision on. Later calls (`chercher_fiches`) run within the turn's bounds.
 */
export function smartLiveKnowledge(input: Readonly<{
  circuit: SmartKnowledgePort; circuitCards: readonly SavRetrievalCandidate[]; search: SmartLiveSearch;
  precision?: boolean;
  limits?: Partial<Readonly<Record<keyof typeof SAV_SMART_LIVE_SEARCH_LIMITS, number>>>;
}>): Readonly<{ port: SmartKnowledgePort; found: () => SavRetrievalCandidate[] }> {
  const limits = { ...SAV_SMART_LIVE_SEARCH_LIMITS, ...input.limits };
  const precision = input.precision ?? smartSearchPrecisionOn();
  const found: SavRetrievalCandidate[] = [];
  const held = (id: string, version: string) => [...input.circuitCards, ...found].some(card => card.id === id && card.contentVersionId === version);
  let calls = 0, searches = 0, queue: Promise<unknown> = Promise.resolve();
  const fallback = async (needs: Parameters<SmartKnowledgePort>[0], codes: readonly string[]): Promise<SmartKnowledgeResult> => {
    const base = await input.circuit(needs);
    return { ...base, codes: [...new Set([...base.codes, ...codes])] };
  };
  let timedOut = false;
  const live = async (needs: Parameters<SmartKnowledgePort>[0], initial: boolean): Promise<SmartKnowledgeResult> => {
    const failedInitial = (codes: readonly string[]): SmartKnowledgeResult => ({
      status: "unavailable", sources: [], codes, initialSearchUnavailable: true,
    });
    if (timedOut || searches >= limits.searchesPerTurn || (precision && found.length >= limits.foundPerTurn)) return fallback(needs, ["live_search_limit"]);
    if (!initial) searches += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: SmartLiveSearchResult | "timeout";
    try {
      result = await Promise.race([input.search(needs), new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), limits.timeoutMs); })]);
    } catch {
      return initial && precision ? failedInitial(["live_search_failed"]) : fallback(needs, ["live_search_failed"]);
    } finally { if (timer) clearTimeout(timer); }
    if (result === "timeout") {
      timedOut = precision;
      return initial && precision ? failedInitial(["live_search_timeout"]) : fallback(needs, ["live_search_timeout"]);
    }
    if (result.status !== "ok") {
      if (!precision) return fallback(needs, ["live_search_unavailable", ...result.codes]);
      const codes = ["live_search_unavailable", ...result.codes.filter(code => code !== "knowledge_search_unavailable")];
      return initial ? failedInitial(codes) : { status: "unavailable", sources: [], codes };
    }
    const fresh = result.sources.filter(source => !held(source.cardId, source.version)).slice(0, initial ? limits.foundPerTurn : limits.cardsPerSearch);
    for (const source of fresh) {
      const card = result.cards.find(row => row.id === source.cardId && row.contentVersionId === source.version);
      if (card && found.length < limits.foundPerTurn) found.push(card);
    }
    const kept = fresh.filter(source => found.some(card => card.id === source.cardId && card.contentVersionId === source.version));
    return { status: "ok", sources: kept, codes: [...new Set(["live_search", ...result.codes, ...(kept.length < result.sources.length ? ["live_search_known_cards"] : [])])] };
  };
  const port: SmartKnowledgePort = needs => {
    calls += 1;
    const initial = calls === 1;
    if (initial && !precision) return input.circuit(needs);
    const next = queue.then(() => live(needs, initial));
    queue = next.catch(() => undefined);
    return next;
  };
  return { port, found: () => [...found] };
}

/**
 * The live cards of each model call, from the provider to the runner of the SAME run (the provider writes, the runner takes once after the call).
 * Process memory only, bounded: a call whose runner never takes its entry is dropped first.
 */
export function createSmartLiveFoundRegistry(max = 32) {
  const entries = new Map<string, KnowledgeRef[]>();
  return {
    put: (callKey: string, refs: readonly KnowledgeRef[]) => {
      if (!refs.length) return;
      entries.delete(callKey);
      entries.set(callKey, refs.map(ref => ({ knowledgeId: ref.knowledgeId, contentVersionId: ref.contentVersionId })));
      while (entries.size > max) entries.delete(entries.keys().next().value!);
    },
    take: (callKey: string): KnowledgeRef[] => {
      const refs = entries.get(callKey) ?? [];
      entries.delete(callKey);
      return refs;
    },
  };
}

/**
 * The knowledge references a decision proposal shows (reply citations, answer steps, impossibility claims, handoff report), read defensively from the
 * unvalidated output: only `{ knowledgeId, contentVersionId }` strings, at most 12. The runner proves each one again (exact version, valid now) before
 * the validator reads it: a stored proposal citing a card found live is re-checked without a new model call.
 */
export function smartProposalKnowledgeRefs(output: unknown): KnowledgeRef[] {
  const out = new Map<string, KnowledgeRef>();
  const walk = (value: unknown, depth: number) => {
    if (out.size >= 12 || depth > 6 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 40)) walk(item, depth + 1); return; }
    const row = value as Record<string, unknown>;
    if (typeof row.knowledgeId === "string" && typeof row.contentVersionId === "string" && row.knowledgeId && row.contentVersionId)
      out.set(`${row.knowledgeId}:${row.contentVersionId}`, { knowledgeId: row.knowledgeId.slice(0, 200), contentVersionId: row.contentVersionId.slice(0, 200) });
    for (const key of Object.keys(row).slice(0, 40)) walk(row[key], depth + 1);
  };
  walk(output, 0);
  return [...out.values()];
}

const clean = (value: string) => value.replace(/\[[^\]]{0,40}masqu[ée]e?s?\]/g, " ").replace(/\s+/g, " ").trim();
const SEARCH_CHARS = 600, PART_CHARS = 280;

/**
 * The circuit's « customer words » query on a continuation (a customer reply after our message): the latest mail, then our last message
 * (the question asked) and the customer's message before it, bounded to the search's 600 characters. No exchange before: null (the caller keeps
 * `caseCustomerSearchText`). The model still reads the whole thread; this only lets the first search find what the reply refers to.
 */
export function smartContinuationSearchText(context: CaseCustomerContext | null | undefined): string | null {
  const latest = context?.latestMessage, thread = context?.thread ?? [];
  if (!latest) return null;
  const lastSupport = thread.map(row => row.from).lastIndexOf("support");
  if (lastSupport < 0) return null;
  const before = thread.slice(0, lastSupport).filter(row => row.from === "customer").at(-1);
  const parts = [clean(`${latest.subject} ${latest.text}`).slice(0, PART_CHARS), clean(thread[lastSupport]!.text).slice(0, PART_CHARS),
    before ? clean(before.text).slice(0, PART_CHARS) : ""].filter(Boolean);
  const text = parts.join(" — ");
  const words = text.length <= SEARCH_CHARS ? text : text.slice(0, SEARCH_CHARS).replace(/\s+\S*$/, "");
  return words.length >= 3 ? words : null;
}
