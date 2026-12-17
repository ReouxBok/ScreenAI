// SAV-139 (Ugo 25/11): fewer « À valider » without ever losing, misfiling or hiding a customer mail. Each rule has its own switch, read from the
// environment; only the exact value "on" enables it, anything else (absent included) keeps today's behaviour strictly.
//   SAV_INTAKE_SAFE_ARCHIVE      : a mail V1 saw WITHOUT any request may be archived in Gmail (never deleted, no HubSpot write) by the existing
//                                  routing (`SAV_INTAKE_ROUTING_MODE`, shadow records only), and only when every server check below passes. Adds the
//                                  phishing class and the customer-signal judgement to the routing field (a new launch configuration).
//   SAV_INTAKE_THREAD_ACK        : a thanks in a known thread (its ticket, or a V2 case) goes to that thread instead of « À valider » when only the
//                                  model's nature said « request » (no written request marker).
//   SAV_INTAKE_SUPPORT_DEFAULT   : « Quelle demande ? » on a real customer mail (routing class support, or a known contact with an unknown class) goes
//                                  to the support path. A thanks never does.
//                                  A finance or cancellation signal (V1 or routing) is never relaxed: it keeps today's path.
//   SAV_INTAKE_THREAD_TICKET_LINK: « Déjà couvert ? lequel ? » is answered by the open ticket of the mail's own Gmail thread, same contact.
// Pure: nothing here reads, writes or sends.
import { savEvidenceContains } from "../evidence-text";
import type { SavIntakeRoutingAnalysis } from "./routing-rules";

type Env = Partial<Record<string, string | undefined>>;
const on = (env: Env, key: string) => env[key] === "on";
export const savIntakeThreadAlwaysLinkEnabled = (env: Env = process.env) => on(env, "SAV_INTAKE_THREAD_ALWAYS_LINK");
export const savIntakeZeroToValidateEnabled = (env: Env = process.env) => on(env, "SAV_INTAKE_ZERO_TO_VALIDATE");
/** SAV-239 (Ugo 16/12): `SAV_INTAKE_ONE_OPEN_TICKET=on` (zero only): one interlocutor per customer (thread ticket, even created outside the Studio,
 * else the customer's open ticket). Anything else: main's ticket choice exactly. */
export const savIntakeOneOpenTicketEnabled = (env: Env = process.env) => savIntakeZeroToValidateEnabled(env) && on(env, "SAV_INTAKE_ONE_OPEN_TICKET");
/** Bumped on every change of the SAV-239 rule: with the setting « on » it enters the launch configuration (off keeps main's). */
export const SAV_INTAKE_ONE_OPEN_TICKET_REVISION = "sav-intake-one-open-ticket-2026-12-16.v1";
/** SAV-242 (Ugo 17/12, « impossible que ça se reproduise »): `SAV_INTAKE_NO_SILENT_END=on` (zero only): a V1 dossier never ends without a HubSpot
 * effect. A definitive CRM read failure or a dead end (attempts exhausted, blocked) gets the last resort: the thread's or the customer's newest open
 * ticket (« Nouveau », owner kept, note), else a team ticket without owner, with the real reason. Anything else: main exactly. */
export const savIntakeNoSilentEndEnabled = (env: Env = process.env) => savIntakeZeroToValidateEnabled(env) && on(env, "SAV_INTAKE_NO_SILENT_END");
export const savIntakeSafeArchiveEnabled = (env: Env = process.env) => on(env, "SAV_INTAKE_SAFE_ARCHIVE");
/** SAV-222 (Ugo 10/12): `SAV_INTAKE_NOISE_ARCHIVE_ZERO`. « off » (absent, anything else): origin/main exactly (wording v1, same hash and routing key).
 * « observe »: the decision of main; the mails the SAV-222 rule WOULD archive are logged (ids and codes only), judged on today's analysis (wording v1).
 * « on »: the SAV-222 rule and its guideline wording (v2, a new launch hash). Its engine part (a series of one sender) acts in zero mode only. */
