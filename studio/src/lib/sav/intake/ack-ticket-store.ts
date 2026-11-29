// SAV-128 (Ugo 23/11): the per-mail fact the engine needs to put an acknowledgement into the ticket of its Gmail thread (`ack-ticket.ts`). Read only.
import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEvents, savCases, savThreads } from "@/db/schema";
import { savAckClosureEnabled } from "./ack-closure-rules";
import type { EnginePolicy, IntakeAdapters } from "./engine-types";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";

type Reader = Pick<ReturnType<typeof requireDb>, "select">;
type ContactReaders = Pick<IntakeAdapters, "findContactsByEmail" | "ticketsForContact">;
type AcknowledgementCaseSource = { threadId: string; fromEmail: string };
export type IntakeAcknowledgementCase = { caseId: string; ticketId: string; via: "thread" | "ticket" };
const normalize = (email: string) => email.trim().toLowerCase();

export async function readLocalAcknowledgementCase(input: AcknowledgementCaseSource, db: Reader = requireDb()): Promise<IntakeAcknowledgementCase | null> {
  const [thread] = await db.select({ ticketId: savThreads.hubspotTicketId, email: savThreads.customerEmail })
    .from(savThreads).where(eq(savThreads.id, input.threadId));
  if (!thread || normalize(thread.email) !== normalize(input.fromEmail)) return null;
  const onThread = sql<boolean>`${input.threadId}::uuid = any(${savCases.threadIds})`;
  const [target, ambiguous] = await db.select({ caseId: savCases.id, ticketId: savCases.ticketId, onThread }).from(savCases)
    .where(thread.ticketId ? sql`${onThread} or ${savCases.ticketId} = ${thread.ticketId}` : onThread).limit(2);
  if (!target || ambiguous) return null;
  return { caseId: target.caseId, ticketId: target.ticketId, via: target.onThread ? "thread" : "ticket" };
}

export async function verifyIntakeAcknowledgementCase(input: AcknowledgementCaseSource, readers: ContactReaders, signal: AbortSignal) {
  const target = await readLocalAcknowledgementCase(input);
  if (!target || target.via === "thread") return target;
  const sender = normalize(input.fromEmail);
  const contacts = await readers.findContactsByEmail(sender, signal);
  if (contacts.status !== "complete") return null;
  const exact = contacts.data.filter(contact => contact.emails.some(email => normalize(email) === sender));
  if (exact.length !== 1) return null;
  const tickets = await readers.ticketsForContact(exact[0].id, signal);
  return tickets.status === "complete" && tickets.data.some(ticket => ticket.id === target.ticketId && ticket.contactIds.includes(exact[0].id)) ? target : null;
}

export function acknowledgementCaseContactReaders(env: Record<string, string | undefined>) {
  return createSavIntakeHubspotReaders({ network: (url, init) => fetch(url, {
    ...init, redirect: "error", headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN ?? ""}` },
  }) });
}

export async function intakeAcknowledgementEventRecorded(caseId: string, gmailMessageId: string, db: Reader = requireDb()) {
  const [event] = await db.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId),
    eq(savCaseEvents.kind, "inbound_confirmed"), eq(savCaseEvents.dedupeKey, `inbound:${gmailMessageId}`))).limit(1);
  return Boolean(event);
}

/**
 * The fact, or undefined for today's acknowledgement_only:
 * - `SAV_ACK_CLOSE=on`: the autonomous closure (its own right, `ack-closure.ts`) keeps owning acknowledgements; reopening what it closes would undo it;
 * - a V2 case on the thread or on its ticket: V2 owns that ticket and receives the acknowledgement through its own relay (`acknowledgement_on_case_thread`).
 * `ticketId` is the HubSpot ticket stored on the thread (null when none). Never throws: an unreadable fact is today's path.
 */
export async function intakeAcknowledgementTicketFact(input: { threadId: string; threadTicketId: string | null | undefined },
  env: Record<string, string | undefined>, db: Reader = requireDb()): Promise<EnginePolicy["acknowledgementTicket"]> {
  try {
    if (savAckClosureEnabled(env)) return undefined;
    const ticketId = input.threadTicketId && /^\d{1,30}$/.test(input.threadTicketId) ? input.threadTicketId : null;
    const [v2] = await db.select({ id: savCases.id }).from(savCases)
      .where(ticketId ? sql`${savCases.ticketId} = ${ticketId} or ${input.threadId}::uuid = any(${savCases.threadIds})` : sql`${input.threadId}::uuid = any(${savCases.threadIds})`).limit(1);
    return v2 ? undefined : { ticketId };
  } catch { return undefined; }
}

/** SAV-139: a V2 case owns the thread or its ticket (`SAV_INTAKE_THREAD_ACK`). Never throws: an unreadable fact is false (today's path). */
export async function intakeThreadV2CaseFact(input: { threadId: string; threadTicketId: string | null | undefined }, db: Reader = requireDb()): Promise<boolean> {
  try {
    const ticketId = input.threadTicketId && /^\d{1,30}$/.test(input.threadTicketId) ? input.threadTicketId : null;
    const [v2] = await db.select({ id: savCases.id }).from(savCases)
      .where(ticketId ? sql`${savCases.ticketId} = ${ticketId} or ${input.threadId}::uuid = any(${savCases.threadIds})` : sql`${input.threadId}::uuid = any(${savCases.threadIds})`).limit(1);
    return Boolean(v2);
  } catch { return false; }
}
