import { beforeSavRecoveryCutoff, caseBeforeRecovery } from "../recovery-cutoff";
import { currentCaseMail } from "./current-case-mail";
import { enterCase, type IntakeProgress } from "./case-entry";
import { smartAutonomyEnabled, smartQualifiedSensitivePart } from "./smart/smart-autonomy";
import "server-only";
import { savV2QualificationMessageAllowed } from "./qualification-scope";
import { and, asc, desc, eq, isNotNull, min, or, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEvents, savCases, savIntakeEffects, savIntakeExecutions, savIntakeRuns, savMessages } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { redactSavLearningText } from "../learning-extraction";
import { containsPromptInjection } from "../policy";
import type { SavIntakeDecision } from "../intake/contract";
import type { ExecutionPayload } from "../intake/execution-types";
import type { IntakeRuntimePayload } from "../intake/runtime-contract";
import { readSavAgentPause } from "../intake/agent-pause";
// Type-only: the HubSpot readers behind ack-ticket-store load only when the flag is on, so V2 case modules never import the transport.
import type { acknowledgementCaseContactReaders, IntakeAcknowledgementCase } from "../intake/ack-ticket-store";
import { savIntakeThreadAlwaysLinkEnabled, savIntakeZeroToValidateEnabled } from "../intake/to-validate-rules";
import { decideCaseAdmission } from "./admission-policy";
import { customerMailOrder } from "./customer-return";
import { savV2OwnerHandoverEnabled } from "./owner-handover-config";
import { isSmartSupportProvenance, savV2EntrySmartOn, unifiedCaseEntryOn } from "./smart-entry-switch";
import { savV2SmartRequalifyOn, smartRequalifyHints } from "./smart-requalify";
import { rememberSmartRefusal, smartRefusalRemembered } from "./smart-refusal-memo";
import { currentLegacyRefusal, listCaseEvents, caseMailPosition, openCaseEvent, readCaseByTicket, savCaseRecordingEnabled, transitionCaseOwner, v1IntentHash, type CaseTx } from "./case-store";
import {
  SAV_CASE_SENSITIVE_FAMILIES, SAV_CASE_SUBJECT_LENGTH, caseDedupeKey, caseRequestId, caseRequestSubjectSchema,
  SAV_CASE_ACCESS_BLOCK_ID, type CaseAdmissionQualification, type CaseAttributionProof, type CaseOwnerAtCreationProof, type CaseRelayProof, caseAwaitsV2Attribution, type CaseRequestSubject, type CaseSensitivity, type CaseSnapshot,
  type CaseSubjectAbsence,
} from "./case-types";

/** A current V1 analysis that classified the message as an acknowledgement needing no CRM effect. */
export type IntakeAcknowledgement = { runId: string; runVersion: number; sourceHash: string; decision: Pick<SavIntakeDecision, "classification" | "requests">; acknowledgementV2?: IntakeAcknowledgementCase };
export type CaseBoundaryDeps = {
  env?: Record<string, string | undefined>; readProgress?: (messageId: string) => Promise<IntakeProgress>;
  /** Current approved admission policy. None is stored yet, so the default admits nobody. */
  readAdmissionPolicy?: () => Promise<unknown>;
  readAcknowledgement?: (messageId: string) => Promise<IntakeAcknowledgement | null>;
  acknowledgementContacts?: ReturnType<typeof acknowledgementCaseContactReaders>;
  /** Qualification of the message's requests proven by a human or an approved rule (v8). Not
   * injected in production: without it the relay has intake hints only, which never admit. */
  readQualification?: (input: { messageId: string; gmailMessageId: string; requests: CaseRelayRequest[]; target?: CaseQualificationTarget }) => Promise<CaseAdmissionQualification | null>;
  /** Pilot access (3/11, 4/11): the HubSpot owner of a ticket, read just now (A10's `hubspotTicketOwnerReader` on an injected
   * transport): a ticket V1 created with the V2 owner, or any ticket of an admitted mail still waiting for its owner. Asked only for
   * an admitted case; not injected in production, so no case is attributed there. Throws when it cannot read; `undefined` is unknown, never none. */
  readCreatedTicketOwner?: (ticketId: string) => Promise<string | null | undefined>;
  /** The V2 entry (`SAV_V2_ENTRY=on` only): the customer-return route of a mail V1 finished with, before any relay. A result ends it; null lets the normal relay go on. */
  routeReturn?: (messageId: string) => Promise<CaseRelayResult | null>;
  /** SAV-81 (V2 entry only): in qualification mode, while no thread is bound yet, a mail V1 confirmed on the ticket it created (16/11: or on the existing ticket it linked or reopened) may bind its thread here.
   * `write: false` checks V1's proofs and the exact scope without writing anything (before any owner read); `write: true` binds atomically, asked only
   * after the fresh reading of the V2 owner. False refuses: the mail is recorded, never attributed. Not injected: no other way to bind than at creation. */
  bindQualificationThread?: (input: { messageId: string; ticketId: string; executionId: string; runId: string | null; runVersion: number; write: boolean }) => Promise<boolean>;
  ownerHandover?: { ticketId: string; awaitCustomer: boolean; assertFresh: (tx: CaseTx) => Promise<void> };
  /** SAV-190 (`unowned-ticket-claim.ts`): an admitted case whose ticket reads with NO owner; given the reader, returns the owner as it reads after the claim. */
  claimUnownedTicket?: (ticketId: string, readOwner: (ticketId: string) => Promise<string | null | undefined>) => Promise<string | null | undefined>;
};
export type CaseRelayRequest = { requestId: string; kind: string };
/** What the relay is about to record, from its own V1 proof: a qualification port compares its
 * source with it before answering. `executionId` is null for an acknowledgement (no execution). */
export type CaseQualificationTarget = { ticketId: string; executionId: string | null; runId: string | null; runVersion: number };

/** The HubSpot owner id dedicated to the V2 agent. A parameter only: absent, malformed or equal to
 * the V1 team owner (HUBSPOT_SAV_OWNER_ID) means no attribution at all, and no owner or user is ever
 * created for it. */
export function v2HubspotOwnerId(env: Record<string, string | undefined> = process.env) {
  const value = env.SAV_V2_HUBSPOT_OWNER_ID;
  return value && /^[0-9]{1,20}$/.test(value) && value !== env.HUBSPOT_SAV_OWNER_ID ? value : null;
}

/** v9: V1's confirmed `owner_assign` of this execution, for the configured V2 owner only; or (pilot access,
 * 3/11) V1's confirmed `ticket_create` of this execution that created this ticket with that owner in the
 * creation itself. Ledger only, no CRM read: the relay still reads the current owner before using the
 * creation route. The store checks the same row again under its lock; uncertain or merely sent is no proof. */
export async function readAttributionProof(input: { executionId: string; messageId: string; ticketId: string; env?: Record<string, string | undefined> }): Promise<CaseAttributionProof | null> {
  const ownerId = v2HubspotOwnerId(input.env);
  if (!ownerId) return null;
  const key = `owner-v2:${input.messageId}:${input.ticketId}`;
  const [effect] = await requireDb().select().from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, input.executionId), eq(savIntakeEffects.businessKey, key)));
  if (effect?.kind === "owner_assign" && effect.state === "confirmed") {
    const intent = decryptSavPayload<{ key?: string; ticketId?: string; properties?: { hubspot_owner_id?: string } }>(effect.intentCiphertext);
    if (v1IntentHash(intent) !== effect.intentHash || intent.key !== key || intent.ticketId !== input.ticketId || intent.properties?.hubspot_owner_id !== ownerId) return null;
    return { kind: "hubspot_owner_verified", executionId: input.executionId, effectId: effect.id, ticketId: input.ticketId, ownerId };
  }
  const [create] = await requireDb().select().from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, input.executionId), eq(savIntakeEffects.kind, "ticket_create")));
  if (!create || create.state !== "confirmed" || !create.ackCiphertext) return null;
  const intent = decryptSavPayload<{ kind?: string; key?: string; properties?: { hubspot_owner_id?: string } }>(create.intentCiphertext);
  if (v1IntentHash(intent) !== create.intentHash || intent.kind !== "ticket_create" || intent.key !== create.businessKey || intent.properties?.hubspot_owner_id !== ownerId) return null;
  if (decryptSavPayload<{ id?: string }>(create.ackCiphertext).id !== input.ticketId) return null;
  return { kind: "hubspot_owner_at_creation", executionId: input.executionId, effectId: create.id, ticketId: input.ticketId, ownerId, intentHash: create.intentHash };
}

