import { and, eq, ne, or } from "drizzle-orm";
import { closeDb, requireDb } from "@/db";
import { contentChunks, contentItems, contentVersions, savKnowledgeActivations } from "@/db/schema";
import { embedTexts } from "@/lib/embeddings";
import { savSearchIndexText } from "@/lib/sav/search-index-text";
import { writeSavSearchIndex } from "@/lib/sav/search-index-store";
import { smartSearchPrecisionOn } from "@/lib/sav/smart-search-precision";

async function reindex(apply: boolean) {
  const db = requireDb();
  const versions = await db.select({ itemId: contentItems.id, versionId: contentVersions.id, title: contentItems.title,
    activeVersion: savKnowledgeActivations.versionId, activeTitle: savKnowledgeActivations.title, metadata: contentVersions.metadata })
    .from(contentItems).leftJoin(savKnowledgeActivations, eq(savKnowledgeActivations.itemId, contentItems.id))
    .innerJoin(contentVersions, and(eq(contentVersions.itemId, contentItems.id),
      or(eq(contentVersions.id, contentItems.publishedVersionId), eq(contentVersions.id, savKnowledgeActivations.versionId))))
    .where(and(eq(contentItems.agentKey, "sav"), eq(contentItems.type, "article"), ne(contentItems.status, "archived"),
      ne(contentItems.slug, "sav-master-playbook"))).orderBy(contentItems.id, contentVersions.id);
  if (!apply) return { dryRun: true, versions: versions.length };
  let indexed = 0, skipped = 0;
  for (const version of versions) {
    const title = version.activeVersion === version.versionId ? version.activeTitle! : version.title;
    const readChunks = (db: Pick<ReturnType<typeof requireDb>, "select">) => db.select({
      id: contentChunks.id, ordinal: contentChunks.ordinal, heading: contentChunks.heading, content: contentChunks.content, intents: contentChunks.intents,
    }).from(contentChunks).where(and(eq(contentChunks.itemId, version.itemId), eq(contentChunks.versionId, version.versionId))).orderBy(contentChunks.ordinal);
    const chunks = await readChunks(db);
    if (!chunks.length || !("intents" in version.metadata)) { skipped++; continue; }
    const metadata = version.metadata;
    const vectors = await embedTexts(chunks.map(chunk => savSearchIndexText(title, chunk, { ...metadata, intents: chunk.intents })), "RETRIEVAL_DOCUMENT", { scope: "sav" });
    const written = await db.transaction(async tx => {
      const [item] = await tx.select().from(contentItems).where(eq(contentItems.id, version.itemId)).for("update");
      if (!item || item.agentKey !== "sav" || item.type !== "article" || item.status === "archived") return false;
      const [active] = await tx.select().from(savKnowledgeActivations).where(eq(savKnowledgeActivations.itemId, version.itemId));
      const currentTitle = active?.versionId === version.versionId ? active.title : item.publishedVersionId === version.versionId ? item.title : null;
      if (title !== currentTitle || JSON.stringify(chunks) !== JSON.stringify(await readChunks(tx))) return false;
      await writeSavSearchIndex(tx, { ...version, title, chunks, vectors });
      return true;
    });
    if (written) indexed++; else skipped++;
  }
  return { dryRun: false, versions: versions.length, indexed, skipped };
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => arg !== "--apply")) throw Error("USAGE");
  const apply = args.includes("--apply");
  if (apply && !smartSearchPrecisionOn()) throw Error("SAV_SEARCH_PRECISION_REQUIRED");
  console.log(JSON.stringify(await reindex(apply)));
} catch {
  console.error("SAV_SEARCH_REINDEX_FAILED");
  process.exitCode = 1;
} finally {
  await closeDb();
}
