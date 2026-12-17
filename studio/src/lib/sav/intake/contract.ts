import { z } from "zod";
import { SAV_TICKET_RETURN_NOTE_VERSION } from "../ticket-return-note";
import { SAV_ACK_TICKET_NOTE_VERSION } from "./ack-ticket";

/** Design contract only. Parsing a decision never authorizes a provider write. */
export const SAV_INTAKE_CONTRACT_REVISION = "sav-intake-2026-10-20.v4";
const ref = z.string().trim().min(1).max(200);
const crmId = z.string().regex(/^\d{1,30}$/);
const refs = z.array(ref).min(1).max(100).refine(values => new Set(values).size === values.length);

export const savIntakeClassificationSchema = z.enum([
  "support", "finance", "cancellation", "partnership", "commercial", "investor",
  "other", "acknowledgement", "mixed", "unknown",
]);
export type SavIntakeClassification = z.infer<typeof savIntakeClassificationSchema>;

export const savIntakeViewSchema = z.enum([
  "learning", "missing_contact", "to_validate", "sensitive", "completed", "other",
]);
export type SavIntakeView = z.infer<typeof savIntakeViewSchema>;
export const savIntakeViewLabels: Record<SavIntakeView, string> = {
  learning: "Traités — en apprentissage", missing_contact: "Pas de fiche HubSpot", to_validate: "À valider",
  sensitive: "Résiliation / Facturation", completed: "Terminés", other: "Autres",
};

const evidenceOrigin = {
  id: ref,
  sourceId: ref,
  observedAt: z.iso.datetime(),
  contentHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
};
export const savIntakeEvidenceSchema = z.discriminatedUnion("source", [
  z.object({ ...evidenceOrigin,
    source: z.enum(["current_message", "automation_headers", "forwarded_header", "current_attachment", "customer_history", "crm_contact", "contact_association", "crm_ticket", "crm_event", "private_rule", "human_override"]),
  }).strict(),
  z.object({ ...evidenceOrigin, source: z.literal("ticket_contact_association"),
    ticketId: crmId, contactId: crmId, direction: z.literal("ticket_to_contact"),
  }).strict(),
]);

