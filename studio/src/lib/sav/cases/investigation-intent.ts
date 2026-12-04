import { smartAutonomyEnabled } from "./smart/smart-autonomy";
import { createHash } from "node:crypto";
import { CLOSING_REPLY, HANDOFF_REPLY, SMART_CLOSING_REPLY, agentRepliedBefore, closingHandoffReplyEnabled, smartCloseEnabled } from "./case-terminal-reply";
import { isSensitiveCaseFamily } from "./decision-contract";
import type { CaseEvent, KnowledgeRef } from "./case-types";
import { inboundInteractionId, type CaseReplyProposal } from "./case-effects";
import type { CaseDecisionProposal } from "./decision-contract";
import { caseAccessScopeStampProblem, caseStampBlockId, type CaseAccessScopeStamp } from "./investigation-access-scope";
import type { CaseInvestigationStoredRecord } from "./investigation-record";

/*
 * Contract B → C (SAV-7 → SAV-10), local and OFF: what an accepted, recorded decision proposes, in pole C's own shapes.
 * B fills only what the decision decides: the purpose, the reply text, the question and the team note text. C completes
 * the recipient, subject, inbound message and case version from the stored thread, a person validates C's payload hash
 * as is (SAV-38: accepted or refused, never rewritten here), and C's `decideCaseEffect` gate decides dispatch, hold or
 * cancel on the one existing executor. Pure: nothing is planned, sent or written here.
 */

export type CaseDecisionReplyDraft = Pick<CaseReplyProposal, "purpose" | "text" | "question" | "questions" | "procedures">;

export type CaseDecisionDraft = {
  caseId: string; inputKey: string;
  /**
   * C's `triggerEventId`, canonical: `inbound:<Gmail id>` of the STORED customer mail the reply answers (C's `inboundInteractionId`), the mail of the
   * input (`in:<event>`) or, after a hand back (`back:<event>`), the last customer mail before it. Never the input key itself: two producers of a reply to
   * the same mail get the same key, a new mail a new one. Null when no stored mail is answered: then there is no reply.
   */
  triggerEventId: string | null;
  /** Case version of the recorded decision, and the decision contract it passed. */
  decidedOn: number; decisionContract: string;
  /** Null when the decision has no reply C can send today; `replyLimit` says why. */
  reply: CaseDecisionReplyDraft | null;
  /** `access_scope_unknown` / `access_scope_changed` (pilot ACCÈS): the scope the decision was validated under is not known, or not the one in force. */
  replyLimit: "no_reply" | "several_questions" | "too_many_questions" | "purpose_not_supported" | "inbound_unknown" | "access_scope_unknown" | "access_scope_changed" | null;
  /** Team note of this interaction (C `buildCaseNoteIntent`), deterministic from the decision. */
  noteText: string;
  /** `reply.citations` only: NOT the list an answer rests on (an answer may cite its sources in its steps alone). */
  citations: KnowledgeRef[];
  /**
   * Every source shown to the customer by this decision (C §13): the knowledge of an answer's steps, the reply's citations
   * and its impossibility claims; one entry per exact version, sorted. The list the pilot scope checks (B-5) and the one C
   * proves at its last look. Empty for a decision that shows no source (a question without advice).
   */
  shownSources: KnowledgeRef[];
  decidedWhileActionsPaused: boolean;
  /** Pilot ACCÈS: the scope the decision was validated under, for C to compare again at its last check before sending. */
  accessScope?: CaseAccessScopeStamp;
  /** SAV-92 (multi-block): every block scope the decision was validated under; each must still be the one in force. */
  blockScopes?: CaseAccessScopeStamp[];
  /** 26/11 (smart brain, `SAV_V2_SMART_COMMERCIAL_FORWARD`): the commercial asks an answer or a question leaves out, to forward to sales before it is proposed. */
  hasTeamParts?: boolean;
  commercialPart?: Readonly<{ asks: readonly string[] }>;
  smartAutonomy?: CaseDecisionProposal["smartAutonomy"];
};

