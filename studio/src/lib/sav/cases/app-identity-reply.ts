import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCases, savMessages, savThreads } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { splitSavMessageText } from "../message-context";
import { appTicketAddressesIn, appTicketHubspotCall, associateAppTicketContact, findAppContactByEmail, type AppTicketHubspotCall } from "./app-ticket-contact";
import { readAppIdentityRow, reopenedAppIdentityRow, settleAppIdentityRow } from "./app-tickets";
import { APP_TICKET_CONTACT_PERMISSION, appTicketCategoryGated, appTicketsIdentifyOn } from "./app-tickets-config";
import { v2HubspotOwnerId } from "./intake-boundary";
import { handBackOwnerHandoverTicket, startV2FromAppIdentityReply, type AppIdentityEntryResult, type ThreadlessEntryResult } from "./threadless-entry";
import { readThreadlessAuthority, threadlessActionAllowed } from "./threadless-guard";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { HUBSPOT_NOTE_TO_TICKET } from "../intake/execution-adapters";
import { THREADLESS_MAILBOX } from "./threadless-transport";

/*
 * SAV-233 point 3 (Ugo 15/12, `SAV_APP_TICKETS_IDENTIFY=on`): the answer to an app ticket's identification email, read by the Agent SAV's customer-return gate
 * (`v2-entry.ts`) BEFORE the Agent de tri, so it never sends its own identification email nor opens a sender ticket. Only a mail on the thread of a ticket
 * whose row is `identity_sent`, a thread no case holds yet. Then:
 *   - from the address we wrote to, ONE address in its own words (limova.ai and the sender's ignored), ONE existing HubSpot contact with exactly that email, the
 *     ticket still Setup's and not billing or cancellation: the EXISTING ticket is associated to that contact (never a contact created, never a new ticket), its
 *     case is born admitted on this thread (`startV2FromAppIdentityReply`), and the caller enters the mail as a customer return: the agent answers the sender;
 *   - anything else: the team (« Nouveau », no owner, a note: the existing hand-back), nothing sent; a ticket a person took is left to that person.
 * The mail is always consumed (the caller closes the Agent de tri's run); a HubSpot read that fails holds it for the next pass. Sensitive content is judged by the
 * Agent SAV's own path (smart brain, send fences), never by a word list here. Off: not one read.
 */

export type AppIdentityReplyOutcome =
  | Readonly<{ kind: "not_identity" }>
  | Readonly<{ kind: "entered"; caseId: string }>
  /** The caller ends the Agent de tri's run, THEN settles the row (`settleAppIdentityRow`): a crash between them finds the same answer again. */
  | Readonly<{ kind: "consumed"; reason: string; settle: "identity_team" | "identity_owned" | null }>
  | Readonly<{ kind: "hold"; reason: string }>;
export type AppIdentityReplyDeps = Readonly<{
  call?: AppTicketHubspotCall;
  contactAllowed?: (observedAt: string, ownerTransitionKey: string) => Promise<boolean>;
  enter?: typeof startV2FromAppIdentityReply;
  handBack?: (input: { ticketId: string; ownerTransitionKey: string; observedAt: string }, reason: string) => Promise<ThreadlessEntryResult>;
  actionAllowed?: () => Promise<boolean>;
  noteAllowed?: (observedAt: string, ownerTransitionKey: string) => Promise<boolean>;
  stageAllowed?: (observedAt: string, ownerTransitionKey: string) => Promise<boolean>;
  now?: () => Date;
}>;
type Env = Readonly<Record<string, string | undefined>>;

const lower = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
const ticketRead = (ticketId: string) => `/crm/v3/objects/tickets/${ticketId}?properties=hubspot_owner_id,hs_pipeline_stage,hs_ticket_category`;
type TicketNow = { id?: unknown; properties?: { hubspot_owner_id?: unknown; hs_pipeline_stage?: unknown; hs_ticket_category?: unknown } };

