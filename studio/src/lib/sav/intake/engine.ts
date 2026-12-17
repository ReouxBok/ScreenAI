import { createHash } from "node:crypto";
import { z } from "zod";
import {
  SAV_INTAKE_CONTRACT_REVISION, savIntakeDecisionSchema, savIntakeEvidenceSchema, savIntakePrivateResourceSchema, savIntakeProgressSchema,
  type SavIntakeDecision, type SavIntakeProgress,
} from "./contract";
import { SAV_TICKET_RETURN_NOTE_VERSION, savTicketReturnNote } from "../ticket-return-note";
import { SAV_ACK_TICKET_NOTE_VERSION, savAckTicketNote, type SavAckTicketOutcome, type SavAckTicketReason } from "./ack-ticket";
import { savEvidenceContains } from "../evidence-text";
import { savIntakeAccountConflict, savIntakeDeclaredAccount } from "./registration-declaration";
import { intakeCrmTransientFailure } from "./read-recovery";
import { savIntakeAlsoAboutNote, savIntakeMultiOpenNote, savIntakeThreadTicketsFromHistory } from "./one-open-ticket";
import { SAV_INTAKE_ROUTING_ARCHIVED, SAV_INTAKE_ROUTING_RECIPIENTS } from "./routing-rules";
import { savIntakeDecideTicketChoice, savIntakeSafeArchiveFacts, savIntakeSafeArchiveRefusal, savIntakeNoiseNature, savIntakeSameSenderThread, savIntakeSenderContact, savIntakeSupportDefaultApplies, type SavIntakeSenderContact } from "./to-validate-rules";
import {
  intakeMessageSchema, intakeContactSchema, intakeAssociationSchema, intakeTicketSchema, intakeHistorySchema,
  messageAnalysisSchema, issueAssessmentSchema, identityAssessmentSchema,
  type EngineInput, type EngineLimits, type EnginePolicy, type IntakeAdapters, type IntakeContact,
  type IntakeEvidence, type IntakePlan, type IntakeTicket, type ReadResult, type PrivateResource,
} from "./engine-types";

type ContextReason = Extract<SavIntakeDecision["disposition"], { kind: "collect_context" }>["reasons"][number];
class ContextFault extends Error { constructor(readonly reason: ContextReason, readonly failureCode?: string) { super(reason); } }
const fail = (reason: ContextReason, failureCode?: string): never => { throw new ContextFault(reason, failureCode); };
const normalizeEmail = (email: string) => email.trim().toLowerCase();
const sha = (value: string) => createHash("sha256").update(value).digest("base64url");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export const savIntakeCanonicalEvidence = canonical;
export const savIntakeEvidenceContentHash = (value: unknown) => sha(canonical(value));
const unique = <T>(values: T[]) => [...new Set(values)];
const observationTimeSchema = z.iso.datetime({ offset: true });
const DAY = 86_400_000;
/** 30/11 (SAV_INTAKE_IDENTIFY_AND_ROUTE): the model's routing classes forwarded to a colleague, as V1's supervised outside kind (Sacha or Nathan, `routing-rules.ts`). */
const ROUTED_KINDS = { lead_commercial: "commercial", candidature: "commercial", investisseur: "investor", partenariat: "partnership" } as const;
/** SAV-235: why a relayed mail goes to the team without a contact (`intakeForwardedOrigin`). */
const FORWARD_DOUBT = { none: "aucune adresse de client dans les en-têtes cités", multiple: "plusieurs adresses de client dans les en-têtes cités",
  direct_recipient: "un destinataire extérieur à l’équipe parmi les destinataires directs" } as const;

function ticketTitlePrefix(value: string | undefined, limit: number): string {
  const text = value?.trim() ?? "";
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit + 1);
  const boundary = prefix.search(/\s+\S*$/u);
  return boundary < 0 ? "" : prefix.slice(0, boundary);
}

/** Content binding, not a signature, dispatch authorization or idempotency store. */
export function savIntakePlanFingerprint(plan: Pick<IntakePlan, "decision" | "noteText" | "newTicket" | "supervisedResource" | "candidateTicketIds" | "originalThreadId" | "originalRecipientEmails" | "referenceMode">): string {
  return sha(canonical({ decision: plan.decision, noteText: plan.noteText, newTicket: plan.newTicket ?? null, supervisedResource: plan.supervisedResource ?? null,
    ...(plan.candidateTicketIds !== undefined ? { candidateTicketIds: plan.candidateTicketIds } : {}),
    originalThreadId: plan.originalThreadId, originalRecipientEmails: plan.originalRecipientEmails, referenceMode: plan.referenceMode }));
}

/** Used by both the dossier and its write command. A restricted choice
 * excludes unrelated evidence and previous creation receipts. Older plans
 * retain their existing choices and their original fingerprint. */
export function intakeSelectableTicketIds(plan: IntakePlan | undefined, confirmedIds: string[]): string[] {
  const examined = plan?.decision.evidence.filter(e => e.source === "crm_ticket" && /^\d+$/.test(e.sourceId)).map(e => e.sourceId) ?? [];
  const equivalentTicketChoice = plan?.progress?.kind === "human_choice" && plan.progress.questionCode === "equivalent_ticket_choice";
  if (plan?.candidateTicketIds !== undefined || equivalentTicketChoice) {
    if (!plan || savIntakePlanFingerprint(plan) !== plan.fingerprint) return [];
    if (plan.candidateTicketIds !== undefined) {
      const ids = plan.candidateTicketIds;
      return equivalentTicketChoice
        && Array.isArray(ids) && ids.length >= 2 && new Set(ids).size === ids.length && ids.every(id => examined.includes(id)) ? [...ids] : [];
    }
  }
  return unique([...confirmedIds, ...examined]);
}

/** SAV-73: deterministic markers of a request still open in the current authored text
 * (non-inherited subject included): a question, a callback, a persisting symptom or an
 * explicit ask. A plain thanks, a resolution or a thanks for a transfer has none. */
const activeRequestMarkers = [
  "rappel(?:er|ez|le|lez)?", "recontact(?:er|ez)", "(?:me|nous) joindre", "m'appeler", "nous appeler", "appelez[- ](?:moi|nous)", "call (?:me|us)(?: back)?",
  "ne\\s+(?:fonctionne|marche|fonctionnent|marchent)\\s+(?:toujours\\s+)?(?:pas|plus)", "toujours\\s+(?:pas|en panne|bloqu[ée]e?s?|le m[êe]me (?:probl[èe]me|souci))",
  "recommence", "persiste", "still (?:not|broken|failing|down)",
  "pouvez[- ]vous", "pourriez[- ]vous", "est[- ]il possible", "j'aimerais", "je voudrais", "je souhaiterais?", "merci de (?:me|nous)", "could you", "can you", "please",
  // Night V1 (D): an answer still awaited from the team keeps the request open, even inside a thanks.
  "j'attends\\s+(?:toujours\\s+|encore\\s+)?(?:votre|vos|une|la)\\s+(?:retour|réponse|nouvelles)", "(?:nous\\s+)?attendons\\s+(?:toujours\\s+|encore\\s+)?(?:votre|vos|une|la)\\s+(?:retour|réponse|nouvelles)",
  "dans\\s+l'attente\\s+(?:de\\s+)?(?:votre|vos|d'une)\\s+(?:retour|réponse|nouvelles)", "en\\s+attente\\s+de\\s+(?:votre|vos|d'une)\\s+(?:retour|réponse|nouvelles)",
  "waiting for (?:your|a) (?:reply|answer|response|feedback)",
].map(source => new RegExp(`(?<![\\p{L}\\d])(?:${source})(?![\\p{L}\\d])`, "u"));
/** A callback already received or explicitly declined is not a new callback request.
 * Only these exact phrases are neutralized; any other marker in the text still counts. */
