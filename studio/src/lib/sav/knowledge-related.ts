import { z } from "zod";

export const savKnowledgeRelatedOn = (env: Readonly<Record<string, string | undefined>> = process.env) => env.SAV_KNOWLEDGE_RELATED === "on";
export const relatedKnowledgeItemsSchema = z.array(z.uuid()).max(5);

/** These references are schema-checked item IDs, outside the card's prose. */
export function savCardProse<T extends { relatedCards?: readonly string[] }>(document: T): T {
  return document.relatedCards === undefined ? document : { ...document, relatedCards: undefined };
}

export type SavCanonicalSupport = {
  diagnosticQuestions?: readonly string[];
  relatedCards?: readonly string[];
};

export function savCanonicalSupport(row: { diagnosticQuestions?: unknown; relatedCards?: unknown }): SavCanonicalSupport {
  const questions = z.array(z.string().trim().min(1).max(500)).max(50).safeParse(row.diagnosticQuestions);
  const links = relatedKnowledgeItemsSchema.safeParse(row.relatedCards);
  const diagnosticQuestions = questions.success ? questions.data.filter(Boolean) : [];
  const relatedCards = links.success ? [...new Set(links.data.map(id => id.toLowerCase()))] : [];
  return {
    ...(diagnosticQuestions.length ? { diagnosticQuestions } : {}),
    ...(relatedCards.length ? { relatedCards } : {}),
  };
}