export type SavIntakeNoiseArchiveZero = "off" | "observe" | "on";
export function savIntakeNoiseArchiveZero(env: Env = process.env): SavIntakeNoiseArchiveZero {
  const value = env.SAV_INTAKE_NOISE_ARCHIVE_ZERO;
  return value === "observe" || value === "on" ? value : "off";
}
/** SAV-235 (Ugo 15/12): `SAV_INTAKE_INTERNAL_FORWARD_ORIGIN`, temporary setting, to remove by 2027-01-31 at the latest (Ugo decides).
 * « off » (absent, anything else): origin/main exactly, nothing computed. « observe »: the relayed customer is read from the quote headers, the
 * team sender's Gmail authentication (dkim=pass and dmarc=pass) is read, and the outcome is stored and logged (closed codes, no address); the
 * decision is main's. « on »: an authenticated team member's relay is searched on the one customer it quotes, any doubt goes to the team as a
 * ticket without contact; an unauthenticated team sender keeps main's path. */
export type SavIntakeInternalForwardOrigin = "off" | "observe" | "on";
export function savIntakeInternalForwardOrigin(env: Env = process.env): SavIntakeInternalForwardOrigin {
  const value = env.SAV_INTAKE_INTERNAL_FORWARD_ORIGIN;
  return value === "observe" || value === "on" ? value : "off";
}
/** SAV-235 measurement: one closed outcome per mail of a team sender (`auth_failed` when Gmail did not authenticate it), never an address. */
export const SAV_INTAKE_INTERNAL_FORWARD_OUTCOMES = ["single", "none", "multiple", "direct_recipient", "auth_failed"] as const;
export type SavIntakeInternalForwardOutcome = typeof SAV_INTAKE_INTERNAL_FORWARD_OUTCOMES[number];
export const savIntakeInternalForwardOutcome = (relayed: { state: "single" | "none" | "multiple" | "direct_recipient"; authenticated: boolean }): SavIntakeInternalForwardOutcome =>
  relayed.authenticated ? relayed.state : "auth_failed";
export function savIntakeInternalForwardLogLine(mode: Exclude<SavIntakeInternalForwardOrigin, "off">, messageId: string,
  relayed: { state: "single" | "none" | "multiple" | "direct_recipient"; authenticated: boolean; authCause?: string }) {
  return JSON.stringify({ event: "sav_intake_internal_forward", revision: SAV_INTAKE_INTERNAL_FORWARD_REVISION, mode, messageId,
    outcome: savIntakeInternalForwardOutcome(relayed), headerOutcome: relayed.state, authenticated: relayed.authenticated,
    ...(relayed.authenticated ? {} : { authCause: relayed.authCause ?? "unreadable" }) });
}
/** Offline count per outcome (and per header outcome with or without authentication) of stored or logged records. */
export function summarizeSavIntakeInternalForward(records: readonly { outcome: SavIntakeInternalForwardOutcome; headerOutcome: string }[]) {
  const outcomes = Object.fromEntries(SAV_INTAKE_INTERNAL_FORWARD_OUTCOMES.map(outcome => [outcome, 0])) as Record<SavIntakeInternalForwardOutcome, number>;
  const authFailedByHeader: Record<string, number> = {};
  for (const record of records) {
    outcomes[record.outcome] += 1;
    if (record.outcome === "auth_failed") authFailedByHeader[record.headerOutcome] = (authFailedByHeader[record.headerOutcome] ?? 0) + 1;
  }
  return { total: records.length, outcomes, authFailedByHeader };
}
/** Bumped on every change of the relayed-customer rule: with the setting « on » it enters the launch configuration (off and observe keep main's). */
export const SAV_INTAKE_INTERNAL_FORWARD_REVISION = "sav-intake-internal-forward-2026-12-15.v2";
/** 30/11 (Ugo): with `SAV_INTAKE_ZERO_TO_VALIDATE=on`, an unknown sender gets the identification email again, and a mail whose support is only V1's
 * default goes to the routing (Sacha/Nathan) when the model's routing class says so with high confidence. Off: SAV-164 exactly. */
export const savIntakeIdentifyAndRouteEnabled = (env: Env = process.env) => savIntakeZeroToValidateEnabled(env) && on(env, "SAV_INTAKE_IDENTIFY_AND_ROUTE");
/** 30/11 (Ugo: « l'agent de tri doit être beaucoup plus strict sur les réponses automatiques »), zero only: an automatic reply the model reads as such
 * with high confidence (`notification_auto`, or `acknowledgement` with an automatic-reply marker of the stored headers or subject), with no request and
 * no written request marker, ends as an acknowledgement without a ticket instead of « Demande à qualifier ». Off: today's path exactly. */