/** The ticket's owner now, for the creation route: still the V2 owner, or the case waits with the team. A
 * person who took it, or who removed the V2 owner, keeps it. A reading that is not one (throw, unknown,
 * malformed) stops the relay: the mail is not recorded, and the catch-up tries again. */
async function confirmCreatedOwner(proof: CaseOwnerAtCreationProof, deps: CaseBoundaryDeps): Promise<CaseAttributionProof | "pending"> {
  if (!deps.readCreatedTicketOwner) return "pending";
  const current = await deps.readCreatedTicketOwner(proof.ticketId);
  if (current === undefined || (current !== null && !/^[0-9]{1,20}$/.test(current))) throw Error("SAV_CASE_CREATED_OWNER_UNREAD");
  return current === proof.ownerId ? proof : "pending";
}

/** Ugo (4/11): the ordinary case. The ticket's owner is ALREADY the V2 owner and the mail is admitted: V2 processes it, whoever set that owner, with one read and no write. Nobody is
 * overwritten, so no compare-and-set is needed. An empty owner is still not taken, a person keeps the ticket, and a case that does not wait (the agent's, the team's, a person's) is not
 * even read. A reading that is not one leaves the case waiting and never loses the mail: the sweep reads again. */
async function ownerReadProof(input: { ticketId: string; messageId: string; admission: Awaited<ReturnType<typeof relayAdmissionInput>>["admission"]; deps: CaseBoundaryDeps;
  onReading?: (reading: string | null | undefined) => void; manual?: true }): Promise<CaseAttributionProof | "pending"> {
  const { deps, ticketId } = input, ownerId = v2HubspotOwnerId(deps.env);
  if (!deps.readCreatedTicketOwner || !ownerId || await relayPaused(requireDb())) return "pending";
  const current = await readCaseByTicket(ticketId);
  if (current && !caseAwaitsV2Attribution(current)) return "pending";
  const decided = decideCaseAdmission({ policy: input.admission.policy, qualification: input.admission.qualification, caseSensitivity: current?.sensitivity ?? "none" });
  if (decided.target !== "agent") {
    // SAV-169: a waiting case refused again on the same mail is remembered, so the catch-up does not read that mail at every pass.
    const env = deps.env ?? process.env;
    if (current && savV2SmartRequalifyOn(env) && !input.manual)
      await rememberSmartRefusal({ messageId: input.messageId, caseId: current.caseId, caseVersion: current.version }, env, decided.reasons[0] ?? "refused");
    return "pending";
  }
  let reading: string | null | undefined;
  try { reading = await deps.readCreatedTicketOwner(ticketId); }
  catch (error) { if (deps.ownerHandover) throw error; return "pending"; }
  // SAV-190: admitted (decided just above), no owner at all: Setup takes it with its right. A failure leaves the case waiting, as before.
  // Never on a person's assignment (`deps.ownerHandover`): there the reader turns « owner changed » (a person, maybe) into null, never an empty ticket.
  if (reading === null && !input.manual && !deps.ownerHandover && deps.claimUnownedTicket
    && !(current && await caseBeforeRecovery(requireDb(), current.caseId, { messageId: input.messageId }))) reading = await deps.claimUnownedTicket(ticketId, deps.readCreatedTicketOwner).catch(() => null);
  input.onReading?.(reading);
  return reading === ownerId ? { kind: "hubspot_owner_read", messageId: input.messageId, ticketId, ownerId, ...(input.manual ? { handover: "manual" as const } : {}) } : "pending";
}

/** Lot C (4/11): HubSpot has no conditional write, so the read that gave the case to the agent is not atomic with the commit. The owner is read once more AFTER the commit: a person
 * (or nobody) now means the team has it, at once, with nothing written on the ticket. This narrows the window, it does not close it: C reads the owner again before every new step.
 * A reading that is not one changes nothing here and proves nothing: the case stays unconfirmed for every later step. A failed move is no failure of the relay: the mail is recorded. */
async function handBackIfOwnerMovedAfterCommit(current: CaseSnapshot, proof: Pick<CaseOwnerAtCreationProof, "ticketId" | "ownerId">, deps: CaseBoundaryDeps): Promise<CaseSnapshot> {
  let reading: string | null | undefined;
  try { reading = await deps.readCreatedTicketOwner!(proof.ticketId); } catch { return current; }
  if (reading === undefined || reading === proof.ownerId || (reading !== null && !/^[0-9]{1,20}$/.test(reading))) return current;
  try {
    const moved = await transitionCaseOwner({ caseId: current.caseId, expectedVersion: current.version, transition: "human_takeover", actor: { type: "system" }, commandKey: `relay-owner-recheck.${proof.ticketId}.${current.version}`,
      reason: reading === null ? "hubspot_owner_removed" : "hubspot_owner_human", sourceRef: { type: "hubspot_object", id: proof.ticketId } });
    return moved.case;
  } catch { return current; }
}

/** 16/11 (Ugo), qualification only: why a mail V1 linked to or reopened on an EXISTING ticket was or was not taken by V2. V1 decides the owner: it keeps
 * the ticket's owner on a link or a reopen (`preserveOwnerId`, `stage_new` sets the stage only) and never assigns V2 there (executor « No automatic V2 owner »).
 * So V2 takes it only when that owner already is the V2 owner. A person (or the V1 team owner) keeps it; no owner is not taken either (V1 left it empty). */
export type SavV2ExistingTicketOwnerRule = "existing_ticket_taken" | "existing_ticket_human_owner" | "existing_ticket_owner_none" | "existing_ticket_owner_unread";
export function savV2ExistingTicketOwnerRule(reading: string | null | undefined, ownerId: string | null): SavV2ExistingTicketOwnerRule {
  if (reading === undefined || !ownerId || (reading !== null && !/^[0-9]{1,20}$/.test(reading))) return "existing_ticket_owner_unread";
  return reading === null ? "existing_ticket_owner_none" : reading === ownerId ? "existing_ticket_taken" : "existing_ticket_human_owner";
}

/** The console pauses the intake agent; V2 has its own row. Any level but running on either, or an unreadable
 * one, stops giving a case to the agent (the pause contract stops admissions from `actions_paused` on). The
 * mail itself is still recorded: it is a durable fact with no external effect, and it must cancel what it
 * cancels (a J2 reminder, a prepared reply) during the pause. A ticket relayed during a pause waits, with no owner read; after the pause the sweep reads its owner (4/11). */
export async function relayPaused(db: Pick<CaseTx, "select">) {
  const pauses = [await readSavAgentPause(db, "intake"), await readSavAgentPause(db, "v2")];
  return pauses.some(pause => pause.invalid || pause.level !== "running");
}

/** Finance/cancellation take precedence over the whole message, as in the intake contract. */
export function caseSensitivityOf(decision: Pick<SavIntakeDecision, "classification" | "requests">): CaseSensitivity {
  const kinds = new Set<string>([decision.classification, ...decision.requests.map(request => request.kind)]);
  return kinds.has("cancellation") ? "cancellation" : kinds.has("finance") ? "finance" : "none";
}

