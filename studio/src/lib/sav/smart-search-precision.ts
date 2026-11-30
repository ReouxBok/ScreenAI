import { splitSavMessageText } from "./message-context";
import { savLexicalMatch } from "./knowledge-lexical";
import type { SavRetrievalCandidate } from "./request-retrieval";

export const SAV_CASE_RELEVANCE_SEMANTIC_FLOOR = 0.65;
type Env = Readonly<Record<string, string | undefined>>;
export const SAV_V2_SMART_LIVE_SEARCH_ENV = "SAV_V2_SMART_LIVE_SEARCH";
// SAV-163: autonomy implies live search (same test as smartAutonomyEnabled, inlined to keep this module free of case imports).
export const savV2SmartLiveSearchOn = (env: Env) => env[SAV_V2_SMART_LIVE_SEARCH_ENV] === "on" || env.SAV_V2_SMART_AUTONOMY === "on";
export const smartSearchPrecisionOn = (env: Env = process.env) => env.SAV_V2_SMART_SEARCH_PRECISION === "on";
export const smartLiveSearchPrecisionOn = (env: Env = process.env) => savV2SmartLiveSearchOn(env) && smartSearchPrecisionOn(env);

export function savCardPassesSemanticFloor(card: SavRetrievalCandidate) {
  return card.semanticScore !== null && Number.isFinite(card.semanticScore) && card.semanticScore >= SAV_CASE_RELEVANCE_SEMANTIC_FLOOR;
}

export function savPreciseLexicalMatch(query: string, card: SavRetrievalCandidate) {
  const symptoms = Array.isArray(card.resolution?.symptoms) ? card.resolution.symptoms.filter((value): value is string => typeof value === "string") : [];
  return savLexicalMatch(query, { title: card.title, symptoms }).strong >= 2;
}

export function smartSearchFallbackText(body: string | undefined) {
  return splitSavMessageText(body ?? "").currentText.replace(/\[[^\]]{0,40}masqu[ée]e?s?\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
}
