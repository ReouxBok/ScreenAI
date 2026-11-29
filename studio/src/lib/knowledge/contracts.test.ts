import { describe, expect, it } from "vitest";
import { assertKnowledgeCandidateReview, assertKnowledgeUgoApproval, canReviewKnowledgeCandidate, canonicalKnowledgeSchema, canonicalKnowledgeWithoutRelatedSchema, supportProcedure } from "./contracts";
const document = canonicalKnowledgeSchema.parse({ schemaVersion: 1, objective: "Retrouver ses factures", applicability: "shared", locale: "fr-FR", expectedResult: "Liste des factures visible", escalation: "Contacter le support si le menu manque.", steps: [{ id: "billing.open-settings", userLabel: "Paramètres", objective: "Ouvrir les paramètres", instruction: "Ouvrez Paramètres en bas à gauche.", location: "en bas à gauche", expectedResult: "Paramètres visibles", escalation: "Vérifier les droits." }, { id: "billing.list-invoices", userLabel: "Factures", objective: "Consulter les factures", instruction: "Ouvrez Facturation, puis Factures.", expectedResult: "Liste des factures visible", escalation: "Contacter le support." }] });
describe("shared semantic steps", () => {
  it("SAV-166 : le document onboarding existant garde le même schéma strict et la même sortie", () => {
    const onboarding = { ...document, applicability: "onboarding_only" as const, onboardingContext: { entryPoint: "Panneau de test", sourceNotes: [] } };
    expect(canonicalKnowledgeSchema.parse(onboarding)).toEqual(canonicalKnowledgeWithoutRelatedSchema.parse(onboarding));
    expect(canonicalKnowledgeSchema.safeParse({ ...onboarding, unexpected: true }).success).toBe(false);
    const itemId = "10000000-0000-4000-8000-000000000001";
    expect(canonicalKnowledgeSchema.parse({ ...document, relatedCards: [itemId] }).relatedCards).toEqual([itemId]);
    expect(canonicalKnowledgeSchema.safeParse({ ...document, relatedCards: Array(6).fill(itemId) }).success).toBe(false);
    expect(canonicalKnowledgeSchema.safeParse({ ...document, relatedCards: ["id-fictif-de-version"] }).success).toBe(false);
  });
  it("provides the written navigation with no execution details", () => {
    const result = supportProcedure(document);
    expect(result.map((step) => step.instruction)).toEqual(["Ouvrez Paramètres en bas à gauche.", "Ouvrez Facturation, puis Factures."]);
    expect(JSON.stringify(result)).not.toMatch(/testId|domId|selector|path|network/);
  });
  it("rejects DOM fields instead of silently mixing projections", () => {
    expect(() => canonicalKnowledgeSchema.parse({ ...document, steps: [{ ...document.steps[0], testId: "settings" }] })).toThrow();
    expect(() => canonicalKnowledgeSchema.parse({ ...document, steps: [document.steps[0], document.steps[0]] })).toThrow("SEMANTIC_STEP_IDS_MUST_BE_UNIQUE");
  });
  it("requires known roles/versions for variations rather than choosing a path", () => {
    const varied = { ...document, steps: [{ ...document.steps[0], variants: [{ roles: ["admin"], productVersion: "2026.10", instruction: "Ouvrez Facturation équipe.", expectedResult: "Factures équipe visibles" }] }] };
    expect(() => supportProcedure(varied)).toThrow("KNOWLEDGE_VARIANT_CONTEXT_REQUIRED");
    expect(supportProcedure(varied, { role: "admin", productVersion: "2026.10" })[0].instruction).toBe("Ouvrez Facturation équipe.");
  });
  it("requires Ugo for knowledge publication, including emergency paths", () => {
    expect(() => assertKnowledgeUgoApproval("reouven@limova.ai")).toThrow("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
    expect(() => assertKnowledgeUgoApproval("contact@limova.ai")).toThrow("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
    expect(() => assertKnowledgeUgoApproval(" UGO@limova.ai ")).not.toThrow();
  });
  it.each(["ugo@limova.ai", "contact@limova.ai", " CONTACT@limova.ai "])("allows the delegated SAV reviewer %s", (email) => {
    expect(canReviewKnowledgeCandidate(email, "sav")).toBe(true);
    expect(() => assertKnowledgeCandidateReview(email, "sav")).not.toThrow();
  });
  it.each(["reouven@limova.ai", "arnaud@limova.ai", "another-admin@example.com", "contact@limova.ai.attacker.invalid", ""])("rejects non-delegated SAV reviewer %s", (email) => {
    expect(canReviewKnowledgeCandidate(email, "sav")).toBe(false);
    expect(() => assertKnowledgeCandidateReview(email, "sav")).toThrow("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
  });
  it.each(["onboarding", "unknown", ""])("does not delegate review of %s candidates to contact", (surface) => {
    expect(canReviewKnowledgeCandidate("contact@limova.ai", surface)).toBe(false);
    expect(() => assertKnowledgeCandidateReview("contact@limova.ai", surface)).toThrow("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
    expect(canReviewKnowledgeCandidate("ugo@limova.ai", surface)).toBe(true);
  });
});