export const savIntakeAutoReplyStrictEnabled = (env: Env = process.env) => savIntakeZeroToValidateEnabled(env) && on(env, "SAV_INTAKE_AUTO_REPLY_STRICT");
const AUTO_REPLY_SUBJECT = /^\s*(?:r[ée]ponse automatique|automatic reply|auto(?:matic)?[- ]?reply|autoreply|out of (?:the )?office|absente? du bureau|absence|abwesenheit|abwesend|respuesta autom[aá]tica|risposta automatica)\b/iu;
/** An automatic-reply marker from stored Gmail facts only (never the body): an RFC 3834 `Auto-Submitted` other than `no`, an `X-Autoreply` or
 * `X-Autorespond` header, or a subject that opens with an automatic-reply prefix. */
export function savIntakeAutoReplyMarker(headers: unknown, subject?: string | null) {
  const value = (name: string) => {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return "";
    const raw = (headers as Record<string, unknown>)[name];
    return typeof raw === "string" ? raw.trim().toLowerCase() : "";
  };
  const submitted = /^([a-z-]+)/.exec(value("auto-submitted"))?.[1];
  return Boolean(submitted && submitted !== "no") || Boolean(value("x-autoreply")) || Boolean(value("x-autorespond"))
    || AUTO_REPLY_SUBJECT.test(subject ?? "");
}
/** Bumped on every wording change of the safe-archive guideline: it enters the launch hash with the switch on. */
export const SAV_INTAKE_SAFE_ARCHIVE_REVISION = "sav-intake-safe-archive-2026-11-25.v1";
/** SAV-222: the wording of `SAV_INTAKE_NOISE_ARCHIVE_ZERO=on` (finance line, customer signal, nature, supplier invoices). */
export const SAV_INTAKE_NOISE_ARCHIVE_REVISION = "sav-intake-safe-archive-2026-12-09.v2";
/** The safe-archive wording revision of this environment: v2 only with the noise archive « on ». */
export const savIntakeSafeArchiveRevision = (env: Env = process.env) => savIntakeNoiseArchiveZero(env) === "on" ? SAV_INTAKE_NOISE_ARCHIVE_REVISION : SAV_INTAKE_SAFE_ARCHIVE_REVISION;
/** SAV-222: every known revision, so that an execution committed under either (the setting switched on, then off, or the reverse) is still resumed. */
export const SAV_INTAKE_SAFE_ARCHIVE_REVISIONS = [SAV_INTAKE_SAFE_ARCHIVE_REVISION, SAV_INTAKE_NOISE_ARCHIVE_REVISION];