/** What intake can tell admission today: model categories only, as hints. Finance and
 * cancellation exclude; nothing here can admit (identity and CRM completeness are not
 * mapped from V1 yet, and every other request stays an unknown family). */
export function admissionQualificationFromIntake(decision: Pick<SavIntakeDecision, "classification" | "requests">, gmailMessageId: string): CaseAdmissionQualification {
  const provenance = { kind: "intake_hint" as const, source: { type: "email" as const, id: gmailMessageId } };
  const family = (kind: string): "finance" | "cancellation" | "unknown" => kind === "finance" || kind === "cancellation" ? kind : "unknown";
  const requests: CaseAdmissionQualification["requests"] = decision.requests.map(request => ({ requestId: caseRequestId(gmailMessageId, request.id), family: family(request.kind), provenance }));
  if (family(decision.classification) !== "unknown" && !requests.some(request => request.family === decision.classification))
    requests.push({ requestId: caseRequestId(gmailMessageId, "classification"), family: family(decision.classification), provenance });
  return { requests, identity: { status: "unknown" }, crmContext: "unknown", teamSignals: [] };
}

/** What a relayed mail opens in its case (v8): one request per V1 request, by id and kind only,
 * never the customer's text, so an empty mail whose subject carried the request is handled like
 * any other. A confirmed ticket whose analysis listed none still opens one for the mail; an
 * acknowledgement opens nothing. */
export function caseRequestsOpenedByIntake(decision: Pick<SavIntakeDecision, "classification" | "requests">, gmailMessageId: string, confirmedTicket: boolean): CaseRelayRequest[] {
  const requests = decision.requests.filter(request => request.kind !== "acknowledgement").map(request => ({ requestId: caseRequestId(gmailMessageId, request.id), kind: request.kind as string }));
  if (!requests.length && confirmedTicket) requests.push({ requestId: caseRequestId(gmailMessageId, "message"), kind: decision.classification });
  return requests;
}
const openedSummary = (request: CaseRelayRequest, gmailMessageId: string) => `Demande « ${request.kind} » relevée par l'analyse V1 du mail ${gmailMessageId}.`;

// Masks on top of the learning redaction: international phones, long tokens and any long number
// (orders, accounts, tickets). A search needs the problem, not who has it or which record.
const SUBJECT_MASKS: Array<[RegExp, string]> = [
  [/(?<!\w)\+\d(?:[ .()-]?\d){7,14}\b/g, "[téléphone masqué]"], [/\b[A-Za-z0-9_-]{24,}\b/g, "[valeur masquée]"], [/\b\d{5,}\b/g, "[numéro masqué]"],
];
const maskSearchText = (value: string) => SUBJECT_MASKS
  .reduce((text, [pattern, mask]) => text.replace(pattern, mask), redactSavLearningText(value))
  .replace(/\s+/g, " ").trim().slice(0, SAV_CASE_SUBJECT_LENGTH.max).trim();
const searchableSubject = (summary: { title: string; description: string }) => maskSearchText(`${summary.title}. ${summary.description}`);

type AcceptedAnalysis = { row: { resultHash: string; acceptedAt: string }; analysis: import("../intake/engine-types").MessageAnalysis };
/** The accepted V1 analyses of one run of this message, each checked against its own hashes; `runId: null` takes the message's latest run (SAV-92: V1's
 * creation, before any execution names its run). Never the mail itself. */
async function readAcceptedAnalyses(input: { runId: string | null; runVersion: number | null; messageId: string; latestRun?: boolean }):
  Promise<{ ok: true; validatorRevision: string; accepted: AcceptedAnalysis[]; quotes: Map<string, string> } | { ok: false; reason: "source_missing" | "source_invalid" }> {
  if (!input.runId && !input.latestRun) return { ok: false, reason: "source_missing" };
  const columns = { version: savIntakeRuns.version, messageId: savIntakeRuns.messageId, payloadCiphertext: savIntakeRuns.payloadCiphertext };
  const [run] = input.runId ? await requireDb().select(columns).from(savIntakeRuns).where(eq(savIntakeRuns.id, input.runId))
    : await requireDb().select(columns).from(savIntakeRuns).where(eq(savIntakeRuns.messageId, input.messageId)).orderBy(desc(savIntakeRuns.version)).limit(1);
  if (!run || (input.runVersion !== null && run.version !== input.runVersion) || run.messageId !== input.messageId) return { ok: false, reason: "source_missing" };
  const payload = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext), semantics = payload.semantics;
  if (!semantics?.records.some(row => row.method === "analyseMessage")) return { ok: false, reason: "source_missing" };
  const [records, { savIntakeEvidenceContentHash }, { messageAnalysisSchema }, { SAV_INTAKE_MODEL_REVISION }, { SAV_INTAKE_SIMPLE_REVISION }] = await Promise.all([
    import("../intake/semantic-records"), import("../intake/engine"), import("../intake/engine-types"), import("../intake/model-readers"), import("../intake/simple-revision")]);
  if (semantics.revision !== records.SAV_INTAKE_SEMANTIC_RECORD_REVISION || ![SAV_INTAKE_MODEL_REVISION, SAV_INTAKE_SIMPLE_REVISION].includes(semantics.validatorRevision)) return { ok: false, reason: "source_invalid" };
  const accepted = semantics.records.filter(row => row.method === "analyseMessage").flatMap(row => {
    const parsed = messageAnalysisSchema.safeParse(row.result);
    const intact = row.inputHash === records.intakeSemanticInputHash(row.input) && row.resultHash === savIntakeEvidenceContentHash(row.result);
    return intact && parsed.success && parsed.data.messageId === input.messageId ? [{ row, analysis: parsed.data }] : [];
  });
  if (!accepted.length) return { ok: false, reason: "source_invalid" };
  // SAV-92: the quotes the current reader validated for this message (`requestQuotes`), one per request id; a duplicated id gives none.
  const captured = payload.requestQuotes?.messageId === input.messageId ? payload.requestQuotes.requests : [];
  const quotes = new Map<string, string>();
  for (const row of captured) if (typeof row?.id === "string" && typeof row.quote === "string" && row.quote.trim())
    quotes.set(row.id, captured.filter(other => other.id === row.id).length === 1 ? row.quote : "");
  return { ok: true, validatorRevision: semantics.validatorRevision, accepted, quotes };
}

/** SAV-92: one request's verified quote, only for a request an accepted analysis of the run lists. */
function requestQuoteOf(read: { accepted: readonly AcceptedAnalysis[]; quotes: ReadonlyMap<string, string> }, id: string): string | null {
  if (!read.accepted.some(entry => entry.analysis.requests.some(request => request.id === id && request.kind !== "acknowledgement"))) return null;
  return read.quotes.get(id) || null;
}

/** SAV-92 (multi-request mails): the verified quote of each request a V1 run lists, keyed by case request id, as V1's current reader captured it beside its
 * accepted analysis (`requestQuotes`); absent when none is stored (an older run, the single-call reader, an inherited request). The entry's detectors read it. */
export async function readRequestQuotes(input: { runId: string | null; runVersion: number | null; messageId: string; gmailMessageId: string; requestIds: string[] }): Promise<Map<string, string>> {
  const quotes = new Map<string, string>();
  if (!input.requestIds.length) return quotes;
  const read = await readAcceptedAnalyses({ runId: input.runId, runVersion: input.runVersion, messageId: input.messageId, latestRun: input.runId === null });
  if (!read.ok) return quotes;
  for (const id of input.requestIds) {
    const quote = requestQuoteOf(read, id);
    if (quote) quotes.set(caseRequestId(input.gmailMessageId, id), quote);
  }
  return quotes;
}

