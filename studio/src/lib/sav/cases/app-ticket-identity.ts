import "server-only";
import { and, eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savMessages, savSyncState, savThreads } from "@/db/schema";
import { encryptSavPayload } from "../crypto";
import { cleanSavModelDraft, savReplyFooter } from "../reply-format";
import { APP_TICKET_IDENTITY_PERMISSION } from "./app-tickets-config";
import { savV2NewThreadEnabled } from "./threadless-config";
import { readThreadlessAuthority, threadlessActionAllowed } from "./threadless-guard";
import { buildNewThreadSendIntent, createThreadlessTransport, newThreadMessageId, THREADLESS_MAILBOX, type NewThreadReceipt, type NewThreadSendIntent } from "./threadless-transport";

/*
 * SAV-233 point 3 (Ugo 15/12, `SAV_APP_TICKETS_IDENTIFY=on`): the identification email of an app ticket whose ONE address has no HubSpot contact (rule c).
 * The same private template as the Agent de tri's identification email (`policy.resources.identification`, checked by its hash), no model, sent ONCE on a
 * new thread from contact@ (stable Message-ID: a retry first looks for the sent message, then sends). The thread is stored linked to the ticket, so the
 * customer's reply lands on the ticket's thread. Never a contact created, never a HubSpot email logged on a contact.
 */

export const APP_IDENTITY_SUBJECT = "Votre demande Limova";
const APP_IDENTITY_KEY = (ticketId: string) => `app-identity:${ticketId}`;
type Env = Readonly<Record<string, string | undefined>>;

/** The template text, ready to send (its own footer removed, the automated AI notice added), or null when the runtime has none. */
export async function appIdentityTemplateText(env: Env): Promise<string | null> {
  try {
    const { savIntakeRuntimeConfig } = await import("../intake/runtime-contract");
    const runtime = savIntakeRuntimeConfig({ ...env });
    const reference = runtime?.policy.resources.identification;
    if (!runtime || !reference) return null;
    const { privateTemplate } = await import("../intake/executor");
    const body = cleanSavModelDraft(privateTemplate(runtime, reference, { ...env }));
    return body ? `${body}\n\n${savReplyFooter("fr", "automated")}` : null;
  } catch { return null; }
}

export function appIdentityIntent(ticketId: string, recipient: string, text: string): NewThreadSendIntent {
  return buildNewThreadSendIntent({ key: APP_IDENTITY_KEY(ticketId), ticketId, recipient, subject: APP_IDENTITY_SUBJECT, text });
}

/**
 * Astra review 15/12 (P1-A): Gmail's read-back proves a send only within 10 minutes of the time given (threadless-transport). The time of EACH send is
 * stored just before it and the proof uses it: a send after a failed or paused first attempt is still recognised, never sent again. One row per key.
 */
const DISPATCH_PREFIX = "sav-app-identity-dispatch.v1:";
export async function readAppIdentityDispatch(key: string): Promise<Date | null> {
  const [row] = await requireDb().select({ cursor: savSyncState.cursor }).from(savSyncState).where(eq(savSyncState.key, DISPATCH_PREFIX + key));
  const at = row?.cursor ? new Date(row.cursor) : null;
  return at && Number.isFinite(at.getTime()) ? at : null;
}
export async function writeAppIdentityDispatch(key: string, at: Date) {
  await requireDb().insert(savSyncState).values({ key: DISPATCH_PREFIX + key, status: "dispatched", cursor: at.toISOString(), updatedAt: at, startedAt: at })
    .onConflictDoUpdate({ target: savSyncState.key, set: { cursor: at.toISOString(), updatedAt: at } });
}
type DispatchDeps = { now?: () => Date; readDispatch?: (key: string) => Promise<Date | null>; writeDispatch?: (key: string, at: Date) => Promise<void> };

