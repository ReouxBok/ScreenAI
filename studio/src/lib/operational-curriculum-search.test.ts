import { describe, expect, it } from "vitest";
import { searchOperationalCurriculum } from "./operational-curriculum-search";

describe("operational curriculum search", () => {
  it("returns the complete organization runbook for an exact request", () => {
    const [result] = searchOperationalCurriculum("Créer et configurer son organisation", "/organizations/new");
    expect(result.title).toBe("Créer et configurer son organisation");
    expect(result.source).toBe("curriculum/creer-et-configurer-son-organisation");
    expect(result.content).toContain("Saisir le nom de l’entreprise");
    expect(result.content).toContain("## Vérification de réussite");
  });

  it("no longer serves the removed Agents page journeys", () => {
    const results = searchOperationalCurriculum("Créer un agent téléphonique", "/organizations/acme/workspaces/demo/chat");
    expect(results.map((result) => result.title)).not.toContain("Créer un agent téléphonique");
    expect(results.every((result) => !result.content.includes("Ouvrir Agents"))).toBe(true);
  });

  it("does not answer an unrelated request from the curriculum", () => {
    expect(searchOperationalCurriculum("prévisions météorologiques à Tokyo")).toEqual([]);
  });
});