/** v10: the searchable subject of each request a V1 run lists, keyed by case request id. The only
 * source is that run's `ticketSummary`, as V1 accepted and stored it (`semantic-records.ts`), checked
 * against its own hashes; never the mail. A summary covering several requests is none of their
 * subjects, and two accepted analyses that disagree give none either: absent, with the reason.
 * SAV-92: in a mail of several requests, a request the summary does not describe alone takes its own verified quote, masked the same way. */
export async function readRequestSubjects(input: { runId: string | null; runVersion: number; messageId: string; gmailMessageId: string; requestIds: string[]; summaryTitleOnly?: true }): Promise<Map<string, CaseRequestSubject>> {
  const subjects = new Map<string, CaseRequestSubject>();
  const all = (reason: CaseSubjectAbsence) => {
    for (const id of input.requestIds) subjects.set(caseRequestId(input.gmailMessageId, id), { status: "absent", reason });
    return subjects;
  };
  if (!input.requestIds.length) return subjects;
  const read = await readAcceptedAnalyses({ runId: input.runId, runVersion: input.runVersion, messageId: input.messageId });
  if (!read.ok) return all(read.reason);
  const { accepted, validatorRevision } = read, several = input.requestIds.length > 1;
  const available = (text: string, entry: AcceptedAnalysis, field: "ticketSummary" | "requestQuote") => caseRequestSubjectSchema.safeParse({ status: "available", text,
    provenance: { source: "v1_accepted_analysis", field, runId: input.runId, runVersion: input.runVersion, resultHash: entry.row.resultHash, validatorRevision, acceptedAt: entry.row.acceptedAt } });
  for (const id of input.requestIds) {
    const key = caseRequestId(input.gmailMessageId, id), absent = (reason: CaseSubjectAbsence) => subjects.set(key, { status: "absent", reason });
    const listing = accepted.filter(entry => entry.analysis.requests.some(request => request.id === id));
    if (!listing.length) { absent("source_missing"); continue; }
    const covering = (entry: typeof listing[number]) => entry.analysis.ticketSummary?.requestIds?.includes(id) ? entry.analysis.ticketSummary : null;
    if (new Set(listing.map(entry => JSON.stringify(covering(entry)))).size > 1) { absent("source_ambiguous"); continue; }
    const entry = listing.at(-1)!, summary = covering(entry);
    const shared = summary ? entry.analysis.requests.filter(request => request.kind !== "acknowledgement" && summary.requestIds?.includes(request.id)).length > 1 : false;
    if (!summary || shared) {
      const quote = several ? requestQuoteOf(read, id) : null;
      const quoted = quote ? maskSearchText(quote) : "";
      if (!quoted) { absent(summary ? "summary_shared" : "not_in_summary"); continue; }
      // Review of batch 2 (finding 5): the customer's own words; one that reads as an instruction is never a search subject nor a prompt field.
      if (containsPromptInjection(quote!)) { absent("source_invalid"); continue; }
      if (quoted.replace(/\[[^\]]*masqu[^\]]*\]/g, "").replace(/[^\p{L}\p{N}]+/gu, "").length < SAV_CASE_SUBJECT_LENGTH.min) { absent("redacted_empty"); continue; }
      const subject = available(quoted, entry, "requestQuote");
      if (subject.success) subjects.set(key, subject.data); else absent("source_invalid");
      continue;
    }
    const text = input.summaryTitleOnly ? maskSearchText(summary.title) : searchableSubject(summary);
    // Masks alone are nothing to search for.
    if (text.replace(/\[[^\]]*masqu[^\]]*\]/g, "").replace(/[^\p{L}\p{N}]+/gu, "").length < SAV_CASE_SUBJECT_LENGTH.min) { absent("redacted_empty"); continue; }
    const subject = available(text, entry, "ticketSummary");
    if (subject.success) subjects.set(key, subject.data); else absent("source_invalid");
  }
  return subjects;
}

/** A proven qualification replaces the hints of the requests it covers. A sensitive hint is kept
 * whatever the proof says (a hint may always exclude) and an uncovered request keeps its hint. */
export function relayQualification(hints: CaseAdmissionQualification, proven: CaseAdmissionQualification | null, requests: CaseRelayRequest[]): CaseAdmissionQualification {
  if (!proven) return hints;
  const ids = new Set(requests.map(request => request.requestId));
  if (proven.requests.some(request => !ids.has(request.requestId))) throw Error("SAV_CASE_QUALIFICATION_REQUEST_UNKNOWN");
  const covered = new Set(proven.requests.map(request => request.requestId));
  const kept = hints.requests.filter(hint => !covered.has(hint.requestId) || (SAV_CASE_SENSITIVE_FAMILIES as readonly string[]).includes(hint.family)
    && !(smartAutonomyEnabled(process.env) && proven.requests.some(row => row.requestId === hint.requestId && row.family === hint.family && smartQualifiedSensitivePart(row))));
  // SAV-169 (`SAV_V2_SMART_REQUALIFY=on`): a smart reading keeps no hint of a request the relay never opened (an acknowledgement), sensitive hints excepted.
  const left = savV2SmartRequalifyOn(process.env) ? smartRequalifyHints(kept, proven, ids) : kept;
  return { ...proven, requests: [...proven.requests, ...left], teamSignals: [...hints.teamSignals, ...proven.teamSignals] };
}

/** The acknowledgement read from V1's own records: the latest analysis of this message is
 * accepted, says acknowledgement only, was not refused by an operator, and its sources still
 * match the thread up to this message. */
export async function readIntakeAcknowledgement(messageId: string): Promise<IntakeAcknowledgement | null> {
  const db = requireDb();
  const [message] = await db.select().from(savMessages).where(eq(savMessages.id, messageId));
  if (!message || message.direction !== "inbound" || !message.gmailMessageId) return null;
  const [run] = await db.select().from(savIntakeRuns).where(eq(savIntakeRuns.messageId, messageId)).orderBy(desc(savIntakeRuns.version)).limit(1);
  if (!run || run.state !== "observed" || !run.sourceHash) return null;
  const plan = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext).plan;
  const disposition = plan?.decision.disposition;
  if (!plan || disposition?.kind !== "no_ticket" || disposition.reason !== "acknowledgement_only") return null;
  const { intakeHumanRefused } = await import("../intake/human-binding");
  if (await intakeHumanRefused(messageId, db)) return null;
  const { savIntakeSourceSnapshot, intakeSourceMatches } = await import("../intake/runtime-store");
  const local = await db.transaction(async tx => savIntakeSourceSnapshot(tx, message, new Date()));
  if (!intakeSourceMatches(local, run.sourceHash)) return null;
  return { runId: run.id, runVersion: run.version, sourceHash: run.sourceHash, decision: plan.decision,
    ...(plan.acknowledgementV2 ? { acknowledgementV2: plan.acknowledgementV2 } : {}) };
}

export type CaseRelayResult =
  | { skipped: "before_recovery_cutoff" | "recording_off" | "intake_not_confirmed" | "source_missing" | "no_case_for_thread" | "thread_case_ambiguous" | "before_case" | "customer_return_wait" | "customer_return_not_consumed"
      | "owner_handover_off" | "owner_handover_out_of_scope" | "owner_handover_not_attributed" | "owner_handover_ticket_mismatch" | "owner_handover_no_v1_execution" }
  | { caseId: string; version: number; created: boolean; appended: boolean; owner: string; relay: CaseRelayProof["kind"] | "v2_customer_return";
      admission: { target: string; reasons: string[] } | null; existingTicket?: SavV2ExistingTicketOwnerRule };

