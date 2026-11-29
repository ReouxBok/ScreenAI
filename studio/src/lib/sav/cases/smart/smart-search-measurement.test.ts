import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyFicheSearchTools } from "@/lib/mcp/verify-fiche-search";
import type { StudioMcpContext } from "@/lib/mcp/tools";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import { smartSearchFallbackText } from "../../smart-search-precision";
import { searchSmartKnowledge } from "./smart-knowledge";
import { measureSmartSearch, parseSmartSearchDataset, privateSmartSearchQuestion } from "./smart-search-measurement";
import { SMART_CONFORME, smartGoodDecision, smartReading, smartScriptedModel, smartStaticKnowledge } from "./smart-test-doubles";

const id = "10000000-0000-4000-8000-000000000001";
const unrelated = "10000000-0000-4000-8000-000000000002";
const at = new Date("2026-11-29T00:00:00Z");
const card = (id: string, title: string, semanticScore: number, symptoms: string[] = []): SavRetrievalCandidate => ({
  id, contentVersionId: "v1", title, content: "Procédure fictive synchronisation calendrier.", source: "fixture", verifiedAt: at.toISOString(),
  semanticScore, resolution: { steps: ["Ouvrir le panneau Orme."], symptoms },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" },
});

afterEach(() => vi.unstubAllEnvs());

describe("SAV-162 : seuil et secours", () => {
  it("utilise le corps courant en secours après la recherche typée et exige deux termes dans le titre ou les symptômes", async () => {
    const body = "Synchronisation calendrier\n--\nSignature fictive\nLe jour précédent a écrit :\n> Historique fictif";
    const fallback = smartSearchFallbackText(body);
    expect(fallback).toBe("Synchronisation calendrier");
    const search = vi.fn(async (queries: readonly string[]) => queries.map(query => [
      card(unrelated, "Calendrier sans procédure", 0.62),
      ...(query === fallback ? [card(id, "Calendrier Orme", 0.55, ["Synchronisation inactive"])] : []),
    ]));
    const result = await searchSmartKnowledge({ search, readRevision: async () => "rev" }, { locale: "fr-FR", audience: "support", now: at },
      { precision: true, fallback })(smartReading().needs);
    expect(search.mock.calls.map(([words]) => words)).toEqual([["connexion code non reçu"], [fallback]]);
    expect(result.sources).toMatchObject([{ cardId: id, lowRelevance: true }]);
  });

  it("ignore les correspondances faibles quand le même besoin a une fiche à 0,65 et évite le secours", async () => {
    const search = vi.fn(async () => [[card(unrelated, "Connexion code", 0.64), card(id, "Procédure Orme", 0.65)]]);
    const result = await searchSmartKnowledge({ search, readRevision: async () => "rev" }, { locale: "fr-FR", audience: "support", now: at },
      { precision: true, fallback: "Secours fictif" })(smartReading().needs);
    expect(search).toHaveBeenCalledTimes(1);
    expect(result.sources).toMatchObject([{ cardId: id }]);
  });
});

describe("SAV-162 : mesure et outil MCP de lecture", () => {
  it("décompte les résultats et les fiches réellement transmises, avec le corpus JSONL fictif", async () => {
    const rows = parseSmartSearchDataset(await readFile(new URL("../../../../../docs/fixtures/sav-search-questions.synthetic.jsonl", import.meta.url), "utf8"));
    const search = vi.fn().mockResolvedValueOnce({ status: "ok", rankedLists: [[unrelated, id]], transmitted: [id, unrelated] })
      .mockResolvedValueOnce({ status: "ok", rankedLists: [[]], transmitted: [] });
    expect(await measureSmartSearch(rows, search)).toMatchObject({ evaluated: 2, unavailable: 0, sent: 2, irrelevant: 1,
      percent: { top1: 0, top3: 100, irrelevant: 50, noneWithoutCard: 100 } });
    expect(() => parseSmartSearchDataset('{"question":"Privé fictif","expected":[]}')).toThrow(/^SAV_SEARCH_DATASET_ROW_1$/);
  });

  it("joue le vrai tour du banc et rend pour chaque question le rang sans reprendre son texte", async () => {
    const model = smartScriptedModel({ understand: { output: smartReading() }, decide: { output: smartGoodDecision() }, verify: { output: SMART_CONFORME } });
    const search = privateSmartSearchQuestion({ now: () => at, model: model.model, search: async question => smartStaticKnowledge(
      question.includes("première") ? [{ cardId: id, title: "Orme", content: "Ouvrir le panneau fictif.", steps: [], needIds: ["n1"], version: "v1" }] : [],
    ) });
    vi.stubEnv("SAV_V2_SMART_SEARCH_PRECISION", "off");
    expect(verifyFicheSearchTools(search)).toEqual([]);
    vi.stubEnv("SAV_V2_SMART_SEARCH_PRECISION", "on");
    const [tool] = verifyFicheSearchTools(search);
    expect(tool).toMatchObject({ write: false, name: "verify_fiche_search" });
    const args = { itemId: id, questions: ["Question fictive première", "Question fictive seconde"] };
    expect(tool.input.safeParse({ ...args, questions: args.questions.slice(0, 1) }).success).toBe(false);
    const staff = (role: "admin" | "staff") => ({ staff: { role } }) as StudioMcpContext;
    expect(await tool.run(staff("staff"), tool.input.parse(args))).toMatchObject({ outcome: "refused", code: "SAV_KNOWLEDGE_MCP_FORBIDDEN" });
    const result = await tool.run(staff("admin"), tool.input.parse(args));
    expect(result.data).toEqual({ itemId: id, allInTop3: false, results: [
      { questionNumber: 1, status: "ok", rank: 1, inTop3: true }, { questionNumber: 2, status: "ok", rank: null, inTop3: false },
    ] });
    expect(JSON.stringify(result)).not.toContain("Question fictive");
    expect(model.calls.filter(call => call.kind === "understand")).toHaveLength(2);
  });
});