/** Engine switches and the per-mail thread facts they need (runtime facts, never model output). Absent: today's engine. */
export type SavIntakeToValidatePolicy = {
  /** Look the sender up in HubSpot when V1 sees no classifiable request (safe archive and support default need it). */
  senderLookup?: true;
  threadAck?: true;
  supportDefault?: true;
  threadTicketLink?: true;
  threadAlwaysLink?: true;
  zeroToValidate?: true;
  /** `SAV_INTAKE_IDENTIFY_AND_ROUTE=on` (zero only). */
  identifyAndRoute?: true;
  /** Set after the bounded CRM retry sequence, never from the model. */
  crmRetriesExhausted?: true;
  liveRouting?: true;
  deliveryReport?: true;
  sourceSubject?: string;
  /** The HubSpot ticket stored on the mail's Gmail thread (null: none). */
  threadTicketId?: string | null;
  /** A V2 case owns the thread or its ticket. */
  threadV2Case?: true;
  /** SAV_INTAKE_TICKET_DECIDE (phase 3). */
  ticketDecide?: true;
  /** `SAV_INTAKE_AUTO_REPLY_STRICT=on` (zero only). */
  autoReplyStrict?: true;
  /** `savIntakeAutoReplyMarker` on the stored headers and subject of this mail (absent: none). */
  autoReplyMarker?: true;
  /** SAV-239: `SAV_INTAKE_ONE_OPEN_TICKET=on` (zero only). */
  oneOpenTicket?: true;
  /** SAV-222: `SAV_INTAKE_NOISE_ARCHIVE_ZERO` when not off (absent: off, main's engine). */
  noiseArchive?: "observe" | "on";
  /** SAV-242: `SAV_INTAKE_NO_SILENT_END=on` (zero only). */
  noSilentEnd?: true;
  /** SAV-242: set by the runtime on the one last-resort claim of a mail (the reason, in French, for the team's note); never from the model. */
  lastResort?: string;
};
export function savIntakeToValidatePolicy(env: Env, facts: { threadTicketId?: string | null; threadV2Case?: boolean; deliveryReport?: boolean; sourceSubject?: string; autoReplyMarker?: boolean } = {}): SavIntakeToValidatePolicy | undefined {
  const safeArchive = savIntakeSafeArchiveEnabled(env), supportDefault = on(env, "SAV_INTAKE_SUPPORT_DEFAULT");
  const threadAlwaysLink = savIntakeThreadAlwaysLinkEnabled(env), zeroToValidate = savIntakeZeroToValidateEnabled(env);
  const threadAck = on(env, "SAV_INTAKE_THREAD_ACK"), threadTicketLink = !threadAlwaysLink && on(env, "SAV_INTAKE_THREAD_TICKET_LINK");
  // The routing field (class, customer signal) exists only with the routing on: no HubSpot lookup without it.
  const routingOn = env.SAV_INTAKE_ROUTING_MODE === "shadow" || env.SAV_INTAKE_ROUTING_MODE === "live";
  const ticketDecide = on(env, "SAV_INTAKE_TICKET_DECIDE");
  if (!safeArchive && !supportDefault && !threadAck && !threadTicketLink && !ticketDecide && !threadAlwaysLink && !zeroToValidate) return undefined;
  const ticketId = facts.threadTicketId && /^\d{1,30}$/.test(facts.threadTicketId) ? facts.threadTicketId : null;
  return { ...((safeArchive || supportDefault) && routingOn ? { senderLookup: true as const } : {}), ...(threadAck ? { threadAck: true as const } : {}),
    ...(supportDefault ? { supportDefault: true as const } : {}), ...(threadTicketLink ? { threadTicketLink: true as const } : {}), ...(ticketDecide ? { ticketDecide: true as const } : {}),
    ...(threadAlwaysLink ? { threadAlwaysLink: true as const } : {}), ...(zeroToValidate ? { zeroToValidate: true as const } : {}),
    ...(zeroToValidate && env.SAV_INTAKE_ROUTING_MODE === "live" ? { liveRouting: true as const } : {}),
    ...(savIntakeIdentifyAndRouteEnabled(env) ? { identifyAndRoute: true as const } : {}),
    ...(savIntakeAutoReplyStrictEnabled(env) ? { autoReplyStrict: true as const, ...(facts.autoReplyMarker ? { autoReplyMarker: true as const } : {}) } : {}),
    ...(savIntakeOneOpenTicketEnabled(env) ? { oneOpenTicket: true as const } : {}),
    ...(savIntakeNoSilentEndEnabled(env) ? { noSilentEnd: true as const } : {}),
    ...(savIntakeNoiseArchiveZero(env) !== "off" ? { noiseArchive: savIntakeNoiseArchiveZero(env) as "observe" | "on" } : {}),
    ...(facts.deliveryReport ? { deliveryReport: true as const } : {}),
    ...(facts.sourceSubject ? { sourceSubject: facts.sourceSubject } : {}),
    threadTicketId: ticketId, ...(facts.threadV2Case ? { threadV2Case: true as const } : {}) };
}

export type SavIntakeSenderContact = "none" | "known" | "unknown";
/** HubSpot answer for the sender's address: none only for a complete search with no contact; any doubt is unknown. */
export function savIntakeSenderContact(result: { status: string; data: readonly { emails: readonly string[] }[] }, address: string): SavIntakeSenderContact {
  if (result.status !== "complete") return "unknown";
  const wanted = address.trim().toLowerCase();
  if (result.data.some(contact => contact.emails.some(email => email.trim().toLowerCase() === wanted))) return "known";
  return result.data.length ? "unknown" : "none";
}

/** Deterministic veto, in the safe direction only (it can keep a mail, never archive one): the product's name in the text, the subject or the sender's address. */
export function savIntakeMentionsProduct(text: string, fromEmail: string, subject = "") {
  return /limova/iu.test(text) || /limova/iu.test(fromEmail) || /limova/iu.test(subject);
}
/** The model's « no customer signal » is accepted only with a quote that is an exact excerpt of the current authored text. */
export function savIntakeCustomerSignalAbsenceVerified(routing: Pick<SavIntakeRoutingAnalysis, "customerSignal" | "customerSignalQuote"> | null | undefined, currentText: string) {
  const quote = routing?.customerSignalQuote?.trim();
  return routing?.customerSignal === false && Boolean(quote) && quote!.length >= 8 && savEvidenceContains(currentText, quote!);
}

