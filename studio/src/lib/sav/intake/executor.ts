import "server-only";
import { readOriginalRequestTicket } from "./original-request-ticket";
import { intakeWrittenAddresses, savIntakeDeclaredAccount } from "./registration-declaration";
import { listSavExternalCompletionMessageIds } from "../external-completion";
import { releaseNeverDispatchedIntakeScopes } from "./execution-store";
import { intakeRunConfigurationBound } from "./human-binding";
import { intakeExecutionConfigurationBound } from "./execution-continuity";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, lte, ne, or, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savIntakeExecutions, savIntakeExecutionBudget, savIntakeEffects, savIntakeRuns, savMessages, savThreads, savMailboxes, savSyncState } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { savSupportTicketProperties } from "../hubspot-mapping";
import { assertSavOutboundRecipientAllowed } from "../policy";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "./execution-policy";
import { assertSavAgentActionsAllowed, readSavAgentPause, savAgentPauseCode, SAV_AGENT_PAUSE_CODES } from "./agent-pause";
import { savIntakeRuntimeConfig, intakeRuntimeHash, type IntakeRuntimeConfig } from "./runtime-contract";
import { intakeRunBound } from "./run-binding";
import { createIntakeExecutorAdapters, renderIntakeNote, savIntakeEmailVerifyReceiptEnabled } from "./execution-adapters";
import { intakeTicketDescription, intakeUnreadAttachmentNotice } from "./ticket-description";
import { savIntakeNoSilentEndEnabled } from "./to-validate-rules";
import { savEffectiveReceivedAt } from "../message-order";
import { assertOriginalExecutionCrm, assertExecutionCrmUnchanged, intakeIdentificationRecipient, IntakeCrmDeltaError, publicIntakeCrmDelta } from "./execution-context";
import { publicCrmRecheck } from "./execution-diagnostic";
import { crmRecheckDecision, SAV_INTAKE_CRM_RATE_LIMITED_REASON } from "./crm-recheck";
import { SavCrmReadError } from "../hubspot-transport";
import { crmRecheckDueSql, crmRateLimitWaitSql, admitIntakeExecution, claimExecutionOrBlock, claimEffectRecovery, withEffectRecoveryLease, releaseEffectRecovery, activeExecutionEffects, adoptCurrentExecutionVersion, rejectUndispatchedSenderFallback, assertExecutionLocal, saveExecutionPayload, expandExecutionScope, getExecutionEffects, ensureExecutionEffect, markEffectDispatched, refreshCreationHistory, withdrawUndispatchedEffect, withdrawCreationOwner, recordEffectAck, verificationIntent, confirmExecutionEffect, deferExecutionEffect, endExecutionPass, identityEpisodeEffect, finishExecution, executionJournal, releaseRecoveredExecutionScope, occupationSchemaInstalled, type ExecutionLease, type ExecutionTx } from "./execution-store";
import type { Effect, EffectIntent, EffectAck, ExecutorAdapters, ExecutionOptions, ExecutionPayload, EffectKind } from "./execution-types";
const fault = (code: string): never => { throw Error(`SAV_INTAKE_EXECUTION_${code}`); };
const retrySenderIntent = Symbol("retrySenderIntent");
const pauseCodes: ReadonlySet<string> = new Set(Object.values(SAV_AGENT_PAUSE_CODES));
/** SAV-217: a HubSpot 429, from readCrm (its reason) or from a direct read of the executor (the transport error), with HubSpot's due time if given. */
function hubspotRateLimit(error: unknown): { retryAt?: number } | null {
  if (error instanceof SavCrmReadError) return error.diagnostic.code === "HUBSPOT_HTTP_429" ? { retryAt: error.diagnostic.retryAt } : null;
  if (!(error instanceof Error) || error.message !== SAV_INTAKE_CRM_RATE_LIMITED_REASON) return null;
  return { retryAt: "retryAt" in error && typeof error.retryAt === "number" ? error.retryAt : undefined };
}
const code = (e: unknown) => e instanceof Error && /^SAV_[A-Z0-9_]+$/.test(e.message) ? e.message : "SAV_INTAKE_EXECUTION_INTERRUPTED";
const ack = (e: Effect) => e.ackCiphertext ? decryptSavPayload<EffectAck>(e.ackCiphertext) : null;
const effectIntent = (e: Effect) => decryptSavPayload<EffectIntent>(e.intentCiphertext);
export function requiredExecutionKinds(payload: ExecutionPayload): EffectKind[] {
    const d = payload.plan.decision.disposition;
    if (d.kind === "request_identification")
        return ["identity_send"];
    if (d.kind === "sender_ticket")
        return [...(payload.senderFallback ? [] : ["ticket_create" as const]), "note_create", "note_associate", "email_create", "email_associate", ...(payload.senderFallback?.stageNew ? ["stage_new" as const] : [])];
    if (d.kind !== "ticket")
        return [];
    return [...(d.target.operation === "create" ? ["ticket_create" as const] : []), ...(payload.plan.noteText || payload.originalRequestTicket ? ["note_create" as const, "note_associate" as const] : []), "email_create", "email_associate", ...(d.target.operation === "reopen" || d.target.operation === "link" && !d.target.alreadyNew ? ["stage_new" as const] : [])];
}
function finalTicket(lease: ExecutionLease, effects: Effect[]) {
    const d = lease.payload.plan.decision.disposition;
    if (d.kind !== "ticket" && d.kind !== "sender_ticket")
        return null;
    if (d.kind === "ticket" && d.target.operation !== "create")
        return d.target.ticketId;
    const create = effects.find(e => e.kind === "ticket_create" && e.state === "confirmed");
    return create ? ack(create)?.id ?? null : d.kind === "sender_ticket" ? lease.payload.senderFallback?.ticketId ?? null : null;
}
async function source(lease: ExecutionLease, sourceMessageId = lease.row.messageId) {
    const db = requireDb();
    const [m] = await db.select().from(savMessages).where(eq(savMessages.id, sourceMessageId));
    const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, lease.row.threadId));
    const [mailbox] = thread ? await db.select().from(savMailboxes).where(eq(savMailboxes.id, thread.mailboxId)) : [];
    if (!m || !thread || !mailbox || !m.gmailMessageId)
        return fault("GMAIL_SOURCE_MISSING");
    return {
        message: m, thread, mailbox, body: decryptSavPayload<{
            text: string;
            headers?: Record<string, string>;
        }>(m.bodyCiphertext)
    };
}
/** The creation marker a reused ticket must carry; none for the thread's own ticket (SAV-242 last resort). */
const senderFallbackMarker = (fallback: NonNullable<ExecutionPayload["senderFallback"]>) => fallback.threadTicket ? null : intakeRuntimeHash(`create:${fallback.sourceMessageId}`);
/** A confirmed creation for this exact sender in the same occupied thread can be reused even
 * when the thread's latest ticket pointer was subsequently changed by another participant. */