/** The message with this Message-ID, proven against the last recorded send time (or the claim); otherwise ONE send, its time recorded first. */
export async function sendOnceProven(transport: AppIdentityTransport, intent: NewThreadSendIntent, claimedAt: Date, deps: DispatchDeps): Promise<NewThreadReceipt | null> {
  const signal = () => AbortSignal.timeout(20_000);
  const last = await (deps.readDispatch ?? readAppIdentityDispatch)(intent.key);
  const found = await transport.verifySent(intent, null, last ?? claimedAt, signal());
  if (found) return found;
  const at = (deps.now ?? (() => new Date()))();
  await (deps.writeDispatch ?? writeAppIdentityDispatch)(intent.key, at);
  const ack = await transport.send(intent, signal());
  return await transport.verifySent(intent, ack, at, signal());
}

export type AppIdentityResult = { status: "sent"; threadId: string; sentAt: string } | { status: "unavailable"; reason: string };
export type AppIdentityTransport = Pick<ReturnType<typeof createThreadlessTransport>, "send" | "verifySent">;

/** Sends the template once: a message already sent with this Message-ID is found and kept; otherwise one send, then its proof. Throws on a transport error. */
export async function sendAppIdentity(input: { ticketId: string; recipient: string; observedAt: string; claimedAt: Date }, deps: {
  env: Env; transport?: AppIdentityTransport; template?: (env: Env) => Promise<string | null>; mailboxId?: (observedAt: string) => Promise<string | null>;
  persist?: (mailboxId: string, intent: NewThreadSendIntent, receipt: NewThreadReceipt) => Promise<void>; actionAllowed?: () => Promise<boolean>;
} & DispatchDeps): Promise<AppIdentityResult> {
  const env = deps.env;
  if (!savV2NewThreadEnabled(env)) return { status: "unavailable", reason: "new_thread_off" };
  // Astra review 15/12: the pauses and `SAV_WRITES_DISABLED`, read again right before the send (the caller keeps its claim and tries after the pause).
  if (!await (deps.actionAllowed ?? (() => threadlessActionAllowed(env)))()) return { status: "unavailable", reason: "paused" };
  const mailboxId = await (deps.mailboxId ?? (async (observedAt: string) => (await readThreadlessAuthority(env, APP_TICKET_IDENTITY_PERMISSION, observedAt))?.mailboxId ?? null))(input.observedAt);
  if (!mailboxId) return { status: "unavailable", reason: "identity_right_missing" };
  const text = await (deps.template ?? appIdentityTemplateText)(env);
  if (!text) return { status: "unavailable", reason: "template_missing" };
  const intent = appIdentityIntent(input.ticketId, input.recipient, text);
  const transport = deps.transport ?? createThreadlessTransport({ env: () => ({ ...env }) });
  const receipt = await sendOnceProven(transport, intent, input.claimedAt, deps);
  if (!receipt) throw Error("SAV_APP_IDENTITY_UNPROVEN");
  await (deps.persist ?? persistAppIdentityThread)(mailboxId, intent, receipt);
  return { status: "sent", threadId: receipt.threadId, sentAt: receipt.sentAt };
}

/**
 * SAV-233 (Ugo 15/12-16/12): the identification reminder, the same rule as the other cases (J2), and the same text as the mails: the mail path has no
 * identification reminder (`policy.resources` in intake/runtime-contract.ts), so the reminder is the SAME approved private identification template, sent
 * again ONCE in the identification thread, to the address the identification email went to, answering that email. No template: no reminder.
 */

export function appIdentityReminderIntent(ticketId: string, recipient: string, gmailThreadId: string, text: string): NewThreadSendIntent {
  return buildNewThreadSendIntent({ key: `app-identity-reminder:${ticketId}`, ticketId, recipient, subject: APP_IDENTITY_SUBJECT, text,
    thread: { gmailThreadId, inReplyTo: newThreadMessageId(ticketId, APP_IDENTITY_KEY(ticketId)) } });
}