export type SavIntakeSafeArchiveFacts = Readonly<{
  /** V1's plan saw no request at all (zero, or only « other »), and asked only for its classification. */
  noRequest: boolean;
  /** The mail carries an attachment V1 did not read (absent: none). Never archived then, except a delivery report below. */
  unreadAttachment?: boolean;
  /** SAV-92's noise verdict on THIS message: strong noise for a delivery status report or a mailer-daemon non-delivery (absent: no). */
  deliveryReport?: boolean;
  /** « limova » appears only inside @limova.ai addresses: of the text, subject and sender (main: a bounce of our own mail); under SAV-222's rule, of the
   * text or subject only (a « sent to contact@limova.ai » footer), never with a sender of our domain. Absent: no. */
  productMentionAddressOnly?: boolean;
  sender: SavIntakeSenderContact;
  productMention: boolean;
  customerSignalAbsenceVerified: boolean;
  /** SAV-222: V1 found no request at all and the reader called the mail a newsletter or an information (absent: no). With an archive class of high
   * confidence and a verified « no customer signal », the model's judgement then decides: the sender's HubSpot contact and the product's name no
   * longer keep the mail. */
  modelNoise?: boolean;
  /** SAV-222: the sender's own address is of our domain (a colleague, a forward): never archived on the model's judgement (absent: no). */
  ownDomainSender?: boolean;
  /** SAV-222: built under the noise-archive rule (`SAV_INTAKE_NOISE_ARCHIVE_ZERO` on, or its observation). Absent: main's facts and main's refusal. */
  noiseArchive?: true;
}>;
/** SAV-222: the reader's natures that describe a mail without anything to answer. */
const NOISE_NATURES: readonly string[] = ["newsletter", "information"];
export const savIntakeNoiseNature = (nature: string | null | undefined) => NOISE_NATURES.includes(nature ?? "");
const NO_REQUEST_REASONS: readonly string[] = ["classification_incomplete", "other_rule_not_applicable"];
const ARCHIVE_ONLY: readonly string[] = ["demarchage", "notification_auto", "phishing"];
const DELIVERY_REASONS: readonly string[] = ["SAV_NOISE_DELIVERY_STATUS", "SAV_NOISE_MAILER_DAEMON"];
/** True only when SAV-92's stored verdict is about this very message, is strong noise, and names a delivery report (observe or on). Never the
 * sender's name alone: the filter's own rules require the report header or the non-delivery wording. */
export function savIntakeDeliveryReport(noise: { messageId?: string; verdict?: string; strength?: string | null; reason?: string | null } | null | undefined, messageId: string) {
  return Boolean(noise && noise.messageId === messageId && noise.verdict === "noise" && noise.strength === "strong" && noise.reason && DELIVERY_REASONS.includes(noise.reason));
}
const OWN_ADDRESS = /[\p{L}\p{N}._%+-]+@limova\.ai\b/giu;
const addressOnly = (...values: string[]) => values.some(v => /limova/iu.test(v)) && values.every(v => !/limova/iu.test(v.replace(OWN_ADDRESS, " ")));

