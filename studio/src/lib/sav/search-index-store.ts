import { randomUUID } from "node:crypto";
import { savSyncState } from "@/db/schema";
import type { WorkflowTransaction } from "@/lib/workflow";
import { SAV_SEARCH_INDEX_PREFIX, SAV_SEARCH_INDEX_REVISION_KEY } from "./search-index-text";

/** SAV-only embeddings beside the legacy index, keyed by immutable version and chunk ordinal. */
export async function writeSavSearchIndex(tx: WorkflowTransaction, input: {
  versionId: string; title: string; chunks: readonly { ordinal: number }[]; vectors: readonly number[][];
}) {
  const rows = [
    { key: SAV_SEARCH_INDEX_PREFIX + input.versionId, cursor: JSON.stringify({ title: input.title,
      vectors: Object.fromEntries(input.chunks.map((chunk, index) => [chunk.ordinal, input.vectors[index]])) }) },
    { key: SAV_SEARCH_INDEX_REVISION_KEY, cursor: randomUUID() },
  ];
  for (const row of rows) await tx.insert(savSyncState).values(row).onConflictDoUpdate({
    target: savSyncState.key, set: { cursor: row.cursor, updatedAt: new Date() },
  });
}