/** Exact approved text and recipients belong to private application resources. */
export const savIntakePrivateResourceSchema = z.object({
  resourceId: ref,
  revisionId: ref,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const savIntakeContactScopeSchema = z.object({
  primaryContactId: crmId,
  contacts: z.array(z.discriminatedUnion("origin", [
    z.object({ origin: z.literal("email_lookup"), addressOrigin: z.enum(["sender", "customer_declared_registration", "forwarded_original"]), contactId: crmId, evidenceIds: refs }).strict(),
    z.object({
      origin: z.literal("direct_association"), contactId: crmId, fromContactId: crmId,
      associationTypeId: z.number().int().nonnegative(),
      associationCategory: z.enum(["HUBSPOT_DEFINED", "USER_DEFINED"]),
      direction: z.literal("primary_to_contact"),
      relationPolicyRevisionId: ref, evidenceIds: refs,
    }).strict(),
  ])).min(1).max(50),
  complete: z.boolean(),
}).strict().superRefine((scope, ctx) => {
  const primary = scope.contacts.filter(contact => contact.origin === "email_lookup");
  if (primary.length !== 1 || primary[0].contactId !== scope.primaryContactId
    || new Set(scope.contacts.map(contact => contact.contactId)).size !== scope.contacts.length) {
    ctx.addIssue({ code: "custom", message: "SAV_INTAKE_CONTACT_SCOPE_INVALID" });
  }
  if (scope.contacts.some(contact => contact.origin === "direct_association"
    && (contact.fromContactId !== scope.primaryContactId || contact.contactId === scope.primaryContactId))) {
    ctx.addIssue({ code: "custom", message: "SAV_INTAKE_DIRECT_ASSOCIATION_REQUIRED" });
  }
});

export const savIntakeMutationSchema = z.enum([
  "create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template",
  // V2 (SAV-11/44): granted by no existing policy.
  "assign_v2_owner",
  // Pilot access (3/11, local): the V2 owner in the ticket CREATION itself, never on an existing ticket; granted by no existing policy.
  "create_ticket_v2_owner",
  // V2 (SAV-10): each case effect has its own permission; granted by no existing policy.
  "send_case_reply", "append_case_note",
  "admit_case_hubspot_ticket", "send_case_new_thread", "log_case_threadless_email",
  // V2 (human handoff notice): the one Slack post of a final handoff decision; granted by no existing policy.
  "notify_case_handoff",
  // V2 (ticket states): the ticket's pipeline stage only (waiting for the customer after a confirmed reply, closed after a proven resolution); granted by no existing policy.
  // SAV-92 (Ugo 17/11, behind `SAV_V2_HANDOFF_STAGE=on`): on a V2 hand-over, the same right moves the ticket to « Nouveau » and clears its owner (and nothing else).
  "set_case_ticket_stage",
  // SAV-96: start V2 from a confirmed manual HubSpot owner transition.
  "start_case_owner_handover",
  // SAV-95 (behind `SAV_ACK_CLOSE=on`): V1 moves the thread's Support ticket to « Fermé » with one note after a customer's acknowledgement the model judged
  // a confident close (`ack-closure.ts`); granted by no existing policy, so a renewal must add it explicitly.
  "close_acknowledged_ticket",
  // V1 routing (23/11, behind `SAV_INTAKE_ROUTING_MODE=live`): forward a lead/application/investor/partnership mail to a team address, or archive a
  // canvassing/automatic mail, then close the dossier (`routing-store.ts`); never a reply to the sender. Granted by no existing policy.
  "route_intake_mail",
  // SAV-233 (behind `SAV_APP_TICKETS_UNIFIED=on`): associate a HubSpot ticket with ONE existing contact found by the exact address the ticket carries; never a
  // contact created. Granted by no existing policy.
  "associate_case_ticket_contact",
  // SAV-242 (behind `SAV_INTAKE_NO_SILENT_END=on`, Ugo 17/12): a last resort put on the thread's ticket owned by Setup (the Agent SAV) clears that owner with
  // the « Nouveau » stage (hand-over to the team); a person's ticket is never written. Granted by no existing policy.
  "release_setup_ticket_owner",
]);
export type SavIntakeMutation = z.infer<typeof savIntakeMutationSchema>;

const noTicket = z.object({
  kind: z.literal("no_ticket"),
  reason: z.enum(["qualified_other", "acknowledgement_only", "outside_support"]),
  qualifiedInformation: z.enum(["authenticated_newsletter", "verified_automatic_reply", "automated_noise"]).optional(),
  nextAction: z.enum(["none", "supervised_partnership", "supervised_commercial", "supervised_investor"]),
  learning: z.literal("excluded"), evidenceIds: refs,
}).strict();

const needsContext = z.object({
  kind: z.literal("collect_context"),
  reasons: z.array(z.enum([
    "classification_incomplete", "contact_lookup_failed", "contact_lookup_incomplete", "contact_ambiguous",
    "association_incomplete", "ticket_search_incomplete", "history_incomplete", "same_issue_unresolved",
    "ticket_creation_date_unknown", "ticket_closure_date_unknown", "ticket_stage_unknown", "ticket_owner_unknown",
    "private_resource_unavailable", "forwarded_origin_unverified", "other_rule_not_applicable", "other_evidence_unavailable",
  ])).min(1).max(15),
  evidenceIds: refs,
}).strict();

const identification = z.object({
  kind: z.literal("request_identification"),
  lookup: z.literal("complete_without_contact"),
  reason: z.enum(["sender_contact_absent", "declared_registration_address_absent", "forwarded_customer_contact_absent"]),
  identificationAttemptId: ref,
  declaredAddressEvidenceIds: z.array(ref).max(10),
  template: savIntakePrivateResourceSchema.extend({
    variant: z.enum(["initial_registration_request", "registration_address_not_found"]),
    language: z.literal("fr"), additionalFooter: z.literal(false),
  }).strict(),
  permissionRequired: z.literal("send_identity_template"),
  learning: z.literal("not_started"), evidenceIds: refs,
}).strict();

const ticketBinding = { ticketEvidenceId: ref, contactAssociationEvidenceId: ref };
const ticketTarget = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("create"), contactId: crmId,
    predecessor: z.object({ ticketId: crmId, contactId: crmId, ...ticketBinding }).strict().nullable(),
    selection: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("retained_email_match") }).strict(),
      z.object({ kind: z.literal("human_equivalent_contacts"), equivalentContactIds: z.array(crmId).min(2).max(50)
        .refine(values => new Set(values).size === values.length), choiceEvidenceId: ref }).strict(),
    ]),
  }).strict(),
  z.object({ operation: z.literal("link"), contactId: crmId, ticketId: crmId, alreadyNew: z.boolean(), ...ticketBinding }).strict(),
  // Explicitly unassigned is observable and preservable. Missing/unknown is not null.
  z.object({ operation: z.literal("reopen"), contactId: crmId, ticketId: crmId, preserveOwnerId: crmId.nullable(), ...ticketBinding }).strict(),
]);
const noteOrigin = {
  sourceMessageId: z.uuid(), sourceEvidenceIds: refs,
  renderedContentHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  // Final ticket ID is resolved before note dispatch, including after creation.
  // Attempt IDs never generate a second note for the same message/ticket pair.
  deduplication: z.literal("source_message_and_final_ticket"),
};
const ticketNote = z.discriminatedUnion("kind", [
  // Reuses the existing return-note renderer, not a newly generated follow-up.
  z.object({ kind: z.literal("existing_return_summary"), version: z.literal(SAV_TICKET_RETURN_NOTE_VERSION), previousState: z.enum(["open", "closed"]),
    warningPrefix: z.object({ placement: z.literal("before_summary"), resource: savIntakePrivateResourceSchema }).strict().nullable(),
    ...noteOrigin,
  }).strict(),
  // One note containing only the approved warning, without a new return summary.
  z.object({ kind: z.literal("multi_ticket_warning_only"), warningResource: savIntakePrivateResourceSchema, ...noteOrigin }).strict(),
  // SAV-128: a customer's acknowledgement put into the open ticket of its thread (`ack-ticket.ts`), for the team to confirm the resolution.
  z.object({ kind: z.literal("acknowledgement_summary"), version: z.literal(SAV_ACK_TICKET_NOTE_VERSION), previousStage: z.enum(["new", "open", "closed"]),
    warningPrefix: z.object({ placement: z.literal("before_summary"), resource: savIntakePrivateResourceSchema }).strict().nullable(),
    ...noteOrigin,
  }).strict(),
]);
const ticket = z.object({
  kind: z.literal("ticket"), target: ticketTarget,
  requestIds: refs,
  contactScope: savIntakeContactScopeSchema,
  search: z.literal("complete"), history: z.literal("complete"),
  identity: z.object({
    kind: z.enum(["unique_crm_match_for_intake", "human_equivalent_contacts"]),
    choiceEvidenceId: ref.optional(),
    addressOrigin: z.enum(["sender", "customer_declared_registration", "forwarded_original"]),
    scope: z.literal("intake_only"), evidenceIds: refs,
  }).strict(),
  sameIssueEvidenceIds: refs,
  requiredPermissions: z.array(savIntakeMutationSchema).min(1).max(5)
    .refine(values => new Set(values).size === values.length),
  multiTicketNote: z.object({
    openTicketIdsOnTargetContact: z.array(crmId).max(500),
  }).strict(),
  note: ticketNote.nullable(),
  triageNoteHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  learning: z.enum(["eligible_after_confirmed_effect", "excluded"]),
  evidenceIds: refs,
}).strict();

