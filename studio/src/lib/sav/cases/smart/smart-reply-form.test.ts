import { describe, expect, it } from "vitest";
import { replyJudgmentProblem, replyTextHash } from "./smart-reply-form";

describe("jugement de complétude sur le texte final", () => {
  it.each(["", "Bonjour,\n\nMerci beaucoup !", "Voici la marche à suivre :\nCordialement,", "1. 2. 3.", "Voici les étapes : 1. 2. 3.", "Lire le message.\n-", "•\n• Ouvrez le dossier.", "1. Lire le message\n2."])("refuse %j", text => {
    expect(replyJudgmentProblem(text, { reviewedTextHash: replyTextHash(text) })).toBe("jugement absent : completeness");
    expect(replyJudgmentProblem(text, { completeness: "incomplete", reviewedTextHash: replyTextHash(text) })).toBe("texte_incomplet");
  });
  it.each(["-\nOuvrez le dossier.", "Les étapes : 1. Ouvrir. 2. Lire.", "1.\nOuvrez le dossier.\n2.\nLisez le message.", "Voici la marche à suivre :\nOuvrez le dossier.", "Quel message s’affiche ?"])("accepte %j", text => {
    const judgment = { completeness: "complete" as const, reviewedTextHash: replyTextHash(text) };
    expect(replyJudgmentProblem(text, judgment)).toBeNull();
    expect(replyJudgmentProblem(text + "\n", judgment)).toBe("texte_modifie");
  });
});
