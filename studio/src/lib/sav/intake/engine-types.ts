import { z } from "zod";
import { savAttachmentObservationSchema, savAttachmentReasonSchema } from "../attachment-contract";
import { intakeOperatorInformationSchema } from "./operator-information-contract";
import { savAckClosureAnalysisSchema } from "./ack-closure-rules";
import { savIntakeRoutingAnalysisSchema } from "./routing-rules";
import type { SavIntakeDecision, SavIntakeMutation } from "./contract";

const id = z.string().regex(/^\d{1,30}$/);
const ref = z.string().min(1).max(200);
export const intakeMessageSchema = z.object({
  id: z.uuid(), threadId: z.uuid(), receivedAt: z.iso.datetime(),
  fromEmail: z.email(), toEmails: z.array(z.email()).min(1).max(30),
  // Transport must provide the current authored part, not quoted history/signatures.
  currentText: z.string().max(100_000), contentComplete: z.boolean(),
  direction: z.enum(["inbound", "outbound"]),
  standaloneAuthoredLine: z.literal(true).optional(),
  forwardedQuoteOnly: z.literal(true).optional(),
  operatorInformation: intakeOperatorInformationSchema.optional(),
  attachmentInputs: z.array(z.object({ sourceId: ref, fileHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(3).optional(),
  // Files of a complete text that were NOT read (unsupported type, too large, invalid).
  // Never content: the reader must judge whether the written request suffices without them.
  unreadAttachments: z.array(z.object({ sourceId: ref, reason: savAttachmentReasonSchema }).strict()).min(1).max(20).optional(),
}).strict();
export type IntakeMessage = z.infer<typeof intakeMessageSchema>;
export const intakeContactSchema = z.object({ id, emails: z.array(z.email()).min(1).max(50), createdAt: z.iso.datetime().optional() }).strict();
export type IntakeContact = z.infer<typeof intakeContactSchema>;
export const intakeAssociationSchema = z.object({
  fromContactId: id, toContactId: id, typeId: z.number().int().nonnegative(),
  category: z.enum(["HUBSPOT_DEFINED", "USER_DEFINED"]),
}).strict();
export type IntakeAssociation = z.infer<typeof intakeAssociationSchema>;
export const intakeTicketSchema = z.object({
  id, contactIds: z.array(id).min(1).max(50),
  stage: z.enum(["new", "open", "closed", "unknown"]),
  createdAt: z.iso.datetime().optional(), closedAt: z.iso.datetime().optional(),
  ownerId: id.nullable().optional(), subject: z.string().max(2000), content: z.string().max(100_000),
}).strict();
export type IntakeTicket = z.infer<typeof intakeTicketSchema>;
export const intakeHistorySchema = z.array(z.object({
  id: ref, kind: z.enum(["note", "email", "stage"]), text: z.string().max(100_000), at: z.iso.datetime(),
}).strict()).max(100);
export type IntakeHistory = z.infer<typeof intakeHistorySchema>;
export type ReadResult<T> = { status: "complete" | "partial" | "failed"; data: T; observedAt: string; reconstructedAsOf?: string; failureCode?: string };
export const messageAnalysisSchema = z.object({
  messageId: z.uuid(),
  nature: z.enum(["request", "newsletter", "information", "indeterminate"]).optional(),
  requests: z.array(z.object({
    id: ref, kind: z.enum(["support", "finance", "cancellation", "partnership", "commercial", "investor", "other", "acknowledgement", "unknown"]),
    // All intentions must be supported by the CURRENT authored message.
    currentMessageId: z.uuid(),
    originMessageId: z.uuid().optional(),
  }).strict()).max(15),
  attachmentObservations: z.array(savAttachmentObservationSchema).max(3).optional(),
  imageRequirements: z.array(z.object({ sourceId: ref, fileHash: z.string().regex(/^[a-f0-9]{64}$/),
    role: z.enum(["accessory", "required", "unknown"]), textQuote: z.string().min(1).max(2000).optional() }).strict()).max(3).optional(),
  unreadAttachmentRequirements: z.array(z.object({ sourceId: ref, role: z.enum(["accessory", "required", "unknown"]),
    textQuote: z.string().min(1).max(2000).optional() }).strict()).max(20).optional(),
  registration: z.object({ address: z.email(), sourceMessageId: z.uuid(), quote: z.string().min(1).max(2000) }).strict().optional(),
  ticketSummary: z.object({ title: z.string().trim().default(""), description: z.string().trim().min(1).max(100_000), requestIds: z.array(ref).max(15).optional() }).strict().optional(),
  /** SAV-95: the model's closure decision on an acknowledgement, requested only when `SAV_ACK_CLOSE=on` (absent otherwise, and on every older record). */
  ackClosure: savAckClosureAnalysisSchema.optional(),
  /** V1 routing (23/11): the model's dossier-level routing class, requested only when `SAV_INTAKE_ROUTING_MODE` is shadow or live (absent otherwise, and on every older record). */
  routing: savIntakeRoutingAnalysisSchema.optional(),
}).strict();
export type MessageAnalysis = z.infer<typeof messageAnalysisSchema>;
export const issueAssessmentSchema = z.object({
  investigationComplete: z.boolean(),
  tickets: z.array(z.object({
    ticketId: id, relation: z.enum(["same", "different", "partial", "unknown"]),
    requestIds: z.array(ref).max(16), evidenceIds: z.array(ref).min(1).max(100),
  }).strict()).max(20),
}).strict();
export type IssueAssessment = z.infer<typeof issueAssessmentSchema>;
export const identityAssessmentSchema = z.object({
  kind: z.enum(["unique", "equivalent", "unknown"]), investigationComplete: z.boolean(),
  contactIds: z.array(id).max(10), evidenceIds: z.array(ref).min(1).max(95),
}).strict();
export type IdentityAssessment = z.infer<typeof identityAssessmentSchema>;
export type IntakeEvidence = SavIntakeDecision["evidence"][number];
export type PrivateResource = { resourceId: string; revisionId: string; sha256: string };
export type EnginePolicy = {
  relationRevision: string;
  admittedRelations: Array<{ typeId: number; category: IntakeAssociation["category"] }>;
  resources: {
    identification?: PrivateResource; registrationNotFound?: PrivateResource;
    multiTicketWarning?: PrivateResource & { text: string };
    partnership?: PrivateResource; commercial?: PrivateResource; investor?: PrivateResource;
    /** SAV-235: the approved identification email for a customer a team member relayed (its own opening). Absent: the team, nothing sent. */
    forwardedIdentification?: PrivateResource;
  };
  // Server-qualified rules and operator overrides are inputs, never inferred from a brand keyword.
  otherRuleStatus?: "catalogue_unavailable" | "not_applicable" | "evidence_unavailable";
  /** SAV-90: per-mail runtime evidence, never configuration. The stored quoted part of the current mail
   * opens with a quote header naming the support mailbox's own address: a reply in a support thread. */
  quotedMailboxReply?: true;
  /** Orientation (17/11): per-mail runtime evidence, never configuration. A quote header names another address of the
   * mailbox's own team domain (a colleague's offer or follow-up): continuity of an existing exchange, not a new lead. */
  quotedTeamReply?: true;
  /** SAV-235 (`SAV_INTAKE_INTERNAL_FORWARD_ORIGIN=on` only): per-mail runtime evidence, never configuration nor model output. The sender is a
   * team member (mailbox domain) and the stored quote headers say which customer they relayed (`intakeForwardedOrigin`). Absent: main's engine. */
  forwardedOrigin?: Exclude<import("./message").IntakeForwardedOrigin, { state: "not_internal" }>;
  qualifiedOther?: { family?: "authenticated_newsletter"; resource: PrivateResource; evidenceSource: "private_rule" | "human_override" };
  manualSupportOverride?: PrivateResource;
  /** Set by the stored-message automation gate, never read from model output. */
  automatedReply?: { messageId: string; sourceHash: string; signals: string[] };
  /** SAV-92: set only by the runtime noise filter in "on" mode, never from model output or configuration alone. */
  noiseFilter?: { messageId: string; sourceHash: string; reason: string; signals: string[]; resource: PrivateResource };
  /** SAV-128 (Ugo 23/11): per-mail runtime evidence, never configuration nor model output (`ack-ticket-store.ts`). Present: an acknowledgement goes into
   * the ticket of its Gmail thread (`ticketId`, null when the thread has none). Absent (`SAV_ACK_CLOSE=on`, a V2 case on the thread or its ticket, an
   * unreadable fact, the operator paths): today's acknowledgement_only. */
  acknowledgementTicket?: { ticketId: string | null };
  /** SAV-139: « À valider » switches and per-mail thread facts set by the runtime from the environment and stored records, never model output
   * (`to-validate-rules.ts`). Absent: today's engine. */
  toValidate?: import("./to-validate-rules").SavIntakeToValidatePolicy;
};
export type IntakeAdapters = {
  verifyAcknowledgementCase?(signal: AbortSignal): Promise<import("./ack-ticket-store").IntakeAcknowledgementCase | null>;
  analyseMessage(input: { message: IntakeMessage; conversation: readonly IntakeMessage[]; identificationContinuation?: EngineInput["identificationContinuation"] }, signal: AbortSignal): Promise<MessageAnalysis>;
  findContactsByEmail(email: string, signal: AbortSignal): Promise<ReadResult<IntakeContact[]>>;
  directAssociations(contactId: string, signal: AbortSignal): Promise<ReadResult<IntakeAssociation[]>>;
  getContact(contactId: string, signal: AbortSignal): Promise<ReadResult<IntakeContact>>;
  ticketsForContact(contactId: string, signal: AbortSignal): Promise<ReadResult<IntakeTicket[]>>;
  ticketHistory(ticketId: string, signal: AbortSignal): Promise<ReadResult<IntakeHistory>>;
  assessIdentity?(input: { message: IntakeMessage; address: string;
    candidates: readonly { contact: IntakeContact; tickets: { ticket: IntakeTicket; history: IntakeHistory }[] }[];
    evidence: readonly IntakeEvidence[]; requestContext?: IntakeMessage }, signal: AbortSignal): Promise<IdentityAssessment>;
  assessIssues(input: {
    message: IntakeMessage; requests: MessageAnalysis["requests"];
    tickets: readonly { ticket: IntakeTicket; history: IntakeHistory }[]; evidence: readonly IntakeEvidence[]; requestContext?: IntakeMessage;
  }, signal: AbortSignal): Promise<IssueAssessment>;
};
export type EngineInput = {
  message: IntakeMessage; latestInboundMessageId: string; conversation: ReadResult<IntakeMessage[]>;
  sourceSubject?: string;
  now: string; mode: "at_receipt" | "current"; identificationAttemptId: string;
  /** The latest message is an automatic notice. These earlier inbound messages still need an operator to check their handling. */
  priorRequestReview?: { messageIds: string[]; truncated: boolean };
  humanResolution?: {
    suppressOutbound?: true;
    choiceId: string; at: string; contactId?: string; equivalentContactIds?: string[];
    inheritedChoiceIds?:string[]; fieldSources?:Partial<Record<"contactId"|"ticketId"|"classification",string>>;
    ticketId?: string; classification?: MessageAnalysis["requests"][number]["kind"];
  };
  previousIdentification?: { messageId: string; address: string; state: "dispatched" | "uncertain" | "confirmed" };
  identificationContinuation?: { initialMessageId: string; confirmedEffectId: string };
};
export type IntakePlanStep = {
  id: string; mutation: SavIntakeMutation; ticketId: string | null;
  requiresPermission: SavIntakeMutation; status: "not_dispatched";
};
export type IntakePlan = {
  revision: "sav-intake-engine-2026-10-20.v1";
  fingerprint: string;
  decision: SavIntakeDecision;
  steps: IntakePlanStep[];
  progress: import("./contract").SavIntakeProgress;
  noteText: string | null;
  supervisedResource?: PrivateResource;
  candidateContactIds?: string[];
  /** When present, only these examined tickets are offered to the operator. */
  candidateTicketIds?: string[];
  // Provider-independent creation intent. The future writer must reuse the existing
  // savSupportTicketProperties mapper; this is not a HubSpot POST payload.
  newTicket?: { contactId: string | null; title: string; description: string; requestIds: string[];
    pipeline: "support"; stage: "new"; source: "email"; owner: "leave_unassigned" };
  originalThreadId: string; originalRecipientEmails: string[];
  referenceMode: EngineInput["mode"];
  readCalls: number;
  /** SAV-128: what became of an acknowledgement given `acknowledgementTicket` (outside the fingerprint; shown by the console). */
  acknowledgementTicket?: import("./ack-ticket").SavAckTicketOutcome;
  acknowledgementV2?: import("./ack-ticket-store").IntakeAcknowledgementCase;
  /** SAV-139: HubSpot answer for the sender, read only when V1 saw no classifiable request and a switch needs it (outside the fingerprint). */
  senderContact?: import("./to-validate-rules").SavIntakeSenderContact;
  /** SAV-235: the relayed customer's address the ticket's contact was searched with; bound by the `forwarded-origin` evidence hash. */
  forwardedOrigin?: { address: string; relayedBy: string };
  effects: "not_connected";
};
export type EngineLimits = { readCalls: number; timeoutMs: number; contacts: number; tickets: number;
  /** Separate semantic allowance for offline comparison; omitted keeps the existing CRM deadline. */
  modelTimeoutMs?: number };