const senderTicket = z.object({
  kind: z.literal("sender_ticket"),
  requestIds: refs,
  renderedNoteHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  requiredPermissions: z.tuple([z.literal("create_ticket"), z.literal("associate_email"), z.literal("append_ticket_note")]),
  evidenceIds: refs,
}).strict();

/** Snapshots reference server evidence; they are neither grants nor live reads. */
export const savIntakeDecisionSchema = z.object({
  revision: z.literal(SAV_INTAKE_CONTRACT_REVISION),
  messageId: z.uuid(), threadId: z.uuid(), latestInboundMessageId: z.uuid(),
  receivedAt: z.iso.datetime(),
  classification: savIntakeClassificationSchema,
  // Triage can preserve one sensitive routing signal in addition to 15 detailed requests.
  requests: z.array(z.object({
    id: ref,
    kind: z.enum(["support", "finance", "cancellation", "partnership", "commercial", "investor", "other", "acknowledgement", "unknown"]),
    evidenceIds: refs,
  }).strict()).max(16),
  evidence: z.array(savIntakeEvidenceSchema).min(1).max(100),
  disposition: z.discriminatedUnion("kind", [noTicket, needsContext, identification, ticket, senderTicket]),
}).strict().superRefine((decision, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: "custom", message });
  const disposition = decision.disposition;
  const evidenceIds = decision.evidence.map(item => item.id);
  if (new Set(evidenceIds).size !== evidenceIds.length) reject("SAV_INTAKE_DUPLICATE_EVIDENCE");
  if (decision.evidence.some(evidence => evidence.source === "current_message" && evidence.sourceId !== decision.messageId)) reject("SAV_INTAKE_CURRENT_EVIDENCE_MISMATCH");
  const referenced = [...disposition.evidenceIds, ...decision.requests.flatMap(request => request.evidenceIds)];
  const currentRequestIds = decision.requests.map(request => request.id);
  if (new Set(currentRequestIds).size !== currentRequestIds.length) reject("SAV_INTAKE_DUPLICATE_REQUEST");
  const sensitive = decision.requests.some(request => ["finance", "cancellation"].includes(request.kind));
  if (sensitive && !["finance", "cancellation"].includes(decision.classification)) reject("SAV_INTAKE_SENSITIVE_PRECEDENCE_REQUIRED");
  // This checks consistency of declared labels, never the meaning of raw text.
  const kinds = new Set(decision.requests.map(request => request.kind));
  const sensitiveKinds = (["finance", "cancellation"] as const).filter(kind => kinds.has(kind));
  const outsideKinds = (["partnership", "commercial", "investor"] as const).filter(kind => kinds.has(kind));
  const neutralKinds = (["other", "acknowledgement"] as const).filter(kind => kinds.has(kind));
  const qualifiedInformation = !kinds.size && decision.classification === "other" && disposition.kind === "no_ticket"
    && disposition.reason === "qualified_other" && disposition.qualifiedInformation === "authenticated_newsletter" && decision.evidence.some(e => e.source === "private_rule" && disposition.evidenceIds.includes(e.id));
  const qualifiedReply = !kinds.size && decision.classification === "acknowledgement" && disposition.kind === "no_ticket"
    && disposition.reason === "acknowledgement_only" && disposition.qualifiedInformation === "verified_automatic_reply"
    && ["current_message", "automation_headers"].every(source => decision.evidence.some(e => e.source === source
      && e.sourceId === decision.messageId && disposition.evidenceIds.includes(e.id))) && decision.latestInboundMessageId === decision.messageId;
  if (disposition.kind === "no_ticket" && disposition.qualifiedInformation === "verified_automatic_reply" && !qualifiedReply) reject("SAV_INTAKE_AUTOMATION_EVIDENCE_REQUIRED");
  // SAV-92: the noise filter's proof is the stored headers of the current, latest inbound mail.
  const qualifiedNoise = !kinds.size && decision.classification === "other" && disposition.kind === "no_ticket"
    && disposition.reason === "qualified_other" && disposition.qualifiedInformation === "automated_noise"
    && ["current_message", "automation_headers"].every(source => decision.evidence.some(e => e.source === source
      && e.sourceId === decision.messageId && disposition.evidenceIds.includes(e.id))) && decision.latestInboundMessageId === decision.messageId;
  if (disposition.kind === "no_ticket" && disposition.qualifiedInformation === "automated_noise" && !qualifiedNoise) reject("SAV_INTAKE_NOISE_EVIDENCE_REQUIRED");
  const triaged = disposition.kind === "sender_ticket" || disposition.kind === "ticket" && Boolean(disposition.triageNoteHash);
  const unresolved = !triaged && !qualifiedReply && !qualifiedInformation && !qualifiedNoise && (!kinds.size || kinds.has("unknown"));
  let compatible: SavIntakeClassification[];
  if (qualifiedReply) compatible = ["acknowledgement"];
  else if (qualifiedInformation || qualifiedNoise) compatible = ["other"];
  else if (sensitiveKinds.length) compatible = sensitiveKinds;
  else if (triaged) compatible = ["support"];
  else if (unresolved) compatible = ["unknown"];
  else if (kinds.has("support")) compatible = ["support"];
  else if (outsideKinds.length === 1) compatible = outsideKinds;
  else if (outsideKinds.length > 1) compatible = ["mixed"];
  else compatible = neutralKinds;
  if (!compatible.includes(decision.classification)) reject("SAV_INTAKE_REQUEST_CLASSIFICATION_MISMATCH");
  // SAV-128: only an acknowledgement (every request one) may also go into the ticket of its thread (open, or reopened); nothing else changes.
  const acknowledgementOnly = decision.classification === "acknowledgement" && kinds.size === 1 && kinds.has("acknowledgement");
  if (unresolved || compatible.includes("mixed")) {
    if (disposition.kind !== "collect_context" || !disposition.reasons.includes("classification_incomplete")) reject("SAV_INTAKE_CLASSIFICATION_CONTEXT_REQUIRED");
  } else if (!triaged) {
    const ticketFamily = sensitive || kinds.has("support");
    if (ticketFamily ? disposition.kind === "no_ticket" : !["no_ticket", "collect_context", ...(acknowledgementOnly ? ["ticket"] : [])].includes(disposition.kind)) reject("SAV_INTAKE_REQUEST_DISPOSITION_MISMATCH");
  }
  if (disposition.kind === "sender_ticket") {
    if (disposition.requestIds.length !== currentRequestIds.length || currentRequestIds.some(id => !disposition.requestIds.includes(id)))
      reject("SAV_INTAKE_ALL_REQUESTS_ONE_TICKET_REQUIRED");
    if (!decision.evidence.some(e => e.source === "current_message" && disposition.evidenceIds.includes(e.id)))
      reject("SAV_INTAKE_CURRENT_EVIDENCE_REQUIRED");
  }
  if (disposition.kind === "ticket") {
    referenced.push(...disposition.sameIssueEvidenceIds, ...disposition.identity.evidenceIds, ...disposition.contactScope.contacts.flatMap(contact => contact.evidenceIds));
    if (!currentRequestIds.length || currentRequestIds.length !== disposition.requestIds.length
      || currentRequestIds.some(id => !disposition.requestIds.includes(id))) reject("SAV_INTAKE_ALL_REQUESTS_ONE_TICKET_REQUIRED");
    const acknowledgementTicket = acknowledgementOnly && ["link", "reopen"].includes(disposition.target.operation) && disposition.note?.kind === "acknowledgement_summary";
    if (!["support", "finance", "cancellation"].includes(decision.classification) && !acknowledgementTicket) reject("SAV_INTAKE_TICKET_CLASSIFICATION_REQUIRED");
    if (disposition.note?.kind === "acknowledgement_summary" && !acknowledgementTicket) reject("SAV_INTAKE_ACKNOWLEDGEMENT_NOTE_INVALID");
    if (!disposition.contactScope.complete || !disposition.contactScope.contacts.some(contact => contact.contactId === disposition.target.contactId)) reject("SAV_INTAKE_TARGET_OUTSIDE_SCOPE");
    const primary = disposition.contactScope.contacts.find(contact => contact.origin === "email_lookup");
    if (!primary || primary.addressOrigin !== disposition.identity.addressOrigin) reject("SAV_INTAKE_IDENTITY_ORIGIN_MISMATCH");
    if (!decision.evidence.some(evidence => evidence.source === "crm_contact"
      && evidence.sourceId === disposition.contactScope.primaryContactId && disposition.identity.evidenceIds.includes(evidence.id))) reject("SAV_INTAKE_UNIQUE_CONTACT_EVIDENCE_REQUIRED");
    if (disposition.identity.kind === "human_equivalent_contacts" && !decision.evidence.some(e =>
      e.id === disposition.identity.choiceEvidenceId && e.source === "human_override")) reject("SAV_INTAKE_HUMAN_CONTACT_CHOICE_REQUIRED");
    if (disposition.identity.addressOrigin === "customer_declared_registration"
      && !decision.evidence.some(evidence => ["current_message", "customer_history"].includes(evidence.source)
        && disposition.identity.evidenceIds.includes(evidence.id))) reject("SAV_INTAKE_CUSTOMER_DECLARATION_REQUIRED");
    // SAV-235: a relayed customer's address is proven by the quote headers of the current mail itself.
    if (disposition.identity.addressOrigin === "forwarded_original"
      && !decision.evidence.some(evidence => evidence.source === "forwarded_header" && evidence.sourceId === decision.messageId
        && disposition.identity.evidenceIds.includes(evidence.id))) reject("SAV_INTAKE_FORWARDED_HEADER_REQUIRED");
    if (decision.classification !== "support" && disposition.learning !== "excluded") reject("SAV_INTAKE_SENSITIVE_LEARNING_FORBIDDEN");
    const permissions = disposition.requiredPermissions;
    const target = disposition.target;
    // Evidence IDs bind a declared snapshot and edge, not a live CRM authorization.
    const checkTicketBinding = (binding: { ticketId: string; contactId: string; ticketEvidenceId: string; contactAssociationEvidenceId: string }) => {
      referenced.push(binding.ticketEvidenceId, binding.contactAssociationEvidenceId);
      const record = decision.evidence.find(evidence => evidence.id === binding.ticketEvidenceId);
      const association = decision.evidence.find(evidence => evidence.id === binding.contactAssociationEvidenceId);
      if (record?.source !== "crm_ticket" || record.sourceId !== binding.ticketId) reject("SAV_INTAKE_TICKET_EVIDENCE_REQUIRED");
      if (!disposition.sameIssueEvidenceIds.includes(binding.ticketEvidenceId)) reject("SAV_INTAKE_TARGET_MATCH_EVIDENCE_REQUIRED");
      if (association?.source !== "ticket_contact_association" || association.ticketId !== binding.ticketId
        || association.contactId !== binding.contactId) reject("SAV_INTAKE_TICKET_CONTACT_BINDING_INVALID");
    };
    if (target.operation !== "create") checkTicketBinding(target);
    if (target.operation === "create") {
      const predecessor = target.predecessor;
      if (predecessor) {
        if (!disposition.contactScope.contacts.some(contact => contact.contactId === predecessor.contactId)) reject("SAV_INTAKE_PREDECESSOR_OUTSIDE_SCOPE");
        checkTicketBinding(predecessor);
      }
      if (target.selection.kind === "retained_email_match") {
        if (target.contactId !== disposition.contactScope.primaryContactId) reject("SAV_INTAKE_CREATION_EMAIL_CONTACT_REQUIRED");
      } else {
        const selection = target.selection;
        referenced.push(selection.choiceEvidenceId);
        if (!selection.equivalentContactIds.includes(target.contactId)
          || selection.equivalentContactIds.some(id => !decision.evidence.some(e => e.source === "crm_contact" && e.sourceId === id))) reject("SAV_INTAKE_EQUIVALENT_CONTACT_SCOPE_INVALID");
        if (!decision.evidence.some(evidence => evidence.id === selection.choiceEvidenceId && evidence.source === "human_override")) reject("SAV_INTAKE_HUMAN_CONTACT_CHOICE_REQUIRED");
      }
    }
    const note = disposition.note;
    if (note) {
      referenced.push(...note.sourceEvidenceIds);
      if (note.sourceMessageId !== decision.messageId) reject("SAV_INTAKE_NOTE_SOURCE_MISMATCH");
      if (!decision.evidence.some(evidence => note.sourceEvidenceIds.includes(evidence.id)
        && evidence.source === "current_message" && evidence.sourceId === decision.messageId)) reject("SAV_INTAKE_NOTE_MESSAGE_EVIDENCE_REQUIRED");
    }
    for (const contact of disposition.contactScope.contacts) {
      if (!decision.evidence.some(evidence => evidence.source === "crm_contact" && evidence.sourceId === contact.contactId
        && contact.evidenceIds.includes(evidence.id))) reject("SAV_INTAKE_CONTACT_EVIDENCE_REQUIRED");
      if (contact.origin === "direct_association" && !decision.evidence.some(evidence => evidence.source === "contact_association"
        && contact.evidenceIds.includes(evidence.id))) reject("SAV_INTAKE_ASSOCIATION_EVIDENCE_REQUIRED");
    }
    const openIds = disposition.multiTicketNote.openTicketIdsOnTargetContact;
    // A created/reopened target becomes open too; IDs refer to the observed state.
    const multipleOpenAfterAction = openIds.length + (target.operation === "link" ? 0 : 1) > 1;
    const returnsToNew = target.operation === "reopen" || target.operation === "link" && !target.alreadyNew;
    const warning = note?.kind === "existing_return_summary" || note?.kind === "acknowledgement_summary" ? note.warningPrefix?.resource : note?.warningResource;
    if (multipleOpenAfterAction && !warning && !disposition.triageNoteHash) reject("SAV_INTAKE_MULTI_TICKET_NOTE_REQUIRED");
    if (!multipleOpenAfterAction && warning) reject("SAV_INTAKE_UNNECESSARY_WARNING");
    // SAV-128: the acknowledgement note is always written, and names the stage the link found.
    if (note?.kind === "acknowledgement_summary") {
      if (note.previousStage !== (target.operation === "reopen" ? "closed" : target.operation === "link" ? (target.alreadyNew ? "new" : "open") : null)) reject("SAV_INTAKE_ACKNOWLEDGEMENT_NOTE_INVALID");
    } else if (returnsToNew) {
      if (note?.kind !== "existing_return_summary" || note.previousState !== (target.operation === "reopen" ? "closed" : "open")) reject("SAV_INTAKE_RETURN_SUMMARY_REQUIRED");
    } else if (multipleOpenAfterAction) {
      if (note?.kind !== "multi_ticket_warning_only" && !disposition.triageNoteHash) reject("SAV_INTAKE_MULTI_TICKET_NOTE_REQUIRED");
    } else if (note !== null) reject("SAV_INTAKE_UNNECESSARY_NOTE");
    const expectedPermissions: SavIntakeMutation[] = [target.operation === "create" ? "create_ticket" : "link_ticket", "associate_email"];
    if (returnsToNew || multipleOpenAfterAction || note?.kind === "acknowledgement_summary" || disposition.triageNoteHash) expectedPermissions.push("append_ticket_note");
    if (returnsToNew) expectedPermissions.push("set_ticket_new");
    if (expectedPermissions.some(permission => !permissions.includes(permission))
      || permissions.some(permission => !expectedPermissions.includes(permission))) reject("SAV_INTAKE_TICKET_PERMISSIONS_INVALID");
    if ((target.operation === "reopen" || target.operation === "link" && !target.alreadyNew) && !permissions.includes("set_ticket_new")) reject("SAV_INTAKE_RETURN_PERMISSION_REQUIRED");
    if (new Set(openIds).size !== openIds.length) reject("SAV_INTAKE_DUPLICATE_OPEN_TICKET");
    if (target.operation === "link" && !openIds.includes(target.ticketId)
      || target.operation === "reopen" && openIds.includes(target.ticketId)) reject("SAV_INTAKE_TARGET_STATUS_INCONSISTENT");
    if (multipleOpenAfterAction && !permissions.includes("append_ticket_note")) reject("SAV_INTAKE_MULTI_TICKET_NOTE_REQUIRED");
  }
  if (disposition.kind === "request_identification") {
    referenced.push(...disposition.declaredAddressEvidenceIds);
    if (!["support", "finance", "cancellation"].includes(decision.classification)) reject("SAV_INTAKE_IDENTIFICATION_POLICY_REQUIRED");
    if (disposition.reason === "declared_registration_address_absent"
      ? disposition.template.variant !== "registration_address_not_found" || !disposition.declaredAddressEvidenceIds.length
      : disposition.template.variant !== "initial_registration_request" || disposition.declaredAddressEvidenceIds.length > 0) reject("SAV_INTAKE_TEMPLATE_VARIANT_INVALID");
    if (disposition.declaredAddressEvidenceIds.some(id => !decision.evidence.some(evidence => evidence.id === id
      && ["current_message", "customer_history"].includes(evidence.source)))) reject("SAV_INTAKE_CUSTOMER_DECLARATION_REQUIRED");
    // SAV-235: the relayed customer is written to only for a support request, on the address the current mail's quote headers prove.
    if (disposition.reason === "forwarded_customer_contact_absent" && (decision.classification !== "support"
      || !decision.evidence.some(evidence => evidence.source === "forwarded_header" && evidence.sourceId === decision.messageId
        && disposition.evidenceIds.includes(evidence.id)))) reject("SAV_INTAKE_FORWARDED_HEADER_REQUIRED");
  }
  if (disposition.kind === "no_ticket") {
    const permitted = {
      other: ["qualified_other", "none"], acknowledgement: ["acknowledgement_only", "none"],
      partnership: ["outside_support", "supervised_partnership"], commercial: ["outside_support", "supervised_commercial"],
      investor: ["outside_support", "supervised_investor"],
    } as const;
    const expected = permitted[decision.classification as keyof typeof permitted];
    if (!expected || expected[0] !== disposition.reason || expected[1] !== disposition.nextAction) reject("SAV_INTAKE_NO_TICKET_CLASSIFICATION_INVALID");
    if (decision.classification === "other" && !decision.evidence.some(evidence => disposition.evidenceIds.includes(evidence.id)
      && ["private_rule", "human_override", ...(disposition.qualifiedInformation === "automated_noise" ? ["automation_headers"] : [])].includes(evidence.source))) reject("SAV_INTAKE_QUALIFIED_OTHER_EVIDENCE_REQUIRED");
  }
  if (referenced.some(id => !evidenceIds.includes(id))) reject("SAV_INTAKE_UNKNOWN_EVIDENCE");
  if (["ticket", "request_identification"].includes(disposition.kind) && decision.messageId !== decision.latestInboundMessageId) reject("SAV_INTAKE_SOURCE_SUPERSEDED");
});
export type SavIntakeDecision = z.infer<typeof savIntakeDecisionSchema>;

