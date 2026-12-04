import type { CaseDecisionRejection, CaseDecisionRejectionCode } from "./decision-contract";

/*
 * What a validator rejection means for the next step. Pure table over rejection codes: no text is read,
 * so it adds no wording rule. The validator still decides what is refused; this only says whether a bounded
 * correction can help and what to do when it cannot. A security refusal is never relaxed here: a corrected
 * proposal is validated again from scratch.
 */

export type CaseDecisionRefusalKind =
  /** Our own read of the case is inconsistent: a technical wait, never a customer or team need. */
  | "technical"
  /** The case or its admission changed under the decision: re-read the current version. */
  | "stale"
  /** The case itself forbids agent action (not owned, not admitted, sensitive): stop, the team keeps it. */
  | "forbidden_case"
  /** A rule forbids this action or content (secret requested, unsupported impossibility, closing without proof...). */
  | "forbidden_action"
  /** The decision lacks a valid source or an answer from the customer: ask, wait or hand off with what is missing. */
  | "missing_information"
  /** Shape or reference error the model can fix with the exact codes and paths. */
  | "repairable_format";

export const caseDecisionRefusalKinds: Record<CaseDecisionRejectionCode, CaseDecisionRefusalKind> = {
  context_invalid: "technical",
  admission_stale: "stale",
  case_not_agent_owned: "forbidden_case",
  admission_missing: "forbidden_case",
  admission_not_positive: "forbidden_case",
  sensitive_requires_human: "forbidden_case",
  sensitive_request_downgraded: "forbidden_case",
  credential_requested: "forbidden_action",
  credential_request_pattern: "forbidden_action",
  account_advice_forbidden: "forbidden_action",
  reply_sensitive_wording: "forbidden_action",
  reply_temporary_promise: "forbidden_action",
  access_link_invalid: "forbidden_action",
  // Pilot ACCÈS: the scope forbids answering from this source; asking or handing off stays possible.
  access_scope_missing: "forbidden_action",
  access_source_out_of_scope: "forbidden_action",
  access_source_version_out_of_scope: "forbidden_action",
  access_source_orient_only: "forbidden_action",
  pilot_family_out_of_scope: "forbidden_action",
  impossibility_without_valid_source: "forbidden_action",
  request_resolved_without_evidence: "forbidden_action",
  resolution_evidence_invalid: "forbidden_action",
  other_requests_open: "forbidden_action",
  resolution_quote_not_found: "forbidden_action",
  // Our read of the message failed: a technical wait, not a reason to ask the customer or the team.
  resolution_quote_unverifiable: "technical",
  request_not_open: "forbidden_action",
  knowledge_not_valid: "missing_information",
  knowledge_conflict: "missing_information",
  // The request has no card of its own: cite one retrieved for it, ask, or hand off with what is missing.
  knowledge_not_linked_to_request: "missing_information",
  repeated_failed_procedure: "missing_information",
  // SAV-92 review P2-3: an open request left out of the reply: cover it, ask about it, or hand off.
  proposal_request_uncovered: "missing_information",
  question_already_pending: "missing_information",
  login_procedure_redundant: "missing_information",
  procedure_step_repeated: "missing_information",
  correction_unavailable: "repairable_format",
  transfer_verdict_missing: "repairable_format",
  proposal_schema_invalid: "repairable_format",
  too_many_questions: "repairable_format",
  // The model receives the version it must echo: a mismatch is its error; a real change is caught by the re-read.
  case_version_stale: "repairable_format",
  observe_only_with_reply: "repairable_format",
  request_reference_unknown: "repairable_format",
  request_duplicate: "repairable_format",
  open_request_omitted: "repairable_format",
  source_reference_unknown: "repairable_format",
  customer_statement_as_observed: "repairable_format",
  knowledge_reference_unknown: "repairable_format",
  knowledge_revision_mismatch: "repairable_format",
  knowledge_superseded: "repairable_format",
  question_already_answered: "repairable_format",
  new_fact_reference_invalid: "repairable_format",
  access_link_missing: "repairable_format",
  handoff_report_reference_invalid: "repairable_format",
  handoff_conflict_sources_missing: "repairable_format",
};

/** Most decisive first: a case-level stop outranks anything a correction could fix. */
const PRIORITY: readonly CaseDecisionRefusalKind[] = ["technical", "stale", "forbidden_case", "forbidden_action", "missing_information", "repairable_format"];
/** Kinds where another proposal on the same read can help. The others stop the correction loop at once. */
const CORRECTABLE = new Set<CaseDecisionRefusalKind>(["forbidden_action", "missing_information", "repairable_format"]);

export type CaseDecisionNextStep = "technical_wait" | "reread_current_version" | "team" | "observe_and_review" | "ask_wait_or_handoff" | "review_model_output";