const settledCallbackPhrases = [
  "(?:merci|thanks?|thank you)(?: beaucoup| bien)? (?:pour|de|for) (?:votre|ton|le|ce|your|the) (?:rappel|appel|call(?: back)?)",
  "suite à (?:votre|ton|le|ce) (?:rappel|appel)",
  "(?:plus|pas) besoin de (?:me|nous) (?:rappeler|recontacter|joindre|appeler)",
  "inutile de (?:me|nous) (?:rappeler|recontacter|joindre|appeler)",
  "ne (?:me|nous) (?:rappelez|recontactez|appelez) (?:pas|plus)",
  "no need to call (?:me|us)(?: back)?",
].map(source => new RegExp(`(?<![\\p{L}\\d])(?:${source})(?![\\p{L}\\d])`, "gu"));
/** Night V1 (D): local part naming a no-reply system mailbox (noreply, do-not-reply, mailer-daemon, postmaster). */
export function savIntakeNoReplyAddress(address: string) {
  const local = address.toLowerCase().split("@")[0] ?? "";
  return /(?:^|[-_.+])(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster)(?:$|[-_.+])/.test(local);
}
export function savIntakeActiveRequestSignal(currentText: string) {
  const text = settledCallbackPhrases.reduce((rest, phrase) => rest.replace(phrase, " "),
    currentText.normalize("NFC").toLowerCase().replace(/[’`]/g, "'").replace(/\b(?:https?:\/\/|www\.)\S+/g, " "));
  return text.includes("?") || activeRequestMarkers.some(marker => marker.test(text));
}
/** Appended to a created ticket whose email carries files the agent did not read. */
export function savIntakeUnreadAttachmentNotice(count: number) {
  return count === 1 ? "1 pièce jointe non lue par l'agent, à vérifier." : `${count} pièces jointes non lues par l'agent, à vérifier.`;
}

/** SAV-242: the team's note when HubSpot cannot give what the triage needs (reader code only, never customer text). */
export function savIntakeCrmUnreadableNote(code: string) {
  return `Lecture HubSpot impossible (${code}) : ticket créé pour l’équipe, client et ticket existant à vérifier.`;
}
/** Read and plan only. There is deliberately no write, model client, DB or dispatch dependency. */
export async function planSavIntake(
  input: EngineInput, adapters: IntakeAdapters, policy: EnginePolicy, overrides: Partial<EngineLimits> = {},
  readClock?: () => Date,
): Promise<IntakePlan> {
  const message = intakeMessageSchema.parse(input.message);
  if (!z.iso.datetime().safeParse(input.now).success || Date.parse(input.now) < Date.parse(message.receivedAt)
    || !z.uuid().safeParse(input.latestInboundMessageId).success
    || !["at_receipt", "current"].includes(input.mode)
    || !input.identificationAttemptId.trim()) throw new Error("SAV_INTAKE_INPUT_INVALID");
  const limits = { readCalls: 50, timeoutMs: 2000, contacts: 10, tickets: 20, ...overrides };
  if (Object.values(limits).some(n => !Number.isSafeInteger(n) || n < 1)
    || limits.contacts > 10 || limits.tickets > 20 || limits.readCalls > 100 || limits.timeoutMs > 10_000) throw new Error("SAV_INTAKE_LIMITS_INVALID");
  const modelTimeoutMs = limits.modelTimeoutMs ?? limits.timeoutMs;
  if (modelTimeoutMs > 60_000) throw new Error("SAV_INTAKE_LIMITS_INVALID");
  let calls = 0;
  const readTime = () => {
    const value = readClock ? readClock().getTime() : Date.parse(input.now);
    if (!Number.isFinite(value) || value < Date.parse(input.now)) return fail("history_incomplete");
    return value;
  };
  const evidence: IntakeEvidence[] = [];
  const registerEvidence = (value: IntakeEvidence) => {
    const timestamp = observationTimeSchema.safeParse(value.observedAt);
    if (!timestamp.success) return fail("history_incomplete");
    const parsed = savIntakeEvidenceSchema.safeParse({ ...value, observedAt: new Date(timestamp.data).toISOString() });
    if (!parsed.success) return fail("history_incomplete");
    const record = parsed.data;
    const existing = evidence.find(e => e.id === record.id);
    if (existing) {
      if (canonical({ ...existing, observedAt: record.observedAt }) !== canonical(record)) fail("history_incomplete");
      // Identical content observed twice is not a contradiction. Keep the earliest
      // source observation, so a re-read cannot manufacture fresher evidence.
      if (Date.parse(record.observedAt) < Date.parse(existing.observedAt)) existing.observedAt = record.observedAt;
      return record.id;
    }
    if (evidence.length >= 95) fail("history_incomplete");
    evidence.push(record);
    return record.id;
  };
  const addEvidence = (id: string, source: IntakeEvidence["source"], sourceId: string, value: unknown, observedAt = input.now) => {
    return registerEvidence({ id, source, sourceId, observedAt, contentHash: sha(canonical(value)) } as IntakeEvidence);
  };
  const current = addEvidence("current", "current_message", message.id, message);
  let classification: SavIntakeDecision["classification"] = "unknown";
  let requests: SavIntakeDecision["requests"] = [];
  let noteText: string | null = null;
  let newTicket: IntakePlan["newTicket"];
  let candidateContactIds: string[] | undefined;
  let candidateTicketIds: string[] | undefined;
  let selectedEquivalent: string[] | undefined;
  /** SAV-235: set once the contact is searched with the address a team member relayed (`policy.forwardedOrigin`). */
  let forwardedOrigin: IntakePlan["forwardedOrigin"];
  const humanProof = input.humanResolution ? addEvidence("human-choice", "human_override", input.humanResolution.choiceId, input.humanResolution, input.humanResolution.at) : undefined;
  // SAV-128: set once an acknowledgement goes to the CRM path for the ticket of its thread; any refusal on that path keeps today's acknowledgement_only.
  let acknowledgementTicketId: string | null = null;
  let acknowledgementOutcome: SavAckTicketOutcome | undefined;
  let acknowledgementV2: IntakePlan["acknowledgementV2"];
  // SAV-139: switches and facts of `to-validate-rules.ts`; absent, none of the code below them runs.
  const toValidate = policy.toValidate;
  const zero = toValidate?.zeroToValidate && !input.humanResolution && !policy.manualSupportOverride && !input.priorRequestReview
    && !message.operatorInformation && input.mode === "current";
  const alwaysLink = toValidate?.threadAlwaysLink && !input.humanResolution && input.mode === "current";
  // 30/11 (SAV_INTAKE_IDENTIFY_AND_ROUTE, zero only): identification email for an unknown sender, model routing over V1's default support.
  const identifyAndRoute = Boolean(zero && toValidate?.identifyAndRoute);
  // SAV-242 (`SAV_INTAKE_NO_SILENT_END=on`, zero only): a definitive CRM read failure ends on a HubSpot effect, never on a wait.
  const noSilentEnd = Boolean(zero && toValidate?.noSilentEnd);
  /** SAV-242: a CRM failure that a later attempt cannot lift (a reader code, not a provider outage). Absent code (a deadline): main's wait. */
  const definitiveCrmFailure = (code: string | undefined): code is string => noSilentEnd && Boolean(code) && !intakeCrmTransientFailure(code);
  let modelTicketTitle: string | undefined;
  const ticketTitle = () => ticketTitlePrefix(modelTicketTitle, 80)
    || ticketTitlePrefix(input.sourceSubject ?? toValidate?.sourceSubject, 80)
    || ticketTitlePrefix(message.currentText, 60)
    || "Message sans texte";
  const originalDescription = () => message.currentText.trim().slice(0, 4000) || "Message sans texte";
  const threadTicketId = toValidate?.threadTicketId ?? policy.acknowledgementTicket?.ticketId ?? null;
  const triageNote: string[] = [];
  const serverRequestIds = new Set<string>();
  function qualifySupport(reason: string, requestLimit = 15) {
    triageNote.push(reason);
    if (!requests.some(request => ["support", "finance", "cancellation"].includes(request.kind))) {
      let id = "triage-support";
      while (requests.some(request => request.id === id)) id += "-1";
      // At the request limit the triage note carries the support disposition while the original requests stay typed.
      if (requests.length < requestLimit) {
        requests.push({ id, kind: "support", evidenceIds: [current] });
        serverRequestIds.add(id);
      }
    }
    classification = requests.some(r => r.kind === "cancellation") ? "cancellation"
      : requests.some(r => r.kind === "finance") ? "finance" : "support";
  }
  let senderContact: SavIntakeSenderContact | undefined;
  // SAV-139 review: a thanks admitted by SAV_INTAKE_THREAD_ACK for its thread's TICKET that cannot be attached to it goes to the team.
  let threadAckViaTicket = false;
  // SAV-239 (`SAV_INTAKE_ONE_OPEN_TICKET=on`, zero only): one interlocutor per customer. Absent: main's ticket choice exactly.
  const oneOpen = Boolean(zero && toValidate?.oneOpenTicket);
  let multiOpenNoted = false;
  const finalize = (disposition: SavIntakeDecision["disposition"], progress: SavIntakeProgress = { kind: "processing", phase: "context", view: null }, supervisedResource?: PrivateResource): IntakePlan => {
    const decision = savIntakeDecisionSchema.parse({
      revision: SAV_INTAKE_CONTRACT_REVISION, messageId: message.id, latestInboundMessageId: input.latestInboundMessageId,
      threadId: message.threadId, receivedAt: message.receivedAt, classification, requests,
      evidence: [...evidence].sort((a, b) => a.id.localeCompare(b.id)), disposition,
    });
    const mutations = disposition.kind === "ticket" || disposition.kind === "sender_ticket" ? disposition.requiredPermissions : disposition.kind === "request_identification" ? [disposition.permissionRequired] : [];
    const ticketId = disposition.kind === "ticket" && disposition.target.operation !== "create" ? disposition.target.ticketId : null;
    const finalNote = disposition.kind === "ticket" || disposition.kind === "sender_ticket" ? noteText : null;
    const finalCreation = disposition.kind === "sender_ticket" || disposition.kind === "ticket" && disposition.target.operation === "create" ? newTicket : undefined;
    // SAV-235: the identification email of a relayed customer goes to the address the quote headers prove; every other plan answers the sender.
    const relayedIdentification = Boolean(forwardedOrigin) && disposition.kind === "request_identification" && disposition.reason === "forwarded_customer_contact_absent";
    const recipients = relayedIdentification && forwardedOrigin ? [forwardedOrigin.address] : [message.fromEmail];
    const fingerprint = savIntakePlanFingerprint({ candidateTicketIds, decision, noteText: finalNote, newTicket: finalCreation, supervisedResource,
      originalThreadId: message.threadId, originalRecipientEmails: recipients, referenceMode: input.mode });
    return {
      revision: "sav-intake-engine-2026-10-20.v1", fingerprint, decision,
      steps: mutations.map(mutation => ({ id: `${message.id}:${mutation}:${fingerprint}`, mutation, requiresPermission: mutation, ticketId, status: "not_dispatched" as const })),
      ...(candidateTicketIds ? { candidateTicketIds } : {}),
      progress: savIntakeProgressSchema.parse(progress), noteText: finalNote, ...(supervisedResource ? { supervisedResource } : {}),
      ...(finalCreation ? { newTicket: finalCreation } : {}), ...((candidateContactIds ?? selectedEquivalent) ? { candidateContactIds:candidateContactIds ?? selectedEquivalent } : {}),
      originalThreadId: message.threadId, originalRecipientEmails: recipients, referenceMode: input.mode,
      readCalls: calls, ...(acknowledgementOutcome ? { acknowledgementTicket: acknowledgementOutcome } : {}),
      ...(acknowledgementV2 ? { acknowledgementV2 } : {}), ...(senderContact ? { senderContact } : {}),
      ...(forwardedOrigin && (relayedIdentification || disposition.kind === "ticket" && disposition.identity.addressOrigin === "forwarded_original") ? { forwardedOrigin } : {}), effects: "not_connected",
    };
  };
  function senderTicket(reason: string): IntakePlan {
    qualifySupport(reason);
    for (let i = evidence.length - 1; i >= 0; i--) {
      if (["crm_contact", "crm_ticket", "crm_event", "contact_association", "ticket_contact_association"].includes(evidence[i].source)) evidence.splice(i, 1);
    }
    noteText = unique(triageNote).join("\n");
    newTicket = { contactId: null, title: ticketTitle(), description: originalDescription(),
      requestIds: requests.map(r => r.id).sort(), pipeline: "support", stage: "new", source: "email", owner: "leave_unassigned" };
    return finalize({ kind: "sender_ticket", requestIds: requests.map(r => r.id), requiredPermissions: ["create_ticket", "associate_email", "append_ticket_note"],
      renderedNoteHash: sha(noteText), evidenceIds: [current] }, { kind: "processing", phase: "dispatch", view: null });
  }
  /** Today's acknowledgement plan (no ticket, no step), with the reason it was not put into the thread's ticket when that was asked. */
  const acknowledgementOnly = (reason?: SavAckTicketReason): IntakePlan => {
    if (reason) acknowledgementOutcome = { outcome: "not_attached", reason };
    acknowledgementTicketId = null;
    if (reason && threadAckViaTicket) {
      // The model called it a request: it is never closed silently when it does not reach the thread's ticket.
      classification = "unknown"; requests = requests.map(r => ({ ...r, kind: "unknown" as const }));
      return context("classification_incomplete", "request_scope_uncertain");
    }
    return finalize({ kind: "no_ticket", reason: "acknowledgement_only", nextAction: "none", learning: "excluded", evidenceIds: [current] }, { kind: "processing", phase: "decision", view: null });
  };
  const context = (reason: ContextReason, choice?: "equivalent_contact_choice" | "equivalent_ticket_choice" | "same_issue_uncertain" | "request_scope_uncertain") => acknowledgementTicketId
    // SAV-128: an acknowledgement is never parked for the team nor retried because its ticket could not be proven: it stays as today.
    ? acknowledgementOnly(reason === "contact_ambiguous" ? "contact_ambiguous" : reason === "ticket_stage_unknown" ? "thread_ticket_stage_unknown"
      : reason === "private_resource_unavailable" ? "multi_ticket_warning_unavailable" : "crm_incomplete")
    : finalize(
    { kind: "collect_context", reasons: unique([reason, ...(!requests.length || requests.some(r => r.kind === "unknown") || classification === "mixed" ? ["classification_incomplete" as const] : [])]), evidenceIds: evidence.map(e => e.id).sort() },
    choice ? { kind: "human_choice", messageId: message.id, classification: classification === "cancellation" || classification === "finance" || classification === "support" ? classification : "unknown", questionCode: choice, investigation: "bounded_investigation_complete", evidenceIds: evidence.map(e => e.id).sort(), view: "to_validate" }
      : { kind: "processing", phase: reason.startsWith("classification") ? "classification" : "context", view: null },
  );
  async function bounded<T>(fn: (signal: AbortSignal) => Promise<T>, reason: ContextReason, timeoutMs = limits.timeoutMs): Promise<T> {
    if (calls >= limits.readCalls) fail(reason);
    calls++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(Error("SAV_INTAKE_STEP_DEADLINE")); reject(new ContextFault(reason)); }, timeoutMs);
      })]);
    } catch (error) {
      if (reason === "same_issue_unresolved") {
        const code = error instanceof Error ? error.message : undefined;
        if (controller.signal.aborted || code === "SAV_AI_TIMEOUT") return fail(reason, "SAV_INTAKE_STEP_DEADLINE");
        if (code === "SAV_INTAKE_MODEL_OUTPUT_REJECTED" || code === "SAV_AI_INVALID_JSON" || code === "SAV_AI_INVALID_SCHEMA")
          return fail(reason, "SAV_INTAKE_MODEL_OUTPUT_REJECTED");
      }
      return fail(reason);
    }
    finally { if (timer) clearTimeout(timer); }
  }
  function complete<T>(result: ReadResult<unknown>, schema: z.ZodType<T>, reason: ContextReason, temporal = false): T {
    if (!result || result.status !== "complete" || !observationTimeSchema.safeParse(result.observedAt).success || Date.parse(result.observedAt) > readTime()) fail(reason, result?.failureCode);
    if (temporal && input.mode === "at_receipt" && result.reconstructedAsOf !== message.receivedAt) fail("history_incomplete");
    const parsed = schema.safeParse(result.data);
    if (!parsed.success) return fail(reason);
    return parsed.data;
  }
  async function collectHistory(ticketId: string, prefix = "") {
    const result = await bounded(signal => adapters.ticketHistory(ticketId, signal), "history_incomplete");
    const history = complete(result, intakeHistorySchema, "history_incomplete", true);
    if (history.some(h => Date.parse(h.at) > readTime())) return fail("history_incomplete");
    const byId = new Map<string, typeof history[number]>();
    for (const h of history) {
      if (byId.has(h.id) && canonical(byId.get(h.id)) !== canonical(h)) fail("history_incomplete");
      byId.set(h.id, h);
    }
    const relevant = [...byId.values()].filter(h => input.mode !== "at_receipt" || Date.parse(h.at) <= Date.parse(message.receivedAt))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
    addEvidence(`${prefix}history-${ticketId}`, "crm_event", ticketId, relevant, result.observedAt);
    return relevant;
  }
  async function collectTickets(contactId: string, prefix: "identity" | "ticket") {
    const result = await bounded(signal => adapters.ticketsForContact(contactId, signal), "ticket_search_incomplete");
    const found = complete(result, z.array(intakeTicketSchema).max(limits.tickets), "ticket_search_incomplete", true);
    const byId = new Map<string, IntakeTicket>();
    for (const raw of found) {
      const ticket = { ...raw, contactIds: unique(raw.contactIds).sort() };
      if (!ticket.contactIds.includes(contactId) || byId.has(ticket.id) && canonical(byId.get(ticket.id)) !== canonical(ticket)) fail("ticket_search_incomplete");
      if (!ticket.createdAt || Date.parse(ticket.createdAt) > readTime()) fail("ticket_creation_date_unknown");
      byId.set(ticket.id, ticket);
    }
    // Apply the same temporal boundary before hashing or exposing candidates to
    // either semantic assessment. Current snapshots cannot become historical truth.
    const relevant = [...byId.values()]
      .filter(ticket => input.mode !== "at_receipt" || Date.parse(ticket.createdAt!) <= Date.parse(message.receivedAt))
      .sort((a, b) => a.id.localeCompare(b.id));
    addEvidence(`${prefix}-search-${contactId}`, "crm_ticket", `search-${contactId}`, relevant, result.observedAt);
    return { tickets: relevant, observedAt: result.observedAt };
  }
  /** SAV-139: the sender's HubSpot answer (none / known / unknown), read once. Any failure is unknown, never absence. */
  async function lookupSender(): Promise<SavIntakeSenderContact> {
    if (senderContact) return senderContact;
    try { senderContact = savIntakeSenderContact(await bounded(signal => adapters.findContactsByEmail(normalizeEmail(message.fromEmail), signal), "contact_lookup_failed"), message.fromEmail); }
    catch { senderContact = "unknown"; }
    return senderContact;
  }
  try {
    if (message.id !== input.latestInboundMessageId || message.direction !== "inbound") return context("history_incomplete");
    // SAV-242: the one last-resort claim of a dead-end mail (runtime-store): no model, no CRM read, a team ticket with the real reason.
    if (toValidate?.lastResort && !input.humanResolution) return senderTicket(toValidate.lastResort);
    if (input.priorRequestReview) {
      for (const id of input.priorRequestReview.messageIds) {
        const original = input.conversation.data.find(m => m.id === id && m.direction === "inbound" && m.threadId === message.threadId && m.id !== message.id);
        if (original) addEvidence(`prior-open-${original.id}`, "customer_history", original.id, original, input.conversation.observedAt);
      }
      return context("history_incomplete", "request_scope_uncertain");
    }
    // SAV-92: an automatic mail proven by a strong header rule and cleared by every exclusion guard goes to
    // "Autre" without a model call. Decided before the content-completeness check: a delivery-status report
    // carries the original message as a part, which is never read. A person's choice or information always wins.
    const noise = policy.noiseFilter;
    if (noise && noise.messageId === message.id && !input.humanResolution && !policy.manualSupportOverride && !message.operatorInformation
      && input.conversation.status === "complete" && input.conversation.data.length === 1 && input.conversation.data[0]?.id === message.id) {
      const resource = savIntakePrivateResourceSchema.parse(noise.resource);
      const proof = addEvidence("noise-filter", "automation_headers", message.id, { reason: noise.reason, signals: noise.signals, sourceHash: noise.sourceHash, resource });
      classification = "other";
      return finalize({ kind: "no_ticket", reason: "qualified_other", qualifiedInformation: "automated_noise", nextAction: "none", learning: "excluded", evidenceIds: [current, proof] },
        { kind: "qualified_other", classification: "other", classificationRule: resource, evidenceIds: [current, proof], view: "other" });
    }
    if (!message.contentComplete && !zero) return context("classification_incomplete");
    const conversation = complete(input.conversation, z.array(intakeMessageSchema).max(50), "history_incomplete");
    if (new Set(conversation.map(m => m.id)).size !== conversation.length || conversation.some(m => m.threadId !== message.threadId
      || Date.parse(m.receivedAt) > Date.parse(message.receivedAt))) return context("history_incomplete");
    if (!message.currentText.trim() && !zero) {
      for (const prior of conversation) addEvidence(`context-${prior.id}`, "customer_history", prior.id, prior, input.conversation.observedAt);
      if (message.forwardedQuoteOnly) return context("forwarded_origin_unverified");
      return context("classification_incomplete", "request_scope_uncertain");
    }
    const auto = policy.automatedReply;
    if (auto && message.contentComplete && message.currentText.trim() && auto.messageId === message.id && !input.humanResolution && !policy.manualSupportOverride && !message.operatorInformation) {
      const proof = addEvidence("automation", "automation_headers", message.id, auto);
      classification = "acknowledgement";
      return finalize({ kind: "no_ticket", reason: "acknowledgement_only", qualifiedInformation: "verified_automatic_reply",
        nextAction: "none", learning: "excluded", evidenceIds: [current, proof] }, { kind: "processing", phase: "decision", view: null });
    }
    const continuation = input.identificationContinuation;
    const initial = continuation ? conversation.find(m => m.id === continuation.initialMessageId) : undefined;
    if (continuation && (!initial || !initial.contentComplete || initial.direction !== "inbound" || initial.threadId !== message.threadId
      || normalizeEmail(initial.fromEmail) !== normalizeEmail(message.fromEmail) || Date.parse(initial.receivedAt) >= Date.parse(message.receivedAt)
      || input.previousIdentification?.state !== "confirmed" || input.previousIdentification.messageId !== initial.id
      || normalizeEmail(input.previousIdentification.address) !== normalizeEmail(message.fromEmail))) return context("history_incomplete");
    let parsedAnalysis: ReturnType<typeof messageAnalysisSchema.safeParse> | undefined;
    if (message.contentComplete && message.currentText.trim()) {
      try {
        parsedAnalysis = messageAnalysisSchema.safeParse(await bounded(signal => adapters.analyseMessage({ message, conversation,
          ...(continuation ? { identificationContinuation: continuation } : {}) }, signal), "classification_incomplete", modelTimeoutMs));
      } catch (error) {
        if (!zero || continuation || !(error instanceof ContextFault)) throw error;
      }
    }
    if (!parsedAnalysis?.success && (!zero || continuation)) return context("classification_incomplete");
    const analysis = parsedAnalysis?.success ? parsedAnalysis.data : messageAnalysisSchema.parse({ messageId: message.id, nature: "indeterminate", requests: [] });
    if (!parsedAnalysis?.success) triageNote.push("Analyse indisponible.");
    const inherited = analysis.requests.filter(r => r.originMessageId !== undefined);
    if (inherited.length && (!continuation || !initial || inherited.some(r => r.originMessageId !== initial.id)
      || !analysis.registration || analysis.registration.sourceMessageId !== message.id
      || !message.currentText.includes(analysis.registration.quote)
      || !analysis.registration.quote.toLowerCase().includes(analysis.registration.address.toLowerCase()))) return context("history_incomplete");
    const initialProof = inherited.length && initial ? addEvidence("initial-request", "customer_history", initial.id, initial, input.conversation.observedAt) : undefined;
    if (input.humanResolution?.classification) {
      analysis.requests = analysis.requests.map(r => ({ ...r, kind: input.humanResolution!.classification! }));
    }
    if (analysis.messageId !== message.id || analysis.requests.some(r => r.currentMessageId !== message.id)
      || new Set(analysis.requests.map(r => r.id)).size !== analysis.requests.length) return context("classification_incomplete");
    modelTicketTitle = analysis.ticketSummary?.title;
    // A literal authored malfunction is never authority for Other/acknowledgement.
    // Preserve it for a targeted operator question if the producer omitted it.
    if (/^(?:ça|ca|cela)\s+ne\s+(?:fonctionne|marche)\s+(?:pas|plus)[.!\s]*$/iu.test(message.currentText.trim().split("\n")[0])
      && !analysis.requests.some(r => ["support", "finance", "cancellation"].includes(r.kind))) {
      // A standalone authored malfunction is itself a support request. Keep the
      // existing guarded CRM path for selection, creation, and association.
      // Extra text, another message, an attachment, or competing intent still
      // needs investigation before inferring scope from a single sentence.
      const standalone = message.standaloneAuthoredLine === true && !message.currentText.trim().includes("\n") && !message.attachmentInputs?.length
        && !message.unreadAttachments?.length && !continuation && !input.humanResolution
        && conversation.every(row => row.id === message.id)
        && analysis.requests.every(row => ["unknown", "other", "acknowledgement"].includes(row.kind));
      if (!standalone && !zero) return context("classification_incomplete", "request_scope_uncertain");
      if (standalone) {
        analysis.requests = [{ id: "written-support", kind: "support", currentMessageId: message.id }];
        analysis.ticketSummary = { title: modelTicketTitle ?? "", description: message.currentText, requestIds: ["written-support"] };
      }
    }
    analysis.requests.sort((a, b) => a.id.localeCompare(b.id));
    requests = analysis.requests.map(({ id, kind, originMessageId }) => ({ id, kind,
      evidenceIds: unique([current, ...(humanProof ? [humanProof] : []), ...(originMessageId && initialProof ? [initialProof] : [])]) }));
    if (zero && (analysis.routing?.class === "finance" || analysis.routing?.class === "cancellation")
      && !requests.some(request => request.kind === analysis.routing!.class)) {
      let id = "triage-sensitive";
      while (requests.some(request => request.id === id)) id += "-1";
      requests.push({ id, kind: analysis.routing.class, evidenceIds: [current] });
      analysis.requests.push({ id, kind: analysis.routing.class, currentMessageId: message.id });
      serverRequestIds.add(id);
    }
    const kinds = unique(requests.map(r => r.kind));
    /** SAV-139 (SAV_INTAKE_SUPPORT_DEFAULT): « Quelle demande ? » on a real customer mail becomes one support family: the routing class says support,
     * or the sender is a known contact and the class is unknown. Finance, cancellation, commercial, partnership, investor kinds or classes, a thanks,
     * a person's choice, an override or a continuation keep today's path. True when the requests were turned to support. */
    const defaultToSupport = async (): Promise<boolean> => {
      if (!toValidate?.supportDefault || input.humanResolution || policy.manualSupportOverride || continuation) return false;
      if (requests.some(r => !["unknown", "support", "other", "acknowledgement"].includes(r.kind))) return false;
      const routing = analysis.routing;
      const firstMail = input.conversation.data.length === 1 && !toValidate.threadTicketId;
      if (!routing || !savIntakeSupportDefaultApplies(routing, routing.class === "support" || !firstMail ? "unknown" : await lookupSender(), firstMail)) return false;
      requests = requests.length ? requests.map(r => ({ ...r, kind: "support" as const })) : [{ id: "default-support", kind: "support" as const, evidenceIds: [current] }];
      analysis.requests = requests.map(r => ({ ...(analysis.requests.find(a => a.id === r.id) ?? { currentMessageId: message.id }), id: r.id, kind: "support" as const }));
      classification = "support";
      return true;
    };
    classification = kinds.includes("cancellation") ? "cancellation" : kinds.includes("finance") ? "finance"
      : kinds.includes("unknown") || !kinds.length ? "unknown" : kinds.includes("support") ? "support"
      : kinds.filter(k => ["commercial", "investor", "partnership"].includes(k)).length > 1 ? "mixed"
      : kinds.find(k => ["commercial", "investor", "partnership"].includes(k)) ?? (kinds.includes("other") ? "other" : "acknowledgement");
    // SAV-73: an acknowledgement is closed and marked read without anyone seeing it. A thanks
    // that also carries an active request, or that the reader itself calls a request, goes to
    // a person instead; nothing is forced to support and no other model call is made.
    // A person who already chose the classification is not asked again.
    const supportThread = Boolean(threadTicketId || toValidate?.threadV2Case || policy.quotedMailboxReply
      || conversation.some(row => row.direction === "outbound" && row.id !== message.id));
    // 30/11 (SAV_INTAKE_IDENTIFY_AND_ROUTE): no typed support/finance/cancellation request and the model's routing class names a colleague with high
    // confidence on a new contact: the routing wins over V1's default support (typed fields only). The plan becomes today's supervised outside plan.
    const routedKind = identifyAndRoute && toValidate?.liveRouting && !continuation && analysis.routing?.confidence === "high"
      ? ROUTED_KINDS[analysis.routing.class as keyof typeof ROUTED_KINDS] : undefined;
    const routedByModel = Boolean(routedKind && policy.resources[routedKind] && conversation.length === 1 && !supportThread && !policy.quotedTeamReply
      && requests.every(request => ["unknown", "other", "acknowledgement", "commercial", "partnership", "investor"].includes(request.kind)));
    if (routedByModel && routedKind) {
      requests = requests.length ? requests.map(request => ({ ...request, kind: routedKind })) : [{ id: "triage-route", kind: routedKind, evidenceIds: [current] }];
      analysis.requests = requests.map(request => ({ ...(analysis.requests.find(a => a.id === request.id) ?? { currentMessageId: message.id }), id: request.id, kind: routedKind }));
      classification = routedKind;
    }
    if (classification === "acknowledgement" && (alwaysLink || zero) && toValidate?.threadV2Case) {
      if (!adapters.verifyAcknowledgementCase) return acknowledgementOnly();
      acknowledgementV2 = await bounded(signal => adapters.verifyAcknowledgementCase!(signal).catch(() => null), "contact_lookup_failed") ?? undefined;
      if (acknowledgementV2) return acknowledgementOnly();
      if (!zero) return context("contact_lookup_incomplete", "request_scope_uncertain");
    }
    if (classification === "acknowledgement" && !zero && !input.humanResolution?.classification
      && (analysis.nature === "request" || savIntakeActiveRequestSignal(message.currentText))) {
      // SAV-139 (SAV_INTAKE_THREAD_ACK): in a known thread (its ticket, or a V2 case), a thanks the model only CALLED a request (no written request
      // marker) keeps the acknowledgement path: into the thread's ticket (SAV-128), or to V2's relay.
      const threadAck = toValidate?.threadAck === true && !savIntakeActiveRequestSignal(message.currentText)
        && Boolean(policy.acknowledgementTicket?.ticketId || toValidate.threadV2Case);
      if (!threadAck && !await defaultToSupport()) {
        classification = "unknown"; requests = requests.map(r => ({ ...r, kind: "unknown" as const }));
        return context("classification_incomplete", "request_scope_uncertain");
      }
      threadAckViaTicket = threadAck && Boolean(policy.acknowledgementTicket?.ticketId);
    }
    // 30/11 (SAV_INTAKE_IDENTIFY_AND_ROUTE): an archive class with high confidence and no typed support/finance/cancellation request (only V1's
    // default would make it support) is offered to the existing safe archive; every check of `savIntakeSafeArchiveRefusal` still decides.
    const archiveByModel = identifyAndRoute && analysis.routing?.confidence === "high" && SAV_INTAKE_ROUTING_ARCHIVED.includes(analysis.routing.class)
      && requests.every(request => ["other", "unknown", "acknowledgement"].includes(request.kind));
    const archiveRequests = archiveByModel ? requests.map(request => ({ ...request, kind: "other" as const })) : requests;
    // SAV-222 (`SAV_INTAKE_NOISE_ARCHIVE_ZERO`): a series of mails from one sender (every earlier message inbound from the same address) is read like a
    // first mail, for noise only. Off: main's rule exactly (first mail only, main's facts). Observe: main's decision, the new rule only logged.
    const noiseArchive = toValidate?.noiseArchive;
    const noiseSeries = Boolean(noiseArchive) && savIntakeSameSenderThread(conversation, message.id, message.fromEmail) && !archiveRequests.length && savIntakeNoiseNature(analysis.nature);
    const archiveGate = zero && toValidate?.liveRouting && !supportThread && !policy.quotedTeamReply
      && (archiveByModel || analysis.nature !== "request") && archiveRequests.every(request => request.kind === "other") && analysis.routing;
    const archiveReason = toValidate?.deliveryReport ? "history_incomplete" : archiveRequests.length ? "other_rule_not_applicable" : "classification_incomplete";
    const archiveFacts = (senderContact: SavIntakeSenderContact, noise: boolean) => savIntakeSafeArchiveFacts({ plan: { decision: { requests: archiveRequests,
      disposition: { kind: "collect_context", reasons: [archiveReason] } }, senderContact }, message: { ...message, subject: toValidate?.sourceSubject }, routing: analysis.routing,
      deliveryReport: toValidate?.deliveryReport, ...(noise ? { noiseArchive: true, nature: analysis.nature } : {}) });
    if (archiveGate && (conversation.length === 1 || noiseArchive === "on" && noiseSeries)) {
      const facts = archiveFacts(await lookupSender(), noiseArchive === "on");
      if (facts && !savIntakeSafeArchiveRefusal({ model: analysis.routing ?? null, safeArchive: facts }) && (conversation.length === 1 || facts.modelNoise)) {
        if (archiveByModel && archiveRequests.length) { requests = archiveRequests; classification = "other"; }
        const plan = context(archiveReason);
        return { ...plan, progress: { kind: "processing", phase: "decision", view: null } };
      }
    }
    if (noiseArchive === "observe" && archiveGate && (conversation.length === 1 || noiseSeries)) {
      // Never a new CRM read: a first mail's sender was read just above; a series is judged on the model's noise only, where the sender does not count.
      const facts = archiveFacts(conversation.length === 1 ? await lookupSender() : senderContact ?? "unknown", true);
      if (facts && !savIntakeSafeArchiveRefusal({ model: analysis.routing ?? null, safeArchive: facts }) && (conversation.length === 1 || facts.modelNoise))
        console.info("sav_intake_noise_archive_observe", { messageId: message.id, wouldArchive: true, series: conversation.length !== 1, routingClass: analysis.routing?.class ?? null,
          nature: analysis.nature ?? null, modelNoise: Boolean(facts.modelNoise), sender: facts.sender, productMention: facts.productMention });
    }
    const checkAttachments = () => {
      if (message.attachmentInputs?.length) {
        const observations = analysis.attachmentObservations;
        if (!observations || observations.length !== message.attachmentInputs.length
          || new Set(observations.map(o => o.sourceId)).size !== observations.length
          || observations.some(o => !message.attachmentInputs!.some(i => i.sourceId === o.sourceId && i.fileHash === o.fileHash))) return false;
        const requirements = analysis.imageRequirements ?? [];
        const explicitDependency = /(?:voir|regardez|cf\.?|see)\s+(?:la\s+|les\s+|the\s+)?(?:capture|image|screenshot|pi[eè]ce)/iu.test(message.currentText);
        const accessory = (o: typeof observations[number]) => !explicitDependency && requirements.filter(r => r.sourceId === o.sourceId).length === 1
          && requirements.some(r => r.sourceId === o.sourceId && r.fileHash === o.fileHash && r.role === "accessory"
            && r.textQuote && savEvidenceContains(message.currentText, r.textQuote));
        if (observations.some(o => o.status !== "analyzed" && !accessory(o))) return false;
        for (const observation of observations) addEvidence(observation.sourceId, "current_attachment", message.id, observation);
      } else if (analysis.attachmentObservations?.length) return false;
      if (message.unreadAttachments?.length) {
        // Text analysable, files not read: the reader judges each file's role. The engine only checks
        // what it can verify: one requirement per file, role accessory, quote present in the current
        // text. A required/unknown file keeps the dossier for the team; the wording is not parsed here.
        const requirements = analysis.unreadAttachmentRequirements ?? [];
        const accessory = (u: { sourceId: string }) => requirements.filter(r => r.sourceId === u.sourceId).length === 1
          && requirements.some(r => r.sourceId === u.sourceId && r.role === "accessory" && r.textQuote && savEvidenceContains(message.currentText, r.textQuote));
        if (requirements.some(r => !message.unreadAttachments!.some(u => u.sourceId === r.sourceId))) return false;
        if (message.unreadAttachments.some(u => !accessory(u))) {
          // SAV-139 review 2: a delivery report's returned copy stops here; the safe-archive checks still need the sender's HubSpot answer.
          return "history_incomplete" as const;
        }
        for (const unread of message.unreadAttachments) addEvidence(unread.sourceId, "current_attachment", message.id, { ...unread, read: false });
      } else if (analysis.unreadAttachmentRequirements?.length) return false;
      return true;
    };
    const attachmentCheck = checkAttachments();
    // A routed mail is forwarded whole (its attachments included): an unread file does not make it support.
    if (attachmentCheck !== true && !routedByModel) {
      if (toValidate?.senderLookup && !requests.length && attachmentCheck === "history_incomplete") await lookupSender();
      if (!zero) return context(attachmentCheck || "classification_incomplete");
      qualifySupport("Pièce jointe non lue.");
    }
    // 30/11 (SAV_INTAKE_AUTO_REPLY_STRICT, zero only): an automatic reply (out-of-office, auto-acknowledgement) is not « Demande à qualifier ». Typed
    // fields only: the routing class with high confidence (`notification_auto`, or `acknowledgement` with a header/subject marker), no request of
    // another kind, a non-request nature, every attachment read and no written request marker. The mail ends as an acknowledgement without a ticket
    // (today's SAV-73 path); anything else keeps today's path.
    const routingClass = analysis.routing?.confidence === "high" ? analysis.routing.class : undefined;
    if (zero && toValidate?.autoReplyStrict && !continuation && !routedByModel && attachmentCheck === true && analysis.nature !== "request"
      && (routingClass === "notification_auto" || routingClass === "acknowledgement" && toValidate.autoReplyMarker === true)
      && requests.every(request => ["other", "unknown", "acknowledgement"].includes(request.kind)) && !savIntakeActiveRequestSignal(message.currentText)) {
      requests = requests.length ? requests.map(request => ({ ...request, kind: "acknowledgement" as const })) : [{ id: "auto-reply", kind: "acknowledgement" as const, evidenceIds: [current] }];
      classification = "acknowledgement";
      return acknowledgementOnly();
    }
    const simpleThanks = identifyAndRoute && !continuation && !routedByModel && attachmentCheck === true && analysis.nature !== "request"
      && (classification === "acknowledgement" || routingClass === "acknowledgement" && !requests.length);
    if (!requests.length && analysis.nature === "newsletter" && policy.qualifiedOther?.family === "authenticated_newsletter" && !policy.manualSupportOverride) classification = "other";
    else if (!routedByModel && (!requests.length || kinds.includes("unknown") || classification === "mixed")) {
      // SAV-139 (SAV_INTAKE_SUPPORT_DEFAULT): a real customer mail goes to the support path instead of « Quelle demande ? ».
      if (zero) qualifySupport("Demande à qualifier.");
      else if (classification === "mixed" || !await defaultToSupport()) {
        // SAV-139 (SAV_INTAKE_SAFE_ARCHIVE): the sender's HubSpot answer, for the routing's server checks of a mail without any request.
        if (toValidate?.senderLookup && !requests.length) await lookupSender();
        return context("classification_incomplete", "request_scope_uncertain");
      }
    }
    if (policy.manualSupportOverride && classification === "other") {
      // Recompute from the current message. An override is not a fabricated support request.
      return context("classification_incomplete");
    }
    // SAV-128 (Ugo 23/11): an acknowledgement goes into the ticket of its Gmail thread when the runtime gives that fact (never for a verified automatic
    // reply, handled above). No thread ticket: today's plan, its reason recorded. Otherwise the contact is identified exactly as for a support follow-up.
    if (zero && classification === "acknowledgement") qualifySupport("Remerciement à qualifier.");
    if (zero && !routedByModel && (classification === "commercial" || classification === "partnership" || classification === "investor")) {
      const routeClass = { commercial: "lead_commercial", partnership: "partenariat", investor: "investisseur" }[classification];
      if (supportThread || classification === "commercial" && policy.quotedTeamReply) qualifySupport("Demande commerciale dans un échange existant.");
      else if (!toValidate?.liveRouting || !analysis.routing || analysis.routing.class !== routeClass || analysis.routing.confidence === "low"
        || !policy.resources[classification]) qualifySupport("Orientation commerciale à qualifier.");
    }
    if (zero && classification === "other") qualifySupport("Demande à qualifier.");
    const ackFact = classification === "acknowledgement" ? policy.acknowledgementTicket : undefined;
    const threadCommercial = Boolean(alwaysLink && threadTicketId && classification === "commercial");
    if (ackFact && !(ackFact.ticketId && /^\d{1,30}$/.test(ackFact.ticketId))) return acknowledgementOnly("no_thread_ticket");
    if (ackFact) acknowledgementTicketId = ackFact.ticketId;
    if (!acknowledgementTicketId && !threadCommercial && ["other", "acknowledgement", "partnership", "commercial", "investor"].includes(classification)) {
      const outside = classification as "other" | "acknowledgement" | "partnership" | "commercial" | "investor";
      let ruleId: string | undefined;
      if (outside === "other") {
        // SAV-90: a real request is never Other, whatever rule matched. A reply in a support thread (an earlier
        // mail of the mailbox in the stored thread, or a quote header naming the mailbox) or a mail the reader
        // itself calls a request goes to the team's classification choice. Nothing is forced to support;
        // a person who already chose the classification is not asked again.
        const supportThreadReply = policy.quotedMailboxReply === true
          || conversation.some(row => row.direction === "outbound" && row.id !== message.id);
        if (!input.humanResolution?.classification && (analysis.nature === "request" || supportThreadReply)) {
          classification = "unknown"; requests = requests.map(r => ({ ...r, kind: "unknown" as const }));
          return context("classification_incomplete", "request_scope_uncertain");
        }
        // Accepted semantic classification is not authority to hide a mail.
        // SAV-90: an unavailable catalogue (absent, invalid or expired) is a
        // non-blocking classification choice for the team, never a blocking
        // marker. Without any runtime status the technical wait is unchanged.
        if (!policy.qualifiedOther) {
          if (policy.otherRuleStatus === "not_applicable" || policy.otherRuleStatus === "catalogue_unavailable") {
            if (toValidate?.senderLookup) await lookupSender();
            return context("other_rule_not_applicable", "request_scope_uncertain");
          }
          if (policy.otherRuleStatus === "evidence_unavailable") return context("other_evidence_unavailable");
          return context("private_resource_unavailable");
        }
        const resource = savIntakePrivateResourceSchema.parse(policy.qualifiedOther.resource);
        ruleId = addEvidence("classification-rule", policy.qualifiedOther.evidenceSource, resource.resourceId, resource);
      }
      // Orientation (17/11): the nature of a request (a price, an option, an API) is not the relationship. A
      // « commercial » request that answers the support mailbox (stored outbound mail or quote header) or a
      // colleague of the team (quote header of the team domain) continues an existing exchange: it is never
      // handed off automatically as a new lead and goes to the team's classification choice, its requests
      // kept. Nothing is forced to support; a person who already chose the classification is not asked again.
      // Partnership and investor, and a commercial mail outside any such thread (a prospect), are unchanged.
      if (outside === "commercial" && !input.humanResolution?.classification && (policy.quotedMailboxReply === true || policy.quotedTeamReply === true
        || conversation.some(row => row.direction === "outbound" && row.id !== message.id))) {
        classification = "unknown"; requests = requests.map(r => ({ ...r, kind: "unknown" as const }));
        return context("classification_incomplete", "request_scope_uncertain");
      }
      const resource = outside === "other" || outside === "acknowledgement" ? undefined : policy.resources[outside];
      if (!["other", "acknowledgement"].includes(outside) && !resource) return context("private_resource_unavailable");
      if (resource) savIntakePrivateResourceSchema.parse(resource);
      const ids = ruleId ? [current, ruleId] : [current];
      const action = outside === "partnership" ? "supervised_partnership" : outside === "commercial" ? "supervised_commercial" : outside === "investor" ? "supervised_investor" : "none";
      const progress: SavIntakeProgress = outside === "other" ? { kind: "qualified_other", classification: "other", classificationRule: policy.qualifiedOther!.resource, evidenceIds: ids, view: "other" }
        : outside === "acknowledgement" ? { kind: "processing", phase: "decision", view: null }
        : { kind: "supervised_action", messageId: message.id, classification: outside, action: action as "supervised_partnership" | "supervised_commercial" | "supervised_investor", approval: "human_confirmation_required", evidenceIds: ids, view: "to_validate" };
      return finalize({ kind: "no_ticket", ...(!requests.length && outside === "other" ? {qualifiedInformation: "authenticated_newsletter" as const} : {}), reason: outside === "other" ? "qualified_other" : outside === "acknowledgement" ? "acknowledgement_only" : "outside_support", nextAction: action, learning: "excluded", evidenceIds: ids }, progress, resource);
    }
    let addressOrigin: "sender" | "customer_declared_registration" | "forwarded_original" = "sender";
    let address = normalizeEmail(message.fromEmail);
    const identityEvidenceIds = [current];
    // SAV-235 (`SAV_INTAKE_INTERNAL_FORWARD_ORIGIN=on`): a team member relayed a customer's mail. The contact is the one customer the quote headers
    // name, never the colleague; any doubt is a ticket without contact for the team, never an identification email. A person's choice, an
    // identification continuation, an acknowledgement for its thread's ticket and a commercial request in its thread keep main's path.
    const relayed = !input.humanResolution && !continuation && !acknowledgementTicketId && !threadCommercial ? policy.forwardedOrigin : undefined;
    if (relayed && relayed.state !== "single") return senderTicket(`Mail relayé par ${normalizeEmail(relayed.relayedBy)} (équipe) : ${FORWARD_DOUBT[relayed.state]} ; fiche du client à rattacher.`);
    if (relayed?.state === "single") {
      forwardedOrigin = { address: normalizeEmail(relayed.address), relayedBy: normalizeEmail(message.fromEmail) };
      address = forwardedOrigin.address; addressOrigin = "forwarded_original";
      identityEvidenceIds.push(addEvidence("forwarded-origin", "forwarded_header", message.id, forwardedOrigin));
      triageNote.push(`Mail relayé par ${forwardedOrigin.relayedBy} (équipe) ; ticket rattaché au client cité dans le transfert.`);
    }
    // SAV-46 R7: a current message that admits two distinct accounts is a conflict, whatever the
    // reader declared (one of them, an earlier declaration, or none): no lookup, no sender fallback.
    // 30/11: an identification continuation reads the address the customer declared (as without zero), never the sender's again.
    const senderOnly = !(identifyAndRoute && continuation) && Boolean(zero || alwaysLink && !input.humanResolution);
    /** Identification path with SAV_INTAKE_IDENTIFY_AND_ROUTE: a refusal keeps zero's sender ticket instead of « À valider ». */
    const identityRefusal = (reason: ContextReason) => identifyAndRoute ? senderTicket("Identification automatique impossible ; adresse de l’expéditeur à vérifier.") : context(reason);
    const accountConflict = savIntakeAccountConflict(message.currentText, { continuation: Boolean(continuation) });
    if (accountConflict && !senderOnly) return identityRefusal("contact_lookup_incomplete");
    if (accountConflict && zero) triageNote.push("Plusieurs comptes déclarés ; vérification sur l’adresse d’expédition.");
    if (!senderOnly && !forwardedOrigin && analysis.registration) {
      const declaration = analysis.registration;
      const source = declaration.sourceMessageId === message.id ? message : conversation.find(m => m.id === declaration.sourceMessageId);
      if (!source || source.direction !== "inbound" || !source.contentComplete || normalizeEmail(source.fromEmail) !== address
        || !source.currentText.includes(declaration.quote) || !declaration.quote.toLowerCase().includes(declaration.address.toLowerCase())) return identityRefusal("contact_lookup_incomplete");
      // SAV-46 R1: a quoted, written address is located, not proven to be the customer's own account.
      if (!savIntakeDeclaredAccount(source.currentText, declaration.address, { continuation: Boolean(continuation) && source.id === message.id })) return identityRefusal("contact_lookup_incomplete");
      address = normalizeEmail(declaration.address); addressOrigin = "customer_declared_registration";
      if (source.id !== message.id) identityEvidenceIds.push(addEvidence("registration-declaration", "customer_history", source.id, source, input.conversation.observedAt));
    }
    const lookup = await bounded(signal => adapters.findContactsByEmail(address, signal), "contact_lookup_failed");
    if (lookup.status === "failed") return zero && toValidate?.crmRetriesExhausted && intakeCrmTransientFailure(lookup.failureCode)
      ? senderTicket("Recherche HubSpot indisponible après trois échecs.")
      : definitiveCrmFailure(lookup.failureCode) ? senderTicket(savIntakeCrmUnreadableNote(lookup.failureCode)) : context("contact_lookup_failed");
    let contacts = complete(lookup, z.array(intakeContactSchema).max(limits.contacts), "contact_lookup_incomplete", true);
    // An email search can return a different primary email. Require the full alias list.
    if (senderOnly || forwardedOrigin) contacts = contacts.filter(c => c.emails.some(e => normalizeEmail(e) === address));
    else if (contacts.some(c => !c.emails.some(e => normalizeEmail(e) === address))) return context("contact_lookup_incomplete");
    const distinctContacts = new Map<string, IntakeContact>();
    for (const c of contacts) {
      const normalized = { ...c, emails: unique(c.emails.map(normalizeEmail)).sort() };
      if (distinctContacts.has(c.id) && canonical(distinctContacts.get(c.id)) !== canonical(normalized)) return context("contact_lookup_incomplete");
      distinctContacts.set(c.id, normalized);
    }
    contacts = [...distinctContacts.values()].sort((a, b) => a.id.localeCompare(b.id));
    identityEvidenceIds.push(addEvidence("email-lookup", "crm_contact", `lookup-${sha(address)}`,
      { address, status: lookup.status, contacts, reconstructedAsOf: lookup.reconstructedAsOf }, lookup.observedAt));
    const expectedHumanCandidates = input.humanResolution?.equivalentContactIds;
    if (expectedHumanCandidates?.some(id => !contacts.some(contact => contact.id === id))) return context("contact_ambiguous");
    if (!contacts.length) {
      if (identifyAndRoute && !parsedAnalysis?.success) {
        classification = "unknown";
        requests = [];
        return context("classification_incomplete");
      }
      // Outside routing classes stay with the team if the mail was not forwarded or archived, regardless of confidence.
      const proposedClass = analysis.routing?.class;
      const outsideRouting = proposedClass !== undefined
        && (SAV_INTAKE_ROUTING_RECIPIENTS[proposedClass] !== undefined || SAV_INTAKE_ROUTING_ARCHIVED.includes(proposedClass));
      // 05/12 (Astra r2): a request the model typed commercial, investor or partnership never gets the identification email either,
      // even when its routing class stayed undecided: the team routes it (Sacha / Nathan).
      const outsideRequest = analysis.requests.some(request => ["commercial", "investor", "partnership"].includes(request.kind));
      // SAV-235 (Ugo 15/12): a relayed customer without contact is treated as if they had written: the same approved identification email as an
      // unknown sender (no special opening) goes to THEM (the address the quote headers prove, never the colleague). Sensitive, outside, a no-reply
      // address or a repeat: the team, as a ticket without contact, nothing sent; a thank-you: acknowledgement only.
      if (forwardedOrigin) {
        const team = () => senderTicket("Aucune fiche HubSpot avec l’adresse exacte du client cité.");
        if (zero && !identifyAndRoute || classification === "finance" || classification === "cancellation" || outsideRouting || outsideRequest
          || requests.some(request => request.kind === "finance" || request.kind === "cancellation")) return team();
        if (simpleThanks) {
          classification = "acknowledgement";
          requests = analysis.requests.length ? requests.filter(request => request.kind === "acknowledgement")
            : [{ id: "acknowledgement", kind: "acknowledgement", evidenceIds: [current] }];
          return acknowledgementOnly();
        }
        const forwardedResource = policy.resources.identification;
        if (!forwardedResource || savIntakeNoReplyAddress(address)
          || input.previousIdentification?.messageId === message.id && normalizeEmail(input.previousIdentification.address) === address) return team();
        savIntakePrivateResourceSchema.parse(forwardedResource);
        if (zero) {
          requests = requests.map(request => request.kind === "unknown" ? { ...request, kind: "support" as const } : request);
          qualifySupport("Identification du client relayé nécessaire.", 16);
        }
        if (classification !== "support") return team();
        return finalize({ kind: "request_identification", lookup: "complete_without_contact", reason: "forwarded_customer_contact_absent",
          identificationAttemptId: input.identificationAttemptId, declaredAddressEvidenceIds: [],
          template: { ...forwardedResource, variant: "initial_registration_request", language: "fr", additionalFooter: false },
          permissionRequired: "send_identity_template", learning: "not_started", evidenceIds: identityEvidenceIds }, { kind: "processing", phase: "dispatch", view: null });
      }
      if (zero && (!identifyAndRoute || classification === "finance" || classification === "cancellation" || outsideRouting || outsideRequest))
        return senderTicket("Aucun contact HubSpot avec l’adresse exacte de l’expéditeur.");
      if (threadCommercial) return context("contact_lookup_incomplete", "request_scope_uncertain");
      // SAV-128: never an identification email in answer to a thank-you (the thread's ticket was identified before).
      if (acknowledgementTicketId) return acknowledgementOnly("contact_not_found");
      if (input.previousIdentification?.messageId === message.id && normalizeEmail(input.previousIdentification.address) === address) return identityRefusal("history_incomplete");
      // Night V1 (D): never an automatic identification email to an address that declares it cannot receive replies
      // (RFC 3834 spirit). Nothing is discarded: a person qualifies the message (notification or real request).
      if (addressOrigin === "sender" && savIntakeNoReplyAddress(address)) return identityRefusal("classification_incomplete");
      // 30/11 (flag on): a reply to the identification email that declares no address is never answered with the same email again.
      if (identifyAndRoute && continuation && addressOrigin === "sender") return identityRefusal("contact_lookup_incomplete");
      if (simpleThanks) {
        classification = "acknowledgement";
        requests = analysis.requests.length ? requests.filter(request => request.kind === "acknowledgement")
          : [{ id: "acknowledgement", kind: "acknowledgement", evidenceIds: [current] }];
        return acknowledgementOnly();
      }
      const resource = addressOrigin === "sender" ? policy.resources.identification : policy.resources.registrationNotFound;
      if (!resource) return identityRefusal("private_resource_unavailable");
      savIntakePrivateResourceSchema.parse(resource);
      // Zero's default support: an undetermined request is the support request the identification email is for (as SAV-139's support default).
      if (zero) {
        requests = requests.map(request => request.kind === "unknown" ? { ...request, kind: "support" as const } : request);
        // The decision contract reserves a 16th slot for a triage request.
        qualifySupport("Identification de l’expéditeur nécessaire.", 16);
      }
      return finalize({ kind: "request_identification", lookup: "complete_without_contact", reason: addressOrigin === "sender" ? "sender_contact_absent" : "declared_registration_address_absent",
        identificationAttemptId: input.identificationAttemptId, declaredAddressEvidenceIds: addressOrigin === "sender" ? [] : identityEvidenceIds.filter(id => evidence.some(e => e.id === id && ["current_message", "customer_history"].includes(e.source))),
        template: { ...resource, variant: addressOrigin === "sender" ? "initial_registration_request" : "registration_address_not_found", language: "fr", additionalFooter: false },
        permissionRequired: "send_identity_template", learning: "not_started", evidenceIds: identityEvidenceIds }, { kind: "processing", phase: "dispatch", view: null });
    }
    function contactEvidence(c: IntakeContact, observedAt: string) { return addEvidence(`contact-${c.id}`, "crm_contact", c.id, { ...c, emails: unique(c.emails.map(normalizeEmail)).sort() }, observedAt); }
    // SAV-128: no identity model call nor operator choice for a thank-you.
    if (senderOnly && contacts.length > 1 && (zero || threadTicketId)) {
      const matching = await Promise.all(contacts.map(async contact => ({ contact, ...await collectTickets(contact.id, "identity") })));
      const onThread = matching.filter(match => match.tickets.some(ticket => ticket.id === threadTicketId));
      const choices = onThread.length === 1 ? onThread : zero ? matching : [];
      choices.sort((a, b) =>
        Number(b.tickets.some(ticket => ticket.stage === "open" || ticket.stage === "new")) - Number(a.tickets.some(ticket => ticket.stage === "open" || ticket.stage === "new"))
        || (b.contact.createdAt ?? "").localeCompare(a.contact.createdAt ?? "") || a.contact.id.localeCompare(b.contact.id));
      const [chosen] = choices;
      if (chosen) {
        contacts = [chosen.contact];
        if (zero) triageNote.push(`Autres contacts avec la même adresse : ${matching.filter(other => other !== chosen).map(other => "#" + other.contact.id).join(", ")}.`);
      }
    }
    if (contacts.length > 1 && acknowledgementTicketId) return acknowledgementOnly("contact_ambiguous");
    if (contacts.length > 1) {
      candidateContactIds = contacts.map(c => c.id);
      for (const c of contacts) contactEvidence(c, lookup.observedAt);
      if (!adapters.assessIdentity) return context("contact_ambiguous");
      const candidateContexts: Parameters<NonNullable<IntakeAdapters["assessIdentity"]>>[0]["candidates"][number][] = [];
      const seenTickets = new Map<string, IntakeTicket>();
      const histories = new Map<string, Awaited<ReturnType<typeof collectHistory>>>();
      for (const c of contacts) {
        const result = await collectTickets(c.id, "identity");
        const rows: typeof candidateContexts[number]["tickets"] = [];
        for (const t of result.tickets) {
          if (seenTickets.has(t.id) && canonical(seenTickets.get(t.id)) !== canonical(t)) return context("ticket_search_incomplete");
          if (!seenTickets.has(t.id)) {
            if (seenTickets.size >= limits.tickets) return context("ticket_search_incomplete");
            seenTickets.set(t.id, t); addEvidence(`identity-ticket-${t.id}`, "crm_ticket", t.id, t, result.observedAt);
            histories.set(t.id, await collectHistory(t.id, "identity-"));
          }
          rows.push({ ticket: t, history: histories.get(t.id)! });
        }
        candidateContexts.push({ contact: c, tickets: rows });
      }
      const parsed = identityAssessmentSchema.safeParse(await bounded(signal => adapters.assessIdentity!({ message, address, candidates: candidateContexts, evidence: [...evidence], ...(initialProof ? { requestContext: initial } : {}) }, signal), "contact_ambiguous", modelTimeoutMs));
      if (!parsed.success) return context("contact_ambiguous");
      const resolution = parsed.data;
      const required = [current, ...contacts.flatMap(c => [`contact-${c.id}`, `identity-search-${c.id}`]), ...[...seenTickets.keys()].flatMap(id => [`identity-ticket-${id}`, `identity-history-${id}`])];
      if (!resolution.investigationComplete || resolution.kind === "unknown" || required.some(id => !resolution.evidenceIds.includes(id))
        || resolution.evidenceIds.some(id => !evidence.some(e => e.id === id)) || unique(resolution.contactIds).length !== resolution.contactIds.length
        || resolution.contactIds.some(id => !contacts.some(c => c.id === id))) return context("contact_ambiguous");
      if (resolution.kind === "equivalent") {
        if (resolution.contactIds.length < 2) return context("contact_ambiguous");
        candidateContactIds = [...resolution.contactIds].sort();
        const choice = input.humanResolution;
        if (!choice?.contactId || !humanProof || !choice.equivalentContactIds
          || canonical([...choice.equivalentContactIds].sort()) !== canonical(candidateContactIds)
          || !candidateContactIds.includes(choice.contactId)) return context("contact_ambiguous", "equivalent_contact_choice");
        selectedEquivalent = [...candidateContactIds];
        contacts = contacts.filter(c => c.id === choice.contactId);
      } else {
        if (resolution.contactIds.length !== 1) return context("contact_ambiguous");
        contacts = contacts.filter(c => c.id === resolution.contactIds[0]);
      }
      candidateContactIds = undefined;
    }
    const primary = contacts[0];
    const scopeContacts: Extract<SavIntakeDecision["disposition"], { kind: "ticket" }>["contactScope"]["contacts"] = [];
    const primaryProof = contactEvidence(primary, lookup.observedAt); identityEvidenceIds.push(primaryProof);
    if (humanProof) identityEvidenceIds.push(humanProof);
    scopeContacts.push({ origin: "email_lookup", addressOrigin, contactId: primary.id, evidenceIds: [primaryProof] });
    const edgeResult = senderOnly ? undefined : await bounded(signal => adapters.directAssociations(primary.id, signal), "association_incomplete");
    const edges = edgeResult ? complete(edgeResult, z.array(intakeAssociationSchema).max(100), "association_incomplete", true) : [];
    if (edgeResult) addEvidence("association-search", "contact_association", `relations-${primary.id}`, [...edges].sort((a, b) => canonical(a).localeCompare(canonical(b))), edgeResult.observedAt);
    const admitted = edges.filter(edge => edge.fromContactId === primary.id && edge.toContactId !== primary.id
      && policy.admittedRelations.some(p => p.typeId === edge.typeId && p.category === edge.category));
    const direct = !edgeResult ? [] : [...new Map(admitted.sort((a, b) => canonical(a).localeCompare(canonical(b))).map(e => [e.toContactId, e])).values()].sort((a, b) => a.toContactId.localeCompare(b.toContactId));
    if (direct.length + 1 > limits.contacts) return context("association_incomplete");
    if (edgeResult) for (const edge of direct) {
      const contactResult = await bounded(signal => adapters.getContact(edge.toContactId, signal), "association_incomplete");
      const c = complete(contactResult, intakeContactSchema, "association_incomplete", true);
      if (c.id !== edge.toContactId) return context("association_incomplete");
      const contactProof = contactEvidence(c, contactResult.observedAt);
      const edgeProof = addEvidence(`association-${c.id}`, "contact_association", `${primary.id}:${c.id}:${edge.typeId}`, edge, edgeResult.observedAt);
      scopeContacts.push({ origin: "direct_association", contactId: c.id, fromContactId: primary.id, associationTypeId: edge.typeId,
        associationCategory: edge.category, direction: "primary_to_contact", relationPolicyRevisionId: policy.relationRevision, evidenceIds: [contactProof, edgeProof] });
    }
    const tickets = new Map<string, IntakeTicket>();
    const ticketObservedAt = new Map<string, string>();
    for (const c of scopeContacts) {
      const result = await collectTickets(c.contactId, "ticket");
      for (const t of result.tickets) {
        if (tickets.has(t.id) && canonical(tickets.get(t.id)) !== canonical(t)) return context("ticket_search_incomplete");
        tickets.set(t.id, t);
        if (!ticketObservedAt.has(t.id) || Date.parse(result.observedAt) < Date.parse(ticketObservedAt.get(t.id)!)) ticketObservedAt.set(t.id, result.observedAt);
      }
      if (tickets.size > limits.tickets) return context("ticket_search_incomplete");
    }
    const candidateTickets = [...tickets.values()].sort((a, b) => a.id.localeCompare(b.id));
    const collected: { ticket: IntakeTicket; history: z.infer<typeof intakeHistorySchema> }[] = [];
    /** SAV-242: tickets whose history HubSpot cannot give (definitive reader code): the mail is attached without comparison. */
    const unreadableHistory: string[] = [];
    for (const ticket of candidateTickets) {
      addEvidence(`ticket-${ticket.id}`, "crm_ticket", ticket.id, ticket, ticketObservedAt.get(ticket.id)!);
      // SAV-128: an acknowledgement compares nothing: only its thread's ticket history is read.
      if (acknowledgementTicketId && ticket.id !== acknowledgementTicketId) continue;
      const relevantHistory = await collectHistory(ticket.id).catch((error: unknown) => {
        if (acknowledgementTicketId || !(error instanceof ContextFault) || !definitiveCrmFailure(error.failureCode)) throw error;
        unreadableHistory.push(ticket.id);
        triageNote.push(`Historique HubSpot du ticket #${ticket.id} illisible (${error.failureCode}) : rattachement sans comparaison, à vérifier.`);
        return null;
      });
      if (relevantHistory) collected.push({ ticket, history: relevantHistory });
      for (const contactId of ticket.contactIds.filter(id => scopeContacts.some(c => c.contactId === id))) {
        const eid = `membership-${ticket.id}-${contactId}`;
        const hash = sha(canonical({ ticketId: ticket.id, contactId }));
        registerEvidence({ id: eid, source: "ticket_contact_association", sourceId: eid, observedAt: ticketObservedAt.get(ticket.id)!, contentHash: hash, ticketId: ticket.id, contactId, direction: "ticket_to_contact" });
      }
    }
    if (evidence.length > 95) return context("history_incomplete");
    if (acknowledgementTicketId) {
      // SAV-128: the thread's ticket, nothing else: it must be on the identified contact (or a directly associated one). Open: back to « Nouveau ».
      // Closed (Ugo 23/11, most thanks come after the team closed it): reopened in « Nouveau », owner kept, whatever its closing date (a thank-you never
      // creates a new ticket). Any doubt keeps today's plan.
      const ticketId: string = acknowledgementTicketId;
      const threadTicket = tickets.get(ticketId);
      if (!threadTicket) return acknowledgementOnly("thread_ticket_not_on_contact");
      if (threadTicket.stage === "unknown") return acknowledgementOnly("thread_ticket_stage_unknown");
      // The reopen keeps the owner the ticket has: an unreadable owner is no reopen (same rule as a support follow-up).
      if (threadTicket.stage === "closed" && threadTicket.ownerId === undefined) return acknowledgementOnly("thread_ticket_owner_unknown");
      // Closed AFTER this mail (or at an unknown date): the team already saw the thank-you and closed; a re-analysis never reopens it.
      if (threadTicket.stage === "closed" && !(threadTicket.closedAt && Date.parse(threadTicket.closedAt) <= Date.parse(message.receivedAt)))
        return acknowledgementOnly("thread_ticket_closed_after_mail");
      const contactId = threadTicket.contactIds.includes(primary.id) ? primary.id : threadTicket.contactIds.filter(id => scopeContacts.some(c => c.contactId === id)).sort()[0];
      if (!contactId) return acknowledgementOnly("thread_ticket_not_on_contact");
      const openIds = candidateTickets.filter(t => t.stage !== "closed" && t.contactIds.includes(contactId)).map(t => t.id).sort();
      const multiple = openIds.length + (threadTicket.stage === "closed" ? 1 : 0) > 1;
      const warning = multiple ? policy.resources.multiTicketWarning : undefined;
      if (multiple && (!warning || createHash("sha256").update(warning.text).digest("hex") !== warning.sha256)) return acknowledgementOnly("multi_ticket_warning_unavailable");
      const warningResource = warning ? savIntakePrivateResourceSchema.parse({ resourceId: warning.resourceId, revisionId: warning.revisionId, sha256: warning.sha256 }) : null;
      const previousStage = threadTicket.stage === "new" ? "new" as const : threadTicket.stage === "closed" ? "closed" as const : "open" as const;
      noteText = [warning?.text, savAckTicketNote(message.currentText, previousStage)].filter(Boolean).join("\n\n");
      const binding = { ticketId, contactId, ticketEvidenceId: `ticket-${ticketId}`, contactAssociationEvidenceId: `membership-${ticketId}-${contactId}` };
      const permissions: Extract<SavIntakeDecision["disposition"], { kind: "ticket" }>["requiredPermissions"] = ["link_ticket", "associate_email", "append_ticket_note"];
      if (previousStage !== "new") permissions.push("set_ticket_new");
      acknowledgementOutcome = { outcome: "attached", ticketId };
      return finalize({ kind: "ticket", target: previousStage === "closed" ? { operation: "reopen", ...binding, preserveOwnerId: threadTicket.ownerId ?? null }
        : { operation: "link", ...binding, alreadyNew: previousStage === "new" }, requestIds: requests.map(r => r.id),
        contactScope: { primaryContactId: primary.id, contacts: scopeContacts, complete: true }, search: "complete", history: "complete",
        identity: { kind: "unique_crm_match_for_intake", addressOrigin, scope: "intake_only", evidenceIds: identityEvidenceIds },
        sameIssueEvidenceIds: unique([current, `ticket-${ticketId}`, `history-${ticketId}`]).sort(), requiredPermissions: permissions,
        multiTicketNote: { openTicketIdsOnTargetContact: openIds },
        note: { kind: "acknowledgement_summary", version: SAV_ACK_TICKET_NOTE_VERSION, previousStage, warningPrefix: warningResource ? { placement: "before_summary", resource: warningResource } : null,
          sourceMessageId: message.id, sourceEvidenceIds: [current], renderedContentHash: sha(noteText), deduplication: "source_message_and_final_ticket" },
        learning: "excluded", evidenceIds: [current, primaryProof] }, { kind: "processing", phase: "dispatch", view: null });
    }
    function buildTicket(selected: IntakeTicket | undefined, oldPredecessor: IntakeTicket | undefined, matchEvidence: string[]) {
      const targetContactId = selected ? selected.contactIds.includes(primary.id) ? primary.id : selected.contactIds.filter(id => scopeContacts.some(c => c.contactId === id)).sort()[0] : primary.id;
      const binding = (ticket: IntakeTicket, contactId: string) => ({ ticketId: ticket.id, contactId, ticketEvidenceId: `ticket-${ticket.id}`, contactAssociationEvidenceId: `membership-${ticket.id}-${contactId}` });
      const predecessor = !selected && oldPredecessor
        ? binding(oldPredecessor, oldPredecessor.contactIds.includes(primary.id) ? primary.id : oldPredecessor.contactIds.filter(id => scopeContacts.some(c => c.contactId === id)).sort()[0])
        : null;
      const target: Extract<SavIntakeDecision["disposition"], { kind: "ticket" }>["target"] = selected
        ? selected.stage === "closed" ? { operation: "reopen", ...binding(selected, targetContactId), preserveOwnerId: selected.ownerId! }
          : { operation: "link", ...binding(selected, targetContactId), alreadyNew: selected.stage === "new" }
        : { operation: "create", contactId: primary.id, predecessor, selection: selectedEquivalent && humanProof ? { kind: "human_equivalent_contacts", equivalentContactIds: selectedEquivalent, choiceEvidenceId: humanProof } : { kind: "retained_email_match" } };
      if (target.operation === "create") {
        if (!analysis.ticketSummary && zero && !triageNote.length) triageNote.push("Demande à qualifier.");
        // Unread files ride with the associated email; the team is told they were not read.
        // SAV-43: a sent file the reader found unreadable (accessory) was not read either.
        const unread = (message.unreadAttachments?.length ?? 0) + (message.attachmentInputs?.length ? analysis.attachmentObservations?.filter(o => o.status === "unreadable").length ?? 0 : 0);
        const summaryDescription = triageNote.length ? originalDescription() : analysis.ticketSummary?.description ?? originalDescription();
        const description = unread ? `${summaryDescription}\n\n${savIntakeUnreadAttachmentNotice(unread)}` : summaryDescription;
        newTicket = { title: ticketTitle(), description, requestIds: requests.map(r => r.id).sort(), contactId: primary.id, pipeline: "support", stage: "new", source: "email", owner: "leave_unassigned" };
      }
      const openIds = candidateTickets.filter(t => t.stage !== "closed" && t.contactIds.includes(targetContactId)).map(t => t.id).sort();
      const multiple = openIds.length + (target.operation === "link" ? 0 : 1) > 1;
      const returns = target.operation === "reopen" || target.operation === "link" && !target.alreadyNew;
      const warning = multiple ? policy.resources.multiTicketWarning : undefined;
      if (multiple && !warning && (zero || alwaysLink)) { if (!multiOpenNoted) triageNote.push(`Autres tickets ouverts : ${openIds.filter(id => id !== selected?.id).map(id => "#" + id).join(", ")}.`); }
      else if (multiple && (!warning || createHash("sha256").update(warning.text).digest("hex") !== warning.sha256)) return context("private_resource_unavailable");
      const resource = warning ? savIntakePrivateResourceSchema.parse({ resourceId: warning.resourceId, revisionId: warning.revisionId, sha256: warning.sha256 }) : null;
      noteText = returns ? [warning?.text, savTicketReturnNote(target.operation === "reopen" ? "closed" : "open")].filter(Boolean).join("\n\n") : warning?.text ?? null;
      if (triageNote.length) noteText = [noteText, ...unique(triageNote)].filter(Boolean).join("\n\n");
      const noteOrigin = { sourceMessageId: message.id, sourceEvidenceIds: [current], renderedContentHash: sha(noteText ?? ""), deduplication: "source_message_and_final_ticket" as const };
      const note: Extract<SavIntakeDecision["disposition"], { kind: "ticket" }>["note"] = returns ? { kind: "existing_return_summary" as const, version: SAV_TICKET_RETURN_NOTE_VERSION, previousState: target.operation === "reopen" ? "closed" as const : "open" as const, warningPrefix: resource ? { placement: "before_summary" as const, resource } : null, ...noteOrigin }
        : resource ? { kind: "multi_ticket_warning_only" as const, warningResource: resource, ...noteOrigin } : null;
      const permissions: Extract<SavIntakeDecision["disposition"], { kind: "ticket" }>["requiredPermissions"] = [target.operation === "create" ? "create_ticket" : "link_ticket", "associate_email"];
      if (note || triageNote.length) permissions.push("append_ticket_note");
      if (returns) permissions.push("set_ticket_new");
      return finalize({ kind: "ticket", target, requestIds: requests.map(r => r.id), contactScope: { primaryContactId: primary.id, contacts: scopeContacts, complete: true },
        search: "complete", history: "complete", identity: { kind: selectedEquivalent ? "human_equivalent_contacts" : "unique_crm_match_for_intake", ...(selectedEquivalent ? { choiceEvidenceId: humanProof } : {}), addressOrigin, scope: "intake_only", evidenceIds: identityEvidenceIds },
        sameIssueEvidenceIds: unique([current, ...matchEvidence]).sort(), requiredPermissions: permissions,
        multiTicketNote: { openTicketIdsOnTargetContact: openIds }, note,
        ...(triageNote.length ? { triageNoteHash: sha(noteText!) } : {}), learning: classification === "support" && !triageNote.length ? "eligible_after_confirmed_effect" : "excluded", evidenceIds: [current, primaryProof] },
      { kind: "processing", phase: "dispatch", view: null });
    }
    const threadTicket = threadTicketId ? tickets.get(threadTicketId) : undefined;
    const studioThread = threadTicket?.contactIds.includes(primary.id) && addressOrigin === "sender" ? threadTicket : undefined;
    const newestFirst = (a: IntakeTicket, b: IntakeTicket) => Date.parse(b.createdAt!) - Date.parse(a.createdAt!) || a.id.localeCompare(b.id);
    // SAV-239: a thread whose ticket the Studio never stored (created by the team in HubSpot): the ticket whose already-read history holds a message
    // of this Gmail thread, on the sender's contact. Several: the newest, the others named.
    const historyThreads = oneOpen && !studioThread && addressOrigin === "sender"
      ? savIntakeThreadTicketsFromHistory(message.fromEmail, conversation, collected.map(({ ticket, history }) => ({ ticketId: ticket.id, history })))
        .flatMap(id => { const ticket = tickets.get(id); return ticket?.contactIds.includes(primary.id) ? [ticket] : []; }).sort(newestFirst) : [];
    if (historyThreads.length) {
      addEvidence("history-thread-ticket", "crm_ticket", historyThreads[0].id, { threadId: message.threadId, ticketIds: historyThreads.map(t => t.id) }, ticketObservedAt.get(historyThreads[0].id)!);
      // Astra r1: only the customer's address and the time match (no message identifier in the history read): the note says « probablement ».
      triageNote.push(`Ticket du fil probablement retrouvé dans HubSpot (même adresse, à 10 minutes près) : #${historyThreads[0].id}.`);
      if (historyThreads.length > 1) triageNote.push(`Autres tickets probablement du même fil : ${historyThreads.slice(1).map(t => "#" + t.id).join(", ")}.`);
    }
    const provenThread = studioThread ?? historyThreads[0];
    // SAV-242: an unreadable history has no evidence to cite (main: every candidate's history was read, so this is main's list).
    const ticketProofs = (ticket: IntakeTicket) => [`ticket-${ticket.id}`, ...(unreadableHistory.includes(ticket.id) ? [] : [`history-${ticket.id}`])];
    function resolveTicket(ticket: IntakeTicket): IntakePlan {
      if ((ticket.id === provenThread?.id || oneOpen) && requests.some(r => r.kind === "finance" || r.kind === "cancellation")) triageNote.push("Nouveau message sensible (facturation/résiliation) dans ce fil");
      const closedAt = ticket.closedAt ? Date.parse(ticket.closedAt) : NaN;
      const closedBeforeMail = closedAt >= Date.parse(ticket.createdAt!) && closedAt <= Date.parse(message.receivedAt);
      // SAV-239: a link writes no owner, so an unreadable owner on an open ticket no longer makes a second ticket.
      const linkable = ticket.id === provenThread?.id || oneOpen && (ticket.stage === "open" || ticket.stage === "new");
      if (zero && ticket.ownerId === undefined && (!linkable || ticket.stage === "closed")) {
        triageNote.push(`Propriétaire inconnu sur le ticket précédent #${ticket.id}.`);
        return buildTicket(undefined, ticket, ticketProofs(ticket));
      }
      if (ticket.stage === "open" || ticket.stage === "new" || zero && ticket.stage === "unknown") {
        if (ticket.stage === "unknown") triageNote.push("Étape HubSpot inconnue ; ticket traité comme ouvert.");
        return buildTicket(ticket, undefined, ticketProofs(ticket));
      }
      if (ticket.stage === "closed" && closedBeforeMail && Date.parse(message.receivedAt) - closedAt <= 15 * DAY && ticket.ownerId !== undefined)
        return buildTicket(ticket, undefined, ticketProofs(ticket));
      if (ticket.stage === "closed" && (closedBeforeMail || zero)) {
        if (!closedBeforeMail) triageNote.push(`Date de fermeture à vérifier sur le ticket #${ticket.id}.`);
        return buildTicket(undefined, ticket, ticketProofs(ticket));
      }
      if (threadCommercial) classification = "commercial";
      return context(ticket.stage === "unknown" ? "ticket_stage_unknown" : ticket.ownerId === undefined ? "ticket_owner_unknown" : "ticket_closure_date_unknown");
    }
    if (threadCommercial) {
      if (!provenThread) return context("classification_incomplete", "request_scope_uncertain");
      triageNote.push("Demande commerciale dans un échange existant.");
      classification = "support";
    }
    const openContactTickets = candidateTickets.filter(ticket =>
      (ticket.stage === "open" || ticket.stage === "new") && ticket.contactIds.includes(primary.id)).sort(newestFirst);
    if (oneOpen) {
      // SAV-239 order (Ugo 16/12 16 h 20): the thread's ticket when open; else the customer's newest open ticket, whatever its subject or owner, with
      // what the mail adds (a closed thread ticket is never reopened next to an open one); else the thread's ticket closed 15 days ago or less, reopened;
      // else main's rules below. No subject comparison when an open ticket exists.
      const threadOpen = provenThread && (provenThread.stage === "open" || provenThread.stage === "new");
      const closedAt = provenThread?.closedAt ? Date.parse(provenThread.closedAt) : NaN;
      const threadReopenable = provenThread?.stage === "closed" && provenThread.ownerId !== undefined && closedAt >= Date.parse(provenThread.createdAt!)
        && closedAt <= Date.parse(message.receivedAt) && Date.parse(message.receivedAt) - closedAt <= 15 * DAY;
      const target = threadOpen ? provenThread : openContactTickets[0] ?? (threadReopenable ? provenThread : undefined);
      if (target) {
        const openIds = unique([target.id, ...openContactTickets.map(t => t.id)]);
        if (openIds.length > 1) { triageNote.push(savIntakeMultiOpenNote(openIds)); multiOpenNoted = true; }
        if (target.id !== provenThread?.id) triageNote.push(savIntakeAlsoAboutNote(analysis.ticketSummary, originalDescription(),
          provenThread ? `Le client a ${provenThread === studioThread ? "" : "probablement "}répondu dans le fil du ticket #${provenThread.id}` : undefined));
        return resolveTicket(target);
      }
    }
    if (provenThread && (alwaysLink || zero && triageNote.length)) return resolveTicket(provenThread);
    const sensitiveComparison = classification === "finance" || classification === "cancellation";
    function unresolvedComparison(reason: string, plausibleIds?: string[]) {
      if (provenThread && (sensitiveComparison || provenThread.stage === "closed")) return resolveTicket(provenThread);
      if (!sensitiveComparison) {
        const [latest, ...others] = openContactTickets.filter(ticket => !plausibleIds || plausibleIds.includes(ticket.id));
        if (latest) {
          triageNote.push(`Rattaché automatiquement, comparaison impossible : ${reason}, à vérifier.`);
          if (others.length) triageNote.push(`Autres tickets plausibles : ${others.map(ticket => "#" + ticket.id).join(", ")}.`);
          return buildTicket(latest, undefined, ticketProofs(latest));
        }
      }
      if (provenThread && (!plausibleIds || plausibleIds.includes(provenThread.id))) return resolveTicket(provenThread);
      const possible = candidateTickets.filter(ticket => ticket.contactIds.includes(primary.id)
        && (plausibleIds?.length ? plausibleIds.includes(ticket.id) : true));
      if (possible.length) triageNote.push(`Doublon possible de ${possible.map(ticket => "#" + ticket.id).join(", ")}.`);
      else triageNote.push("Comparaison des tickets à vérifier.");
      return buildTicket(undefined, undefined, []);
    }
    if (unreadableHistory.length) return unresolvedComparison("historique HubSpot illisible");
    if (zero && triageNote.length) {
      if (!candidateTickets.length) return buildTicket(undefined, undefined, []);
      if (!parsedAnalysis?.success) return openContactTickets.length
        ? unresolvedComparison("analyse du mail indisponible") : buildTicket(undefined, undefined, []);
    }
    let rawAssessment: unknown;
    try {
      const comparisonRequests = zero ? requests.map(({ id, kind }) => ({
        ...analysis.requests.find(request => request.id === id), id, kind, currentMessageId: message.id,
      })) : analysis.requests;
      rawAssessment = await bounded(signal => adapters.assessIssues({ message, requests: comparisonRequests, tickets: collected, evidence: [...evidence],
        ...(initialProof ? { requestContext: initial } : {}) }, signal), "same_issue_unresolved", modelTimeoutMs);
    } catch (error) {
      if (!zero || !(error instanceof ContextFault)) throw error;
      const reason = error.failureCode === "SAV_INTAKE_STEP_DEADLINE" ? "délai de comparaison dépassé"
        : error.failureCode === "SAV_INTAKE_MODEL_OUTPUT_REJECTED" ? "réponse de comparaison mal formée"
        : "évaluation des tickets indisponible";
      return unresolvedComparison(reason);
    }
    const parsedAssessment = issueAssessmentSchema.safeParse(rawAssessment);
    if (!parsedAssessment.success) return zero ? unresolvedComparison("réponse de comparaison mal formée") : context("same_issue_unresolved");
    const assessment = parsedAssessment.data;
    const humanTicketId = input.humanResolution?.ticketId;
    if (assessment.tickets.length !== candidateTickets.length || new Set(assessment.tickets.map(t => t.ticketId)).size !== assessment.tickets.length)
      return zero ? unresolvedComparison("liste des tickets comparés incohérente") : context("same_issue_unresolved");
    const validMatch = (match: (typeof assessment.tickets)[number]) => {
      const currentProof = match.evidenceIds.includes(current);
      const ticketProof = match.evidenceIds.includes(`ticket-${match.ticketId}`);
      const historyProof = match.evidenceIds.includes(`history-${match.ticketId}`);
      return !(!tickets.has(match.ticketId) || !currentProof || !ticketProof || !historyProof || initialProof && !match.evidenceIds.includes(initialProof)
        || match.evidenceIds.some(id => !evidence.some(e => e.id === id))
        || match.requestIds.some(id => !requests.some(r => r.id === id)));
    };
    if (assessment.tickets.some(match => !validMatch(match)))
      // 05/12 (Astra): a well-proven « different » verdict keeps its ticket out of the fallback link, even when another ticket's proofs are invalid.
      return zero ? unresolvedComparison("preuves ou références de comparaison invalides",
        assessment.tickets.filter(match => !(match.relation === "different" && validMatch(match))).map(match => match.ticketId)) : context("same_issue_unresolved");
    if (assessment.tickets.some(match => match.relation === "same"
      && requests.some(r => !serverRequestIds.has(r.id) && !match.requestIds.includes(r.id))))
      return zero ? unresolvedComparison("le même sujet ne couvre pas toutes les demandes",
        assessment.tickets.filter(match => match.relation !== "different").map(match => match.ticketId)) : context("same_issue_unresolved");
    // SAV-139 (SAV_INTAKE_THREAD_TICKET_LINK): when the comparison would ask the team « déjà couvert ? lequel ? », the open ticket of the mail's own
    // Gmail thread, on the same contact, answers it. Without such a ticket (several plausible tickets, no shared thread) the choice stays.
    const legacyThreadTicketId = !alwaysLink && toValidate?.threadTicketLink && !humanTicketId ? toValidate.threadTicketId : null;
    const legacyThreadTicket = legacyThreadTicketId ? tickets.get(legacyThreadTicketId) : undefined;
    const undecided = !assessment.investigationComplete || assessment.tickets.some(t => t.relation === "unknown" || t.relation === "partial")
      || assessment.tickets.filter(t => t.relation === "same" && tickets.get(t.ticketId)?.stage !== "closed").length > 1;
    const threadRelation = legacyThreadTicket ? assessment.tickets.find(t => t.ticketId === legacyThreadTicket.id)?.relation : undefined;
    if (legacyThreadTicket && undecided && threadRelation !== undefined && threadRelation !== "different" && !sensitiveComparison
      && ["open", "new"].includes(legacyThreadTicket.stage) && legacyThreadTicket.contactIds.some(id => scopeContacts.some(c => c.contactId === id))) {
      const proof = addEvidence("thread-ticket", "crm_ticket", legacyThreadTicket.id, { threadId: message.threadId, ticketId: legacyThreadTicket.id }, ticketObservedAt.get(legacyThreadTicket.id)!);
      for (const match of assessment.tickets) {
        if (match.ticketId === legacyThreadTicket.id) Object.assign(match, { relation: "same", requestIds: requests.map(r => r.id), evidenceIds: unique([...match.evidenceIds, proof]) });
        else match.relation = "different";
      }
      assessment.investigationComplete = true;
    }
    // SAV-139 phase 3 (SAV_INTAKE_TICKET_DECIDE): an unambiguous model judgement decides « quel ticket ? » (one open ticket the same, or none).
    if (toValidate?.ticketDecide && !humanTicketId && !sensitiveComparison)
      savIntakeDecideTicketChoice(assessment, id => tickets.get(id)?.stage);
    // A comparison can be undecided even though every source was read. Offer a
    // choice only when every destination is an open, evidenced candidate for
    // every request. An invalid assessment or a failed read never reaches here.
    const plausible = assessment.tickets.filter(t => t.relation !== "different");
    if (zero) {
      const comparisonFailure = plausible.some(match => match.relation === "partial") ? "relation partielle"
        : plausible.some(match => match.relation === "unknown") ? "relation inconnue"
        : !assessment.investigationComplete ? "comparaison incomplète" : null;
      if (provenThread && (undecided || candidateTickets.some(ticket => ticket.stage === "unknown"))
        && (sensitiveComparison || !comparisonFailure || plausible.some(match => match.ticketId === provenThread.id && match.relation === "same")))
        return resolveTicket(provenThread);
      const opened = candidateTickets.filter(ticket => plausible.some(match => match.ticketId === ticket.id && (match.relation === "same" || match.relation === "partial"))
        && ticket.stage !== "closed" && ticket.contactIds.includes(primary.id))
        .sort(newestFirst);
      if (opened.length > 1 && (sensitiveComparison || !comparisonFailure)) {
        triageNote.push(`Autres tickets plausibles : ${opened.slice(1).map(ticket => "#" + ticket.id).join(", ")}.`);
        return resolveTicket(opened[0]);
      }
      if (comparisonFailure) return unresolvedComparison(comparisonFailure, plausible.map(match => match.ticketId));
      const same = candidateTickets.filter(ticket => plausible.some(match => match.ticketId === ticket.id && match.relation === "same"));
      if (same.length) return resolveTicket(opened[0] ?? same.sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""))[0]);
      return buildTicket(undefined, undefined, []);
    }
    const plausibleChoices = (!assessment.investigationComplete || plausible.some(t => t.relation === "partial"))
      && plausible.length >= 2
      && plausible.every(t => (t.relation === "same" || t.relation === "partial")
        && requests.every(request => t.requestIds.includes(request.id))
        && ["open", "new"].includes(tickets.get(t.ticketId)!.stage));
    if (plausibleChoices && (!humanTicketId || !plausible.some(t => t.ticketId === humanTicketId))) {
      candidateTicketIds = plausible.map(t => t.ticketId).sort();
      return context("same_issue_unresolved", "equivalent_ticket_choice");
    }
    const originallySame = new Set(assessment.tickets.filter(t => t.relation === "same").map(t => t.ticketId));
    if (humanTicketId && humanProof && (assessment.investigationComplete || plausibleChoices)) {
      const selected = assessment.tickets.find(t => t.ticketId === humanTicketId);
      if (!selected || !tickets.has(humanTicketId)) return context("same_issue_unresolved", "equivalent_ticket_choice");
      // Explicit human correction of the semantic relation, while all real CRM
      // membership/ticket/history snapshots and other assessments stay intact.
      selected.relation = "same";
      selected.requestIds = requests.map(r => r.id);
      selected.evidenceIds = unique([...selected.evidenceIds, humanProof]);
    }
    if (!(plausibleChoices && humanTicketId && humanProof) && (assessment.tickets.some(t => t.relation === "unknown" || t.relation === "partial") || !assessment.investigationComplete)) return context("same_issue_unresolved", assessment.investigationComplete ? "same_issue_uncertain" : undefined);
    const same = candidateTickets.filter(t => assessment.tickets.some(m => m.ticketId === t.id && m.relation === "same"));
    if (candidateTickets.some(t => t.stage === "unknown")) return context("ticket_stage_unknown");
    const opened = same.filter(t => t.stage !== "closed").sort((a, b) => Date.parse(b.createdAt!) - Date.parse(a.createdAt!) || a.id.localeCompare(b.id));
    const closed = same.filter(t => t.stage === "closed");
    if (!opened.length && closed.some(t => !t.closedAt || Date.parse(t.closedAt) > Date.parse(message.receivedAt)
      || Date.parse(t.closedAt) < Date.parse(t.createdAt!))) return context("ticket_closure_date_unknown");
    const recent = closed.filter(t => Date.parse(message.receivedAt) - Date.parse(t.closedAt!) <= 15 * DAY);
    const chosenTicket = input.humanResolution?.ticketId;
    // Open tickets take priority. Only the newest equal dates form an open tie.
    // When all matches are old and closed, the choice names a predecessor for
    // the standard new-ticket operation; it never authorizes reopening one.
    const openTie = opened.filter(t => Date.parse(t.createdAt!) === Date.parse(opened[0].createdAt!));
    const eligibleChoices = opened.length ? openTie : recent.length ? recent : closed;
    if (eligibleChoices.length > 1 && !eligibleChoices.some(t => t.id === chosenTicket)) {
      candidateTicketIds = eligibleChoices.map(t => t.id).sort();
      return context("same_issue_unresolved", "equivalent_ticket_choice");
    }
    const oldMatches = closed.filter(t => originallySame.has(t.id));
    let oldPredecessor: IntakeTicket | undefined;
    if (!opened.length && !recent.length) {
      if (!chosenTicket) oldPredecessor = closed[0];
      else if (oldMatches.length > 1) oldPredecessor = oldMatches.find(t => t.id === chosenTicket);
    }
    if (chosenTicket && !oldPredecessor && ![...opened, ...recent].some(t => t.id === chosenTicket))
      return context("same_issue_unresolved", "equivalent_ticket_choice");
    const selected = chosenTicket ? [...opened, ...recent].find(t => t.id === chosenTicket) : opened[0] ?? recent[0];
    if (selected?.stage === "closed" && selected.ownerId === undefined) return context("ticket_owner_unknown");
    return buildTicket(selected, oldPredecessor, assessment.tickets.filter(m => m.relation === "same").flatMap(m => m.evidenceIds));
  } catch (error) {
    if (error instanceof ContextFault) {
      if (zero && toValidate?.crmRetriesExhausted && intakeCrmTransientFailure(error.failureCode) && ["contact_lookup_failed", "contact_lookup_incomplete", "association_incomplete",
        "ticket_search_incomplete", "history_incomplete"].includes(error.reason)) return senderTicket("Lecture HubSpot indisponible après trois échecs.");
      if (definitiveCrmFailure(error.failureCode) && ["contact_lookup_failed", "contact_lookup_incomplete", "association_incomplete", "ticket_search_incomplete",
        "history_incomplete"].includes(error.reason)) return senderTicket(savIntakeCrmUnreadableNote(error.failureCode));
      return context(error.reason);
    }
    // Malformed injected data never becomes absence or a permission to create.
    return context("history_incomplete");
  }
}