/** Queueing and provider acknowledgement are distinct from verified completion. */
export const savIntakeStepReceiptSchema = z.object({
  stepId: ref, attemptId: ref, messageId: z.uuid(), mutation: savIntakeMutationSchema,
  targetTicketId: crmId.nullable(),
  outcome: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("queued") }).strict(),
    z.object({ kind: z.literal("dispatched"), dispatchedAt: z.iso.datetime() }).strict(),
    z.object({ kind: z.literal("acknowledged"), providerReceiptId: ref, acknowledgedAt: z.iso.datetime() }).strict(),
    z.object({ kind: z.literal("confirmed"), providerReceiptId: ref, verifiedAt: z.iso.datetime(), verificationEvidenceIds: refs }).strict(),
    z.object({ kind: z.literal("not_applied"), reasonCode: ref }).strict(),
    z.object({ kind: z.literal("uncertain"), dispatchedAt: z.iso.datetime(), reasonCode: ref }).strict(),
  ]),
}).strict().superRefine((receipt, ctx) => {
  const requiresTarget = receipt.mutation !== "send_identity_template"
    && (receipt.mutation !== "create_ticket" || ["acknowledged", "confirmed"].includes(receipt.outcome.kind));
  if (requiresTarget && !receipt.targetTicketId || receipt.mutation === "send_identity_template" && receipt.targetTicketId !== null) {
    ctx.addIssue({ code: "custom", message: "SAV_INTAKE_RECEIPT_TARGET_INVALID" });
  }
});
export type SavIntakeStepReceipt = z.infer<typeof savIntakeStepReceiptSchema>;