/** The facts of one analysed mail, from its stored plan, message and routing field; null when the plan or message is missing. */
export function savIntakeSafeArchiveFacts(input: {
  /** Set by the runtime from `savIntakeDeliveryReport` (absent: false). */
  deliveryReport?: boolean;
  plan: { decision: { requests: readonly { kind: string }[]; disposition: { kind: string; reasons?: readonly string[] }; evidence?: readonly { id: string; source: string }[] };
    senderContact?: SavIntakeSenderContact } | null | undefined;
  message: { currentText: string; fromEmail: string; subject?: string | null; unreadAttachments?: readonly unknown[]; attachmentInputs?: readonly { sourceId: string }[] } | null | undefined;
  routing: SavIntakeRoutingAnalysis | null | undefined;
  /** SAV-222: the reader's `nature` of this mail (absent: unknown, never noise). */
  nature?: string | null;
  /** SAV-222: build the facts of the noise-archive rule. Absent: main's facts exactly (no nature read, the sender's address counts in « address only »). */
  noiseArchive?: boolean;
}): SavIntakeSafeArchiveFacts | null {
  const { plan, message } = input;
  if (!plan || !message) return null;
  const disposition = plan.decision.disposition;
  // An attachment counts as read only when V1 kept its analysed observation as evidence.
  const read = new Set((plan.decision.evidence ?? []).filter(e => e.source === "current_attachment").map(e => e.id));
  const unreadAttachment = Boolean(message.unreadAttachments?.length) || (message.attachmentInputs ?? []).some(input => !read.has(input.sourceId));
  // A delivery report's returned copy is an unread file, which V1 reports as an incomplete history: only then is that reason admitted.
  const admitted = input.deliveryReport && unreadAttachment ? [...NO_REQUEST_REASONS, "history_incomplete"] : NO_REQUEST_REASONS;
  const noRequest = disposition.kind === "collect_context" && (disposition.reasons ?? []).every(reason => admitted.includes(reason))
    && plan.decision.requests.every(request => request.kind === "other");
  // SAV-222: a sender of our own domain (a colleague's forward) never counts as « our address only ».
  const noise = input.noiseArchive === true;
  const ownDomainSender = noise && /limova/iu.test(message.fromEmail);
  const ownAddressOnly = noise ? !ownDomainSender && addressOnly(message.currentText, message.subject ?? "") : addressOnly(message.currentText, message.subject ?? "", message.fromEmail);
  const modelNoise = noise && noRequest && !plan.decision.requests.length && savIntakeNoiseNature(input.nature);
  return { noRequest, ...(noise ? { noiseArchive: true as const } : {}), ...(modelNoise ? { modelNoise } : {}), ...(ownDomainSender ? { ownDomainSender } : {}), ...(unreadAttachment ? { unreadAttachment } : {}), ...(input.deliveryReport ? { deliveryReport: true } : {}),
    ...(ownAddressOnly ? { productMentionAddressOnly: true } : {}), sender: plan.senderContact ?? "unknown", productMention: savIntakeMentionsProduct(message.currentText, message.fromEmail, message.subject ?? ""),
    customerSignalAbsenceVerified: savIntakeCustomerSignalAbsenceVerified(input.routing, message.currentText) };
}

/**
 * For a plan V1 left collecting context: null when the mail may go on to the routing's thread checks (then only to the archive), otherwise the reason
 * it keeps today's path. Without the switch (facts absent) it is exactly today's `v1_collect_context`.
 */
export function savIntakeSafeArchiveRefusal(facts: { model: SavIntakeRoutingAnalysis | null; safeArchive?: SavIntakeSafeArchiveFacts }): string | null {
  const safe = facts.safeArchive, model = facts.model;
  if (!safe || !safe.noRequest) return "v1_collect_context";
  if (!model) return "model_routing_missing";
  if (!ARCHIVE_ONLY.includes(model.class)) return "v1_collect_context";
  if (model.confidence !== "high") return `confidence_${model.confidence}`;
  // A delivery report (SAV-92) lifts two checks only, for a high-confidence automatic notification: its returned copy, and our own addresses
  // (SAV-222's rule lifts the second one for every mail).
  const bounce = safe.deliveryReport === true && model.class === "notification_auto";
  if (safe.unreadAttachment && !bounce) return "safe_archive_unread_attachment";
  if (!safe.noiseArchive) {
    if (safe.sender !== "none") return `safe_archive_sender_${safe.sender}`;
    if (safe.productMention && !(bounce && safe.productMentionAddressOnly)) return "safe_archive_product_mention";
  } else if (safe.modelNoise) {
    // SAV-222 (Ugo 09/12, « c'est du bon sens »): the model judged it noise; only our own domain as sender keeps it here.
    if (safe.ownDomainSender) return "safe_archive_own_domain_sender";
  } else {
    if (safe.sender !== "none") return `safe_archive_sender_${safe.sender}`;
    // SAV-222 (Ugo 09/12): our own address alone (« Cet email a été envoyé à contact@limova.ai ») is not a mention of the product; any other « limova » is.
    if (safe.productMention && !safe.productMentionAddressOnly) return "safe_archive_product_mention";
  }
  if (!safe.customerSignalAbsenceVerified) return "safe_archive_customer_signal";
  return null;
}

/** SAV-222: every earlier message of the thread is an inbound mail from the current sender's own address (a series of notifications or mailings from
 * one sender): no mail of ours, no other participant. Only then may a mail the model judged noise be archived beyond the thread's first message. */
export function savIntakeSameSenderThread(rows: readonly { id: string; direction: string; fromEmail: string }[], messageId: string, fromEmail: string) {
  const sender = fromEmail.trim().toLowerCase();
  return rows.some(row => row.id === messageId) && rows.every(row => row.id === messageId || row.direction === "inbound" && row.fromEmail.trim().toLowerCase() === sender);
}

/** Routing classes that let « Quelle demande ? » default to support: the model's own support class, or, for a known contact's first mail of a thread
 * without a ticket only, an unknown class.
 * A thanks never becomes a support ticket (it may close a finance or cancellation exchange): outside a known thread it keeps today's path.
 * Finance, cancellation, mixed and every outside class keep today's path. */
