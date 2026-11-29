import { z } from "zod";
import { diagnosticKnowledgeSchema } from "./diagnostic-contract";
import { temporaryIncidentDocumentSchema } from "./temporary-incident-schema";
import { relatedKnowledgeItemsSchema } from "../sav/knowledge-related";

const label = z.string().trim().min(1).max(500);
const text = z.string().trim().max(5_000);
const list = z.array(label).max(50).default([]);
export const onboardingSourceSectionSchema = z.object({
  id: z.string().regex(/^section\.[a-f0-9]{24}$/),
  order: z.number().int().nonnegative(),
  heading: label,
  content: z.string().max(10_000),
  classification: z.enum(["pending", "prerequisite", "exception", "escalation", "context", "not_applicable"]),
  rationale: z.string().trim().max(2_000),
}).strict();
export type OnboardingSourceSection = z.infer<typeof onboardingSourceSectionSchema>;
export const semanticStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,199}$/),
  userLabel: label,
  objective: label,
  instruction: z.string().trim().min(3).max(2_000),
  location: z.string().trim().max(200).default(""),
  prerequisites: list,
  expectedResult: text,
  exceptions: list,
  escalation: text,
  variants: z.array(z.object({ roles: list, productVersion: z.string().trim().max(100), instruction: z.string().trim().min(3).max(2_000), expectedResult: text }).strict()).max(20).default([]),
}).strict();
export type SemanticStep = z.infer<typeof semanticStepSchema>;
const canonicalKnowledgeFields = z.object({
  schemaVersion: z.literal(1),
  objective: label,
  applicability: z.enum(["shared", "sav_only", "onboarding_only", "not_applicable"]),
  locale: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/),
  productVersion: z.string().trim().max(100).default(""),
  validUntil: z.iso.date().optional(),
  prerequisites: list,
  expectedResult: text,
  exceptions: list,
  escalation: text,
  steps: z.array(semanticStepSchema).max(50),
  diagnostic: diagnosticKnowledgeSchema.optional(),
  // Written support evidence stays with the reviewed revision, never in a prompt.
  supportContext: z.object({
    symptoms: list,
    diagnosticQuestions: list,
    responseTemplate: text,
  }).strict().optional(),
  onboardingContext: z.object({
    entryPoint: z.string().max(5_000),
    sourceNotes: z.array(z.string().max(10_000)).max(50),
    // Immutable source text plus Ugo's explicit classification, kept with the reviewed revision.
    sourceSections: z.array(onboardingSourceSectionSchema).max(50).optional(),
  }).strict().optional(),
  // SAV-79: optional, reviewed with the revision; never projected (support/onboarding allowlists ignore it).
  temporaryIncident: temporaryIncidentDocumentSchema.optional(),
}).strict();
function refineCanonicalKnowledge(value: z.output<typeof canonicalKnowledgeFields>, ctx: z.RefinementCtx) {
  if (value.diagnostic?.checks.some(check => !value.steps.some(step => step.id === check.evidenceStepId))) ctx.addIssue({ code: "custom", message: "SAV_DIAGNOSTIC_STEP_REFERENCE_INVALID", path: ["diagnostic"] });
  if (new Set(value.steps.map((step) => step.id)).size !== value.steps.length) ctx.addIssue({ code: "custom", message: "SEMANTIC_STEP_IDS_MUST_BE_UNIQUE", path: ["steps"] });
}
export const canonicalKnowledgeWithoutRelatedSchema = canonicalKnowledgeFields.superRefine(refineCanonicalKnowledge);
export const canonicalKnowledgeSchema = canonicalKnowledgeFields.extend({
  relatedCards: relatedKnowledgeItemsSchema.optional(),
}).superRefine(refineCanonicalKnowledge);
export type CanonicalKnowledge = z.infer<typeof canonicalKnowledgeSchema>;

/** Do not spread metadata here: the support projection is an explicit allowlist. */
export function supportProcedure(document: CanonicalKnowledge, context: { role?: string; productVersion?: string } = {}) {
  const parsed = canonicalKnowledgeSchema.parse(document);
  if (["onboarding_only", "not_applicable"].includes(parsed.applicability)) throw new Error("KNOWLEDGE_NOT_APPLICABLE_TO_SAV");
  if (parsed.validUntil && parsed.validUntil < new Date().toISOString().slice(0, 10)) throw new Error("KNOWLEDGE_EXPIRED");
  return parsed.steps.map((step) => {
    const applicable = step.variants.filter((variant) => (!variant.roles.length || (context.role && variant.roles.includes(context.role)))
      && (!variant.productVersion || variant.productVersion === context.productVersion));
    if (applicable.length > 1) throw new Error("KNOWLEDGE_VARIANT_AMBIGUOUS");
    if (step.variants.length && !applicable.length) throw new Error("KNOWLEDGE_VARIANT_CONTEXT_REQUIRED");
    return { id: step.id, userLabel: step.userLabel, instruction: applicable[0]?.instruction ?? step.instruction,
      location: step.location, prerequisites: step.prerequisites, expectedResult: applicable[0]?.expectedResult ?? step.expectedResult,
      exceptions: step.exceptions, escalation: step.escalation };
  });
}

export function assertKnowledgeUgoApproval(actorEmail: string) {
  if (actorEmail.trim().toLowerCase() !== "ugo@limova.ai") throw new Error("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
}

/** Delegation is limited to candidate review for SAV, never publication or Chrome. */
export function canReviewKnowledgeCandidate(actorEmail: string, targetSurface: string) {
  const email = actorEmail.trim().toLowerCase();
  return email === "ugo@limova.ai" || email === "contact@limova.ai" && targetSurface === "sav";
}

export function assertKnowledgeCandidateReview(actorEmail: string, targetSurface: string) {
  if (!canReviewKnowledgeCandidate(actorEmail, targetSurface)) throw new Error("KNOWLEDGE_UGO_APPROVAL_REQUIRED");
}

/** Keep legacy Studio publication permissions; only SAV/new shared projections require Ugo. */
export function requiresKnowledgeUgoApproval(agentKey: string, metadata?: { sourceMetadata?: Record<string, unknown> }) {
  return agentKey === "sav" || Boolean(metadata?.sourceMetadata?.canonicalRevisionId);
}