function completeTicketSteps(value: { messageId: string; attemptId: string; ticketId: string; requiredStepIds: string[]; receipts: SavIntakeStepReceipt[] }) {
  const ids = value.receipts.map(receipt => receipt.stepId);
  return new Set(ids).size === ids.length && ids.length === value.requiredStepIds.length
    && value.requiredStepIds.every(id => ids.includes(id))
    && value.receipts.some(receipt => ["create_ticket", "link_ticket"].includes(receipt.mutation))
    && value.receipts.every(receipt => receipt.outcome.kind === "confirmed" && receipt.targetTicketId === value.ticketId
      && receipt.messageId === value.messageId && receipt.attemptId === value.attemptId
      && receipt.mutation !== "send_identity_template");
}

const supervisedAction = z.object({
  kind: z.literal("supervised_action"), messageId: z.uuid(),
  classification: z.enum(["partnership", "commercial", "investor"]),
  action: z.enum(["supervised_partnership", "supervised_commercial", "supervised_investor"]),
  approval: z.literal("human_confirmation_required"), evidenceIds: refs, view: z.literal("to_validate"),
}).strict().refine(value => value.action === ({ partnership: "supervised_partnership", commercial: "supervised_commercial", investor: "supervised_investor" } as const)[value.classification], "SAV_INTAKE_SUPERVISED_ACTION_MISMATCH");