export function savIntakeSupportDefaultApplies(routing: Pick<SavIntakeRoutingAnalysis, "class"> | null | undefined, sender: SavIntakeSenderContact, firstMailWithoutTicket = false) {
  if (!routing) return false;
  if (routing.class === "support") return true;
  return firstMailWithoutTicket && sender === "known" && routing.class === "unknown";
}

/** SAV-222: the finance class line of the routing guideline with the switch on: finance is a Limova customer's own billing with Limova, never an invoice
 * Limova receives from its own supplier (notification_auto). Off, the routing guideline keeps its line unchanged. */
export function savIntakeSafeArchiveFinanceLine() {
  return "- finance: a Limova customer's own billing with Limova: invoice, payment, refund, billing error, VAT, receipt. Every payment, invoice, failed charge, card or direct debit (prélèvement) notification about a Limova customer's payment to Limova is finance, even when a machine sent it (Stripe, a bank, a payment provider): never notification_auto. An invoice, receipt or payment notice Limova receives from one of its own suppliers (a software, tool or service Limova pays for) is notification_auto, not finance.";
}

/** Safe-archive guideline lines (added to the routing guideline with the switch on). Examples are invented and generic. SAV-222: `noiseArchive`
 * (`SAV_INTAKE_NOISE_ARCHIVE_ZERO=on`) gives the v2 wording; absent, the v1 wording of main exactly. */
export function savIntakeSafeArchiveGuideline(noiseArchive = false) {
  if (!noiseArchive) return [PHISHING_LINE,
    "CUSTOMER SIGNAL: also return `customerSignal` (boolean). true when the CURRENT message shows anything a Limova customer could need: it names Limova or its assistant, an account, a subscription, an invoice or a payment with us, a problem, or a question about the product; or when you are unsure. false only for a mail with none of these (an advertisement, a newsletter, a delivery report, a phishing attempt). With false, `customerSignalQuote` must copy verbatim a short passage (at least a few words) of the current message that shows what kind of mail it is (for example an unsubscribe line, the delivery-failure sentence, the offer). Never false for a mail that has a request.",
  ].join("\n");
  return [
    PHISHING_LINE,
    "CUSTOMER SIGNAL: also return `customerSignal` (boolean). true only when the sender asks something of Limova as a customer: their own account, subscription, invoice or payment WITH Limova, a problem, or a question about the product; or when you are unsure. A newsletter, a promotion, a prospecting mail or a platform notification that merely names Limova (as its target, its recipient, an address of ours, or a workspace name) is NOT a customer signal: false. false also for a delivery report, a phishing attempt or an invoice Limova receives from its own supplier. With false, `customerSignalQuote` must copy verbatim a short passage (at least a few words) of the current message that shows what kind of mail it is (for example an unsubscribe line, the delivery-failure sentence, the offer). Never false for a mail that has a request.",
    "NATURE OF UNSOLICITED MAIL (this also applies to `nature`): unsolicited prospecting, advertising or a promotional offer addressed to Limova (even naming Limova in its subject or inviting a reply, a call or a click) is nature = newsletter with no request; an automatic platform notification or alert (a chat tool, a store, a service) is nature = information with no request; keep indeterminate only when you really cannot tell what kind of mail it is. A real question to Limova inside such a mail is still a request.",
    "SUPPLIER INVOICES (this also applies to `nature` and the request kinds): an invoice, receipt or payment notice that Limova RECEIVES from one of its own suppliers (a software, tool or service Limova pays for, e.g. a design tool's monthly invoice or a hosting receipt) is not a request of a Limova customer: nature = information, no request (never a finance request), routing class notification_auto. A Limova customer writing about their own billing with Limova stays finance. The « Rules » line about an invoice or a subscription concerns Limova's customers only, never these supplier invoices.",
  ].join("\n");
}

const PHISHING_LINE = "- phishing: a fraudulent message trying to obtain credentials, a payment or a click by imitating a bank, a platform, a lawyer, a court, an authority or Limova itself (fake security alert, fake legal notice with a link or an attachment to open, fake invoice to pay). Ex: « Votre compte sera suspendu, confirmez vos identifiants ici ».";

