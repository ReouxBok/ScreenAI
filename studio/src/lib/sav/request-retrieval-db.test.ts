import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, like } from "drizzle-orm";
import { createSavTestDb } from "../../../test/sav-db";
import { activeKnowledge, contentChunks, contentItems, contentVersions, knowledgeFamilies, knowledgeFamilyRevisions, knowledgeProjections, knowledgeRevisions, reviewEvents, savKnowledgeActivations, savSyncState } from "@/db/schema";
import { ACCESS_SKILL_TEST_PROVIDER_ENV } from "../../../test/sav-access-skill-double";
const vector = () => [1, ...new Array<number>(767).fill(0)];
const state = vi.hoisted(() => ({ db: null as unknown, embed: vi.fn() }));
vi.mock("@/db", () => ({ requireDb: () => state.db }));
vi.mock("@/lib/embeddings", () => ({ embedTexts: state.embed }));
vi.mock("@/lib/knowledge/contracts", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/knowledge/contracts")>(), assertKnowledgeUgoApproval: vi.fn(),
}));
import { searchSavKnowledgeByRequest, createSavKnowledgeVectorIndex } from "./request-retrieval-db";
import { runWithSavRetrievalCardSizeFix } from "./request-retrieval";
import { writeSavSearchIndex } from "./search-index-store";
import { publish } from "@/lib/workflow";
import { smartDbKnowledge, smartDbRetrievalBackend, searchSmartKnowledge } from "./cases/smart/smart-knowledge";
import { smartReading } from "./cases/smart/smart-test-doubles";
import { accessSkillWireAnswer } from "./cases/access-skill/access-skill-wire";
import { SAV_SMART_BENCH_SELFTEST_PREFIX, smartBenchRunPattern } from "./cases/smart/smart-bench-selftest";
import { readSmartLedger, type SmartItemRow } from "./cases/smart/smart-ledger";
import { decryptSavPayload } from "./crypto";
import { SAV_SMART_LIVE_SEARCH_LIMITS } from "./cases/smart/smart-live-search";
import { verifyFicheSearchTools } from "@/lib/mcp/verify-fiche-search";
import type { StudioMcpContext } from "@/lib/mcp/tools";
import { canonicalKnowledgeSchema } from "@/lib/knowledge/contracts";
const now = new Date("2026-10-15T12:00:00Z");
let f: Awaited<ReturnType<typeof createSavTestDb>>;
async function seed(slug: string, options: { active?: boolean; published?: boolean; locale?: string; audience?: string; verifiedAt?: Date; validUntil?: string; aiEnabled?: boolean; content?: string } = {}) {
  const [item] = await f.db.insert(contentItems).values({ slug, type: "article", title: slug, ownerEmail: "staff@example.invalid", status: "published", agentKey: "sav", aiEnabled: options.aiEnabled ?? true, locale: options.locale ?? "fr-FR", verifiedAt: options.verifiedAt ?? new Date("2026-10-14T12:00:00Z") }).returning();
  const body = options.content ?? `Procédure synthétique ${slug} : ouvrir le diagnostic de test.`;
  const [version] = await f.db.insert(contentVersions).values({ itemId: item.id, version: 1, bodyMarkdown: body,
    metadata: { intents: [], limovaPaths: [], prerequisites: [], expectedResult: "Résultat fictif", troubleshooting: "", resolution: { audience: (options.audience ?? "support") as "support", symptoms: [slug], steps: [body], exceptions: [], escalation: "Revue humaine", productVersion: "test", ...(options.validUntil ? { validUntil: options.validUntil } : {}), supersedes: [], conflictsWith: [] } }, changeNote: "Fixture isolée", authorEmail: "staff@example.invalid" }).returning();
  if (options.published !== false) await f.db.update(contentItems).set({ publishedVersionId: version.id }).where(eq(contentItems.id, item.id));
  if (options.active !== false) await f.db.insert(savKnowledgeActivations).values({ itemId: item.id, versionId: version.id, title: slug, activatedBy: "fixture" });
  await f.db.insert(contentChunks).values({ itemId: item.id, versionId: version.id, ordinal: 0, content: body, embedding: vector() });
  return { item, version };
}
describe("SAV72 production query against an isolated database", () => {
  beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
  afterAll(async () => { await f.client.close(); });
  beforeEach(async () => {
    await f.client.exec("TRUNCATE content_items, active_knowledge, knowledge_revisions, knowledge_families CASCADE");
    state.embed.mockReset().mockImplementation(async (queries: string[]) => queries.map(vector));
    await f.db.insert(knowledgeRevisions).values({ id: "kb-initial", actorEmail: "staff@example.invalid" });
    await f.db.insert(activeKnowledge).values({ singleton: true, revisionId: "kb-initial" });
  });
  it("batches embeddings and keeps independent request mappings and whole active versions", async () => {
    const a = await seed("connecteur alpha"), b = await seed("téléphone beta");
    const result = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Connecteur alpha en erreur" }, { id: "b", summary: "Téléphone beta ne répond plus" }], now });
    expect(state.embed).toHaveBeenCalledTimes(1);
    expect(state.embed.mock.calls[0]).toEqual([["Connecteur alpha en erreur", "Téléphone beta ne répond plus"], "RETRIEVAL_QUERY", { scope: "sav" }]);
    expect(result.requests[0].candidateKeys[0]).toBe(`${a.item.id}:${a.version.id}`);
    expect(result.requests[1].candidateKeys[0]).toBe(`${b.item.id}:${b.version.id}`);
    expect(result.sources[0].grounding).toBe("unassessed");
    expect(result.sources[0].resolution).toMatchObject({ prerequisites: [], expectedResult: "Résultat fictif" });
  });
  it("SAV-162: la recherche précise lit les vecteurs enrichis et la recherche historique reste identique", async () => {
    const { item, version } = await seed("calendrier orme");
    const index = createSavKnowledgeVectorIndex({ now });
    const args = [["Calendrier fictif"], [vector()], 24] as const;
    const original = await index.searchByVectors(...args);
    await f.db.transaction(tx => writeSavSearchIndex(tx, { versionId: version.id, title: item.title, chunks: [{ ordinal: 0 }],
      vectors: [[0, 1, ...new Array<number>(766).fill(0)]] }));
    expect(await index.searchByVectors(...args)).toEqual(original);
    expect(await index.readRevision()).toBe("kb-initial");
    const precise = createSavKnowledgeVectorIndex({ now, precision: true });
    expect((await precise.searchByVectors(...args))[0]).toMatchObject([{ id: item.id, semanticScore: 0 }]);
    expect(await precise.readRevision()).toMatch(/^kb-initial:[0-9a-f-]{36}$/);
  });
  it("SAV-162: le port commun au banc et au shadow applique le seuil seulement avec les deux réglages", async () => {
    const { item } = await seed("connexion code");
    const queryVector = [0.64, Math.sqrt(1 - 0.64 ** 2), ...new Array<number>(766).fill(0)];
    const options = { now: () => now, embed: async () => ({ status: "ok" as const, vectors: [queryVector] }) };
    const needs = smartReading().needs;
    const matched = await smartDbKnowledge({ ...options, env: { SAV_V2_SMART_SEARCH_PRECISION: "on", SAV_V2_SMART_LIVE_SEARCH: "off" } })(needs);
    expect(matched.sources).toMatchObject([{ cardId: item.id }]);
    expect(await smartDbKnowledge({ ...options, env: { SAV_V2_SMART_SEARCH_PRECISION: "on", SAV_V2_SMART_LIVE_SEARCH: "on" } })(needs))
      .toMatchObject({ status: "ok", sources: [] });
  });
  it("SAV-162: la vérification solde les appels partis et bloque le secours après son retour", async () => {
    const scope = "verify-funded";
    for (const [name, value] of Object.entries({ ...ACCESS_SKILL_TEST_PROVIDER_ENV, SAV_V2_SMART_SEARCH_PRECISION: "on",
      SAV_V2_SMART_LIVE_SEARCH: "on", SAV_V2_SMART_BENCH_SELFTEST_ID: scope, SAV_ENCRYPTION_KEY_V1: "verify-funded-fixture-key-32-chars!" }))
      vi.stubEnv(name, value);
    const delayed = Promise.withResolvers<Response>();
    const network = vi.fn(async (url: string) => {
      if (url.endsWith(":generateContent")) return Response.json(accessSkillWireAnswer(smartReading()));
      return network.mock.calls.length === 4 ? delayed.promise : new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", network);
    const smartKnowledge = await import("./cases/smart/smart-knowledge");
    const { searchSmartKnowledge } = smartKnowledge;
    let latestSearch: ReturnType<ReturnType<typeof searchSmartKnowledge>> | undefined;
    const searchSpy = vi.spyOn(smartKnowledge, "searchSmartKnowledge").mockImplementation((...args) => {
      const search = searchSmartKnowledge(...args);
      return needs => {
        latestSearch = search(needs);
        return latestSearch;
      };
    });
    try {
      const { item } = await seed("calendrier orme", { verifiedAt: new Date(Date.now() - 86_400_000) });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const [tool] = verifyFicheSearchTools();
      const args = { itemId: item.id, questions: ["Question fictive orme", "Question fictive azur"] };
      const run = tool.run({ staff: { role: "admin" } } as StudioMcpContext, args);
      await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(SAV_SMART_LIVE_SEARCH_LIMITS.timeoutMs);
      const result = await run;
      expect(result.data?.results.map(row => row.status)).toEqual(["unavailable", "unavailable"]);
      expect(network.mock.calls.map(([url]) => url.split(":").at(-1))).toEqual(["generateContent", "batchEmbedContents", "generateContent", "batchEmbedContents"]);
      expect(await readSmartLedger(SAV_SMART_BENCH_SELFTEST_PREFIX, scope)).toMatchObject({ items: 1, settledMicroUsd: 4, open: {} });

      const orthogonalVector = [0, 1, ...vector().slice(2)];
      delayed.resolve(Response.json({ embeddings: [{ values: orthogonalVector }] }));
      expect(latestSearch).toBeDefined();
      await latestSearch;
      expect(network).toHaveBeenCalledTimes(4);
      expect(await readSmartLedger(SAV_SMART_BENCH_SELFTEST_PREFIX, scope)).toMatchObject({ items: 1, settledMicroUsd: 4, open: {} });
      const [entry] = await f.db.select().from(savSyncState).where(like(savSyncState.key, smartBenchRunPattern(scope)));
      expect(decryptSavPayload<SmartItemRow<null>>(entry.cursor!)).toMatchObject({ costMicroUsd: 4, result: null });
    } finally {
      delayed.resolve(new Response(null, { status: 503 }));
      vi.useRealTimers();
      searchSpy.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
  it.each([["sav", "off", "on", false], ["sav", "on", "off", false], ["sav", "on", "on", true], ["charly", "on", "on", false]] as const)(
    "SAV-162: publication %s avec précision %s et live %s", async (agentKey, flag, live, enriched) => {
      vi.stubEnv("SAV_V2_SMART_SEARCH_PRECISION", flag);
      vi.stubEnv("SAV_V2_SMART_LIVE_SEARCH", live);
      try {
        const { item, version } = await seed("fiche fictive");
        if (!("intents" in version.metadata)) throw Error("Synthetic article required");
        await f.db.update(contentVersions).set({ metadata: { ...version.metadata, intents: ["Terme orme"], resolution: { ...version.metadata.resolution!, symptoms: ["Symptôme azur"] } } })
          .where(eq(contentVersions.id, version.id));
        await f.db.update(contentItems).set({ agentKey, status: "in_review", currentDraftVersionId: version.id }).where(eq(contentItems.id, item.id));
        await publish(item.id, "validation@exemple.invalid");
        const calls = state.embed.mock.calls;
        expect(calls).toHaveLength(enriched ? 2 : 1);
        expect(calls[0][0][0]).toBe(`fiche fictive\n\n${version.bodyMarkdown}`);
        if (enriched) expect(calls[1]).toEqual([[calls[0][0][0] + "\nSymptôme azur\nTerme orme"], "RETRIEVAL_DOCUMENT", { scope: "sav" }]);
        else expect(calls[0][2]).toEqual({ scope: agentKey === "sav" ? "sav" : "extension" });
      } finally { vi.unstubAllEnvs(); }
    });
  it("SAV-166: révision canonique active, un seul saut et même vecteur pour les liens", async () => {
    const [root, high, low, next] = await Promise.all(["racine orme", "fiche liée forte", "fiche liée faible", "fiche de second niveau"].map(title => seed(title)));
    const support = (question: string, relatedCards: string[]) => canonicalKnowledgeSchema.parse({
      schemaVersion: 1, objective: "Tester le calendrier fictif Orme", applicability: "sav_only", locale: "fr-FR", expectedResult: "",
      escalation: "", steps: [], supportContext: { symptoms: [], diagnosticQuestions: [question], responseTemplate: "" }, relatedCards,
    });
    async function project(row: typeof root, relatedCards: string[], question: string) {
      const [family] = await f.db.insert(knowledgeFamilies).values({ title: row.item.title, canonicalKey: `synthetic-${row.item.id}`, createdBy: "staff@exemple.invalid" }).returning();
      const [canonical] = await f.db.insert(knowledgeFamilyRevisions).values({ familyId: family.id, revision: 1, canonicalHash: "v1",
        document: support(question, relatedCards), reviewState: "approved" }).returning();
      await f.db.insert(knowledgeProjections).values({ familyId: family.id, revisionId: canonical.id, surface: "sav", itemId: row.item.id, versionId: row.version.id });
      return family;
    }
    const family = await project(root, [high.item.id, low.item.id, root.item.id], "Quel état affiche Orme ?");
    await project(high, [next.item.id, root.item.id], "Quel état affiche le panneau lié ?");
    const [newer] = await f.db.insert(knowledgeFamilyRevisions).values({ familyId: family.id, revision: 2, canonicalHash: "v2",
      document: support("Question future à ignorer ?", [next.item.id]), reviewState: "approved" }).returning();
    await f.db.update(knowledgeFamilies).set({ approvedRevisionId: newer.id }).where(eq(knowledgeFamilies.id, family.id));
    await f.db.update(contentChunks).set({ embedding: [0.8, 0.6, ...vector().slice(2)] }).where(eq(contentChunks.itemId, high.item.id));
    await f.db.update(contentChunks).set({ embedding: [0.6, 0.8, ...vector().slice(2)] }).where(eq(contentChunks.itemId, low.item.id));
    const embed = vi.fn(async (texts: readonly string[]) => ({ status: "ok" as const, vectors: texts.map(vector) }));
    const query = "racine orme";
    const needs = [{ id: "n1", ask: "Tester Orme", alreadyDone: [], search: query, theme: null }];
    const scope = { locale: "fr-FR", audience: "support" as const, now };
    const search = async (related: boolean, fallback?: string, searchNeeds = needs) => {
      const index = smartDbRetrievalBackend({ now: () => now, embed, precision: true, related }, now);
      const baseSearch = index.search;
      const searchRelated = index.searchRelated ? vi.fn(index.searchRelated) : undefined;
      // Limit the base port to the selected root. The linked SQL reads all its requested items from the actual index.
      const result = await searchSmartKnowledge({ ...index, search: async (queries, limit) =>
        (await baseSearch(queries, limit)).map(cards => cards.filter(card => card.id === root.item.id)), searchRelated },
      scope, { precision: true, related, fallback })(searchNeeds);
      return { result, searchRelated };
    };
    const off = await search(false);
    expect(off.result.sources.map(source => source.cardId)).toEqual([root.item.id]);
    expect(off.result.sources[0]).not.toHaveProperty("diagnosticQuestions");
    const on = await search(true);
    expect(on.result.sources).toMatchObject([
      { cardId: root.item.id, diagnosticQuestions: ["Quel état affiche Orme ?"] },
      { cardId: high.item.id, diagnosticQuestions: ["Quel état affiche le panneau lié ?"] },
    ]);
    expect(on.result.cards.map(card => card.id)).toEqual([root.item.id, high.item.id]);
    expect(on.searchRelated?.mock.calls).toEqual([[query, [high.item.id, low.item.id], 24]]);
    expect(embed.mock.calls).toEqual([[[query]], [[query]]]);

    const fallback = "calendrier notification";
    const fallbackVector = [0, 1, ...vector().slice(2)];
    const lowVector = [0.4, 0.9, Math.sqrt(1 - 0.4 ** 2 - 0.9 ** 2), ...vector().slice(3)];
    await f.db.update(contentChunks).set({ embedding: fallbackVector }).where(eq(contentChunks.itemId, root.item.id));
    await f.db.update(contentChunks).set({ embedding: lowVector }).where(eq(contentChunks.itemId, low.item.id));
    embed.mockClear().mockImplementation(async texts => ({ status: "ok", vectors: texts.map(text => text === fallback ? fallbackVector : vector()) }));
    const index = createSavKnowledgeVectorIndex({ now, precision: true });
    const [needMatches, fallbackMatches] = await index.searchByVectors([query, fallback], [vector(), fallbackVector], 24, { itemIds: [low.item.id] });
    expect(needMatches[0].semanticScore).toBeCloseTo(0.4);
    expect(fallbackMatches[0].semanticScore).toBeCloseTo(0.9);

    const withFallback = await search(true, fallback);
    expect(withFallback.result.sources.map(source => source.cardId)).toEqual([root.item.id, high.item.id]);
    expect(withFallback.searchRelated?.mock.calls).toEqual([[query, [high.item.id, low.item.id], 24]]);
    expect(embed.mock.calls).toEqual([[[query]], [[fallback]]]);

    const fallbackOnly = await search(true, fallback, [{ ...needs[0], search: "" }]);
    expect(fallbackOnly.result.sources.map(source => source.cardId)).toEqual([root.item.id]);
    expect(fallbackOnly.searchRelated).not.toHaveBeenCalled();
  });
  it("excludes inactive, unpublished, disabled, stale, wrong audience and malformed dates", async () => {
    await seed("inactive", { active: false }); await seed("unpublished", { published: false });
    await seed("disabled", { aiEnabled: false }); await seed("stale", { verifiedAt: new Date("2026-01-01") });
    await seed("lead", { audience: "lead" }); await seed("expired", { validUntil: "2026-10-01" }); await seed("invalid", { validUntil: "2027-02-31" });
    await seed("different-locale", { locale: "en-US" });
    const result = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Recherche fictive" }], now });
    expect(result.sources).toEqual([]); expect(result.requests[0].status).toBe("no_source");
    expect(result.alerts.map(alert => alert.code)).toEqual(expect.arrayContaining(["expired", "invalid_expiry"]));
  });
  it("retains the explicitly active version while a newer published draft is pending activation", async () => {
    const { item, version } = await seed("ancienne version encore active");
    const [newer] = await f.db.insert(contentVersions).values({ itemId: item.id, version: 2, bodyMarkdown: "Nouveau texte non activé", metadata: version.metadata, changeNote: "Fixture nouvelle version", authorEmail: "staff@example.invalid" }).returning();
    await f.db.update(contentItems).set({ publishedVersionId: newer.id }).where(eq(contentItems.id, item.id));
    await f.db.insert(contentChunks).values({ itemId: item.id, versionId: newer.id, ordinal: 0, content: "Nouveau texte non activé", embedding: vector() });
    const result = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Version active" }], now });
    expect(result.sources[0].contentVersionId).toBe(version.id); expect(result.sources[0].content).not.toContain("Nouveau texte");
  });
  it.each([true, false])("does not renew an old active verification when another version is published (historical review %s)", async withReview => {
    const { item, version } = await seed("version ancienne");
    await f.db.update(contentVersions).set({ createdAt: new Date("2026-06-01") }).where(eq(contentVersions.id, version.id));
    await f.db.update(savKnowledgeActivations).set({ activatedAt: new Date("2026-06-03") }).where(eq(savKnowledgeActivations.itemId, item.id));
    if (withReview) await f.db.insert(reviewEvents).values({ itemId: item.id, versionId: version.id, action: "approved", actorEmail: "staff@example.invalid", createdAt: new Date("2026-06-02") });
    const [newer] = await f.db.insert(contentVersions).values({ itemId: item.id, version: 2, bodyMarkdown: "Nouvelle publication non activée", metadata: version.metadata, changeNote: "Fixture", authorEmail: "staff@example.invalid", createdAt: new Date("2026-10-14T10:00:00Z") }).returning();
    await f.db.update(contentItems).set({ publishedVersionId: newer.id }).where(eq(contentItems.id, item.id));
    await f.db.insert(contentChunks).values({ itemId: item.id, versionId: newer.id, ordinal: 0, content: "Nouvelle publication non activée", embedding: vector() });
    const result = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Version ancienne" }], now });
    expect(result.sources).toEqual([]);
    const [unchanged] = await f.db.select().from(contentItems).where(eq(contentItems.id, item.id));
    expect(unchanged.verifiedAt?.toISOString()).toBe("2026-10-14T12:00:00.000Z");
  });
  it("retries one complete revision when activation changes during the embedding batch", async () => {
    await seed("source test");
    await f.db.insert(knowledgeRevisions).values({ id: "kb-next", actorEmail: "staff@example.invalid" });
    state.embed.mockImplementationOnce(async (queries: string[]) => { await f.db.update(activeKnowledge).set({ revisionId: "kb-next" }).where(eq(activeKnowledge.singleton, true)); return queries.map(vector); });
    const result = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Source test" }], now });
    expect(result.revision).toBe("kb-next"); expect(state.embed).toHaveBeenCalledTimes(2);
  });
  it("avoids embeddings for an empty catalogue and exposes large cards as unavailable", async () => {
    const empty = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Source fictive" }], now });
    expect(empty.sources).toEqual([]); expect(state.embed).not.toHaveBeenCalled();
    await seed("source trop grande", { content: "é".repeat(13_000) });
    const large = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Source trop grande" }], now });
    expect(large.sources).toEqual([]); expect(large.alerts[0].code).toBe("source_budget");
  });
  it.each(["body", "resolution"] as const)("V2 keeps an oversized SQL %s unavailable in search and exact reads", async oversized => {
    const { item, version } = await seed("source hors borne", { content: oversized === "body" ? "x".repeat(512_001) : "Procédure synthétique." });
    if (!("resolution" in version.metadata)) throw Error("Synthetic article required");
    await f.db.update(contentVersions).set({ metadata: { ...version.metadata, resolution: { ...version.metadata.resolution!, steps: [oversized === "resolution" ? "x".repeat(12_001) : "Ouvrir le panneau fictif."] } } }).where(eq(contentVersions.id, version.id));
    const index = createSavKnowledgeVectorIndex({ now, compact: true });
    const search = await index.searchByVectors(["source hors borne"], [vector()], 24);
    const exact = await index.readExact([{ knowledgeId: item.id, contentVersionId: version.id }]);
    for (const card of [search[0][0], ...exact]) {
      expect(card.sourceTooLarge).toBe(true);
      if (oversized === "body") expect(card.content).toBe("");
      else expect(card.resolution).toBeNull();
    }
  });
  it("V2 opt-in preserves a large active version beyond the passage budget; OFF stays identical and invalid cards stay rejected", async () => {
    const body = Array.from({ length: 25 }, (_, i) => `## Présentation ${i}\n${"Documentation synthétique générale. ".repeat(22)}`).join("\n\n")
      + "\n\n## Prérequis\nDisposer du panneau fictif.\n\n## Étapes\nDiagnostic zéphyr : ouvrir le panneau dédié.\n\n## Exceptions\nNe jamais appliquer aux invités.\n\n## Version\nSYN-2026.11";
    const { item, version } = await seed("diagnostic zéphyr", { content: body });
    if (!("resolution" in version.metadata)) throw Error("Synthetic article required");
    await f.db.update(contentVersions).set({ metadata: { ...version.metadata, resolution: { ...version.metadata.resolution!, steps: ["Ouvrir le panneau fictif."], exceptions: ["Ne jamais appliquer aux invités."] } } }).where(eq(contentVersions.id, version.id));
    const queries = ["diagnostic zéphyr", "panneau fictif"], vectors = queries.map(vector);
    const legacy = await createSavKnowledgeVectorIndex({ now }).searchByVectors(queries, vectors, 24);
    expect(await createSavKnowledgeVectorIndex({ now, compact: false }).searchByVectors(queries, vectors, 24)).toEqual(legacy);
    expect(legacy[0][0]).toMatchObject({ content: "", sourceTooLarge: true });
    const index = createSavKnowledgeVectorIndex({ now, compact: true });
    const on = await index.searchByVectors(queries, vectors, 24);
    expect(on[0][0]).toEqual(on[1][0]);
    for (const card of [on[0][0], ...(await index.readExact([{ knowledgeId: item.id, contentVersionId: version.id }]))]) {
      expect(card).toMatchObject({ id: item.id, contentVersionId: version.id, sourceTooLarge: false });
      expect(card.content).toContain("Diagnostic zéphyr");
      expect(card.content).toContain("Disposer du panneau fictif.");
      expect(card.content).toContain("SYN-2026.11");
      expect(JSON.stringify(card)).toContain("Ne jamais appliquer aux invités.");
      // Unknown prose can qualify the procedure: keep the complete source for
      // prompt preflight rather than treating a passage-budget refusal as an
      // oversized source or silently deleting sections to fit 12,000 bytes.
      expect(card.content).toBe(body);
      expect(Buffer.byteLength(JSON.stringify(card))).toBeGreaterThan(12_000);
    }
    await f.db.update(contentItems).set({ aiEnabled: false }).where(eq(contentItems.id, item.id));
    expect((await index.searchByVectors(queries, vectors, 24)).flat()).toEqual([]);
    expect(await index.readExact([{ knowledgeId: item.id, contentVersionId: version.id }])).toEqual([]);
    process.stdout.write(JSON.stringify([{ fixture: "db-large-card", beforeBytes: Buffer.byteLength(body), afterBytes: Buffer.byteLength(on[0][0].content), sourceReadBound: 512_000 }]) + "\n");
  });
  it("SAV_RETRIEVAL_CARD_SIZE_FIX: a 20 KB fiche with a 13 KB resolution is unavailable off, retrieved whole on (V1 search and V2 exact read)", async () => {
    const body = Array.from({ length: 37 }, (_, i) => `Étape fictive ${i} : ouvrir le panneau synthétique Exemple et vérifier le réglage numéro ${i}. `.repeat(6)).join("\n\n");
    const { item, version } = await seed("fiche détaillée fictive", { content: body });
    if (!("resolution" in version.metadata)) throw Error("Synthetic article required");
    await f.db.update(contentVersions).set({ metadata: { ...version.metadata, resolution: { ...version.metadata.resolution!, steps: ["Ouvrir le panneau synthétique Exemple."],
      exceptions: Array.from({ length: 24 }, (_, i) => `Exception fictive ${i} : ${"ne pas appliquer au compte de démonstration. ".repeat(11)}`) } } }).where(eq(contentVersions.id, version.id));
    expect(Buffer.byteLength(body)).toBeGreaterThan(20_000);
    const off = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Fiche détaillée fictive" }], now });
    expect(off.sources).toEqual([]); expect(off.alerts[0].code).toBe("source_budget");
    vi.stubEnv("SAV_RETRIEVAL_CARD_SIZE_FIX", "on");
    try {
      const on = await searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Fiche détaillée fictive" }], now });
      expect(on.sources.map(source => source.key)).toEqual([`${item.id}:${version.id}`]);
      expect(on.sources[0].content).toBe(body);
      expect(Buffer.byteLength(JSON.stringify(on.sources[0].resolution))).toBeGreaterThan(12_000);
      expect(Buffer.byteLength(JSON.stringify(on))).toBeLessThanOrEqual(36_000);
      const [exact] = await createSavKnowledgeVectorIndex({ now, compact: true }).readExact([{ knowledgeId: item.id, contentVersionId: version.id }]);
      expect(exact).toMatchObject({ sourceTooLarge: false }); expect(exact.resolution).not.toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });
  it("SAV_RETRIEVAL_CARD_SIZE_FIX scoped override (shadow replay): the DB read follows it inside its run only; a concurrent search outside stays legacy", async () => {
    const body = Array.from({ length: 37 }, (_, i) => `Étape fictive ${i} : ouvrir le panneau synthétique Exemple et vérifier le réglage numéro ${i}. `.repeat(6)).join("\n\n");
    const { item, version } = await seed("fiche détaillée surcharge", { content: body });
    expect(Buffer.byteLength(body)).toBeGreaterThan(20_000);
    const search = () => searchSavKnowledgeByRequest({ requests: [{ id: "a", summary: "Fiche détaillée surcharge" }], now });
    const [inside, outside] = await Promise.all([runWithSavRetrievalCardSizeFix(true, search), search()]);
    expect(inside.sources.map(source => source.key)).toEqual([`${item.id}:${version.id}`]);
    expect(Buffer.byteLength(inside.sources[0].content)).toBeGreaterThan(12_000);
    expect(outside.sources).toEqual([]);
    expect((await search()).sources).toEqual([]);
  });

});