/** Sends the reminder once (found by its Message-ID first), then stores it on the identification thread. Throws on a transport error. */
export async function sendAppIdentityReminder(input: { ticketId: string; gmailThreadId: string; observedAt: string; claimedAt: Date }, deps: {
  env: Env; transport?: AppIdentityTransport; template?: (env: Env) => Promise<string | null>; mailboxId?: (observedAt: string) => Promise<string | null>; actionAllowed?: () => Promise<boolean>;
}): Promise<AppIdentityResult> {
  const env = deps.env;
  if (!savV2NewThreadEnabled(env)) return { status: "unavailable", reason: "new_thread_off" };
  if (!await (deps.actionAllowed ?? (() => threadlessActionAllowed(env)))()) return { status: "unavailable", reason: "paused" };
  const mailboxId = await (deps.mailboxId ?? (async (observedAt: string) => (await readThreadlessAuthority(env, APP_TICKET_IDENTITY_PERMISSION, observedAt))?.mailboxId ?? null))(input.observedAt);
  if (!mailboxId) return { status: "unavailable", reason: "identity_right_missing" };
  const text = await (deps.template ?? appIdentityTemplateText)(env);
  if (!text) return { status: "unavailable", reason: "template_missing" };
  const [thread] = await requireDb().select().from(savThreads).where(and(eq(savThreads.mailboxId, mailboxId), eq(savThreads.gmailThreadId, input.gmailThreadId)));
  if (!thread || thread.hubspotTicketId !== input.ticketId || !thread.customerEmail) return { status: "unavailable", reason: "identity_thread_missing" };
  const intent = appIdentityReminderIntent(input.ticketId, thread.customerEmail, input.gmailThreadId, text);
  const transport = deps.transport ?? createThreadlessTransport({ env: () => ({ ...env }) });
  const signal = () => AbortSignal.timeout(20_000);
  let receipt = await transport.verifySent(intent, null, input.claimedAt, signal());
  if (!receipt) {
    const ack = await transport.send(intent, signal());
    receipt = await transport.verifySent(intent, ack, input.claimedAt, signal());
  }
  if (!receipt) throw Error("SAV_APP_IDENTITY_REMINDER_UNPROVEN");
  const at = new Date(receipt.sentAt);
  await requireDb().insert(savMessages).values({ mailboxId, gmailMessageId: receipt.id, threadId: thread.id, direction: "outbound", fromEmail: THREADLESS_MAILBOX,
    toEmails: [intent.recipient], subject: `Re: ${intent.subject}`, receivedAt: at, processedAt: at,
    bodyCiphertext: encryptSavPayload({ text: intent.text, headers: { "message-id": intent.rfcMessageId, "in-reply-to": intent.thread!.inReplyTo } }) }).onConflictDoNothing();
  return { status: "sent", threadId: receipt.threadId, sentAt: receipt.sentAt };
}

/** The sent message on its own thread, linked to the ticket (the customer's reply then belongs to this ticket's thread). Idempotent. */
export async function persistAppIdentityThread(mailboxId: string, intent: NewThreadSendIntent, receipt: NewThreadReceipt) {
  const db = requireDb(), at = new Date(receipt.sentAt);
  await db.transaction(async tx => {
    await tx.insert(savThreads).values({ mailboxId, gmailThreadId: receipt.threadId, hubspotTicketId: intent.ticketId, subject: intent.subject,
      customerEmail: intent.recipient, status: "awaiting_customer", lastMessageAt: at }).onConflictDoNothing();
    const [thread] = await tx.select().from(savThreads).where(and(eq(savThreads.mailboxId, mailboxId), eq(savThreads.gmailThreadId, receipt.threadId))).for("update");
    if (!thread || thread.hubspotTicketId !== null && thread.hubspotTicketId !== intent.ticketId) throw Error("SAV_APP_IDENTITY_THREAD_CONFLICT");
    if (thread.hubspotTicketId === null) await tx.update(savThreads).set({ hubspotTicketId: intent.ticketId, updatedAt: new Date() }).where(eq(savThreads.id, thread.id));
    await tx.insert(savMessages).values({ mailboxId, gmailMessageId: receipt.id, threadId: thread.id, direction: "outbound", fromEmail: THREADLESS_MAILBOX,
      toEmails: [intent.recipient], subject: intent.subject, receivedAt: at, processedAt: at,
      bodyCiphertext: encryptSavPayload({ text: intent.text, headers: { "message-id": intent.rfcMessageId } }) }).onConflictDoNothing();
  });
}
