import { describe, expect, it } from "vitest";
import { incompleteSmartReply } from "./smart-reply-form";

describe("forme de la réponse", () => {
  it.each(["", "Bonjour,\n\nMerci beaucoup !", "Voici la marche à suivre :\nCordialement,", "1. 2. 3.", "Voici les étapes : 1. 2. 3.", "Lire le message.\n-", "•\n• Ouvrez le dossier.", "1. Lire le message\n2."])("refuse %j", text => {
    expect(incompleteSmartReply(text)).toBe(true);
  });
  it.each(["-\nOuvrez le dossier.", "Les étapes : 1. Ouvrir. 2. Lire.", "1.\nOuvrez le dossier.\n2.\nLisez le message.", "Voici la marche à suivre :\nOuvrez le dossier.", "Quel message s’affiche ?"])("accepte %j", text => {
    expect(incompleteSmartReply(text)).toBe(false);
  });
});