/** The stored customer mail an input answers, as C's canonical trigger; null when the input names no stored mail. */
export function caseReplyTriggerOf(events: readonly Pick<CaseEvent, "id" | "direction" | "sourceRef">[], inputKey: string): string | null {
  const mail = (event: Pick<CaseEvent, "direction" | "sourceRef"> | undefined) => event?.direction === "customer_inbound" && event.sourceRef.type === "email" ? inboundInteractionId(event.sourceRef.id) : null;
  const [kind, id] = [inputKey.slice(0, inputKey.indexOf(":")), inputKey.slice(inputKey.indexOf(":") + 1)];
  const at = events.findIndex(event => event.id === id);
  if (at < 0) return null;
  if (kind === "in") return mail(events[at]);
  if (kind === "back") return mail(events.slice(0, at).findLast(event => mail(event) !== null));
  // SAV-96 B: the first mail of a ticket with no thread answers the ticket's own stored event (`ticket:<event id>`, `threadlessReplyShape`).
  if (kind === "ticket") return events[at]!.direction === "internal" && events[at]!.sourceRef.type === "hubspot_object" ? `ticket:${id}` : null;
  return null;
}

/**
 * The draft of the latest recorded decision of one input, on the case's stored events. None for a refused decision or an observation.
 * `pilot`: a consumer in the ACCÈS pilot passes the scope in force now (null when it cannot read one).
 */