/** V1 → V2 relay (SAV-11): a case event exists only with a durable V1 proof, one per
 * (case, message). Either every required intake effect is confirmed, or V1 classified the
 * message as an acknowledgement needing no CRM effect and its thread already belongs to one
 * case; nothing else, and no CRM receipt is ever made up. On an existing case the relay only
 * applies exclusions: the event leaves the admission stale until re-evaluated. Not wired into
 * the executor yet; `sweepCaseRelays` replays it from durable records after a crash. Never
 * throws for an unconfirmed intake: it returns `skipped` and writes nothing. */
export async function recordCaseAfterConfirmedIntake(messageId: string, deps: CaseBoundaryDeps = {}): Promise<CaseRelayResult> {
  if (!savCaseRecordingEnabled(deps.env)) return { skipped: "recording_off" };
  if (deps.ownerHandover && !savV2OwnerHandoverEnabled(deps.env)) return { skipped: "owner_handover_off" };
  const [message] = await requireDb().select({ receivedAt: savMessages.receivedAt }).from(savMessages).where(eq(savMessages.id, messageId));
  if (message && await beforeSavRecoveryCutoff(message.receivedAt, requireDb())) return { skipped: "before_recovery_cutoff" };
  const readProgress = deps.readProgress ?? (await import("../intake/executor")).readIntakeExecutionProgress;
  const progress = await readProgress(messageId);
  return enterCase({ kind: "relay", messageId, progress, ownerTicket: deps.ownerHandover?.ticketId, ports: {
    routeReturn: deps.routeReturn,
    confirmed: receipt => relayConfirmedEffects(messageId, receipt, deps),
    acknowledge: () => relayAcknowledgement(messageId, deps),
  } });
}

async function relayConfirmedEffects(messageId: string, progress: NonNullable<IntakeProgress>, deps: CaseBoundaryDeps): Promise<CaseRelayResult> {
  if (!progress.confirmed || progress.state !== "confirmed" || !progress.ticketId) return { skipped: "intake_not_confirmed" };
  const [source] = await requireDb().select({ execution: savIntakeExecutions, gmailMessageId: savMessages.gmailMessageId, direction: savMessages.direction, threadId: savMessages.threadId, receivedAt: savMessages.receivedAt })
    .from(savIntakeExecutions).innerJoin(savMessages, eq(savMessages.id, savIntakeExecutions.messageId)).where(eq(savIntakeExecutions.messageId, messageId));
  if (!source || source.execution.state !== "confirmed" || source.execution.ticketId !== progress.ticketId) return { skipped: "intake_not_confirmed" };
  if (source.direction !== "inbound" || !source.gmailMessageId) return { skipped: "source_missing" };
  const ticketId = progress.ticketId, executionId = source.execution.id;
  const decision = decryptSavPayload<ExecutionPayload>(source.execution.payloadCiphertext).plan.decision;
  const target = decision.disposition?.kind === "ticket" ? decision.disposition.target : null, existingTicket = target?.operation === "link" || target?.operation === "reopen";
  const relay: CaseRelayProof = { kind: "intake_effects_confirmed", messageId, executionId, intakeRunId: source.execution.runId, intakeRunVersion: source.execution.runVersion };
  const attribution = deps.ownerHandover ? "pending" : await readAttributionProof({ executionId, messageId, ticketId, env: deps.env }) ?? "pending";
  return relayToCase({ ticketId, threadId: source.threadId, gmailMessageId: source.gmailMessageId, receivedAt: source.receivedAt, decision, relay, deps, confirmedTicket: true, attribution, existingTicket,
    assertFresh: async tx => {
      const [row] = await tx.select({ state: savIntakeExecutions.state, ticketId: savIntakeExecutions.ticketId }).from(savIntakeExecutions)
        .where(eq(savIntakeExecutions.id, executionId)).for("share");
      if (row?.state !== "confirmed" || row.ticketId !== ticketId) throw Error("SAV_CASE_INTAKE_NOT_CONFIRMED");
    } });
}

/** SAV-99: the one request a manually handed-over mail opens (no V1 analysis to list them). */
export const ownerHandoverMailRequest = (gmailMessageId: string): CaseRelayRequest => ({ requestId: caseRequestId(gmailMessageId, "owner-handover"), kind: "support" });

/**
 * SAV-99 (Ugo 19/11): a ticket a person gave the V2 agent, whose linked mail V1 never executed (the team made the ticket outside the Studio, « Traité hors
 * Studio »): the person's assignment is the proof. The latest stored customer mail of the thread is relayed to the ticket's case with the caller's own reading of
 * it (`qualification`: block evidence on the mail, identity from the ticket's contact), never V1's. Everything else is the ordinary relay: one event per
 * (case, mail), the admission decided again by the store, the owner read now, the pause, and the caller's `assertFresh` (thread, claim, case).
 */
export async function relayOwnerHandoverMail(messageId: string, qualification: CaseAdmissionQualification, deps: CaseBoundaryDeps & { ownerHandover: NonNullable<CaseBoundaryDeps["ownerHandover"]> }): Promise<CaseRelayResult> {
  if (!savCaseRecordingEnabled(deps.env)) return { skipped: "recording_off" };
  if (!savV2OwnerHandoverEnabled(deps.env)) return { skipped: "owner_handover_off" };
  const [message] = await requireDb().select().from(savMessages).where(eq(savMessages.id, messageId));
  if (!message || message.direction !== "inbound" || !message.gmailMessageId) return { skipped: "source_missing" };
  if (await beforeSavRecoveryCutoff(message.receivedAt, requireDb())) return { skipped: "before_recovery_cutoff" };
  const request = ownerHandoverMailRequest(message.gmailMessageId);
  if (qualification.requests.some(row => row.requestId !== request.requestId)) throw Error("SAV_CASE_QUALIFICATION_REQUEST_UNKNOWN");
  // SAV-117 review P1B: a smart-entry reading is decided without the historical admission policy, which is not read for it (an unreadable one blocks nothing).
  const policy = savV2EntrySmartOn(deps.env ?? process.env) || smartQualification(qualification) ? null : deps.readAdmissionPolicy ? await deps.readAdmissionPolicy() : null;
  const relay: CaseRelayProof = { kind: "owner_handover_mail", messageId, ticketId: deps.ownerHandover.ticketId };
  return relayToCase({ ticketId: deps.ownerHandover.ticketId, threadId: message.threadId, gmailMessageId: message.gmailMessageId, receivedAt: message.receivedAt,
    decision: { classification: "support", requests: [] }, relay, deps, confirmedTicket: true, attribution: "pending",
    manual: { admission: { policy, qualification }, requests: [request] },
    assertFresh: async tx => {
      // V1 may not have engaged this mail since it was read: then its own proofs decide, on the next pass.
      const [execution] = await tx.select({ id: savIntakeExecutions.id }).from(savIntakeExecutions).where(eq(savIntakeExecutions.messageId, messageId)).limit(1);
      if (execution) throw Error("SAV_CASE_INTAKE_NOT_CONFIRMED");
    } });
}

/** When the handover is enabled, V1's existing shortcut still accepts an integration's owner
 * assignment. A CRM/mobile assignment requires its own aged webhook marker, even before delivery. */
async function readOwnerForOrdinaryRelay(ticketId: string, env: CaseBoundaryDeps["env"]) {
  const { readSavOwnerHandoverTicket } = await import("../hubspot");
  const ticket = await readSavOwnerHandoverTicket(ticketId);
  if (ticket.archived) return undefined;
  const current = ticket.properties.hubspot_owner_id || null;
  if (current !== v2HubspotOwnerId(env)) return current;
  return ticket.latestOwner?.sourceType === "INTEGRATION" && ticket.latestOwner.value === current ? current : undefined;
}

