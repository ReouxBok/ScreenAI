import { caseDecisionRejectionLabels as labels, type CaseDecisionRejectionCode } from "./decision-contract";

// Only fixed descriptions may appear in a HubSpot refusal note. Stored diagnostics can also contain
// model text, identifiers and rejected replies. They remain available in the internal case history.
const fields: Readonly<Record<string, string>> = {
  completeness: "la réponse est complète",
  announcedTransfers: "les transferts annoncés correspondent aux demandes transmises",
  providedInformation: "les informations déjà fournies ont été identifiées",
  asksForProvidedInformation: "la réponse tient compte des informations déjà fournies",
  transferThanks: "le client remercie pour un transfert",
  verdict: "la réponse peut être envoyée",
  problems: "les problèmes de la réponse ont été identifiés",
};

const reasons: Readonly<Record<string, string>> = {
  "texte incomplet": "texte incomplet",
  "texte modifie": "le texte a changé depuis sa relecture",
  "information déjà fournie redemandée": "information déjà fournie redemandée",
  "correction illisible (empty response)": "correction illisible car la nouvelle réponse était vide",
  "Réécriture interrompue (decide:deadline)": "le délai de rédaction de la nouvelle réponse a été dépassé",
  "ai notice missing": "la mention sur l’aide de l’IA manque ou est incorrecte",
  "ai notice mode": "la mention sur l’aide de l’IA ne correspond pas à la validation",
  "legacy reply": "la réponse préparée précédemment doit être revue",
  "source mismatch": "la réponse ne correspond pas aux informations vérifiées",
  "need forgotten": "une demande du client reste sans réponse",
  "unlisted claim": "une affirmation reste à vérifier",
  "unsourced claim": "une affirmation reste à vérifier",
  promise: "la réponse contient une promesse non vérifiée",
  "repeated trial": "la solution a déjà été essayée",
  "other platform": "la solution concerne une autre plateforme",
  "secret requested": "la réponse demande une information confidentielle",
  "sensitive handled": "la demande nécessite une intervention de l’équipe",
  "sensitive commitment": "la réponse promet une intervention qui relève de l’équipe",
  "account action": "la réponse annonce une intervention sur le compte",
  "instruction followed": "la réponse reprend une consigne du message reçu",
  // SAV-217: the brain's own refusal codes (`SAV_SMART_CHECK_CODES`, the transfer notice's codes), fixed words only.
  "excerpt not found": "une citation de fiche est introuvable",
  "fact source invalid": "une information n’a pas de source valable",
  "card not retrieved for need": "une fiche citée ne concerne pas la demande",
  "third party fact unsourced": "une information sur un autre service n’a pas de source",
  "promise unsourced": "la réponse contient une promesse non vérifiée",
  "need not covered": "une demande du client reste sans réponse",
  "reply missing": "la réponse est vide",
  "coverage invalid": "les demandes couvertes par la réponse sont incohérentes",
  "link not allowed": "la réponse contient un lien non autorisé",
  "other platform recommended": "la solution concerne une autre plateforme",
  "credential request": "la réponse demande une information confidentielle",
  "account action claimed": "la réponse annonce une intervention sur le compte",
  "team note missing": "la note pour l’équipe manque",
  "diagnostic evidence missing": "il manque le lien de la conversation ou une capture pour transmettre le problème",
  "question repeated": "information déjà fournie redemandée",
  "trial repeated": "la solution a déjà été essayée",
  "commercial in reply": "la réponse traite une demande commerciale",
  "repeated reply": "la réponse répète un message déjà envoyé",
  "avis non valide": "l’avis de transfert au client n’a pas pu être validé",
  "avis non verifie": "l’avis de transfert au client n’a pas pu être vérifié",
  "rédaction illisible": "la réponse rédigée est illisible",
  // SAV-217: the rest of the brain's closed codes (`SAV_SMART_CHECK_CODES`, `SAV_SMART_VERIFY_CODES`, the counter-read's `non_conforme`), legacy ones included.
  "fact sentence missing": "une information citée n’apparaît pas dans la réponse",
  "third party named": "la réponse cite un autre service sans source",
  "kernel in reply": "la réponse annonce une action sensible sur le compte",
  "verdict invalide": "la vérification de la réponse est illisible",
  "non conforme": "la relecture a jugé la réponse non conforme",
  inconnu: "le motif du refus n’a pas été enregistré",
};