export function caseDecisionDraft(caseId: string, stored: CaseInvestigationStoredRecord, events: readonly Pick<CaseEvent, "id" | "direction" | "sourceRef">[],
  pilot?: { accessScope: CaseAccessScopeStamp | null; blockScopes?: readonly CaseAccessScopeStamp[] | null }, env: Readonly<Record<string, string | undefined>> = {}): CaseDecisionDraft | null {
  const decision = stored.decision;
  if (!decision || decision.validation.outcome !== "accepted") return null;
  const proposal = decision.validation.decision, action = proposal.nextAction;
  if (action.kind === "observe_only") return null;
  let reply: CaseDecisionReplyDraft | null = null, replyLimit: CaseDecisionDraft["replyLimit"] = null;
  const triggerEventId = caseReplyTriggerOf(events, stored.inputKey);
  const terminal = closingHandoffReplyEnabled(env) && !decision.actionsPaused && !proposal.understanding.requests.some(row => isSensitiveCaseFamily(row.family));
  const autonomy = proposal.smartAutonomy && smartAutonomyEnabled(env);
  if (proposal.smartAutonomy?.silentHandoff && action.kind === "handoff") replyLimit = "no_reply";
  else if (proposal.smartAutonomy && !autonomy && (proposal.smartAutonomy.source || proposal.smartAutonomy.transfer || action.kind === "handoff"))
    replyLimit = "no_reply";
  else if (autonomy && action.kind === "handoff" && !decision.actionsPaused && proposal.reply && action.reason !== "sensitive_request")
    reply = { purpose: "handoff", text: proposal.reply.text };
  else if (proposal.smartClosure) {
    if (proposal.smartClosure === "acknowledge" && smartCloseEnabled(env) && !decision.actionsPaused &&
        action.kind === "confirm_resolution" && decision.closure?.plan === "soft_close" && decision.closure.reason === "checked")
      reply = { purpose: "closing", text: SMART_CLOSING_REPLY };
    else replyLimit = "no_reply";
  }
  else if (terminal && action.kind === "confirm_resolution" && decision.closure?.plan === "soft_close" && decision.closure.reason === "checked")
    reply = { purpose: "closing", text: CLOSING_REPLY };
  else if (terminal && action.kind === "handoff" && action.reason !== "sensitive_request") {
    // Ugo (25/11): no hand-over reply before any agent reply on the case (first contact: the customer gets nothing).
    if (agentRepliedBefore(events, stored.inputKey)) reply = { purpose: "handoff", text: HANDOFF_REPLY };
    else replyLimit = "no_reply";
  }
  else if (!proposal.reply) replyLimit = "no_reply";
  // With the terminal switch off, preserve the historical answer/question path.
  else if (action.kind === "answer") {
    const procedures = caseAnswerProcedures(action, decision.coverage);
    reply = { purpose: "answer", text: proposal.reply.text, ...(procedures.length ? { procedures } : {}) };
  }
  else if (action.kind !== "ask") replyLimit = "purpose_not_supported";
  // Never truncate metadata while the original mail may still ask the omitted question.
  else if (action.questions.length > 5) replyLimit = "too_many_questions";
  else {
    const questions = action.questions.map((question, index) => ({ id: `${stored.inputKey}:q${index + 1}`, text: question.text,
      factKeys: [...new Set(question.seeks.flatMap(seek => seek.factKey ? [seek.factKey] : []))] }));
    // A multi-question mail must also track questions whose semantic seek had no canonical fact key.
    // Give those a stable, per-question key the next model sees in the stored context.
    if (questions.length > 1) {
      for (const question of questions) {
        // Keep every required key, including keys shared with other questions.
        if (!question.factKeys.length) question.factKeys = [`question_${createHash("sha256").update(question.id).digest("hex").slice(0, 24)}`];
      }
    }
    reply = { purpose: "question", text: proposal.reply.text, ...(questions.length === 1 ? { question: questions[0]! } : { questions }) };
  }
  // A reply always answers one stored mail: without it there is nothing C could key or send.
  if (reply && !triggerEventId) { reply = null; replyLimit = "inbound_unknown"; }
  // SAV-96 B: a first mail (ticket with no thread) is an answer, or ONE tracked-free question; no procedure ledger, no closing or hand-over notice
  // (a hand-over leaves the whole ticket to the team, with no mail from the agent). The shape C stores for it is `threadlessReplyShape`.
  if (reply && triggerEventId?.startsWith("ticket:")) {
    if (reply.purpose === "answer") reply = { purpose: "answer", text: reply.text };
    else if (reply.purpose === "question" && reply.question && !reply.questions) reply = { purpose: "question", text: reply.text, question: reply.question };
    else { replyLimit = reply.purpose === "question" ? "several_questions" : "purpose_not_supported"; reply = null; }
  }
  // Pilot ACCÈS (ROOT 3/11): a verdict is used only under the scope it was validated with, still in force. A decision the
  // pilot stamped, or any decision a pilot consumer reads (an older one has no stamp), gives no reply when either is unknown.
  const stamp = decision.accessScope;
  if (stamp !== undefined || pilot !== undefined) {
    const problem = caseAccessScopeStampProblem(stamp, pilot?.accessScope ?? null);
    if (problem) { reply = null; replyLimit = problem; }
  }
  // SAV-92 (multi-block): a decision taken under several blocks is used only while EVERY one of their scopes is still the one in force.
  const blockStamps = decision.blockScopes;
  if (blockStamps !== undefined && replyLimit !== "access_scope_unknown" && replyLimit !== "access_scope_changed") {
    const current = pilot?.blockScopes ?? null;
    const problem = !current ? "access_scope_unknown" as const : blockStamps.map(recorded => caseAccessScopeStampProblem(recorded,
      current.find(row => caseStampBlockId(row) === caseStampBlockId(recorded)) ?? null)).find(Boolean) ?? null;
    if (problem) { reply = null; replyLimit = problem; }
  }
  return { caseId, inputKey: stored.inputKey, triggerEventId, decidedOn: decision.caseVersion,
    decisionContract: decision.validation.contractRevision, reply, replyLimit, noteText: caseDecisionNoteText(proposal.nextAction, decision.knowledge),
    citations: reply && (reply.purpose === "closing" || reply.purpose === "handoff") ? [] : proposal.reply ? [...proposal.reply.citations] : [], shownSources: reply && (reply.purpose === "closing" || reply.purpose === "handoff") ? [] : caseShownSources(proposal), decidedWhileActionsPaused: decision.actionsPaused, ...(stamp ? { accessScope: stamp } : {}),
    ...(decision.teamParts?.length ? { hasTeamParts: true } : {}),
    ...(blockStamps ? { blockScopes: blockStamps } : {}),
    ...(autonomy ? { smartAutonomy: proposal.smartAutonomy } : {}),
    ...(proposal.commercialPart && reply && (reply.purpose === "answer" || reply.purpose === "question") ? { commercialPart: { asks: [...proposal.commercialPart.asks] } } : {}) };
}

