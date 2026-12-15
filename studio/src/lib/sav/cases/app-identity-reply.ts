import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCases, savMessages, savThreads } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { splitSavMessageText } from "../message-context";
import { appTicketAddressesIn, appTicketHubspotCall, associateAppTicketContact, findAppContactByEmail, type AppTicketHubspotCall } from "./app-ticket-contact";
import { readAppIdentityRow, settleAppIdentityRow } from "./app-tickets";
import { APP_TICKET_CONTACT_PERMISSION, appTicketCategoryGated, appTicketsIdentifyOn } from "./app-tickets-config";
import { v2HubspotOwnerId } from "./intake-boundary";
import { handBackOwnerHandoverTicket, startV2FromAppIdentityReply, type AppIdentityEntryResult, type ThreadlessEntryResult } from "./threadless-entry";
import { readThreadlessAuthority } from "./threadless-guard";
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
  | Readonly<{ kind: "consumed"; reason: string; settle: "identity_team" | "identity_owned" }>
  | Readonly<{ kind: "hold"; reason: string }>;
export type AppIdentityReplyDeps = Readonly<{
  call?: AppTicketHubspotCall;
  contactAllowed?: (observedAt: string, ownerTransitionKey: string) => Promise<boolean>;
  enter?: typeof startV2FromAppIdentityReply;
  handBack?: (input: { ticketId: string; ownerTransitionKey: string; observedAt: string }, reason: string) => Promise<ThreadlessEntryResult>;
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
  const team = async (reason: string): Promise<AppIdentityReplyOutcome> => {
    const back = await (deps.handBack ?? handBackOwnerHandoverTicket)(transition, reason).catch((): ThreadlessEntryResult => ({ status: "unavailable" }));
    console.info("sav_v2_app_identity_reply", { ticketId, outcome: "team", reason, handBack: back.status });
    if (back.status === "human_wait" || back.status === "existing_case") return { kind: "consumed", reason, settle: "identity_team" };
    if (back.status === "owner_changed" || back.status === "closed") return owned(`app_identity_${back.status}`);
    return { kind: "hold", reason: `hand_back_${back.status}` };
  };
  const owned = (reason: string): AppIdentityReplyOutcome => {
    console.info("sav_v2_app_identity_reply", { ticketId, outcome: "owned", reason });
    return { kind: "consumed", reason, settle: "identity_owned" };
  };

  // The answer must come from the address we wrote to: anyone else on this thread goes to the team.
  const sender = lower(mail.fromEmail);
  if (!sender || sender !== lower(thread.customerEmail)) return team("app_identity_other_sender");
  const body = decryptSavPayload<{ text?: unknown }>(mail.bodyCiphertext);
  const parts = splitSavMessageText(typeof body.text === "string" ? body.text : "");
  const addresses = appTicketAddressesIn(`${parts.currentText}\n${parts.signatureText}`).filter(address => address !== sender);
  if (addresses.length !== 1) return team(addresses.length ? "app_identity_several_addresses" : "app_identity_no_address");

  const call = deps.call ?? appTicketHubspotCall(env);
  let contactId: string;
  try {
    const ticket = await call(ticketRead(ticketId), "GET") as TicketNow;
    const owner = ticket.properties?.hubspot_owner_id ?? null, stage = ticket.properties?.hs_pipeline_stage;
    if (String(ticket.id) !== ticketId || typeof stage !== "string") return { kind: "hold", reason: "ticket_unreadable" };
    if (stage === SAV_HUBSPOT_SUPPORT.stages.closed) return owned("app_identity_closed");
    if (owner !== v2HubspotOwnerId({ ...env })) return owned("app_identity_owner_changed");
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
  if (entered.status === "owned") return owned("app_identity_owner_changed");
  if (entered.status === "team") return team(entered.reason);
  return { kind: "hold", reason: entered.reason };
}