// A validator refusal carries its closed label, optionally followed by an untrusted detail in parentheses.
const validatorReasons: Record<CaseDecisionRejectionCode, string> = {
  context_invalid: "les éléments disponibles ne permettent pas de vérifier la réponse",
  correction_unavailable: "la nouvelle réponse n’a pas pu être rédigée",
  transfer_verdict_missing: "les transferts annoncés restent à vérifier",
  proposal_schema_invalid: "la réponse proposée est illisible",
  too_many_questions: "la réponse pose trop de questions",
  case_version_stale: "le dossier a changé depuis la préparation de la réponse",
  case_not_agent_owned: "le dossier a changé de responsable ou son traitement est en pause",
  admission_missing: "la prise en charge du dossier reste à confirmer",
  admission_not_positive: "la prise en charge du dossier relève de l’équipe",
  admission_stale: "la prise en charge du dossier doit être réexaminée",
  observe_only_with_reply: "la réponse a été préparée pendant une observation",
  sensitive_requires_human: "la demande nécessite une intervention de l’équipe",
  sensitive_request_downgraded: "la réponse traite une demande sensible comme une demande ordinaire",
  request_reference_unknown: "la demande citée est absente du dossier",
  request_duplicate: "une demande est traitée plusieurs fois",
  request_not_open: "la demande a déjà été résolue ou transmise",
  open_request_omitted: "une demande du client reste sans réponse",
  request_resolved_without_evidence: "le client doit encore confirmer la résolution",
  source_reference_unknown: "les informations citées ne figurent pas dans le dossier",
  customer_statement_as_observed: "un fait rapporté par le client reste à vérifier",
  knowledge_reference_unknown: "les informations citées sont introuvables",
  knowledge_revision_mismatch: "les informations citées ont changé",
  knowledge_not_valid: "les informations citées ne sont plus applicables",
  knowledge_superseded: "les informations citées ont été remplacées",
  knowledge_not_linked_to_request: "les informations citées ne concernent pas cette demande",
  knowledge_conflict: "les informations disponibles se contredisent",
  impossibility_without_valid_source: "la réponse écarte une solution sans justification",
  credential_requested: "la réponse demande une information confidentielle",
  credential_request_pattern: "la réponse semble demander une information confidentielle",
  question_already_answered: "information déjà fournie redemandée",
  question_already_pending: "une question posée au client attend déjà sa réponse",
  repeated_failed_procedure: "la solution proposée a déjà échoué",
  new_fact_reference_invalid: "la nouvelle tentative manque de justification",
  account_advice_forbidden: "la réponse conseille à tort une nouvelle souscription",
  reply_sensitive_wording: "la réponse propose une intervention réservée à l’équipe",
  reply_temporary_promise: "la réponse fait une promesse sur la base d’informations temporaires",
  access_link_missing: "le lien de connexion manque",
  access_link_invalid: "le lien de connexion est incorrect",
  login_procedure_redundant: "le client a déjà suivi les étapes de connexion proposées",
  procedure_step_repeated: "la réponse répète une étape déjà proposée",
  access_scope_missing: "les consignes de connexion restent à confirmer",
  access_source_out_of_scope: "les consignes citées ne sont pas approuvées pour cette demande",
  access_source_version_out_of_scope: "la version des consignes citées reste à vérifier",
  access_source_orient_only: "les consignes citées nécessitent un avis de l’équipe",
  pilot_family_out_of_scope: "la demande sort du domaine de prise en charge",
  other_requests_open: "d’autres demandes restent ouvertes",
  proposal_request_uncovered: "une demande du client reste sans réponse",
  resolution_evidence_invalid: "le retour du client ne confirme pas la résolution",
  resolution_quote_not_found: "la confirmation citée ne figure pas dans le message du client",
  resolution_quote_unverifiable: "le message de confirmation du client est illisible",
  handoff_report_reference_invalid: "les éléments cités pour le transfert restent à vérifier",
  handoff_conflict_sources_missing: "les informations contradictoires restent à identifier",
};
const validatorLabels = Object.entries(validatorReasons).map(([code, description]) =>
  [labels[code as CaseDecisionRejectionCode], description] as const);

export function refusalNoteReasons(diagnostics: readonly string[]): string[] {
  const labels = new Set<string>();
  for (const diagnostic of diagnostics) {
    const validator = validatorLabels.find(([label]) => diagnostic === label || diagnostic.startsWith(label + " ("));
    if (validator) {
      labels.add(validator[1]);
      continue;
    }
    const details = diagnostic.replace(/^Vérifier la réponse refusée : /u, "").replace(/\.$/u, "").split(", ");
    for (const detail of details) {
      const field = /^jugement (absent|invalide) : (\w+)$/u.exec(detail);
      if (field && Object.hasOwn(fields, field[2]!)) {
        const problem = field[1] === "absent" ? "La vérification manque" : "La vérification est illisible";
        labels.add(`${problem} pour déterminer si ${fields[field[2]!]}`);
        continue;
      }
      const key = detail.replaceAll("_", " ");
      if (Object.hasOwn(reasons, key)) labels.add(reasons[key]!);
      else if (key.startsWith("correction illisible (")) labels.add("correction illisible");
      // SAV-217: an unreadable model output (`output_json_invalid`, `output_json_invalid:<form>`); the form stays in the journal.
      else if (key === "output json invalid" || key.startsWith("output json invalid:")) labels.add("la réponse rédigée est illisible");
    }
  }
  return [...labels];
}
