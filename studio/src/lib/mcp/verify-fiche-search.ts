import { z } from "zod";
import { privateSmartSearchQuestion, smartSearchQuestionSchema, verifySmartFicheSearch, type SearchQuestion } from "@/lib/sav/cases/smart/smart-search-measurement";
import { smartSearchPrecisionOn } from "@/lib/sav/smart-search-precision";
import type { StudioMcpContext } from "./tools";

const input = z.object({
  itemId: z.uuid().describe("Identifiant d’élément de connaissance (itemId)."),
  questions: z.array(smartSearchQuestionSchema).min(2).max(3).describe("Deux ou trois questions à vérifier. Le résultat ne contient que les rangs."),
}).strict();

export function verifyFicheSearchTools(search: SearchQuestion = privateSmartSearchQuestion()) {
  if (!smartSearchPrecisionOn()) return [];
  return [{
    name: "verify_fiche_search", title: "Vérifier la recherche d’une fiche SAV", write: false,
    description: "Vérifie si la fiche sort parmi les trois premiers résultats de la recherche SAV pour chacune des questions. Lecture seule, avec des appels au modèle.",
    input,
    async run(context: StudioMcpContext, args: z.infer<typeof input>) {
      if (context.staff.role !== "admin") return { outcome: "refused" as const, code: "SAV_KNOWLEDGE_MCP_FORBIDDEN", message: "Fiches SAV réservées aux administrateurs du Studio." };
      const data = await verifySmartFicheSearch(args.itemId, args.questions, search);
      return { outcome: "done" as const, code: "OK", message: "Vérification terminée.", data };
    },
  }];
}