async function readSenderFallback(lease: ExecutionLease): Promise<ExecutionPayload["senderFallback"]> {
    const { message } = await source(lease);
    const rows = await requireDb().select({ effect: savIntakeEffects, messageId: savMessages.id })
        .from(savIntakeEffects)
        .innerJoin(savIntakeExecutions, eq(savIntakeExecutions.id, savIntakeEffects.executionId))
        .innerJoin(savMessages, eq(savMessages.id, savIntakeExecutions.messageId))
        .where(and(eq(savIntakeExecutions.threadId, message.threadId), eq(savMessages.threadId, message.threadId),
            eq(savMessages.mailboxId, message.mailboxId), eq(savMessages.direction, "inbound"), ne(savMessages.id, message.id),
            sql`lower(btrim(${savMessages.fromEmail})) = ${message.fromEmail.trim().toLowerCase()}`,
            eq(savIntakeEffects.kind, "ticket_create"), eq(savIntakeEffects.state, "confirmed")))
        .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id));
    for (const { effect, messageId } of rows) {
        const intent = effectIntent(effect), ticketId = ack(effect)?.id;
        if (effect.dispatchedAt && ticketId && intent.senderOnlyTicket && intent.sourceMessageId === messageId
            && intent.key === `create:${messageId}` && intent.marker === intakeRuntimeHash(intent.key) && intakeRuntimeHash(intent) === effect.intentHash)
            return { ticketId, sourceMessageId: messageId };
    }
}
export function privateTemplate(runtime: IntakeRuntimeConfig, reference: {
    resourceId: string;
    revisionId: string;
    sha256: string;
}, env: Record<string, string | undefined>) {
    const list = JSON.parse(env.SAV_INTAKE_RUNTIME_RESOURCES ?? "[]") as {
        resource: typeof reference;
        text: string;
        status: string;
    }[];
    if (intakeRuntimeHash(list) !== runtime.resourcesHash)
        return fault("PRIVATE_RESOURCE_CHANGED");
    const found = list.filter(r => r.resource.resourceId === reference.resourceId && r.resource.revisionId === reference.revisionId && r.resource.sha256 === reference.sha256 && r.status === "approved");
    if (found.length !== 1 || createHash("sha256").update(found[0].text).digest("hex") !== reference.sha256)
        return fault("PRIVATE_RESOURCE_MISSING");
    return found[0].text;
}
function safeHeader(s: string) {
    if (/[\r\n]/.test(s))
        return fault("GMAIL_HEADERS_INVALID");
    return s;
}
async function nextIntent(lease: ExecutionLease, effects: Effect[], options: ExecutionOptions): Promise<EffectIntent | null> {
    const plan = lease.payload.plan, d = plan.decision.disposition, messageId = lease.row.messageId;
    const confirmed = (kind: string) => effects.find(e => e.kind === kind && e.state === "confirmed");
    const existing = effects.find(e => e.state !== "confirmed");
    if (existing)
        return effectIntent(existing);
    if (d.kind === "request_identification") {
        if ((lease.payload.input as {humanResolution?:{suppressOutbound?:boolean}} | undefined)?.humanResolution?.suppressOutbound)
            return fault("OUTBOUND_SUPERVISED");
        if (confirmed("identity_send"))
            return null;
        const s = await source(lease), recipient = plan.originalRecipientEmails[0];
        assertSavOutboundRecipientAllowed(recipient);
        // SAV-235: a relayed customer's address only when proven by the plan, never the mailbox's domain; otherwise the stored sender, as before.
        if (plan.originalRecipientEmails.length !== 1 || recipient !== intakeIdentificationRecipient(plan, s.message.fromEmail, s.mailbox.email))
            return fault("IDENTIFICATION_RECIPIENT_CHANGED");
        const reference = {
            resourceId: d.template.resourceId, revisionId: d.template.revisionId, sha256: d.template.sha256
        }, text = privateTemplate(options.runtime, reference, options.env());
        const key = `identity:${lease.row.threadId}:${d.reason === "declared_registration_address_absent" ? "not_found" : "initial"}`, rfcMessageId = `<sav-intake-${intakeRuntimeHash(key)}@studio.limova.ai>`;
        const prior = s.body.headers?.["message-id"];
        if (!prior || !s.thread.gmailThreadId)
            return fault("GMAIL_HEADERS_MISSING");
        const raw = [`From: ${safeHeader(s.mailbox.email)}`, `To: ${safeHeader(recipient)}`, `Subject: =?UTF-8?B?${Buffer.from(/^re\s*:/i.test(s.message.subject) ? s.message.subject : `Re: ${s.message.subject}`).toString("base64")}?=`, `Message-ID: ${rfcMessageId}`, `In-Reply-To: ${safeHeader(prior)}`, `References: ${safeHeader([s.body.headers?.references, prior].filter(Boolean).join(" "))}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", Buffer.from(text).toString("base64")].join("\r\n");
        return {
            kind: "identity_send", permission: "send_identity_template", key, sourceMessageId: messageId, mailbox: s.mailbox.email, threadId: s.thread.gmailThreadId, recipient, text, resource: reference, rfcMessageId, raw
        };
    }
    if (d.kind !== "ticket" && d.kind !== "sender_ticket")
        return null;
    if (d.kind === "sender_ticket" && options.env().SAV_INTAKE_ZERO_TO_VALIDATE === "on"
        && !effects.length && !lease.payload.senderFallback && !lease.payload.senderFallbackRejected) {
        const threadTicket = plan.lastResortTicketId;
        const fallback = threadTicket ? { ticketId: threadTicket, sourceMessageId: messageId, threadTicket: true as const } : await readSenderFallback(lease);
        if (fallback && options.adapters.verifySenderFallback) {
            const { message } = await source(lease);
            const stage = await options.adapters.verifySenderFallback(fallback.ticketId, senderFallbackMarker(fallback), message.receivedAt, options.signal);
            if (stage) {
                if (!options.policy.mutations.includes("link_ticket")) return fault("MUTATION_NOT_GRANTED");
                // SAV-242 (Ugo 17/12): the thread's ticket held by Setup goes back to the team (« Nouveau », no owner) when the authority grants it;
                // a person's ticket, or no such right: the stage only, as before.
                const releaseSetupOwner = fallback.threadTicket && savIntakeNoSilentEndEnabled(options.env()) && options.adapters.setupOwnerOfTicket
                    && options.policy.mutations.includes("release_setup_ticket_owner") && options.policy.mutations.includes("set_ticket_new")
                    ? await options.adapters.setupOwnerOfTicket(fallback.ticketId, options.signal) : null;
                lease.payload.senderFallback = { ...fallback, stageNew: stage === "reopen_or_link" || Boolean(releaseSetupOwner), ...(releaseSetupOwner ? { releaseSetupOwner } : {}) };
                await saveExecutionPayload(lease);
            }
        }
    }
    // Resolve only before the first creation intent. Existing tickets/effect receipts are never upgraded.
    if (d.kind === "ticket" && d.target.operation === "create" && !effects.some(e => e.kind === "ticket_create") && !lease.payload.originalRequestTicket) {
        const original = await readOriginalRequestTicket(messageId, options.env());
        if (original && d.identity.addressOrigin === "customer_declared_registration") {
            const address = intakeWrittenAddresses(original.current.currentText).map(a => a.address).find(address =>
                savIntakeDeclaredAccount(original.current.currentText, address, { continuation: true }) &&
                plan.decision.evidence.some(e => e.id === "email-lookup" && e.sourceId === `lookup-${createHash("sha256").update(address).digest("base64url")}`));
            if (address) {
                if (!options.policy.mutations.includes("append_ticket_note")) return fault("MUTATION_NOT_GRANTED");
                lease.payload.originalRequestTicket = { messageId: original.message.id, address };
                await saveExecutionPayload(lease);
            }
        }
    }
    const original = lease.payload.originalRequestTicket;
    if ((d.kind === "sender_ticket" ? !lease.payload.senderFallback : d.target.operation === "create") && !confirmed("ticket_create")) {
        if (!plan.newTicket)
            return fault("CREATION_INTENT_MISSING");
        // SAV-72: the description is the stored incoming email, not the planner summary.
        const s = await source(lease, original?.messageId), key = `create:${messageId}`, marker = intakeRuntimeHash(key);
        const description = intakeTicketDescription({ subject: s.message.subject, text: s.body.text, unreadAttachmentNotice: intakeUnreadAttachmentNotice(plan.newTicket.description) });
        const owner = d.kind === "ticket" ? await ownerAtCreation(lease, options) : null;
        const categories = options.env().SAV_INTAKE_ZERO_TO_VALIDATE === "on" || options.env().SAV_INTAKE_THREAD_ALWAYS_LINK === "on"
            ? (["finance", "cancellation"] as const).filter(kind => plan.decision.requests.some(request => request.kind === kind))
                .map(kind => kind === "finance" ? "billing" as const : "cancellation" as const)
            : plan.decision.classification === "finance" ? ["billing" as const] : plan.decision.classification === "cancellation" ? ["cancellation" as const] : [];
        return {
            kind: "ticket_create", permission: "create_ticket", key, sourceMessageId: messageId, ...(d.kind === "ticket" ? { contactId: d.target.contactId } : { senderOnlyTicket: true as const }), marker, properties: {
                ...savSupportTicketProperties({
                    title: plan.newTicket.title, description: `${description}\n\n[Studio intake: ${marker}]`, preserveTitle: true, categories: categories.length ? categories : undefined
                }), ...(owner ? { hubspot_owner_id: owner } : {})
            }
        };
    }
    const ticketId = finalTicket(lease, effects);
    if (!ticketId)
        return fault("FINAL_TICKET_MISSING");
    const emailSources = [messageId, ...(original ? [original.messageId] : [])];
    const sourceConfirmed = (kind: string, id: string) => effects.find(e => e.kind === kind && e.state === "confirmed" && effectIntent(e).sourceMessageId === id);
    const emailsDone = emailSources.every(id => sourceConfirmed("email_associate", id));
    const replyEmailId = sourceConfirmed("email_create", messageId);
    const noteText = original ? (emailsDone ? [plan.noteText,
        `Le client a donné son adresse d'inscription ${original.address} dans un second mail (identifiant du mail HubSpot : ${replyEmailId ? ack(replyEmailId)?.id : ""}).`].filter(Boolean).join("\n\n") : null) : plan.noteText;
    if (noteText && !confirmed("note_create")) {
        const key = `note:${messageId}:${ticketId}`, marker = intakeRuntimeHash(key);
        return {
            kind: "note_create", permission: "append_ticket_note", key, ticketId, sourceMessageId: messageId, text: noteText, marker, properties: {
                hs_note_body: renderIntakeNote(noteText, marker), hs_timestamp: plan.decision.receivedAt
            }
        };
    }
    if (noteText && !confirmed("note_associate")) {
        const creation = confirmed("note_create")!, id = ack(creation)?.id;
        if (!id)
            return fault("NOTE_ACK_MISSING");
        return {
            kind: "note_associate", permission: "append_ticket_note", key: `note-association:${messageId}:${ticketId}`, ticketId, objectId: id, sourceMessageId: messageId, expectedProperties: effectIntent(creation).properties, confirmedNoteCreate: { effectId: creation.id, objectId: id }
        };
    }
    for (const emailMessageId of emailSources) {
        if (!sourceConfirmed("email_create", emailMessageId)) {
            const s = await source(lease, emailMessageId);
            const key = emailMessageId === messageId ? `email:${messageId}` : `email:${messageId}:original:${emailMessageId}`, marker = intakeRuntimeHash(key);
            // A previous continuation may have confirmed A's email before its execution finished.
            // Its receipt is authoritative even when finishExecution has not saved hubspotEmailId yet.
            // The current business key is resumed from its stored intent above, never treated as a prior receipt.
            const previous = emailMessageId !== messageId ? await requireDb().select().from(savIntakeEffects).where(and(ne(savIntakeEffects.businessKey, key), or(
                eq(savIntakeEffects.businessKey, `email:${emailMessageId}`),
                sql`${savIntakeEffects.businessKey} like ${`email:%:original:${emailMessageId}`}`))) : [];
            if (previous.some(e => e.kind !== "email_create" || e.state !== "confirmed" || !ack(e)?.id || effectIntent(e).sourceMessageId !== emailMessageId))
                return fault("RECONCILIATION_REQUIRED");
            const ids = new Set([s.message.hubspotEmailId, ...previous.map(e => ack(e)?.id)].filter(Boolean));
            if (ids.size > 1) return fault("EMAIL_ACK_CONFLICT");
            const prior = previous[0], objectId = s.message.hubspotEmailId ?? (prior ? ack(prior)?.id : undefined);
            return {
                kind: "email_create", permission: "associate_email", key, sourceMessageId: emailMessageId, marker, ticketId, ...(objectId ? {
                    objectId
                } : {}), properties: {
                    hs_timestamp: s.message.receivedAt.toISOString(), hs_email_direction: "INCOMING_EMAIL", hs_email_subject: s.message.subject, hs_email_text: objectId ? s.body.text : `${s.body.text}\n\n[Studio intake email: ${marker}]`, hs_email_headers: JSON.stringify({
                        from: {
                            email: s.message.fromEmail
                        }, to: s.message.toEmails.map(email => ({
                            email
                        })), cc: [], bcc: []
                    })
                }, ...(prior && objectId === ack(prior)?.id ? { properties: effectIntent(prior).properties } : {})
            };
        }
        if (!sourceConfirmed("email_associate", emailMessageId)) {
            const creation = sourceConfirmed("email_create", emailMessageId)!;
            const id = ack(creation)?.id;
            if (!id)
                return fault("EMAIL_ACK_MISSING");
            return {
                kind: "email_associate", permission: "associate_email", key: `email-association:${emailMessageId}:${ticketId}`, ...(original ? { reuseExistingAssociation: true } : {}), ticketId, objectId: id, sourceMessageId: emailMessageId, expectedProperties: effectIntent(creation).properties
            };
        }
    }
    if ((d.kind === "sender_ticket" ? lease.payload.senderFallback?.stageNew
        : d.target.operation === "reopen" || d.target.operation === "link" && !d.target.alreadyNew) && !confirmed("stage_new")) {
        // The PATCH sets the stage only, so whatever owner the ticket has is kept. An owner
        // change by the team does not alter the choice (Ugo, 27/10): it no longer blocks.
        const t = Object.values(lease.payload.baseline?.tickets ?? {}).flat().find(t => t.id === ticketId);
        return {
            kind: "stage_new", permission: "set_ticket_new", key: `stage-new:${messageId}:${ticketId}`, ticketId, sourceMessageId: messageId, expectedOwnerId: t?.ownerId ?? null,
            ...(d.kind === "sender_ticket" && lease.payload.senderFallback?.releaseSetupOwner ? { releaseSetupOwnerId: lease.payload.senderFallback.releaseSetupOwner } : {})
        };
    }
    // No automatic V2 owner (review R1, 31/10): HubSpot's PATCH has no conditional form (no
    // If-Match or compare-and-set on hubspot_owner_id), so a read then a write can overwrite a
    // human who takes the ticket in between. Whatever the policy, the port or its decision, V1
    // finishes as before and the case stays the team's until a guaranteed path is decided.
    return null;
}
/** Pilot access (3/11, local): the only owner V1 may set is in the creation POST itself, decided once
 * when the intent is planned (it is then stored and hashed, so a retry sends the same body). Without the
 * policy permission or the port, the intent is byte-identical to before. A refusal, or a decision that
 * cannot be read, creates the ticket without owner: the team keeps it, as today. */
async function ownerAtCreation(lease: ExecutionLease, options: ExecutionOptions): Promise<string | null> {
    if (!options.policy.mutations.includes("create_ticket_v2_owner") || !options.adapters.v2OwnerAtCreation)
        return null;
    let decided: Awaited<ReturnType<NonNullable<ExecutorAdapters["v2OwnerAtCreation"]>>>;
    try { decided = await options.adapters.v2OwnerAtCreation({ decision: lease.payload.plan.decision, signal: options.signal }); }
    catch { return null; }
    return decided.assign && /^[0-9]{1,20}$/.test(decided.ownerId) ? decided.ownerId : null;
}
/** Review F2 (3/11): the V2 owner a planned creation carries is asked again as late as possible before the marker, after
 * the CRM reads of `preflight`, with the permission read live, pauses, configuration and admission of today. Only a planned
 * creation with an owner is concerned; without an owner nothing is asked, so the default path is unchanged. An unreadable
 * configuration, authority or port withdraws the owner for good (closed: the team keeps the ticket). Not atomic with the POST:
 * what changes after this read, during the marker, the last pause check or the POST itself, is not seen (review R2). */
async function creationOwnerStillGranted(lease: ExecutionLease, options: ExecutionOptions, intent: EffectIntent) {
    const planned = intent.kind === "ticket_create" ? intent.properties?.hubspot_owner_id : undefined;
    if (!planned) return true;
    const config = intakeExecutionConfig(options.env());
    if (!config) return false;
    try {
        const { policy } = await readIntakeExecutionAuthority(config);
        if (!policy.mutations.includes("create_ticket_v2_owner")) return false;
    }
    catch { return false; }
    return await ownerAtCreation(lease, options) === planned;
}
async function live(lease: ExecutionLease, options: ExecutionOptions, permission?: string) {
    const config = intakeExecutionConfig(options.env()), runtime = savIntakeRuntimeConfig(options.env());
    // SAV-217: a pass whose 55 s are over says so (same resumption), not "writes disabled by the configuration".
    if (options.signal.aborted) return fault("PASS_EXPIRED");
    if (!config || !runtime || lease.row.policyId !== options.config.policyId || lease.row.policyHash !== options.config.policyHash || config.policyId !== options.config.policyId || config.policyHash !== options.config.policyHash || runtime.configHash !== options.runtime.configHash)
        return fault("DISABLED");
    // SAV-195 (195-4): switch on, an execution admitted under a configuration bound to today's (same routing key) goes on; absent, equality only.
    if (lease.payload.runtimeConfigHash !== options.runtime.configHash && !await intakeRunBound(requireDb(), { configHash: lease.payload.runtimeConfigHash }, options.runtime))
        return fault("DISABLED");
    // Checked before every marker and every provider dispatch, like the authority below.
    await assertSavAgentActionsAllowed(requireDb());
    const [boundRun] = await requireDb().select().from(savIntakeRuns).where(eq(savIntakeRuns.id, lease.payload.lastRunId));
    if (!boundRun || !await intakeExecutionConfigurationBound(lease.row, lease.payload, runtime, undefined, options.env())) return fault("VERSION_INCOMPATIBLE");
    const { policy } = await readIntakeExecutionAuthority(config);
    if (permission && !policy.mutations.includes(permission as typeof policy.mutations[number]))
        return fault("MUTATION_NOT_GRANTED");
    const operation = lease.payload.plan.decision.disposition;
    if (operation.kind === "ticket" && !policy.mutations.includes(operation.target.operation === "create" ? "create_ticket" : "link_ticket"))
        return fault("MUTATION_NOT_GRANTED");
    if (operation.kind === "sender_ticket" && lease.payload.senderFallback
        && (!policy.mutations.includes("link_ticket") || lease.payload.senderFallback.stageNew && !policy.mutations.includes("set_ticket_new")
            || lease.payload.senderFallback.releaseSetupOwner && !policy.mutations.includes("release_setup_ticket_owner")))
        return fault("MUTATION_NOT_GRANTED");
    await requireDb().transaction(tx => assertExecutionLocal(tx, lease));
    return policy;
}
async function preflight(lease: ExecutionLease, options: ExecutionOptions, intent?: EffectIntent) {
    const d = lease.payload.plan.decision.disposition;
    const authority = await live(lease, options, intent?.permission);
    const s = await source(lease);
    if (d.kind === "ticket" && !authority.mutations.includes(d.target.operation === "create" ? "create_ticket" : "link_ticket"))
        return fault("MUTATION_NOT_GRANTED");
    // A creation planned with the V2 owner (the STORED intent once the effect exists: `nextIntent` returns it) is sent only
    // while the policy still grants it. In practice any policy change first fails the policy-hash binding (`DISABLED` in
    // `live`); this check is the second guard, for an authority that would keep its hash.
    if (intent?.kind === "ticket_create" && intent.properties?.hubspot_owner_id && !authority.mutations.includes("create_ticket_v2_owner"))
        return fault("MUTATION_NOT_GRANTED");
    const fallback = d.kind === "sender_ticket" ? lease.payload.senderFallback : undefined;
    if (fallback) {
        if (!options.adapters.verifySenderFallback) return fault("CRM_CHANGED");
        const stage = await options.adapters.verifySenderFallback(fallback.ticketId, senderFallbackMarker(fallback), s.message.receivedAt, options.signal);
        if (!stage) {
            if (!await rejectUndispatchedSenderFallback(lease)) return fault("CRM_CHANGED");
            return retrySenderIntent;
        }
        if (stage === "reopen_or_link" && (await getExecutionEffects(lease.row.id)).some(effect => effect.kind === "stage_new" && effect.state === "confirmed"))
            return fault("CRM_CHANGED");
        if (stage === "reopen_or_link" && !fallback.stageNew) {
            if (!authority.mutations.includes("set_ticket_new")) return fault("MUTATION_NOT_GRANTED");
            fallback.stageNew = true;
            await saveExecutionPayload(lease);
            if (!intent) return retrySenderIntent;
        }
    }
    const snapshot = await options.adapters.readCrm(lease.payload.plan, lease.payload.input, options.runtime, options.signal);
    const human = (lease.payload.input as { humanResolution?: unknown } | undefined)?.humanResolution;
    if (d.kind === "ticket" && !human && (options.env().SAV_INTAKE_ZERO_TO_VALIDATE === "on" || options.env().SAV_INTAKE_THREAD_ALWAYS_LINK === "on")) {
        // SAV-235: a relayed customer's ticket is checked against the customer's proven address (`retainedAddress`), never the colleague's.
        const sender = d.identity.addressOrigin === "forwarded_original" ? snapshot.address : s.message.fromEmail.trim().toLowerCase();
        if (!snapshot.contacts[d.target.contactId]?.emails.some(email => email.trim().toLowerCase() === sender))
            return fault("ADDRESS_PROOF_UNRESOLVED");
    }
    await expandExecutionScope(lease, options.adapters.scope(snapshot, lease.row.threadId, finalTicket(lease, await getExecutionEffects(lease.row.id))));
    if (!lease.payload.baseline) {
        const ignored = assertOriginalExecutionCrm(lease.payload.plan, snapshot, lease.payload.originalCrm);
        lease.payload.baseline = snapshot;
        await saveExecutionPayload(lease);
        if (ignored.length) await requireDb().transaction(tx => executionJournal(tx, lease.row.id, "crm_change_ignored", { phase: "original", changes: ignored }));
    }
    else {
        await live(lease,options,intent?.permission);
        const effects = await getExecutionEffects(lease.row.id);
        const destination = finalTicket(lease, effects);
        if (d.kind === "sender_ticket" && destination && !fallback) {
            const created = effects.find(effect => effect.kind === "ticket_create" && effect.state === "confirmed");
            if (!created?.dispatchedAt || ack(created)?.id !== destination) return fault("FINAL_TICKET_MISSING");
            const proof = await options.adapters.verify(effectIntent(created), ack(created), created.dispatchedAt, options.signal);
            if (!proof.confirmed || !proof.attributed || proof.ack?.id !== destination) return fault("CRM_CHANGED");
        }
        // Sender-only creation proves its destination via the original marker and an empty contact association.
        const concurrent = assertExecutionCrmUnchanged(lease.payload.baseline, snapshot, effects, {
            finalizing: !intent, nextKind: intent?.kind, targetTicketId: d.kind === "sender_ticket" ? null : destination,
        });
        // A clean comparison closes the earlier delta and its schedule; confirmed effects stay.
        if(lease.payload.crmDelta||lease.payload.crmRecheck){delete lease.payload.crmDelta;delete lease.payload.crmRecheck;await saveExecutionPayload(lease);}
        const receipt = intakeRuntimeHash(concurrent);
        if (concurrent.length && lease.payload.concurrentHistoryHash !== receipt) {
            lease.payload.concurrentHistoryHash = receipt;
            await requireDb().transaction(tx => executionJournal(tx, lease.row.id, "crm_change_ignored", { phase: intent ? "continue" : "finalization_only", changes: concurrent }));
            await saveExecutionPayload(lease);
        }
    }
    if (typeof options.adapters.gmailCurrent !== "function")
        return fault("GMAIL_CONTROL_REQUIRED");
    await options.adapters.gmailCurrent(s.mailbox.email, s.thread.gmailThreadId, s.message.gmailMessageId!, options.signal);
    if (intent?.kind === "identity_send") {
        if (typeof options.adapters.gmailPermissions !== "function")
            return fault("GMAIL_PERMISSION_REQUIRED");
        await options.adapters.gmailPermissions(s.mailbox.email, options.signal);
        privateTemplate(options.runtime, intent.resource!, options.env());
    }
    const finalAuthority = await live(lease, options, intent?.permission);
    if (d.kind === "ticket" && !finalAuthority.mutations.includes(d.target.operation === "create" ? "create_ticket" : "link_ticket"))
        return fault("MUTATION_NOT_GRANTED");
    return finalAuthority;
}
/** What differs between the executions this one protocol drives. The default is the V1 intake execution, unchanged; SAV-10 passes the case-effect
 * driver (`cases/case-effect-driver.ts`) for `reply_send` / `case_note`. The marker-before-send, no-resend and read-only verification below are shared. */
export type PassDriver = {
    claim(executionId: string): ReturnType<typeof claimExecutionOrBlock>;
    adopt(lease: ExecutionLease, options: ExecutionOptions): Promise<unknown>;
    nextIntent(lease: ExecutionLease, effects: Effect[], options: ExecutionOptions): Promise<EffectIntent | null>;
    preflight(lease: ExecutionLease, options: ExecutionOptions, intent?: EffectIntent): Promise<unknown>;
    live(lease: ExecutionLease, options: ExecutionOptions, permission?: string): Promise<unknown>;
    finish(lease: ExecutionLease, effects: Effect[]): Promise<void>;
    end(lease: ExecutionLease, state: "waiting" | "uncertain", reason: string, crm?: Parameters<typeof endExecutionPass>[3], notBefore?: Date): Promise<void>;
    /** OPTIONAL. A driver that provides it settles a read-only verification itself: the provider read has finished (outside any transaction) and this call
     * re-checks the lease and the exact effect that was read, then confirms or defers in ONE transaction. `stale` = the lease or the effect moved while the
     * provider answered: nothing was written and the result is discarded. Without it (V1 intake, supervised case driver) the protocol below is unchanged. */
    applyVerification?(lease: ExecutionLease, observed: Effect, outcome: VerificationOutcome): Promise<VerificationSettlement>;
    /** OPTIONAL. Defers (one more read, schedule +60 s) an effect after an error thrown PAST its marker. A driver that provides it settles the deferral itself, under its
     * lease and only for the attempt this pass marked (`seen`): a pass that lost its lease, or whose effect is on a later attempt, consumes nothing. Without it (V1 intake,
     * the verification-only driver) the protocol below is unchanged. */
    deferEffect?(lease: ExecutionLease, seen: Effect, reason: string): Promise<void>;
};
/** SAV-188 (reviews 03-04/12, Ugo's decision 04/12): one bound for one provider call. With a pass deadline (V1 cron batch and wake), once its marker
 * is written the call runs under its own signal of this length, never the pass signal, so an admitted send is never cut. No start margin: measured
 * on production (27/11-04/12), a 20 s margin before the marker would have deferred 22-47 % of woken dossiers. The pass can therefore end up to this
 * bound after its 55 s, inside the 80 s lease. 20 s = the HubSpot write cap (hubspot-transport) and the Gmail request default (gmail.ts). */
export const SAV_INTAKE_EFFECT_CALL_MS = 20_000;
export type VerificationOutcome = { proof: Awaited<ReturnType<ExecutorAdapters["verify"]>> } | { error: string };
export type VerificationSettlement = "confirmed" | "deferred" | "stale";
const intakePassDriver: PassDriver = {
    claim: claimExecutionOrBlock, adopt: adoptCurrentExecutionVersion, nextIntent, preflight, live,
    finish: (lease, effects) => finishExecution(lease, finalTicket(lease, effects)), end: endExecutionPass,
};
export async function executeIntakePass(executionId: string, options: ExecutionOptions, hooks: {
    beforeMarker?: (effect: Effect) => Promise<void>;
    afterMarker?: (effect: Effect) => Promise<void>;
    afterAck?: (effect: Effect) => Promise<void>;
    afterConfirm?: (effect: Effect) => Promise<void>;
} = {}, driver: PassDriver = intakePassDriver) {
    // Any agent pause: no lease, no state change; the execution resumes as it was left.
    const paused = savAgentPauseCode(await readSavAgentPause(requireDb()));
    if (paused)
        return {
            skipped: paused
        };
    const claim = await driver.claim(executionId);
    if ("blocked" in claim)
        return {
            skipped: claim.blocked
        };
    const lease = claim.lease;
    let current: Effect | undefined;
    try {
        await driver.adopt(lease, options);
        for (let n = 0; n < 8; n++) {
            current = undefined;
            const effects = await getExecutionEffects(executionId), intent = await driver.nextIntent(lease, effects, options);
            if (!intent) {
                if (await driver.preflight(lease, options) === retrySenderIntent) continue;
                await driver.finish(lease, effects);
                return {
                    state: "confirmed", executionId
                };
            }
            current = effects.find(e => e.businessKey === intent.key);
            if (!current) {
                if (await driver.preflight(lease, options, intent) === retrySenderIntent) continue;
                const prepared = intent.kind === "ticket_create" && !intent.senderOnlyTicket && options.adapters.prepareTicketHistory
                    ? { ...intent, ticketHistory: await options.adapters.prepareTicketHistory(intent.contactId!, options.signal) } : intent;
                current = intent.kind === "identity_send" ? await identityEpisodeEffect(lease, intent) : await ensureExecutionEffect(lease, prepared);
            }
            if (current.state === "planned") {
                const stored = effectIntent(current), through = Date.parse(stored.ticketHistory?.through ?? "");
                if (current.kind === "ticket_create" && !stored.senderOnlyTicket && options.adapters.prepareTicketHistory && (!Number.isFinite(through) || Date.now() - through > 60_000))
                    current = await refreshCreationHistory(lease, current, await options.adapters.prepareTicketHistory(stored.contactId!, options.signal));
                await hooks.beforeMarker?.(current);
                // Review F1: the checks read the STORED creation, the body that will be sent.
                if (await driver.preflight(lease, options, current.kind === "ticket_create" ? effectIntent(current) : intent) === retrySenderIntent) continue;
                // Review F2/R2: after the CRM reads of preflight, a V2 owner no longer granted (permission, pause, configuration,
                // admission) leaves the planned creation without owner (a subset of the body just checked), so the team keeps
                // the ticket. Nothing was sent yet; no ticket exists to write on. Only local reads follow until the POST.
                if (current.kind === "ticket_create" && !await creationOwnerStillGranted(lease, options, effectIntent(current)))
                    current = await withdrawCreationOwner(lease, current, "SAV_INTAKE_EXECUTION_V2_OWNER_WITHDRAWN");
                current = await markEffectDispatched(lease, current);
                await hooks.afterMarker?.(current);
                // Last pause check before the provider call. A pause seen here proves nothing
                // left: the action returns to planned. Past this line an admitted action finishes.
                // SAV-188 review 4: live() checks the pass signal before its own SQL reads; checked again on its return, so a call started
                // here always ends inside the 80 s lease (pass end + its 20 s bound).
                const passOver = () => options.deadlineMs !== undefined && (options.signal.aborted || Date.now() >= options.deadlineMs);
                try {
                    await driver.live(lease, options, intent.permission);
                    if (passOver()) fault("PASS_EXPIRED");
                }
                catch (error) {
                    // SAV-188 review 2: the pass deadline reached here also proves nothing left (no provider call yet): back to planned.
                    if ((pauseCodes.has(code(error)) || passOver())
                        && await withdrawUndispatchedEffect(lease, current, code(error))) current = undefined;
                    throw error;
                }
                const result = await options.adapters.dispatch(effectIntent(current),
                    options.deadlineMs === undefined ? options.signal : AbortSignal.timeout(SAV_INTAKE_EFFECT_CALL_MS));
                await recordEffectAck(current, result);
                await hooks.afterAck?.(current);
                current = (await getExecutionEffects(executionId)).find(e => e.id === current!.id)!;
            }
            // No dispatch from acked/dispatched/uncertain. Verification remains read only
            // even if authority/pause/version changed while a provider response arrived.
            if (current.reconcileAttempts >= 5 || current.nextReconcileAt && current.nextReconcileAt > new Date()) {
                await driver.end(lease, "uncertain", "SAV_INTAKE_EXECUTION_RECONCILIATION_WAITING");
                return {
                    state: "uncertain", executionId
                };
            }
            if (driver.applyVerification) {
                // Disarm the generic catch below BEFORE any await: from here the driver owns every write about this effect, under its lease. A provider error is an
                // outcome (one deferred read), never an unfenced defer; an error of the settlement itself rolled back, so nothing is deferred twice.
                const observed = current;
                current = undefined;
                let outcome: VerificationOutcome;
                try { outcome = { proof: await options.adapters.verify(await verificationIntent(observed, savIntakeEmailVerifyReceiptEnabled(options.env())), ack(observed), observed.dispatchedAt!, AbortSignal.timeout(15000)) }; }
                catch { outcome = { error: "SAV_INTAKE_EXECUTION_RECONCILIATION_UNAVAILABLE" }; }
                const settled = await driver.applyVerification(lease, observed, outcome);
                if (settled === "stale")
                    return {
                        skipped: "SAV_INTAKE_EXECUTION_VERIFICATION_STALE", executionId
                    };
                if (settled === "confirmed") await hooks.afterConfirm?.(observed);
                if (settled === "deferred") {
                    const reason = "error" in outcome ? outcome.error : "SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED";
                    await driver.end(lease, "uncertain", reason);
                    return {
                        state: "uncertain", executionId
                    };
                }
                await driver.live(lease, options);
                continue;
            }
            const proof = await options.adapters.verify(await verificationIntent(current, savIntakeEmailVerifyReceiptEnabled(options.env())), ack(current), current.dispatchedAt!, AbortSignal.timeout(15000));
            if (!proof.confirmed || !proof.attributed) {
                await deferExecutionEffect(current, "SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED");
                await driver.end(lease, "uncertain", "SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED");
                return {
                    state: "uncertain", executionId
                };
            }
            await confirmExecutionEffect(current, proof, proof.ack);
            await hooks.afterConfirm?.(current);
            current = undefined;
            await driver.live(lease, options);
        }
        await driver.end(lease, "waiting", "SAV_INTAKE_EXECUTION_PASS_LIMIT");
        return {
            state: "waiting", executionId
        };
    }
    catch (error) {
        // SAV-217: V1 only. A V2 driver (it settles its own effects) keeps main's reason and attempt count.
        const limited = driver.deferEffect ? null : hubspotRateLimit(error);
        const reason = limited ? SAV_INTAKE_CRM_RATE_LIMITED_REASON : code(error), delta = error instanceof IntakeCrmDeltaError ? error.diagnostic : undefined;
        if(delta){lease.payload.crmDelta=delta;await saveExecutionPayload(lease);}
        if (current && current.state !== "planned") {
            const [row] = (await getExecutionEffects(executionId)).filter(e => e.id === current!.id);
            if (row?.state !== "confirmed") {
                if (driver.deferEffect) await driver.deferEffect(lease, current, reason);
                else await deferExecutionEffect(row ?? current, reason, undefined, limited);
            }
        }
        const uncertain = (await getExecutionEffects(executionId)).some(e => ["dispatched", "acked", "uncertain"].includes(e.state));
        // CRM waits follow a durable, bounded schedule; a real change goes to a person.
        await driver.end(lease, uncertain ? "uncertain" : "waiting", reason, uncertain ? undefined : crmRecheckDecision(reason, delta) ?? undefined,
            !uncertain && limited?.retryAt ? new Date(limited.retryAt) : undefined);
        return {
            state: uncertain ? "uncertain" : "waiting", reason, executionId
        };
    }
}
const effectDueForRecovery = (effect: Effect) => ["dispatched", "acked", "uncertain"].includes(effect.state) && effect.reconcileAttempts < 5
    && (!effect.nextReconcileAt || effect.nextReconcileAt <= new Date());
async function lockedRecoveryEffect(tx: ExecutionTx, executionId: string, effectId: string) {
    if (!(await activeExecutionEffects(executionId, tx)).some(effect => effect.id === effectId)) return null;
    const [effect] = await tx.select().from(savIntakeEffects).where(and(eq(savIntakeEffects.id, effectId), eq(savIntakeEffects.executionId, executionId))).for("update");
    return effect && effectDueForRecovery(effect) ? effect : null;
}
/** Recovery has no dispatch capability and never consults a grant to accept ACKs. */
export async function reconcileIntakeEffectsReadOnly(executionId: string, adapters: Pick<ExecutorAdapters, "verify">, deadlineMs = Date.now() + 30000) {
    const lease = await claimEffectRecovery(executionId);
    if (!lease) return { checked: 0, effects: await getExecutionEffects(executionId) };
    let checked = 0;
    try {
        for (const candidate of await getExecutionEffects(executionId)) {
            if (checked >= 2 || Date.now() >= deadlineMs) break;
            const selected = await withEffectRecoveryLease(lease, tx => lockedRecoveryEffect(tx, executionId, candidate.id));
            if (!selected.owned) break;
            const effect = selected.value;
            if (!effect) continue;
            checked++;
            let proof: Awaited<ReturnType<ExecutorAdapters["verify"]>> | undefined;
            let reason = "SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED", limited: ReturnType<typeof hubspotRateLimit> = null;
            try {
                proof = await adapters.verify(await verificationIntent(effect, savIntakeEmailVerifyReceiptEnabled(process.env)), ack(effect), effect.dispatchedAt!, AbortSignal.timeout(Math.max(1, Math.min(15000, deadlineMs - Date.now()))));
            } catch (error) {
                limited = hubspotRateLimit(error);
                reason = limited ? SAV_INTAKE_CRM_RATE_LIMITED_REASON : "SAV_INTAKE_EXECUTION_RECONCILIATION_UNAVAILABLE";
            }
            // The provider read may outlive its lease or another owner may win.
            // Such a stale read cannot confirm, defer, or consume a retry.
            await withEffectRecoveryLease(lease, async tx => {
                const current = await lockedRecoveryEffect(tx, executionId, effect.id);
                if (!current || current.attemptId !== effect.attemptId || current.reconcileAttempts !== effect.reconcileAttempts) return;
                if (proof?.confirmed && proof.attributed) await confirmExecutionEffect(current, proof, proof.ack, tx);
                else await deferExecutionEffect(current, reason, tx, limited);
            });
        }
    } finally {
        if (await releaseEffectRecovery(lease)) await releaseRecoveredExecutionScope(executionId);
    }
    return { checked, effects: await getExecutionEffects(executionId) };
}
export async function pendingIntakeEffectRecoveries(now = new Date()) {
    return requireDb().selectDistinct({
        id: savIntakeExecutions.id, updatedAt: savIntakeExecutions.updatedAt
    }).from(savIntakeExecutions).innerJoin(savIntakeEffects, eq(savIntakeEffects.executionId, savIntakeExecutions.id)).where(and(
        or(sql`${savIntakeExecutions.leaseUntil} is null`, lte(savIntakeExecutions.leaseUntil, now)),
        inArray(savIntakeEffects.state, ["dispatched", "acked", "uncertain"]), sql `${savIntakeEffects.reconcileAttempts}<5`, or(sql `${savIntakeEffects.nextReconcileAt} is null`, lte(savIntakeEffects.nextReconcileAt, now)))).orderBy(savIntakeExecutions.updatedAt, savIntakeExecutions.id).limit(2);
}
/** Night V1 cycle 1 (M-1): why admission answered ADMISSION_LIMIT, read-only (mirrors execution-store's check). */
async function admissionLimitCause(): Promise<"ledger_incoherent" | "ceiling_reached"> {
    const db = requireDb(), [budget] = await db.select().from(savIntakeExecutionBudget).where(eq(savIntakeExecutionBudget.id, "global"));
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(savIntakeExecutions);
    return !budget || budget.admitted !== Number(row?.n ?? 0) ? "ledger_incoherent" : "ceiling_reached";
}
const SCAN_OCCUPIED = ["SAV_INTAKE_EXECUTION_SCOPE_OCCUPIED", "SAV_INTAKE_EXECUTION_LEGACY_SCOPE_OCCUPIED", "SAV_INTAKE_EXECUTION_LEGACY_SCOPE_UNKNOWN"];
const SCAN_RUN_REFUSALS = [...SCAN_OCCUPIED, "SAV_INTAKE_EXECUTION_NOT_ADMITTED", "SAV_INTAKE_EXECUTION_PLAN_INVALID"];
export async function scanIntakeExecutionCandidates(options: ExecutionOptions) {
    await releaseNeverDispatchedIntakeScopes(options.runtime.mailboxId);
    const key = "sav-intake-execution-scan-v1", db = requireDb(), [cursor] = await db.select().from(savSyncState).where(eq(savSyncState.key, key));
    const handledIds = await listSavExternalCompletionMessageIds(db, false, options.runtime.mailboxId);
    const notHandled = handledIds.length ? sql`${savIntakeRuns.messageId} not in (${sql.join(handledIds.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
    const base = and(notHandled, eq(savIntakeRuns.isCurrent, true), eq(savIntakeRuns.state, "observed"), sql `(not exists(select 1 from sav.intake_executions e where e.message_id=${savIntakeRuns.messageId})
        or exists(select 1 from sav.intake_executions e join sav.intake_execution_policies p on p.id=e.policy_id
          where e.message_id=${savIntakeRuns.messageId} and e.run_id=${savIntakeRuns.id} and e.run_version=${savIntakeRuns.version}
          and ${savIntakeRuns.humanChoiceCiphertext} is not null and e.state in ('pending','waiting')
          and (e.lease_until is null or e.lease_until<=now()) and e.policy_id<>${options.config.policyId} and p.state='revoked'
          and not exists(select 1 from sav.intake_effects f where f.execution_id=e.id and
            (f.state<>'planned' or f.dispatched_at is not null or f.dispatch_token is not null or f.ack_ciphertext is not null or f.confirmed_at is not null))))`, sql `exists(select 1 from sav.threads t where t.id=${savIntakeRuns.threadId} and not t.ai_paused)`);
    const scanCursor = cursor?.cursor ? JSON.parse(cursor.cursor) as {
        at: string;
        id: string;
    } : null;
    let candidates = await db.select({
        id: savIntakeRuns.id, createdAt: savIntakeRuns.createdAt
    }).from(savIntakeRuns).where(and(base, scanCursor ? sql `(${savIntakeRuns.createdAt},${savIntakeRuns.id}) > (${scanCursor.at}::timestamptz,${scanCursor.id}::uuid)` : undefined)).orderBy(savIntakeRuns.createdAt, savIntakeRuns.id).limit(4);
    if (!candidates.length && cursor?.cursor)
        candidates = await db.select({
            id: savIntakeRuns.id, createdAt: savIntakeRuns.createdAt
        }).from(savIntakeRuns).where(base).orderBy(savIntakeRuns.createdAt, savIntakeRuns.id).limit(4);
    for (const run of candidates) {
        try {
            const [candidate] = await db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, run.id));
            if (candidate && await intakeRunConfigurationBound(candidate, options.runtime)) await admitIntakeExecution(run.id, options);
        }
        catch (error) {
            // Night V1 (C): an admission refusal commits nothing. A GLOBAL limit ends this tick on this run (retried
            // first next tick). A refusal of THIS run (scope occupied, outside the policy, invalid plan) must not abort
            // the step: it used to block every later observed run and the pending-execution pass below. It is retried
            // when the cursor wraps. Anything else still fails closed, as before.
            if (code(error) === "SAV_INTAKE_EXECUTION_ADMISSION_LIMIT") {
                // Night V1 cycle 1 (M-1): bounded trace (once per tick), read-only, same safe stop: nothing admitted,
                // cursor not advanced. Tells a reached ceiling from an incoherent admission ledger.
                console.error("sav_intake_execution_admission_limit", { runId: run.id, cause: await admissionLimitCause().catch(() => "unreadable") });
                break;
            }
            if (!SCAN_RUN_REFUSALS.includes(code(error)))
                throw error;
            if (!SCAN_OCCUPIED.includes(code(error)))
                console.error("sav_intake_execution_candidate_refused", { runId: run.id, code: code(error) });
        }
        // Cursor progress does not change evidence dates, freshness, model attempts,
        // admission counters or the immutable observation payload.
        await db.insert(savSyncState).values({
            key, cursor: JSON.stringify({
                at: run.createdAt.toISOString(), id: run.id
            }), status: "scanning"
        }).onConflictDoUpdate({
            target: savSyncState.key, set: {
                cursor: JSON.stringify({
                    at: run.createdAt.toISOString(), id: run.id
                }), updatedAt: new Date()
            }
        });
    }
    return candidates.length;
}
/** SAV-188 (Ugo 03/12, option 1): a cron pass runs several executions in a row through the same executeIntakePass (claim, lease,
 * pause and authority re-checked by each one, unchanged). The first execution starts exactly as before (same start rule, same
 * 55 s deadline). A later one starts only while its whole 55 s allowance ends before the batch window, which leaves `reserveMs`
 * of the pass to the steps that follow (measured 02/12: 40-50 s) and never lasts more than `windowMs`. `maxVerifications`
 * read-only verifications of uncertain actions (Q3). No setting: rollback by revert (Q2). */
export const SAV_INTAKE_EXECUTION_BATCH = Object.freeze({ maxExecutions: 5, maxVerifications: 2, executionMs: 55_000, reserveMs: 90_000, windowMs: 150_000 });
export type IntakeExecutionBatchStop = "empty" | "bound" | "deadline" | "paused";
export async function reconcileIntakeExecutor(overrides: {
    env?: () => Record<string, string | undefined>;
    adapters?: ExecutorAdapters;
    deadlineMs?: number;
} = {}) {
    const B = SAV_INTAKE_EXECUTION_BATCH, startedAt = Date.now();
    const environment = overrides.env ?? (() => process.env), env = environment(), deadlineMs = Math.min(overrides.deadlineMs ?? Infinity, startedAt + B.executionMs);
    const windowEnd = Math.min((overrides.deadlineMs ?? Infinity) - B.reserveMs, startedAt + B.windowMs);
    if (env.SAV_INTAKE_EXECUTION_MODE !== "execute" && env.SAV_INTAKE_EXECUTION_RECOVERY !== "read_only")
        return {
            skipped: "off"
        };
    if (!await occupationSchemaInstalled())
        return {
            skipped: "schema_absent"
        };
    const adapters = overrides.adapters ?? createIntakeExecutorAdapters({
        env: environment
    });
    const recoveries = await pendingIntakeEffectRecoveries();
    let verifications = 0;
    for (const row of recoveries.slice(0, B.maxVerifications))
        verifications += (await reconcileIntakeEffectsReadOnly(row.id, adapters, deadlineMs)).checked;
    let config: ReturnType<typeof intakeExecutionConfig>;
    try {
        config = intakeExecutionConfig(env);
    }
    catch (error) {
        return {
            skipped: code(error), recovered: recoveries.length
        };
    }
    if (!config)
        return {
            skipped: "off", recovered: recoveries.length
        };
    // Read-only recovery above continues during a pause; admission and dispatch do not.
    const paused = savAgentPauseCode(await readSavAgentPause(requireDb()));
    if (paused)
        return {
            skipped: paused, recovered: recoveries.length
        };
    const runtime = savIntakeRuntimeConfig(env);
    if (!runtime)
        return fault("OBSERVATION_REQUIRED");
    const { policy } = await readIntakeExecutionAuthority(config);
    const signal = AbortSignal.timeout(Math.max(1, deadlineMs - Date.now())), options: ExecutionOptions = {
        config, runtime, policy, adapters, signal, deadlineMs, env: environment
    };
    await scanIntakeExecutionCandidates(options);
    const seen: string[] = [];
    let first: Awaited<ReturnType<typeof executeIntakePass>> | undefined, stop: IntakeExecutionBatchStop = "empty", claimed = 0, sent = 0, confirmed = 0;
    // Counted by this pass's own calls (never re-read from shared rows): exact even when two passes select the same dossier.
    const counts = { afterAck: async () => { sent++; }, afterConfirm: async () => { confirmed++; } };
    for (;;) {
        if (seen.length >= B.maxExecutions) { stop = "bound"; break; }
        const executionId = await nextIntakeExecution(config.policyId, runtime.mailboxId, seen);
        if (!executionId) break;
        let pass = options;
        if (seen.length) {
            // Each later execution starts like a pass of its own: authority read again, then its own 55 s. Review 03/12: the time is checked again
            // AFTER the selection and this read, so the whole 55 s still ends inside the window when its signal starts.
            const later = (await readIntakeExecutionAuthority(config)).policy, startsAt = Date.now();
            if (startsAt + B.executionMs > windowEnd) { stop = "deadline"; break; }
            pass = { ...options, policy: later, signal: AbortSignal.timeout(B.executionMs), deadlineMs: startsAt + B.executionMs };
        }
        seen.push(executionId);
        const result = await executeIntakePass(executionId, pass, counts);
        first ??= result;
        if ("state" in result) claimed++;
        if ("skipped" in result && pauseCodes.has(String(result.skipped))) { stop = "paused"; break; }
    }
    // Review 04/12: sent = provider calls of this pass that returned an acknowledgement; confirmed = effects this pass confirmed;
    // a dossier left waiting does not stop the batch: the next one is checked against the window like any other.
    const batch = { selected: seen.length, claimed, sent, confirmed, verifications, stop };
    console.info("sav_intake_execution_batch", batch);
    return first ? { ...first, batch } : { skipped: "no_execution", batch };
}
/** The executor's selection, unchanged (oldest update first), minus the executions this pass already ran. */
async function nextIntakeExecution(policyId: string, mailboxId: string, seen: string[]) {
    const handledIds = await listSavExternalCompletionMessageIds(requireDb(), false, mailboxId);
    const notHandled = handledIds.length ? sql`${savIntakeExecutions.messageId} not in (${sql.join(handledIds.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
    const notSeen = seen.length ? sql`${savIntakeExecutions.id} not in (${sql.join(seen.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
    const [execution] = await requireDb().select({ id: savIntakeExecutions.id }).from(savIntakeExecutions).where(and(notHandled, notSeen, sql`not exists(select 1 from sav.intake_effect_journal parked
        where parked.execution_id = ${savIntakeExecutions.id} and parked.kind = 'before_recovery_cutoff')`, eq(savIntakeExecutions.policyId, policyId), or(eq(savIntakeExecutions.state, "pending"), and(eq(savIntakeExecutions.state, "waiting"), lte(savIntakeExecutions.updatedAt, new Date(Date.now() - 60000)), sql`not ${crmRateLimitWaitSql(sql`${savIntakeExecutions.id}`, new Date())}`, crmRecheckDueSql(sql`${savIntakeExecutions.id}`, sql`${savIntakeExecutions.messageId}`)), and(eq(savIntakeExecutions.state, "running"), or(sql`${savIntakeExecutions.leaseUntil} is null`, lte(savIntakeExecutions.leaseUntil, new Date()))), and(eq(savIntakeExecutions.state, "uncertain"), sql `(exists(select 1 from sav.intake_effects f where f.execution_id=${savIntakeExecutions.id} and f.state in ('dispatched','acked','uncertain') and f.reconcile_attempts<5 and (f.next_reconcile_at is null or f.next_reconcile_at<=now())) or not exists(select 1 from sav.intake_effects f where f.execution_id=${savIntakeExecutions.id} and f.state in ('dispatched','acked','uncertain')))`)), sql `exists(select 1 from sav.threads t where t.id=${savIntakeExecutions.threadId} and not t.ai_paused)`, sql `not exists(select 1 from sav.messages m where m.thread_id=${savIntakeExecutions.threadId} and m.direction='inbound' and m.id<>${savIntakeExecutions.messageId} and (least(m.received_at,m.created_at),m.created_at,m.id)>(select least(s.received_at,s.created_at),s.created_at,s.id from sav.messages s where s.id=${savIntakeExecutions.messageId}))`)).orderBy(savIntakeExecutions.updatedAt, savIntakeExecutions.id).limit(1);
    return execution?.id ?? null;
}
export async function readIntakeExecutionProgress(messageId: string) {
    const [row] = await requireDb().select().from(savIntakeExecutions).where(eq(savIntakeExecutions.messageId, messageId));
    if (!row)
        return null;
    const payload = decryptSavPayload<ExecutionPayload>(row.payloadCiphertext), effects = await getExecutionEffects(row.id), required = requiredExecutionKinds(payload);
    const confirmed = row.state === "confirmed" && required.length > 0 && required.every(k => effects.some(e => e.kind === k && e.state === "confirmed")) && (!payload.originalRequestTicket || [row.messageId, payload.originalRequestTicket.messageId].every(id => effects.some(e => e.kind === "email_associate" && e.state === "confirmed" && effectIntent(e).sourceMessageId === id)));
    return {
        executionId: row.id, runId: row.runId, version: row.runVersion, actorType: "ai", completionSourceHash: payload.completion?.sourceHash ?? null, state: row.state, ticketId: row.ticketId, confirmed, reason: payload.reason ?? null, ...(payload.rateLimitedUntil ? { rateLimitedUntil: payload.rateLimitedUntil } : {}), ...(payload.crmDelta?{crmDelta:publicIntakeCrmDelta(payload.crmDelta)}:{}), ...(payload.crmRecheck?{crmRecheck:publicCrmRecheck(payload.crmRecheck)}:{}), effects: effects.map(e => ({
            id: e.id, kind: e.kind, state: e.state, attemptId: e.attemptId, ack: ack(e), dispatchedAt: e.dispatchedAt, confirmedAt: e.confirmedAt
        })), learning: payload.plan.decision.classification === "finance" || payload.plan.decision.classification === "cancellation" ? "excluded" : "not_started", followupStarted: false
    };
}
/** Operator selection is an explicit, audited RO reconciliation, never a reset
 * or permission to POST. The exact same adapter verifies the chosen candidate. */
export async function reconcileIntakeEffectCandidate(effectId: string, candidateId: string, reason: string, adapters: Pick<ExecutorAdapters, "verify">) {
    const administrator = await (await import("./execution-policy")).executionAdministrator();
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(candidateId) || reason.trim().length < 10 || reason.length > 2000)
        throw Error("SAV_INTAKE_EXECUTION_RECONCILIATION_INPUT_INVALID");
    const [effect] = await requireDb().select().from(savIntakeEffects).where(eq(savIntakeEffects.id, effectId));
    if (!effect || !["dispatched", "acked", "uncertain"].includes(effect.state) || !effect.dispatchedAt)
        throw Error("SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED");
    const lease = await claimEffectRecovery(effect.executionId);
    if (!lease) throw Error("SAV_INTAKE_EXECUTION_RECOVERY_BUSY");
    try {
        const selected = await withEffectRecoveryLease(lease, async tx => {
            const [current] = await tx.select().from(savIntakeEffects).where(eq(savIntakeEffects.id, effect.id)).for("update");
            return current && ["dispatched", "acked", "uncertain"].includes(current.state) && current.dispatchedAt ? current : null;
        });
        if (!selected.owned) throw Error("SAV_INTAKE_EXECUTION_RECOVERY_BUSY");
        const current = selected.value;
        if (!current) throw Error("SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED");
        const original = ack(current), intent = effectIntent(current);
        if (original?.id && original.id !== candidateId || intent.objectId && intent.objectId !== candidateId || intent.kind === "stage_new" && intent.ticketId !== candidateId)
            throw Error("SAV_INTAKE_EXECUTION_ACK_CONFLICT");
        const proof = await adapters.verify(intent, { ...original, id: candidateId, ...(!original?.id ? { operatorCandidate: true } : {}) }, current.dispatchedAt!, AbortSignal.timeout(15000));
        const persisted = await withEffectRecoveryLease(lease, async tx => {
            const [latest] = await tx.select().from(savIntakeEffects).where(eq(savIntakeEffects.id, current.id)).for("update");
            if (!latest || latest.attemptId !== current.attemptId || !["dispatched", "acked", "uncertain"].includes(latest.state)) return false;
            if (ack(latest)?.id && ack(latest)!.id !== candidateId) throw Error("SAV_INTAKE_EXECUTION_ACK_CONFLICT");
            await executionJournal(tx, latest.executionId, "operator_candidate_checked", {
                administratorId: administrator.id, candidateId, reason: reason.trim(), confirmed: proof.confirmed, attributed: proof.attributed
            }, latest.id);
            if (!proof.confirmed || !proof.attributed) return false;
            await confirmExecutionEffect(latest, proof, proof.ack, tx);
            return true;
        });
        if (!persisted.owned) throw Error("SAV_INTAKE_EXECUTION_RECOVERY_BUSY");
        if (!persisted.value) throw Error("SAV_INTAKE_EXECUTION_RECONCILIATION_REQUIRED");
        return { confirmed: true, effectId: effect.id };
    } finally { await releaseEffectRecovery(lease); }
}
