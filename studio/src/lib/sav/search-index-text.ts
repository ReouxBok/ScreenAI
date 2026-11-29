import type { ArticleMetadata } from "@/db/schema";

export const SAV_SEARCH_INDEX_PREFIX = "sav-search-index-v1:";
export const SAV_SEARCH_INDEX_REVISION_KEY = SAV_SEARCH_INDEX_PREFIX + "revision";

export function savSearchIndexText(title: string, chunk: { heading: string; content: string }, metadata?: Partial<ArticleMetadata>) {
  return [title, chunk.heading, chunk.content, ...new Set([...(metadata?.resolution?.symptoms ?? []), ...(metadata?.intents ?? [])])].join("\n");
}