/**
 * What an answer asks the customer to try: one entry per (request, exact card version) of its steps, in the order of the steps. When the record holds the coverage, a card
 * is only tried for the requests it was retrieved for: a step for one request is no attempt on the other. Pure: C records them once the send is confirmed.
 */
export function caseAnswerProcedures(action: Extract<CaseDecisionProposal["nextAction"], { kind: "answer" }>,
  coverage: ReadonlyArray<Readonly<{ requestId: string; knowledge: readonly KnowledgeRef[] }>> | null | undefined): NonNullable<CaseReplyProposal["procedures"]> {
  const covers = (requestId: string, ref: KnowledgeRef) => !coverage || coverage.some(row => row.requestId === requestId
    && row.knowledge.some(card => card.knowledgeId === ref.knowledgeId && card.contentVersionId === ref.contentVersionId));
  const unique = new Map<string, { requestId: string; procedure: KnowledgeRef }>();
  for (const step of action.steps) for (const requestId of action.requestIds) {
    const { knowledgeId, contentVersionId } = step.knowledge;
    if (covers(requestId, step.knowledge)) unique.set(`${requestId}\u0000${knowledgeId}\u0000${contentVersionId}`, { requestId, procedure: { knowledgeId, contentVersionId } });
  }
  return [...unique.values()];
}

/** The sources a decision shows the customer (answer steps, reply citations, impossibility claims), deduplicated by exact version, sorted. */
export function caseShownSources(proposal: Pick<CaseDecisionProposal, "nextAction" | "reply">): KnowledgeRef[] {
  const refs = [...(proposal.nextAction.kind === "answer" ? proposal.nextAction.steps.map(step => step.knowledge) : []),
    ...(proposal.reply?.citations ?? []), ...(proposal.reply?.impossibilityClaims.map(claim => claim.knowledge) ?? [])];
  const unique = new Map(refs.map(ref => [`${ref.knowledgeId}\u0000${ref.contentVersionId}`, { knowledgeId: ref.knowledgeId, contentVersionId: ref.contentVersionId }]));
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, ref]) => ref);
}

type Action = CaseDecisionProposal["nextAction"];

const ACTION_LABELS: Record<Action["kind"], string> = {
  ask: "Question au client", answer: "Procédure proposée au client", confirm_resolution: "Résolution confirmée par le client",
  handoff: "Transfert à l'équipe", observe_only: "Observation",
};

/** French, deterministic, internal: what the agent decided and on which cards. No text of the customer's message. */
export function caseDecisionNoteText(action: Action, knowledge: readonly KnowledgeRef[]): string {
  const lines = [`Agent SAV V2 — ${ACTION_LABELS[action.kind]} (décision supervisée, à valider).`];
  if (action.kind === "ask") action.questions.forEach(question => lines.push(`Question : ${question.text}`));
  if (action.kind === "answer") action.steps.forEach((step, index) => lines.push(`Étape ${index + 1} : ${step.text} [fiche ${step.knowledge.knowledgeId}@${step.knowledge.contentVersionId}]`));
  if (action.kind === "handoff") {
    lines.push(`Motif : ${action.reason}`, `Besoin : ${action.report.need}`, `Intervention attendue : ${action.report.expectedIntervention}`);
    action.report.missingInformation.forEach(item => lines.push(`Manque : ${item}`));
    action.report.hypotheses.forEach(item => lines.push(`Hypothèse : ${item}`));
  }
  if (knowledge.length) lines.push(`Fiches fournies : ${knowledge.map(ref => `${ref.knowledgeId}@${ref.contentVersionId}`).join(", ")}`);
  return lines.join("\n");
}