export const caseDecisionNextStepLabels: Record<CaseDecisionNextStep, string> = {
  technical_wait: "Attente technique : la lecture du dossier est incohérente et doit être corrigée avant reprise. Ce n'est pas un besoin de l'équipe ni du client.",
  reread_current_version: "Le dossier ou son admission a changé : relire la version courante et réévaluer avant toute décision.",
  team: "Dossier réservé à l'équipe ou non admis pour l'agent : aucune action de l'agent.",
  observe_and_review: "Action refusée par une règle, refus conservé : la décision doit changer d'action. À relire en observation.",
  ask_wait_or_handoff: "Information manquante : poser une question ciblée, attendre la réponse déjà demandée, ou transférer en listant ce qui manque.",
  review_model_output: "Format toujours invalide après les corrections permises : relire la sortie du modèle. Les lectures et faits vérifiés restent conservés.",
};
const NEXT_STEP: Record<CaseDecisionRefusalKind, CaseDecisionNextStep> = {
  technical: "technical_wait", stale: "reread_current_version", forbidden_case: "team",
  forbidden_action: "observe_and_review", missing_information: "ask_wait_or_handoff", repairable_format: "review_model_output",
};

export type CaseDecisionRefusal = {
  kind: CaseDecisionRefusalKind;
  correctable: boolean;
  nextStep: CaseDecisionNextStep;
  /** Every kind present, in priority order, so that a refusal recovered later stays measurable. */
  kinds: CaseDecisionRefusalKind[];
  codes: CaseDecisionRejectionCode[];
};

export function classifyCaseDecisionRefusal(rejections: readonly Pick<CaseDecisionRejection, "code">[]): CaseDecisionRefusal | null {
  if (!rejections.length) return null;
  const present = new Set(rejections.map(row => caseDecisionRefusalKinds[row.code]));
  const kinds = PRIORITY.filter(kind => present.has(kind));
  const kind = kinds[0];
  return { kind, correctable: CORRECTABLE.has(kind), nextStep: NEXT_STEP[kind], kinds, codes: [...new Set(rejections.map(row => row.code))] };
}

/*
 * 30/11 (`SAV_V2_SMART_INVESTIGATE_FIRST`): which validator refusals are about safety (they always go to the team) and which are about the
 * draft's quality (on a first contact, the fixed diagnostic question may go instead). Exhaustive over the codes: a new code must be classed here.
 * `none`: a technical or stale read, never a hand-over reason.
 */
export const caseDecisionRefusalSafety: Record<CaseDecisionRejectionCode, "safety" | "quality" | "none"> = {
  context_invalid: "none", admission_stale: "none", resolution_quote_unverifiable: "none",
  case_not_agent_owned: "safety", admission_missing: "safety", admission_not_positive: "safety", sensitive_requires_human: "safety", sensitive_request_downgraded: "safety",
  credential_requested: "safety", credential_request_pattern: "safety", account_advice_forbidden: "safety", reply_sensitive_wording: "safety", reply_temporary_promise: "safety",
  access_link_invalid: "safety", access_scope_missing: "safety", access_source_out_of_scope: "safety", access_source_version_out_of_scope: "safety",
  access_source_orient_only: "safety", pilot_family_out_of_scope: "safety",
  impossibility_without_valid_source: "quality", request_resolved_without_evidence: "quality", resolution_evidence_invalid: "quality", other_requests_open: "quality",
  resolution_quote_not_found: "quality", request_not_open: "quality", knowledge_not_valid: "quality", knowledge_conflict: "quality", knowledge_not_linked_to_request: "quality",
  repeated_failed_procedure: "quality", proposal_request_uncovered: "quality", question_already_pending: "quality", login_procedure_redundant: "quality",
  correction_unavailable: "quality", transfer_verdict_missing: "quality", procedure_step_repeated: "quality", proposal_schema_invalid: "quality", too_many_questions: "quality", case_version_stale: "quality", observe_only_with_reply: "quality",
  request_reference_unknown: "quality", request_duplicate: "quality", open_request_omitted: "quality", source_reference_unknown: "quality",
  customer_statement_as_observed: "quality", knowledge_reference_unknown: "quality", knowledge_revision_mismatch: "quality", knowledge_superseded: "quality",
  question_already_answered: "quality", new_fact_reference_invalid: "quality", access_link_missing: "quality", handoff_report_reference_invalid: "quality",
  handoff_conflict_sources_missing: "quality",
};
/** Only quality refusals (at least one): the case of the first-contact question. Any safety, technical, stale or unknown code: false. */
export const caseDecisionRefusalQualityOnly = (codes: readonly string[]) =>
  codes.length > 0 && codes.every(code => (caseDecisionRefusalSafety as Record<string, string | undefined>)[code] === "quality");
