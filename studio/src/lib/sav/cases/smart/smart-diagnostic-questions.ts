import { AsyncLocalStorage } from "node:async_hooks";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import type { SmartSource } from "./smart-checks";

type Questions = ReadonlyMap<string, readonly string[]>;
const circuitQuestions = new AsyncLocalStorage<Questions>();
const key = (id: string, version: string) => JSON.stringify([id, version]);

export function smartCircuitQuestions(cards: readonly SavRetrievalCandidate[]): Questions {
  return new Map(cards.flatMap(card => card.diagnosticQuestions?.length
    ? [[key(card.id, card.contentVersionId), card.diagnosticQuestions] as const] : []));
}

/** The circuit port predates structured questions. Keep the lookup local to a single smart turn. */
export function withSmartCircuitQuestions<T>(cards: readonly SavRetrievalCandidate[], run: () => T): T {
  return circuitQuestions.run(smartCircuitQuestions(cards), run);
}

export function smartDiagnosticQuestionsView(card: Pick<SmartSource, "cardId" | "version" | "diagnosticQuestions">, lookup = circuitQuestions.getStore()) {
  const questions = card.diagnosticQuestions ?? lookup?.get(key(card.cardId, card.version));
  return questions?.length ? { diagnosticQuestions: questions } : {};
}