async function relayAcknowledgement(messageId: string, deps: CaseBoundaryDeps): Promise<CaseRelayResult> {
  const db = requireDb();
  const [message] = await db.select().from(savMessages).where(eq(savMessages.id, messageId));
  if (!message || message.direction !== "inbound" || !message.gmailMessageId) return { skipped: "source_missing" };
  const acknowledgement = await (deps.readAcknowledgement ?? readIntakeAcknowledgement)(messageId);
  if (!acknowledgement) return { skipped: "intake_not_confirmed" };
  const env = deps.env ?? process.env;
  const proof = savIntakeThreadAlwaysLinkEnabled(env) || savIntakeZeroToValidateEnabled(env) ? acknowledgement.acknowledgementV2 : undefined;
  let target: { id: string; ticketId: string };
  const ack = proof ? await import("../intake/ack-ticket-store") : null;
  if (proof && ack) {
    const verified = await ack.verifyIntakeAcknowledgementCase(message, deps.acknowledgementContacts ?? ack.acknowledgementCaseContactReaders(env), AbortSignal.timeout(10_000));
    if (!verified || verified.caseId !== proof.caseId || verified.ticketId !== proof.ticketId) return { skipped: "no_case_for_thread" };
    target = { id: proof.caseId, ticketId: proof.ticketId };
  } else {
    const cases = await db.select({ id: savCases.id, ticketId: savCases.ticketId }).from(savCases).where(sql`${message.threadId} = any(${savCases.threadIds})`).limit(2);
    if (!cases.length) return { skipped: "no_case_for_thread" };
    if (cases.length > 1) return { skipped: "thread_case_ambiguous" };
    target = cases[0];
  }
  // A thank-you older than the case's first message belongs to an earlier exchange.
  const [first] = await db.select({ at: min(savCaseEvents.occurredAt) }).from(savCaseEvents)
    .where(and(eq(savCaseEvents.caseId, target.id), eq(savCaseEvents.kind, "inbound_confirmed")));
  if (!first?.at || message.receivedAt < new Date(first.at)) return { skipped: "before_case" };
  const olderThanLatest = new Error("SAV_CASE_ACKNOWLEDGEMENT_OLDER_THAN_LATEST");
  const inboundKey = caseDedupeKey.inbound(message.gmailMessageId);
  const relay: CaseRelayProof = { kind: "acknowledgement_on_case_thread", messageId, intakeRunId: acknowledgement.runId, intakeRunVersion: acknowledgement.runVersion, sourceHash: acknowledgement.sourceHash };
  return relayToCase({ ticketId: target.ticketId, threadId: message.threadId, gmailMessageId: message.gmailMessageId, receivedAt: message.receivedAt, decision: acknowledgement.decision, relay, deps, confirmedTicket: false, attribution: "pending",
    assertFresh: async tx => {
      const [run] = await tx.select({ state: savIntakeRuns.state, version: savIntakeRuns.version }).from(savIntakeRuns)
        .where(eq(savIntakeRuns.id, acknowledgement.runId)).for("share");
      if (run?.state !== "observed" || run.version !== acknowledgement.runVersion) throw Error("SAV_CASE_INTAKE_NOT_CONFIRMED");
      if (proof && ack) {
        const current = await ack.readLocalAcknowledgementCase(message, tx);
        if (current?.caseId !== target.id || current.ticketId !== target.ticketId) throw Error("SAV_CASE_INTAKE_NOT_CONFIRMED");
        if (proof.via === "ticket") {
          // V2's thread lookup can miss this case. Compare its recorded inbound mails under the ticket lock.
          if (unifiedCaseEntryOn(deps.env)) {
            const mail = await caseMailPosition(target.id, { direction: "customer_inbound", sourceRef: { type: "email", id: message.gmailMessageId! },
              occurredAt: message.receivedAt.toISOString(), detail: { messageId } }, tx);
            if (!mail.recorded && mail.historical) throw olderThanLatest;
            return;
          }
          const recorded = await tx.select({ key: savCaseEvents.dedupeKey, at: savCaseEvents.occurredAt,
            mail: { id: savMessages.id, receivedAt: savMessages.receivedAt, createdAt: savMessages.createdAt } }).from(savCaseEvents)
            .innerJoin(savCases, eq(savCases.id, savCaseEvents.caseId))
            .leftJoin(savMessages, and(eq(savMessages.gmailMessageId, sql`split_part(${savCaseEvents.dedupeKey}, ':', 2)`),
              sql`${savMessages.threadId} = any(${savCases.threadIds})`))
            .where(and(eq(savCaseEvents.caseId, target.id), eq(savCaseEvents.kind, "inbound_confirmed"), eq(savCaseEvents.direction, "customer_inbound")));
          if (!recorded.some(event => event.key === inboundKey) && recorded.some(event =>
            event.mail ? customerMailOrder(event.mail, message) > 0 : event.at > message.receivedAt)) throw olderThanLatest;
        }
      }
    } }).catch(error => {
      if (error === olderThanLatest) return { skipped: "customer_return_not_consumed" as const };
      throw error;
    });
}