// ---------- SAV-139 phase 3 ----------
//   SAV_INTAKE_CITATION_REPAIR       : a citation the server refuses (request anchored outside the current mail, unproven registration, quote not found)
//                                      gets ONE repair call naming the failed check, instead of the same cached answer refused on every attempt. The
//                                      server checks the new answer exactly as before: a quote absent from the mail is never accepted. New launch hash.
//   SAV_INTAKE_BOUNDED_CONVERSATION  : the simple reader sends the latest messages of a long thread (bounded), never the whole thread. New launch hash.
//   SAV_INTAKE_TICKET_DECIDE         : « quel ticket ? »: exactly one open ticket judged the same is linked. Finance and cancellation keep today's path.
export const savIntakeCitationRepairEnabled = (env: Env = process.env) => on(env, "SAV_INTAKE_CITATION_REPAIR");
export const SAV_INTAKE_CITATION_REPAIR_REVISION = "sav-intake-citation-repair-2026-11-25.v1";
export const savIntakeBoundedConversationEnabled = (env: Env = process.env) => on(env, "SAV_INTAKE_BOUNDED_CONVERSATION");
export const SAV_INTAKE_BOUNDED_CONVERSATION_REVISION = "sav-intake-bounded-conversation-2026-11-25.v1";
/** Messages of the thread sent to the simple reader with the bound on (the newest ones, plus any message a continuation must cite). */
export const SAV_INTAKE_CONVERSATION_MAX = 12;

const CITATION_HINTS: Readonly<Record<string, string>> = {
  wrong_anchor_source: "Every request must cite the CURRENT message. A request that only appears in an earlier message or in the quoted part of the thread is not a request of this mail: describe what the current message asks, and return no request only if the current message itself asks nothing; never drop a finance or cancellation request.",
  registration_source_invalid: "Return `registration` only for an address the sender states in the CURRENT message as their own Limova account, with a quote copied verbatim from the current message that contains it. Otherwise omit `registration` (never the address of another person).",
  excerpt_not_in_source: "Copy every quote verbatim from its source (same words, accents and punctuation), or omit the optional field.",
  unknown_anchor: "Use only the quote identifiers offered in the citation catalogue.",
  ambiguous_quote_format: "Cite with the offered quote identifier only, never with a free-text quote.",
  unknown_source: "Cite only the sources offered in this request.",
};
/** The repair line naming the refused check; null for a refusal that is not a citation (then today's repair only). */
export function savIntakeCitationRepairText(failure: { reason: string; path: string } | undefined): string | null {
  const hint = failure ? CITATION_HINTS[failure.reason] : undefined;
  if (!failure || !hint) return null;
  const path = failure.path.replace(/[^A-Za-z0-9_.[\]-]/g, "").slice(0, 120);
  return `\nCITATION REPAIR v1: the server refused your previous answer (${failure.reason} at ${path}). ${hint} Every other rule still applies; never invent a fact or a quote.`;
}

/** The newest messages of a thread, oldest first, plus the thread's first inbound message and the messages that must stay citable; and how many
 * were left out. */
export function savIntakeBoundConversation<T extends { id: string; direction?: string }>(conversation: readonly T[], keepIds: readonly (string | undefined)[], max = SAV_INTAKE_CONVERSATION_MAX) {
  if (conversation.length <= max) return { messages: [...conversation], omitted: 0 };
  const keep = new Set([...keepIds, conversation.find(m => m.direction === "inbound")?.id].filter((id): id is string => Boolean(id)));
  const newest = new Set(conversation.slice(-max).map(m => m.id));
  const messages = conversation.filter(m => newest.has(m.id) || keep.has(m.id));
  return { messages, omitted: conversation.length - messages.length };
}

/** « Quel ticket ? » with SAV_INTAKE_TICKET_DECIDE: decides the comparison when the model's own judgement is unambiguous. Mutates the assessment and
 * returns true when it decided: exactly one open or new ticket judged `same` (every other ticket becomes `different`). */
export function savIntakeDecideTicketChoice(assessment: { investigationComplete: boolean; tickets: { ticketId: string; relation: string }[] },
  stageOf: (ticketId: string) => string | undefined): boolean {
  if (!assessment.tickets.length) return false;
  const openSame = assessment.tickets.filter(t => t.relation === "same" && ["open", "new"].includes(stageOf(t.ticketId) ?? ""));
  if (openSame.length === 1) {
    for (const match of assessment.tickets) if (match !== openSame[0]) match.relation = "different";
    assessment.investigationComplete = true;
    return true;
  }
  // Review 2: an incomplete comparison is never completed here (every ticket « different » with an unfinished reading could duplicate a ticket).
  return false;
}