export async function handleAppIdentityReply(run: Readonly<{ threadId: string; messageId: string }>, env: Env, deps: AppIdentityReplyDeps = {}): Promise<AppIdentityReplyOutcome> {
  if (!appTicketsIdentifyOn(env)) return { kind: "not_identity" };
  const db = requireDb();
  const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, run.threadId));
  const ticketId = thread?.hubspotTicketId;
  if (!thread || !ticketId) return { kind: "not_identity" };
  const row = await readAppIdentityRow(ticketId);
  if (!row || row.gmailThreadId !== thread.gmailThreadId) return { kind: "not_identity" };
  // Once a case holds this thread, the ordinary customer return takes every mail on it.
  const [linked] = await db.select({ id: savCases.id }).from(savCases).where(sql`${thread.id}::uuid = any(${savCases.threadIds})`).limit(1);
  if (linked) return { kind: "not_identity" };
  const [mail] = await db.select().from(savMessages).where(eq(savMessages.id, run.messageId));
  const [template] = await db.select().from(savMessages).where(and(eq(savMessages.threadId, thread.id), eq(savMessages.direction, "outbound"),
    eq(savMessages.fromEmail, THREADLESS_MAILBOX))).orderBy(asc(savMessages.receivedAt)).limit(1);
  if (!mail || mail.direction !== "inbound" || !template?.gmailMessageId) return { kind: "not_identity" };

  const now = (deps.now ?? (() => new Date()))().toISOString();
  const transition = row.transition;
  // Astra review 15/12: the pauses and `SAV_WRITES_DISABLED`: nothing read or written now, the mail waits (never the Agent de tri's).
  if (!await (deps.actionAllowed ?? (() => threadlessActionAllowed(env, db)))().catch(() => false)) return { kind: "hold", reason: "paused" };
  const call = deps.call ?? appTicketHubspotCall(env);
  // Astra review 15/12: every answer the agent does not take leaves a HubSpot note on the ticket (where, never what: the mail stays in contact@). A note
  // HubSpot refuses, or no right to write it, holds the mail.
  const noted = async (): Promise<boolean> => {
    const allowed = await (deps.noteAllowed ?? (async (at, key) => Boolean(await readThreadlessAuthority(env, SAV_CASE_EFFECT_PERMISSIONS.note, at, key))))(now, transition.ownerTransitionKey)
      .catch(() => false);
    // 16/12 (Astra): no right to write it, the mail waits for one (never closed without the team's trace).
    if (!allowed) { console.warn("sav_v2_app_identity_reply", { ticketId, outcome: "hold", reason: "note_right_missing" }); return false; }
    try { await call("/crm/v3/objects/notes", "POST", appIdentityNote(ticketId, thread.gmailThreadId, now)); return true; }
    catch { console.warn("sav_v2_app_identity_reply", { ticketId, outcome: "hold", reason: "note_failed" }); return false; }
  };
  const team = async (reason: string): Promise<AppIdentityReplyOutcome> => {
    const back = await (deps.handBack ?? handBackOwnerHandoverTicket)(transition, reason).catch((): ThreadlessEntryResult => ({ status: "unavailable" }));
    console.info("sav_v2_app_identity_reply", { ticketId, outcome: "team", reason, handBack: back.status });
    if (back.status === "human_wait" || back.status === "existing_case") return await noted() ? { kind: "consumed", reason, settle: "identity_team" } : { kind: "hold", reason: "note_failed" };
    if (back.status === "owner_changed" || back.status === "closed") return owned(`app_identity_${back.status}`);
    return { kind: "hold", reason: `hand_back_${back.status}` };
  };
  const owned = async (reason: string): Promise<AppIdentityReplyOutcome> => {
    console.info("sav_v2_app_identity_reply", { ticketId, outcome: "owned", reason });
    return await noted() ? { kind: "consumed", reason, settle: "identity_owned" } : { kind: "hold", reason: "note_failed" };
  };
  // Astra review 16/12 (P1-B): the J2 closing is running now: the mail waits for its end (then the ticket is reopened below), never lost.
  if (row.closing) return { kind: "hold", reason: "identity_closing" };
  // Astra review 16/12 (P1-B): the collaborator answers after the J2 closing: the ticket goes back to the team (« Nouveau », no owner) with a note, nothing
  // sent. A ticket a person took or reopened keeps its owner and stage: a note only.
  if (row.closedNoAnswer) {
    try {
      const ticket = await call(ticketRead(ticketId), "GET") as TicketNow;
      const owner = ticket.properties?.hubspot_owner_id ?? null, stage = ticket.properties?.hs_pipeline_stage;
      if (String(ticket.id) !== ticketId) return { kind: "hold", reason: "ticket_unreadable" };
      const reopen = (!owner || owner === v2HubspotOwnerId({ ...env })) && stage === SAV_HUBSPOT_SUPPORT.stages.closed;
      if (reopen && !await (deps.stageAllowed ?? (async (at, key) => Boolean(await readThreadlessAuthority(env, SAV_CASE_EFFECT_PERMISSIONS.stage, at, key))))(now, transition.ownerTransitionKey)
        .catch(() => false)) {
        console.warn("sav_v2_app_identity_reply", { ticketId, outcome: "hold", reason: "stage_right_missing" });
        return { kind: "hold", reason: "stage_right_missing" };
      }
      if (!await noted()) return { kind: "hold", reason: "note_failed" };
      if (reopen) await call(`/crm/v3/objects/tickets/${ticketId}`, "PATCH", { properties: { hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" } });
    } catch {
      console.warn("sav_v2_app_identity_reply", { ticketId, outcome: "hold", reason: "hubspot" });
      return { kind: "hold", reason: "hubspot" };
    }
    await reopenedAppIdentityRow(ticketId);
    console.info("sav_v2_app_identity_reply", { ticketId, outcome: "reopened" });
    return { kind: "consumed", reason: "app_identity_reopened", settle: null };
  }
  // Astra review 15/12: a later mail on an identification thread already closed (team or a person): the team's, a note, nothing sent, never the Agent de tri.
  if (row.closed) return await noted() ? { kind: "consumed", reason: "app_identity_closed_thread", settle: null } : { kind: "hold", reason: "note_failed" };

  // The answer must come from the address we wrote to: anyone else on this thread goes to the team.
  const sender = lower(mail.fromEmail);
  if (!sender || sender !== lower(thread.customerEmail)) return team("app_identity_other_sender");
  const body = decryptSavPayload<{ text?: unknown }>(mail.bodyCiphertext);
  const parts = splitSavMessageText(typeof body.text === "string" ? body.text : "");
  // Astra review 15/12: only what the collaborator wrote, never the signature (a signature address is the sender's or a third party's).
  const addresses = appTicketAddressesIn(parts.currentText).filter(address => address !== sender);
  if (addresses.length !== 1) return team(addresses.length ? "app_identity_several_addresses" : "app_identity_no_address");

  let contactId: string;
  try {
    const ticket = await call(ticketRead(ticketId), "GET") as TicketNow;
    const owner = ticket.properties?.hubspot_owner_id ?? null, stage = ticket.properties?.hs_pipeline_stage;
    if (String(ticket.id) !== ticketId || typeof stage !== "string") return { kind: "hold", reason: "ticket_unreadable" };
    if (stage === SAV_HUBSPOT_SUPPORT.stages.closed) return await owned("app_identity_closed");
    if (owner !== v2HubspotOwnerId({ ...env })) return await owned("app_identity_owner_changed");
    if (appTicketCategoryGated(typeof ticket.properties?.hs_ticket_category === "string" ? ticket.properties.hs_ticket_category : "")) return team("sensitive_request");
    const found = await findAppContactByEmail(addresses[0]!, call);
    if (found.outcome !== "found") return team(found.outcome === "none" ? "app_identity_contact_not_found" : "app_identity_contact_ambiguous");
    const allowed = await (deps.contactAllowed ?? (async (at, key) => Boolean(await readThreadlessAuthority(env, APP_TICKET_CONTACT_PERMISSION, at, key))))(now, transition.ownerTransitionKey);
    if (!allowed) return team("app_identity_right_missing");
    await associateAppTicketContact(ticketId, found.contactId, call);
    contactId = found.contactId;
  } catch {
    console.warn("sav_v2_app_identity_reply", { ticketId, outcome: "hold", reason: "hubspot" });
    return { kind: "hold", reason: "hubspot" };
  }

  const entered: AppIdentityEntryResult = await (deps.enter ?? startV2FromAppIdentityReply)({ ticketId, ownerTransitionKey: transition.ownerTransitionKey, observedAt: now, contactId,
    identityThread: { threadId: thread.id, gmailThreadId: thread.gmailThreadId, gmailMessageId: template.gmailMessageId, sentAt: template.receivedAt.toISOString() } })
    .catch((): AppIdentityEntryResult => ({ status: "retry", reason: "entry_threw" }));
  console.info("sav_v2_app_identity_reply", { ticketId, outcome: entered.status, ...("reason" in entered ? { reason: entered.reason } : {}) });
  if (entered.status === "entered") { await settleAppIdentityRow(ticketId, "identified", "identity>entered"); return { kind: "entered", caseId: entered.caseId }; }
  if (entered.status === "owned") return await owned("app_identity_owner_changed");
  if (entered.status === "team") return team(entered.reason);
  return { kind: "hold", reason: entered.reason };
}

/** The team's trace of an answer the agent did not take: where it is (contact@, its Gmail thread), never its words (Astra review 15/12). */
export function appIdentityNote(ticketId: string, gmailThreadId: string, at: string) {
  return { properties: { hs_timestamp: at, hs_note_body: `Agent SAV : réponse reçue sur ${THREADLESS_MAILBOX} au mail d'identification de ce ticket, non traitée automatiquement. `
    + `À lire dans la boîte ${THREADLESS_MAILBOX}, fil Gmail ${gmailThreadId}.` },
    associations: [{ to: { id: ticketId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: HUBSPOT_NOTE_TO_TICKET }] }] };
}