/** Progress is not a seventh view; normal action validation differs from arbitration. */
export const savIntakeProgressSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("processing"), phase: z.enum(["classification", "identity", "context", "decision", "dispatch", "verification", "reconciliation"]), view: z.null() }).strict(),
  z.object({ kind: z.literal("retry_scheduled"), retryAt: z.iso.datetime(), reasonCode: ref, view: z.null() }).strict(),
  supervisedAction,
  z.object({ kind: z.literal("human_choice"), messageId: z.uuid(), classification: z.enum(["support", "finance", "cancellation", "unknown"]),
    questionCode: z.enum(["equivalent_contact_choice", "equivalent_ticket_choice", "same_issue_uncertain", "request_scope_uncertain"]),
    investigation: z.literal("bounded_investigation_complete"), evidenceIds: refs, view: z.literal("to_validate"),
  }).strict(),
  z.object({ kind: z.literal("identity_wait"), templateReceipt: savIntakeStepReceiptSchema, view: z.literal("missing_contact") }).strict()
    .refine(value => value.templateReceipt.mutation === "send_identity_template" && value.templateReceipt.outcome.kind === "confirmed", "SAV_INTAKE_TEMPLATE_CONFIRMATION_REQUIRED"),
  z.object({ kind: z.literal("learning_followup"), messageId: z.uuid(), attemptId: ref, classification: z.literal("support"), ticketId: crmId, requiredStepIds: refs, receipts: z.array(savIntakeStepReceiptSchema).min(1).max(20), learningObservationId: ref, view: z.literal("learning") }).strict()
    .refine(completeTicketSteps, "SAV_INTAKE_VERIFIED_EFFECT_REQUIRED"),
  z.object({ kind: z.literal("sensitive_followup"), messageId: z.uuid(), attemptId: ref, classification: z.enum(["finance", "cancellation"]), ticketId: crmId, requiredStepIds: refs, receipts: z.array(savIntakeStepReceiptSchema).min(1).max(20), learning: z.literal("excluded"), view: z.literal("sensitive") }).strict()
    .refine(completeTicketSteps, "SAV_INTAKE_VERIFIED_EFFECT_REQUIRED"),
  z.object({ kind: z.literal("qualified_other"), classification: z.literal("other"), classificationRule: savIntakePrivateResourceSchema, evidenceIds: refs, view: z.literal("other") }).strict(),
  z.object({ kind: z.literal("completed"), classification: z.enum(["support", "finance", "cancellation"]), closureEvidenceIds: refs,
    balance: z.enum(["complete", "not_applicable_sensitive"]), balanceEvidenceIds: z.array(ref).max(100),
    completionRule: z.literal("closed_and_balance_finished"),
    knowledgeCandidateStatus: z.enum(["none", "awaiting_validation", "awaiting_publication", "published", "discarded", "unknown"]).optional(),
    view: z.literal("completed"),
  }).strict().refine(value => value.balance === "complete" ? value.balanceEvidenceIds.length > 0 : value.classification !== "support", "SAV_INTAKE_RESOLUTION_BALANCE_REQUIRED"),
]);

export type SavIntakeProgress = z.infer<typeof savIntakeProgressSchema>;

export type SavIntakeSpecificationCase = {
  id: string;
  requirement: "classification" | "identity" | "routing" | "learning" | "delivery" | "views";
  facts: readonly string[];
  expected: readonly string[];
};