async function relayToCase(input: {
  ticketId: string; threadId: string; gmailMessageId: string; receivedAt: Date; decision: Pick<SavIntakeDecision, "classification" | "requests">;
  relay: CaseRelayProof; deps: CaseBoundaryDeps; confirmedTicket: boolean; assertFresh: (tx: CaseTx) => Promise<void>; attribution: "pending" | CaseAttributionProof;
  /** 16/11: V1 linked or reopened an existing ticket (no creation). */
  existingTicket?: boolean;
  /** SAV-99: the manual handover's own reading of the mail (`relayOwnerHandoverMail`); V1's proofs are never asked for it. */
  manual?: { admission: Awaited<ReturnType<typeof relayAdmissionInput>>["admission"]; requests: CaseRelayRequest[] };
}): Promise<CaseRelayResult> {
  const relayProof = input.relay;
  const { admission, requests } = input.manual ?? await relayAdmissionInput({ messageId: relayProof.messageId, gmailMessageId: input.gmailMessageId, decision: input.decision,
    confirmedTicket: input.confirmedTicket, deps: input.deps, target: relayProof.kind === "owner_handover_mail" ? undefined
      : { ticketId: input.ticketId, executionId: relayProof.kind === "intake_effects_confirmed" ? relayProof.executionId : null, runId: relayProof.intakeRunId, runVersion: relayProof.intakeRunVersion } });
  const handover = input.deps.ownerHandover;
  // SAV-123 (N8): under `SAV_V2_ENTRY_SMART=on` a handover is the agent's when the smart entry admits it (every request its own, nothing sensitive); any other
  // reading (support + cancellation, for one) is out of scope and the ticket goes back to the team. Off: the Access check below, exactly as before.
  if (handover && savV2EntrySmartOn(input.deps.env ?? process.env)) {
    if (!smartQualification(admission.qualification) || decideCaseAdmission({ ...admission, caseSensitivity: caseSensitivityOf(input.decision) }).target !== "agent")
      return { skipped: "owner_handover_out_of_scope" };
  } else if (handover && (!admission.qualification.requests.every(request => request.family === "access"
    && (request.provenance.kind === "human" || (request.provenance.kind === "qualified_rule" && (request.provenance.blockId ?? SAV_CASE_ACCESS_BLOCK_ID) === SAV_CASE_ACCESS_BLOCK_ID)))
    || decideCaseAdmission({ ...admission, caseSensitivity: caseSensitivityOf(input.decision) }).target !== "agent")) return { skipped: "owner_handover_out_of_scope" };
  const guardOrdinaryAttribution = !handover && savV2OwnerHandoverEnabled(input.deps.env)
    && (!!input.deps.readCreatedTicketOwner || input.attribution !== "pending");
  const deps = guardOrdinaryAttribution ? { ...input.deps, readCreatedTicketOwner: (ticketId: string) => readOwnerForOrdinaryRelay(ticketId, input.deps.env) } : input.deps;
  // No attribution while paused (and no CRM read for it). The creation route reads the CRM owner only for a
  // mail admitted for the agent: a sensitive, mixed or unqualified one is never read. The store decides the
  // admission again under its lock.
  // SAV-80: outside the qualification scope the mail is recorded, never attributed to the agent (no owner read for it either).
  const scope = await savV2QualificationMessageAllowed(input.deps.env ?? process.env, input.relay.messageId), inScope = scope.allowed;
  // 16/11: set only on the binding path of an existing ticket, once its owner was read.
  let ownerRule = undefined as SavV2ExistingTicketOwnerRule | undefined;
  let attribution = !inScope || (input.attribution !== "pending" && await relayPaused(requireDb())) ? "pending" as const : input.attribution;
  if (attribution !== "pending" && attribution.kind === "hubspot_owner_verified" && guardOrdinaryAttribution) {
    if (await deps.readCreatedTicketOwner!(input.ticketId).catch(() => undefined) !== attribution.ownerId) attribution = "pending";
  } else if (attribution !== "pending" && attribution.kind === "hubspot_owner_at_creation")
    attribution = decideCaseAdmission({ policy: admission.policy, qualification: admission.qualification, caseSensitivity: "none" }).target === "agent"
      ? await confirmCreatedOwner(attribution, deps).catch(error => { if (guardOrdinaryAttribution) return "pending" as const; throw error; }) : "pending";
  // SAV-99: the manual handover of a mail V1 never executed: the owner as it reads now (the person's assignment) is the proof, inside the scope only.
  else if (input.attribution === "pending" && input.relay.kind === "owner_handover_mail") {
    if (inScope) attribution = await ownerReadProof({ ticketId: input.ticketId, messageId: input.relay.messageId, admission, deps, manual: true });
  }
  // No V1 owner effect for this mail: the owner as it reads now is enough. An acknowledgement opens nothing and proves no ticket: it never takes this route.
  else if (input.attribution === "pending" && input.relay.kind === "intake_effects_confirmed") {
    // SAV-81: a mail V1 confirmed while no thread was bound (its subject did not match at the creation) is otherwise never attributed. Only through the
    // entry's binder, and in this order: V1's proofs and the exact scope read only, then the owner read now, then the atomic binding. Anything else: out of scope.
    const relay = input.relay, bind = !inScope && !scope.allowed && scope.reason === "qualification_thread_unbound" ? input.deps.bindQualificationThread : undefined;
    const proofs = bind && { messageId: relay.messageId, ticketId: input.ticketId, executionId: relay.executionId, runId: relay.intakeRunId, runVersion: relay.intakeRunVersion };
    if (inScope || (bind && proofs && await bind({ ...proofs, write: false }))) {
      attribution = await ownerReadProof({ ticketId: input.ticketId, messageId: relay.messageId, admission, deps,
        ...(bind && input.existingTicket ? { onReading: (reading: string | null | undefined) => { ownerRule = savV2ExistingTicketOwnerRule(reading, v2HubspotOwnerId(input.deps.env)); } } : {}) });
      // Bound, then read back: the attribution stands only on a thread the scope now covers.
      if (attribution !== "pending" && bind && proofs && (!await bind({ ...proofs, write: true })
        || !(await savV2QualificationMessageAllowed(input.deps.env ?? process.env, relay.messageId)).allowed)) attribution = "pending";
    }
  }
  if (handover && attribution === "pending") return { skipped: "owner_handover_not_attributed" };
  const subjects = requests.length && relayProof.kind !== "owner_handover_mail" ? await readRequestSubjects({ runId: relayProof.intakeRunId, runVersion: relayProof.intakeRunVersion, messageId: relayProof.messageId,
    gmailMessageId: input.gmailMessageId, requestIds: input.decision.requests.filter(request => request.kind !== "acknowledgement").map(request => request.id) }) : new Map<string, CaseRequestSubject>();
  const result = await openCaseEvent({
    ticketId: input.ticketId, threadId: input.threadId, admissionMode: "exclusions_only", attribution, admission,
    ...(handover?.awaitCustomer ? { attributionPhase: "awaiting_customer" } : {}),
    opens: requests.map(request => ({ id: request.requestId,
      summary: relayProof.kind === "owner_handover_mail" ? `Demande du mail ${input.gmailMessageId}, reprise par l'attribution manuelle du ticket.` : openedSummary(request, input.gmailMessageId),
      // The `message` stand-in of a mail whose analysis listed no request has no V1 summary of its own; a manual handover has no V1 analysis at all.
      subject: subjects.get(request.requestId) ?? { status: "absent" as const, reason: relayProof.kind === "owner_handover_mail" ? "source_missing" as const : "not_in_summary" as const } })),
    kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(input.gmailMessageId),
    direction: "customer_inbound", occurredAt: input.receivedAt.toISOString(),
    sourceRef: { type: "email", id: input.gmailMessageId }, detail: { messageId: input.relay.messageId, relay: input.relay },
    // A pause set since the first look stops an attribution under the ticket lock; the catch-up relays the
    // mail again, without attribution while the pause lasts.
    assertFresh: async tx => {
      if (attribution !== "pending" && await relayPaused(tx)) throw Error("SAV_CASE_RELAY_PAUSED");
      await handover?.assertFresh(tx);
      await input.assertFresh(tx);
    },
  });
  // A proof above means the case could still wait when it was read: on a first relay or on a replay of a waiting mail, what comes back as the agent's was just moved.
  let settled = attribution !== "pending" && attribution.kind !== "hubspot_owner_verified" && (result.appended || attribution.kind === "hubspot_owner_read") && result.case.owner === "agent"
    ? await handBackIfOwnerMovedAfterCommit(result.case, attribution, input.deps) : result.case;
  // 16/11: « taken » only if the case really is the agent's now (a pause or a binding refused after the read leaves it waiting).
  if (ownerRule === "existing_ticket_taken" && settled.owner !== "agent") ownerRule = undefined;
  // A person owns the existing ticket: it stays theirs and the case leaves the wait for good (V2 never re-reads it), the reason in its journal.
  if (ownerRule === "existing_ticket_human_owner" && caseAwaitsV2Attribution(settled)) {
    try {
      settled = (await transitionCaseOwner({ caseId: settled.caseId, expectedVersion: settled.version, transition: "human_takeover", actor: { type: "system" },
        commandKey: `qualification-existing-ticket.${input.relay.messageId}`, reason: ownerRule, sourceRef: { type: "hubspot_object", id: input.ticketId } })).case;
    } catch { /* the case keeps waiting with the team, never attributed */ }
  }
  if (ownerRule) console.info("sav_v2_qualification_existing_ticket", { messageId: input.relay.messageId, ticketId: input.ticketId, reason: ownerRule, owner: settled.owner });
  return { caseId: settled.caseId, version: settled.version, created: result.created, appended: result.appended, owner: settled.owner, relay: input.relay.kind,
    admission: settled.admission && { target: settled.admission.target, reasons: settled.admission.reasons }, ...(ownerRule ? { existingTicket: ownerRule } : {}) };
}

/** What the relay decides admission from, for one mail: the current approved policy and V1's
 * requests, with the qualification port's proof where it covers them. The V2 owner port computes
 * the same thing before the case exists, so both decide alike. */
