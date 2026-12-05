import { describe, expect, it } from "vitest";
import { savReplyFooter } from "../../reply-format";
import { incompleteFinalReply, replyJudgmentProblem, replyTextHash } from "./smart-reply-form";

describe("jugement de complétude sur le texte final", () => {
  it.each(["Voici la méthode : 1. 2. 3.", "1.\n2.\n3.", "1. Ouvrez le dossier. 2. 3.", "1. Ouvrez le dossier. 2.", "•\n• Ouvrez le dossier.", "Lire le message.\n-", "1. Lire le message\n2.", "Voici la marche à suivre :"])("refuse la forme vide même avec la signature : %j", body => {
    expect(incompleteFinalReply(`${body}\n\n${savReplyFooter("fr", "automated")}`)).toBe(true);
  });
  it.each(["", "Bonjour,\n\nMerci beaucoup !", "Voici la marche à suivre :\nCordialement,", "1. 2. 3.", "Voici les étapes : 1. 2. 3.", "Lire le message.\n-", "•\n• Ouvrez le dossier.", "1. Lire le message\n2."])("refuse %j", text => {
    expect(replyJudgmentProblem(text, { reviewedTextHash: replyTextHash(text) })).toBe("jugement absent : completeness");
    expect(replyJudgmentProblem(text, { completeness: "incomplete", reviewedTextHash: replyTextHash(text) })).toBe("texte_incomplet");
  });
  it.each(["-\nOuvrez le dossier.", "Les étapes : 1. Ouvrir. 2. Lire.", "1.\nOuvrez le dossier.\n2.\nLisez le message.", "Voici la marche à suivre :\nOuvrez le dossier.", "Ouvrez le dossier 2.", "1. Ouvrez le dossier 2.", "Quel message s’affiche ?"])("accepte %j", text => {
    const judgment = { completeness: "complete" as const, reviewedTextHash: replyTextHash(text) };
    expect(incompleteFinalReply(text)).toBe(false);
    expect(replyJudgmentProblem(text, judgment)).toBeNull();
    expect(replyJudgmentProblem(text + "\n", judgment)).toBe("texte_modifie");
  });
});