export async function relayAdmissionInput(input: { messageId: string; gmailMessageId: string; decision: Pick<SavIntakeDecision, "classification" | "requests">; confirmedTicket: boolean; deps: CaseBoundaryDeps; target?: CaseQualificationTarget }) {
  // SAV-117 review P1B, `SAV_V2_ENTRY_SMART=on` only: the historical admission policy is not read at all (the smart entry is decided without it, and every other
  // reading under the switch is the team's: sensitivity, identity and CRM need no policy). An unreadable policy then blocks no mail. Off: read first, as before.
  const policy = savV2EntrySmartOn(input.deps.env ?? process.env) ? null : input.deps.readAdmissionPolicy ? await input.deps.readAdmissionPolicy() : null;
  const requests = caseRequestsOpenedByIntake(input.decision, input.gmailMessageId, input.confirmedTicket);
  const proven = requests.length && input.deps.readQualification
    ? await input.deps.readQualification({ messageId: input.messageId, gmailMessageId: input.gmailMessageId, requests, ...(input.target ? { target: input.target } : {}) }) : null;
  return { admission: { policy, qualification: relayQualification(admissionQualificationFromIntake(input.decision, input.gmailMessageId), proven, requests) }, requests };
}
/** A qualification the smart entry read (`smart-entry-switch.ts`): decided without the historical policy. */
const smartQualification = (qualification: CaseAdmissionQualification) => qualification.requests.some(request => isSmartSupportProvenance(request.provenance));

/** Durable catch-up after a crash between V1 confirmation and the wake: the V1 records are
 * the source of truth, the wake is only a hint. Finds confirmed executions, and accepted
 * acknowledgements on a case's thread or ticket whose case has no event for that message yet.
 * A ticket-only acknowledgement checks the contact in HubSpot before recording the event.
 * Each relay is idempotent per (case, message). */
export async function sweepCaseRelays(options: { limit?: number; deps?: CaseBoundaryDeps } = {}) {
  const deps = options.deps ?? {};
  if (!savCaseRecordingEnabled(deps.env)) return { skipped: "recording_off" as const };
  const db = requireDb();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const noEvent = (caseId: unknown) => sql`not exists (select 1 from sav.case_events ev where ev.case_id = ${caseId} and ev.dedupe_key = 'inbound:' || ${savMessages.gmailMessageId})`;
  const env = deps.env ?? process.env;
  const retryLegacy = unifiedCaseEntryOn(env) && savV2EntrySmartOn(env) && !await relayPaused(db);
  const unrelayed = sql`${savCaseEvents.id} is null`;
  const confirmed = await db.select({ id: savIntakeExecutions.messageId }).from(savIntakeExecutions)
    .innerJoin(savMessages, eq(savMessages.id, savIntakeExecutions.messageId)).leftJoin(savCases, eq(savCases.ticketId, savIntakeExecutions.ticketId))
    .leftJoin(savCaseEvents, and(eq(savCaseEvents.caseId, savCases.id), eq(savCaseEvents.dedupeKey, sql`'inbound:' || ${savMessages.gmailMessageId}`)))
    .where(and(eq(savIntakeExecutions.state, "confirmed"), isNotNull(savIntakeExecutions.ticketId), eq(savMessages.direction, "inbound"), isNotNull(savMessages.gmailMessageId),
      retryLegacy ? or(unrelayed, currentLegacyRefusal()) : unrelayed))
    .orderBy(...(retryLegacy ? [desc(unrelayed)] : []), asc(savIntakeExecutions.updatedAt), asc(savIntakeExecutions.id)).limit(limit);
  const ticketAcknowledgements = savIntakeThreadAlwaysLinkEnabled(deps.env) || savIntakeZeroToValidateEnabled(deps.env);
  const onThread = sql`${savMessages.threadId} = any(${savCases.threadIds})`;
  const acknowledgementTarget = ticketAcknowledgements
    ? sql`${onThread} or exists(select 1 from sav.threads t where t.id = ${savMessages.threadId} and t.hubspot_ticket_id = ${savCases.ticketId})`
    : onThread;
  const acknowledgements = await db.select({ id: savMessages.id }).from(savMessages).innerJoin(savCases, acknowledgementTarget)
    .where(and(eq(savMessages.direction, "inbound"), isNotNull(savMessages.gmailMessageId), noEvent(savCases.id),
      sql`not exists (select 1 from sav.intake_executions e where e.message_id = ${savMessages.id} and e.ticket_id is not null)`,
      sql`exists (select 1 from sav.intake_runs r where r.message_id = ${savMessages.id} and r.state = 'observed')`,
      sql`${savMessages.receivedAt} >= (select min(ev.occurred_at) from sav.case_events ev where ev.case_id = ${savCases.id} and ev.kind = 'inbound_confirmed')`))
    .orderBy(asc(savMessages.receivedAt), asc(savMessages.id)).limit(limit);
  const outcome = { relayed: 0, unchanged: 0, recovered: 0, skipped: {} as Record<string, number>, failed: {} as Record<string, number> };
  for (const id of [...new Set([...confirmed, ...acknowledgements].map(row => row.id))]) {
    // One mail that cannot be relayed now (owner unread, qualification down, a pause set during it) must not
    // stop the others: it is counted by code and tried again on the next pass.
    let result: CaseRelayResult;
    try { result = await recordCaseAfterConfirmedIntake(id, deps); } catch (error) {
      const code = error instanceof Error && /^SAV_[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "unexpected";
      outcome.failed[code] = (outcome.failed[code] ?? 0) + 1;
      continue;
    }
    if ("skipped" in result) outcome.skipped[result.skipped] = (outcome.skipped[result.skipped] ?? 0) + 1;
    else if (result.appended) outcome.relayed++;
    else outcome.unchanged++;
  }
  // Ugo (4/11): a case already relayed that still waits for its owner (a read that failed, a pause, the owner set since). Its last V1-confirmed mail is relayed again: the store
  // appends no event and opens no request, the mail is not sent anywhere, and only the V2 owner read now moves the case. Without the reader, nothing is read and nothing moves.
  if (deps.readCreatedTicketOwner && v2HubspotOwnerId(deps.env) && !await relayPaused(db)) {
    // Random: a queue of cases a person holds must not starve the others behind a fixed order.
    const waiting = await db.select({ caseId: savCases.id, ticketId: savCases.ticketId }).from(savCases)
      .where(and(eq(savCases.owner, "human"), eq(savCases.phase, "handoff_pending"), eq(savCases.admissionTarget, "agent"))).orderBy(sql`random()`).limit(limit);
    for (const { caseId, ticketId } of waiting) {
      try {
        const current = await readCaseByTicket(ticketId);
        if (!current || !caseAwaitsV2Attribution(current)) continue;
        const events = await listCaseEvents(current.caseId);
        const confirmedRelay = (event: typeof events[number] | undefined) => {
          const relay = event?.kind === "inbound_confirmed" ? event.detail?.relay as CaseRelayProof | undefined : undefined;
          return relay?.kind === "intake_effects_confirmed" ? relay : undefined;
        };
        const messageId = unifiedCaseEntryOn(env) ? confirmedRelay(currentCaseMail(events, true))?.messageId
          : events.map(confirmedRelay).findLast(Boolean)?.messageId;
        if (!messageId) continue;
        // SAV-169: the same mail, refused at this very revision, is not read again (no smart entry, no log, no CRM read) until something it depends on changes.
        if (savV2SmartRequalifyOn(env) && await smartRefusalRemembered({ messageId, caseId: current.caseId, caseVersion: current.version }, env)) {
          outcome.skipped.smart_refusal_remembered = (outcome.skipped.smart_refusal_remembered ?? 0) + 1;
          continue;
        }
        const result = await recordCaseAfterConfirmedIntake(messageId, deps);
        if ("owner" in result && result.owner === "agent") outcome.recovered++;
      } catch (error) {
        const code = error instanceof Error && /^SAV_[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "unexpected";
        outcome.failed[code] = (outcome.failed[code] ?? 0) + 1;
        console.warn("sav_case_relay_recovery_failed", { caseId, errorCode: code });
      }
    }
  }
  return outcome;
}
