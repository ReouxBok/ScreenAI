import "server-only";
import { beforeSavRecoveryCutoff, SAV_RECOVERY_REASON } from "../recovery-cutoff";
import { and, asc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { requireDb } from "@/db";
import { savMessages, savSyncState, savThreads } from "@/db/schema";
import { HUBSPOT_NOTE_TO_TICKET } from "../intake/execution-adapters";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { isWithinJ2Slot, nextJ2Slot } from "./j2-calendar";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { requestSavHubspot } from "../hubspot-transport";
import { APP_TICKET_CONTACT_PERMISSION, APP_TICKET_IDENTITY_PERMISSION, APP_TICKET_TRANSITION_PREFIX, appTicketCategoryGated, appTicketsCatchupSince, appTicketsIdentifyOn, appTicketSourceLabel, appTicketsUnifiedOn, savAppTicketsMode, savAppTicketsSourceTypes } from "./app-tickets-config";
import { APP_TICKET_CONTACT_CASE, appTicketHubspotCall, associateAppTicketContact, findAppTicketContact, type AppTicketContact, type AppTicketContactOutcome } from "./app-ticket-contact";
import { hasLocalThreadForTicket, savCaseRecordingEnabled } from "./case-store";
import type { AppIdentityResult } from "./app-ticket-identity";
import { savV2NewThreadEnabled } from "./threadless-config";
import { savV2EntrySmartOn } from "./smart-entry-switch";
import { v2HubspotOwnerId } from "./intake-boundary";
import { THREADLESS_ADMIT_PERMISSION } from "./threadless-config";
import type { ThreadlessEntryResult } from "./threadless-entry";
import { readThreadlessAuthority, threadlessActionAllowed, threadlessSchemaInstalled } from "./threadless-guard";

/*
 * SAV-138 (Ugo 25/11): tickets created from the Limova app arrive in HubSpot with no mail. Each reconcile pass (the existing cron and its fallback, no new
 * cron or route) runs ONE bounded search (support pipeline, stage « Nouveau », no owner, created since a durable cursor) and decides each ticket ONCE:
 *   1. fresh read of the ticket and of its mail associations; a mail (HubSpot or local thread), an owner, a V1 `EMAIL` ticket, another stage: not this path;
 *   2. category gate BEFORE anything else: « Facturation » / « Résiliation » = never touched (no owner change, no model, no Slack, no mail);
 *   3. shadow: the decision is recorded, nothing else. Live: the entry's own guards are checked first (switches, pause, schema, authority), then the ticket
 *      is assigned to the Agent SAV owner and enters the existing threadless path (`startV2FromThreadlessTicket`): same reads, contact rule (unknown
 *      contact = team, no identification mail), smart door and hand-over stage (nothing sent to the customer before an exchange, #363).
 * One durable row per ticket and mode (`sav-app-ticket.v1:<mode>:<id>`) makes it idempotent; a pass lease serialises concurrent passes. A live row left
 * between assignment and entry is retried from the database (the search no longer sees an owned ticket), at most MAX_ATTEMPTS times, then handed back.
 * HubSpot tickets are never archived or deleted here.
 * Cost per pass: 1 search (2 at most), then 2 reads per new ticket (MAX_TICKETS at most); live adds 1 PATCH and 1 entry (the model) for ONE ticket per pass,
 * and only with APP_TICKETS_ENTRY_MARGIN_MS left before the deadline (as `sweepDueOwnerHandovers`).
 * Leaving live: in shadow, a live row left between assignment and entry is handed back to the team once (`releaseLiveRows`). Off: nothing at all, not even a
 * database read (the reconcile pass does not load this module); the exit procedure is shadow for at least one pass, then off (`docs/SAV_HUBSPOT_MAPPING.md`).
 */

type Env = Record<string, string | undefined>;
type Mode = "shadow" | "live";
/** SAV-233: under `SAV_APP_TICKETS_UNIFIED=on` the live pass has a new cursor, so an old live cursor is never resumed (no replay of old tickets). */
export const appTicketsCursorKey = (mode: Mode, env: Env = {}) => mode === "live" && appTicketsUnifiedOn(env) ? "sav-app-tickets.v2:live" : `sav-app-tickets.v1:${mode}`;
export const APP_TICKET_ROW_PREFIX = "sav-app-ticket.v1:";
/** SAV-233: an identification thread closed by the team, a person, a stage change or the J2 closing: a later mail goes to the team, never the Agent de tri. */
const APP_IDENTITY_CLOSED = ["identity_team", "identity_owned", "identity_left", "identity_closed"] as const;
/** SAV-233 (16/12): identification rows are kept past the 30 days (ids only): a late answer still finds its thread, never the Agent de tri. */
const APP_IDENTITY_KEPT = ["identity_sent", "identity_closing", "identified", ...APP_IDENTITY_CLOSED] as const;
const APP_IDENTITY_FOLLOW_UP_SCAN = 200;
const APP_IDENTITY_REMINDER_PREFIX = "sav-app-identity-reminder.v1:";
export const appTicketRowKey = (mode: Mode, ticketId: string) => `${APP_TICKET_ROW_PREFIX}${mode}:${ticketId}`;
export const APP_TICKETS_PAGE_SIZE = 100;
export const APP_TICKETS_MAX_PAGES = 2;
export const APP_TICKETS_MAX_TICKETS = 10;
export const APP_TICKETS_MAX_ATTEMPTS = 5;
const RETRY_BATCH = 5;
/** Review 25/11: at most one entry (a model call) per pass, and only with 100 s left, like `sweepDueOwnerHandovers`. */
export const APP_TICKETS_MAX_ENTRIES = 1;
export const APP_TICKETS_ENTRY_MARGIN_MS = 100_000;
/** Astra review 15/12 (`SAV_APP_TICKETS_UNIFIED=on`, live): a ticket is decided only once it is 10 minutes old (a person may be about to take it). */
export const APP_TICKETS_MIN_AGE_MS = 10 * 60_000;
const OVERLAP_MS = 120_000;
const LEASE_MS = 240_000;
const RETENTION_MS = 30 * 86_400_000;
const CRM_ID = /^\d{1,30}$/;
/** Non-final row states: retried from the database. Every other state is the ticket's final decision. */
/** SAV-233 point 3: `identity_sending` (claimed, the identification email may be on its way) is retried like the others. */
const PENDING = ["waiting", "assigning", "assigned", "identity_sending"] as const;

const cursorSchema = z.object({ v: z.literal(1), after: z.number().int().nonnegative(), floor: z.number().int().nonnegative() }).strict();
type CursorState = z.infer<typeof cursorSchema>;
const detailSchema = z.object({
  v: z.literal(1), sourceType: z.string().max(40).optional(), categoryGated: z.boolean().optional(), createdAt: z.number().int().nonnegative().optional(),
  transition: z.object({ key: z.string().max(420), observedAt: z.string().max(40) }).strict().optional(), entry: z.string().max(80).optional(),
  // SAV-233: the contact case (a–e) and the property the address came from (never the address). Written on final rows only (a row `main` may read back is
  // always one it can parse: its schema is strict).
  contact: z.enum(["contact_associated", "contact_found_by_email", "contact_not_found", "contact_ambiguous", "contact_missing"]).optional(),
  contactProperty: z.string().max(100).optional(),
  // SAV-233 point 3: the identification email's Gmail thread and send time (never the address). Final rows only.
  identity: z.object({ threadId: z.string().max(200), sentAt: z.string().max(40) }).strict().optional(),
}).strict();
export type AppTicketDetail = z.infer<typeof detailSchema>;

const searchPageSchema = z.object({
  results: z.array(z.object({ id: z.string().regex(CRM_ID), createdAt: z.string().optional(), properties: z.object({
    hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string().nullish(), hs_pipeline_stage: z.string().nullish(), createdate: z.string().nullish(),
  }) })),
  paging: z.object({ next: z.object({ after: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String) }).optional() }).optional(),
});
export type AppTicketSearchPage = z.input<typeof searchPageSchema>;
export type AppTicketRead = {
  id: string; archived: boolean; ownerId: string | null; pipeline: string; stage: string; categories: string; sourceType: string | null; hasEmail: boolean;
};
type Transition = { ticketId: string; ownerTransitionKey: string; observedAt: string };
export type AppTicketsDeps = {
  env?: Env;
  now?: () => Date;
  deadlineMs?: number;
  search?: (body: unknown) => Promise<unknown>;
  readTicket?: (ticketId: string) => Promise<AppTicketRead>;
  /** Live: the threadless entry's own guards, read BEFORE the assignment (a ticket is never assigned to an entry that cannot take it). */
  entryAvailable?: (observedAt: string) => Promise<boolean>;
  assign?: (ticketId: string, ownerId: string) => Promise<void>;
  enter?: (input: Transition) => Promise<ThreadlessEntryResult>;
  handBack?: (input: Transition, reason: string) => Promise<ThreadlessEntryResult>;
  /** SAV-233 (`SAV_APP_TICKETS_UNIFIED=on`): the contact rule a–e (`app-ticket-contact.ts`), the right of rule b, and its association. */
  findContact?: (ticketId: string) => Promise<AppTicketContact>;
  contactAllowed?: (observedAt: string) => Promise<boolean>;
  associateContact?: (ticketId: string, contactId: string) => Promise<void>;
  /** SAV-233 point 3 (`SAV_APP_TICKETS_IDENTIFY=on`): whether the identification email can leave now, the « En attente de contact » stage, the send. */
  identityReady?: (observedAt: string) => Promise<boolean>;
  /** Astra review 15/12: the Agent de tri / Agent SAV pause and `SAV_WRITES_DISABLED` (`threadlessActionAllowed`), read before any identification write. */
  actionAllowed?: () => Promise<boolean>;
  setWaiting?: (ticketId: string) => Promise<void>;
  identify?: (input: { ticketId: string; recipient: string; observedAt: string }) => Promise<AppIdentityResult>;
  /** SAV-233 (Ugo 15/12, J2 of the identification email): an answer stored on the thread since the email, the reminder, the closing rights, note and stage. */
  answered?: (ticketId: string, gmailThreadId: string, since: string) => Promise<boolean>;
  remind?: (input: { ticketId: string; gmailThreadId: string; observedAt: string; claimedAt: Date }) => Promise<AppIdentityResult>;
  closeAllowed?: (observedAt: string, ownerTransitionKey: string) => Promise<boolean>;
  noteTicket?: (ticketId: string, text: string) => Promise<void>;
  closeTicket?: (ticketId: string) => Promise<void>;
};
export type AppTicketsResult =
  | { skipped: "off" | "owner_unconfigured" | "token_missing" | "source_types_unconfigured" | "leased" | "deadline"; released?: number }
  | { mode: Mode; status: "ok" | "partial" | "search_failed"; found: number; decided: Record<string, number>; retried: number; pages: number; released?: number };

export function appTicketsLookbackMs(env: Env) {
  const raw = Number(env.SAV_APP_TICKETS_LOOKBACK_MINUTES);
  return (Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 1_440) : 60) * 60_000;
}

function parse<T>(schema: z.ZodType<T>, text: string | null | undefined): T | null {
  if (!text) return null;
  try { return schema.parse(JSON.parse(text)); } catch { return null; }
}

async function claimPass(mode: Mode, env: Env, now: Date) {
  const key = appTicketsCursorKey(mode, env);
  return requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    const [row] = await tx.select().from(savSyncState).where(eq(savSyncState.key, key)).for("update");
    if (row?.status === "running" && row.updatedAt.getTime() > now.getTime() - LEASE_MS) return null;
    // SAV-233 (Ugo 15/12: no catch-up of old app tickets): the new unified live cursor starts at the explicit, bounded catch-up date if one is set, else at
    // its first pass, never earlier (no lookback). Any other cursor: the lookback, as before.
    const floor = mode === "live" && appTicketsUnifiedOn(env) ? appTicketsCatchupSince(env, now.getTime()) ?? now.getTime()
      : now.getTime() - appTicketsLookbackMs(env);
    // An unreadable cursor restarts from a fresh floor: never earlier than the lookback.
    const state = parse(cursorSchema, row?.cursor) ?? { v: 1 as const, after: floor, floor };
    const values = { status: "running", cursor: JSON.stringify(state), updatedAt: now, startedAt: row?.startedAt ?? now };
    await tx.insert(savSyncState).values({ key, ...values }).onConflictDoUpdate({ target: savSyncState.key, set: values });
    return { state, leaseAt: now };
  });
}

async function finishPass(mode: Mode, env: Env, leaseAt: Date, state: CursorState, error: string | null, decided: number, now: Date) {
  await requireDb().update(savSyncState).set({
    status: error ? "failed" : "idle", cursor: JSON.stringify(state), lastError: error, updatedAt: now, completedAt: now,
    processedCount: sql`${savSyncState.processedCount} + ${decided}`,
  }).where(and(eq(savSyncState.key, appTicketsCursorKey(mode, env)), eq(savSyncState.status, "running"), eq(savSyncState.updatedAt, leaseAt)));
}

export function appTicketsSearchBody(from: number, after?: string) {
  return {
    filterGroups: [{ filters: [
      { propertyName: "hs_pipeline", operator: "EQ", value: SAV_HUBSPOT_SUPPORT.pipelineId },
      { propertyName: "hs_pipeline_stage", operator: "EQ", value: SAV_HUBSPOT_SUPPORT.stages.new },
      { propertyName: "hubspot_owner_id", operator: "NOT_HAS_PROPERTY" },
      // V1's mail tickets are never this path's (the fresh read checks it again).
      { propertyName: "source_type", operator: "NEQ", value: SAV_HUBSPOT_SUPPORT.source },
      { propertyName: "createdate", operator: "GTE", value: String(from) },
    ] }],
    sorts: [{ propertyName: "createdate", direction: "ASCENDING" }],
    properties: ["hubspot_owner_id", "hs_pipeline", "hs_pipeline_stage", "createdate"],
    limit: APP_TICKETS_PAGE_SIZE,
    ...(after ? { after } : {}),
  };
}

const hubspotHeaders = (env: Env) => ({ Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, Accept: "application/json", "Content-Type": "application/json" });
const ticketSchema = z.object({ id: z.string(), archived: z.boolean().optional(), properties: z.object({
  hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string(), hs_pipeline_stage: z.string(), hs_ticket_category: z.string().max(1_000).nullish(),
  source_type: z.string().max(80).nullish(),
}) });
const associationsSchema = z.object({ results: z.array(z.unknown()), paging: z.object({ next: z.unknown().optional() }).optional() });

function defaultDeps(env: Env): Required<Pick<AppTicketsDeps, "search" | "readTicket" | "entryAvailable" | "assign" | "enter" | "handBack" | "findContact" | "contactAllowed" | "associateContact" | "identityReady" | "actionAllowed" | "setWaiting" | "identify" | "answered" | "remind" | "closeAllowed" | "noteTicket" | "closeTicket">> {
  const call = <T,>(path: string, method: "GET" | "POST" | "PATCH", body?: unknown) => requestSavHubspot<T>(path, {
    method, cache: "no-store", headers: hubspotHeaders(env), signal: AbortSignal.timeout(20_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, status => `HUBSPOT_HTTP_${status}`);
  return {
    search: body => call<unknown>("/crm/v3/objects/tickets/search", "POST", body),
    async readTicket(ticketId) {
      const ticket = ticketSchema.parse(await call<unknown>(
        `/crm/v3/objects/tickets/${ticketId}?properties=hubspot_owner_id,hs_pipeline,hs_pipeline_stage,hs_ticket_category,source_type`, "GET"));
      const mails = associationsSchema.parse(await call<unknown>(`/crm/v4/objects/tickets/${ticketId}/associations/emails?limit=1`, "GET"));
      const p = ticket.properties;
      return { id: ticket.id, archived: ticket.archived ?? false, ownerId: p.hubspot_owner_id || null, pipeline: p.hs_pipeline, stage: p.hs_pipeline_stage,
        categories: p.hs_ticket_category ?? "", sourceType: p.source_type || null, hasEmail: mails.results.length > 0 || Boolean(mails.paging?.next) };
    },
    async entryAvailable(observedAt) {
      const db = requireDb();
      return savCaseRecordingEnabled(env) && await threadlessActionAllowed(env, db) && await threadlessSchemaInstalled(db)
        && Boolean(await readThreadlessAuthority(env, THREADLESS_ADMIT_PERMISSION, observedAt));
    },
    async assign(ticketId, ownerId) { await call<unknown>(`/crm/v3/objects/tickets/${ticketId}`, "PATCH", { properties: { hubspot_owner_id: ownerId } }); },
    enter: async input => (await import("./threadless-entry")).startV2FromThreadlessTicket(input),
    handBack: async (input, reason) => (await import("./threadless-entry")).handBackOwnerHandoverTicket(input, reason),
    findContact: ticketId => findAppTicketContact(ticketId, env, appTicketHubspotCall(env)),
    contactAllowed: async observedAt => Boolean(await readThreadlessAuthority(env, APP_TICKET_CONTACT_PERMISSION, observedAt)),
    associateContact: (ticketId, contactId) => associateAppTicketContact(ticketId, contactId, appTicketHubspotCall(env)),
    identityReady: async observedAt => savV2NewThreadEnabled(env) && Boolean(await readThreadlessAuthority(env, APP_TICKET_IDENTITY_PERMISSION, observedAt))
      && Boolean(await (await import("./app-ticket-identity")).appIdentityTemplateText(env)),
    actionAllowed: async () => threadlessActionAllowed(env, requireDb()),
    async setWaiting(ticketId) { await call<unknown>(`/crm/v3/objects/tickets/${ticketId}`, "PATCH", { properties: { hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.awaitingContact } }); },
    identify: async input => (await import("./app-ticket-identity")).sendAppIdentity({ ...input, claimedAt: new Date(input.observedAt) }, { env }),
    answered: async (ticketId, gmailThreadId, since) => {
      const db = requireDb();
      const threads = await db.select({ id: savThreads.id }).from(savThreads).where(and(eq(savThreads.gmailThreadId, gmailThreadId), eq(savThreads.hubspotTicketId, ticketId)));
      if (!threads.length) return false;
      const [inbound] = await db.select({ id: savMessages.id }).from(savMessages).where(and(inArray(savMessages.threadId, threads.map(row => row.id)),
        eq(savMessages.direction, "inbound"), gte(savMessages.receivedAt, new Date(since)))).limit(1);
      return Boolean(inbound);
    },
    remind: async input => (await import("./app-ticket-identity")).sendAppIdentityReminder(input, { env }),
    closeAllowed: async (observedAt, key) => Boolean(await readThreadlessAuthority(env, SAV_CASE_EFFECT_PERMISSIONS.stage, observedAt, key))
      && Boolean(await readThreadlessAuthority(env, SAV_CASE_EFFECT_PERMISSIONS.note, observedAt, key)),
    async noteTicket(ticketId, text) {
      await call<unknown>("/crm/v3/objects/notes", "POST", { properties: { hs_note_body: text, hs_timestamp: new Date().toISOString() },
        associations: [{ to: { id: ticketId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: HUBSPOT_NOTE_TO_TICKET }] }] });
    },
    async closeTicket(ticketId) { await call<unknown>(`/crm/v3/objects/tickets/${ticketId}`, "PATCH", { properties: { hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.closed } }); },
  };
}

type Row = typeof savSyncState.$inferSelect;
async function readRow(key: string) {
  const [row] = await requireDb().select().from(savSyncState).where(eq(savSyncState.key, key));
  return row ?? null;
}

/** Writes the row only if nobody changed it since `expected` was read (null: only if it does not exist yet). */
async function writeRow(key: string, expected: Row | null, status: string, detail: AppTicketDetail, attempts: number, now: Date, error: string | null = null) {
  const values = { status, cursor: JSON.stringify(detail), processedCount: attempts, lastError: error, updatedAt: now,
    startedAt: expected?.startedAt ?? now, completedAt: (PENDING as readonly string[]).includes(status) ? null : now };
  if (!expected) {
    const inserted = await requireDb().insert(savSyncState).values({ key, ...values }).onConflictDoNothing().returning({ key: savSyncState.key });
    return inserted.length === 1;
  }
  const updated = await requireDb().update(savSyncState).set(values).where(and(eq(savSyncState.key, key), eq(savSyncState.status, expected.status),
    eq(savSyncState.updatedAt, expected.updatedAt))).returning({ key: savSyncState.key });
  return updated.length === 1;
}

/** SAV-233: the contact cases a live pass leaves with the team (c, d, e). */
const APP_TICKET_TEAM_CONTACTS: readonly AppTicketContactOutcome[] = ["contact_not_found", "contact_ambiguous", "contact_missing"];

type Context = { mode: Mode; env: Env; owner: string; sources: string[]; allSources: boolean; clock: () => Date; deps: ReturnType<typeof defaultDeps>;
  /** Whether this pass may still start an entry (a model call): under the per-pass bound, with the margin left. */
  canEnter: () => boolean; entered: () => void };

const transitionInput = (key: string, transition: NonNullable<AppTicketDetail["transition"]>): Transition =>
  ({ ticketId: key.slice(key.lastIndexOf(":") + 1), ownerTransitionKey: transition.key, observedAt: transition.observedAt });

/** SAV-233 point 3: the identification email of this live ticket, while its answer is awaited (`identity_sent`): its Gmail thread and the transition of the
 * assignment. Null otherwise (no row, another state, unreadable). Read by the Agent SAV's customer-return gate (`app-identity-reply.ts`). */
export async function readAppIdentityRow(ticketId: string): Promise<{ gmailThreadId: string; transition: Transition; closed: boolean; closing: boolean; closedNoAnswer: boolean } | null> {
  if (!CRM_ID.test(ticketId)) return null;
  const key = appTicketRowKey("live", ticketId), row = await readRow(key), detail = parse(detailSchema, row?.cursor);
  // Astra review 15/12: an identification thread answered and closed (team or a person) stays recognised, so a later mail never reaches the Agent de tri.
  const closed = (APP_IDENTITY_CLOSED as readonly string[]).includes(row?.status ?? "");
  // Astra review 16/12 (P1-B): the J2 closing in progress (the mail waits for its end), and the ticket closed by the J2 for want of an answer (reopened).
  const closing = row?.status === "identity_closing";
  if (!(row?.status === "identity_sent" || closed || closing) || !detail?.identity || !detail.transition) return null;
  return { gmailThreadId: detail.identity.threadId, transition: transitionInput(key, detail.transition), closed, closing, closedNoAnswer: row?.status === "identity_closed" };
}

/** SAV-233 point 3: the answer read, the row's final state (`identified`: the case was born with the agent; `identity_team` / `identity_owned`). Once. */
export async function settleAppIdentityRow(ticketId: string, status: "identified" | "identity_team" | "identity_owned", entry: string) {
  const key = appTicketRowKey("live", ticketId), row = await readRow(key), detail = parse(detailSchema, row?.cursor);
  if (row?.status !== "identity_sent" || !detail) return false;
  return writeRow(key, row, status, { ...detail, entry: entry.slice(0, 80) }, row.processedCount, new Date());
}

/** Astra review 16/12 (P1-B): a ticket closed by the J2 and reopened for the team on a late answer: later mails on the thread are the team's (a note). */
export async function reopenedAppIdentityRow(ticketId: string) {
  const key = appTicketRowKey("live", ticketId), row = await readRow(key), detail = parse(detailSchema, row?.cursor);
  if (row?.status !== "identity_closed" || !detail) return false;
  return writeRow(key, row, "identity_team", { ...detail, entry: "identity>reopened_late_answer" }, row.processedCount, new Date());
}

/** A ticket in the agent's name that will not enter: back to the team, once, with no mail (`handBackOwnerHandoverTicket`). Returns the row's final state. */
async function handBackRow(deps: Pick<Context["deps"], "handBack">, key: string, row: Row, detail: AppTicketDetail, reason: string, label: string, attempts: number, now: Date,
  keepOn: readonly string[] = []) {
  const input = transitionInput(key, detail.transition!);
  const back = await deps.handBack(input, reason).catch((): ThreadlessEntryResult => ({ status: "unavailable" }));
  if (keepOn.includes(back.status)) return "kept";
  const handedBack = back.status === "human_wait" || back.status === "existing_case";
  if (!handedBack) console.warn("sav_v2_app_tickets", { status: "hand_back_failed", ticketId: input.ticketId, entry: label, handBack: back.status });
  await writeRow(key, row, handedBack ? "handed_back" : "failed", { ...detail, entry: `${label}>${back.status}`.slice(0, 80) }, attempts, now, handedBack ? null : "hand_back_failed");
  return handedBack ? "handed_back" : "failed";
}

/** Maps the threadless entry's answer: a case (agent or team) = taken; a ticket that changed = left; anything else waits for a retry. */
function entryOutcome(result: ThreadlessEntryResult): "taken" | "ignored_owned" | "ignored_closed" | "hand_back" | "retry" | "paused" {
  switch (result.status) {
    case "started": case "queued": case "human_wait": case "existing_case": return "taken";
    case "owner_changed": return "ignored_owned";
    case "closed": return "ignored_closed";
    case "existing_thread": case "out_of_scope": return "hand_back";
    case "paused": return "paused";
    default: return "retry";
  }
}

/** Live, after the assignment: the existing threadless path. Returns the row's new state. */
async function enterAssigned(context: Context, key: string, row: Row, detail: AppTicketDetail): Promise<string> {
  // No time or no slot left in this pass: the row stays `assigned`, the next pass enters it.
  if (!context.canEnter()) return "deferred";
  context.entered();
  const input = transitionInput(key, detail.transition!);
  const result = await context.deps.enter(input).catch((): ThreadlessEntryResult => ({ status: "unavailable" }));
  const outcome = entryOutcome(result), now = context.clock();
  const attempts = outcome === "paused" ? row.processedCount : row.processedCount + 1;
  if (outcome === "retry" || outcome === "paused") {
    if (attempts < APP_TICKETS_MAX_ATTEMPTS) {
      await writeRow(key, row, "assigned", { ...detail, entry: result.status }, attempts, now, "entry_retry");
      return "assigned";
    }
  }
  if (outcome === "taken" || outcome === "ignored_owned" || outcome === "ignored_closed") {
    await writeRow(key, row, outcome, { ...detail, entry: result.status }, attempts, now);
    return outcome;
  }
  // The ticket is in the agent's name and the entry cannot take it: it goes back to the team, once, with no mail.
  return handBackRow(context.deps, key, row, detail, outcome === "hand_back" ? `app_ticket_${result.status}` : "app_ticket_entry_unavailable", result.status, attempts, now);
}

/** One ticket, from its fresh read to its decision (shadow) or its entry (live). Never throws. */
async function decide(context: Context, ticketId: string, createdAt: number | undefined): Promise<string> {
  const { mode, deps } = context;
  const key = appTicketRowKey(mode, ticketId);
  let row = await readRow(key);
  if (row && !(PENDING as readonly string[]).includes(row.status)) return "seen";
  const previous = parse(detailSchema, row?.cursor) ?? { v: 1 as const, ...(createdAt === undefined ? {} : { createdAt }) };
  const born = previous.createdAt ?? createdAt ?? row?.startedAt?.getTime();
  // Astra review 15/12: live, under the setting, a ticket under 10 minutes old is not decided and nothing is written (no row, no read); the pass stops
  // before it and its cursor stays before it, so a later pass takes it once it is old enough (unless a person took it meanwhile: the search drops it).
  if (mode === "live" && appTicketsUnifiedOn(context.env) && (!row || row.status === "waiting") && born !== undefined
    && context.clock().getTime() - born < APP_TICKETS_MIN_AGE_MS) return "deferred";
  if (mode === "live" && born !== undefined && await beforeSavRecoveryCutoff(new Date(born), requireDb())) {
    await writeRow(key, row, "before_recovery_cutoff", previous, row?.processedCount ?? 0, context.clock(), SAV_RECOVERY_REASON);
    return "before_recovery_cutoff";
  }
  if (row?.status === "assigned" && previous.transition) return enterAssigned(context, key, row, previous);
  if (row?.status === "identity_sending" && previous.transition) return resumeIdentity(context, key, row, previous);

  let ticket: AppTicketRead;
  try {
    ticket = await deps.readTicket(ticketId);
    if (ticket.id !== ticketId) throw Error("SAV_APP_TICKET_MISMATCH");
  } catch {
    const attempts = (row?.processedCount ?? 0) + 1, final = attempts >= APP_TICKETS_MAX_ATTEMPTS;
    await writeRow(key, row, final ? "unreadable" : "waiting", previous, attempts, context.clock(), "ticket_read_failed");
    return final ? "unreadable" : "waiting";
  }
  const detail: AppTicketDetail = { ...previous, sourceType: appTicketSourceLabel(ticket.sourceType), categoryGated: appTicketCategoryGated(ticket.categories) };
  // Our own assignment whose answer was lost: the agent owns it now, the entry follows.
  const ours = row?.status === "assigning" && ticket.ownerId === context.owner && Boolean(previous.transition);
  let decision: string = ticket.archived || ticket.stage === SAV_HUBSPOT_SUPPORT.stages.closed ? "ignored_closed"
    : ticket.pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId ? "ignored_pipeline"
      : ticket.ownerId && !ours ? "ignored_owned"
        : ticket.sourceType === SAV_HUBSPOT_SUPPORT.source ? "ignored_email_source"
          : ticket.hasEmail || await hasLocalThreadForTicket(ticketId) ? "ignored_has_email"
            : !ours && ticket.stage !== SAV_HUBSPOT_SUPPORT.stages.new ? "ignored_not_new"
              // Ugo 25/11: billing and cancellation stay with the team, before any model, owner change, Slack notice or mail.
              : detail.categoryGated ? "team_category"
                : mode === "shadow" ? "would_take"
                  : !ours && !context.allSources && !context.sources.includes(ticket.sourceType ?? "") ? "ignored_source" : "take";
  // SAV-233 (Ugo 14/12, `SAV_APP_TICKETS_UNIFIED=on`): the contact rule a–e, read before any owner change. Shadow records the case; live takes a and b only,
  // c / d / e stay with the team, untouched (no owner change, nothing sent).
  let contact: AppTicketContact | null = null;
  if (appTicketsUnifiedOn(context.env) && !ours && (decision === "would_take" || decision === "take")) {
    if (decision === "take" && !context.canEnter()) return "deferred";
    contact = await deps.findContact(ticketId).catch(() => null);
    if (!contact) {
      const attempts = (row?.processedCount ?? 0) + 1, final = attempts >= APP_TICKETS_MAX_ATTEMPTS;
      await writeRow(key, row, final ? "unreadable" : "waiting", previous, attempts, context.clock(), "contact_read_failed");
      return final ? "unreadable" : "waiting";
    }
    // SAV-233 point 3: rule c (one address, no contact) gets the identification email instead of the team, when it can leave now.
    if (decision === "take" && contact.outcome === "contact_not_found" && contact.email && appTicketsIdentifyOn(context.env)) {
      // Astra review 15/12: paused (or writes off), nothing is written and the ticket is decided again after the pause, never sent to the team for it.
      if (!await deps.actionAllowed().catch(() => false)) return "deferred";
      if (await deps.identityReady(context.clock().toISOString()).catch(() => false)) return startIdentity(context, key, row, { ...detail, contact: contact.outcome,
        ...(contact.property ? { contactProperty: contact.property } : {}) }, contact.email);
    }
    if (decision === "take" && APP_TICKET_TEAM_CONTACTS.includes(contact.outcome)) decision = `team_${contact.outcome}`;
  }
  const finalDetail: AppTicketDetail = contact ? { ...detail, contact: contact.outcome, ...(contact.property ? { contactProperty: contact.property } : {}) } : detail;
  if (decision !== "take") {
    // Our own assignment, but the ticket no longer qualifies (category, mail, stage...): it is in the agent's name, it goes back to the team once.
    if (ours && decision !== "ignored_closed") return handBackRow(deps, key, row!, detail, `app_ticket_${decision}`, decision, row!.processedCount, context.clock());
    await writeRow(key, row, decision, finalDetail, row?.processedCount ?? 0, context.clock());
    return decision;
  }

  // Never assigned without the time and the slot to enter it in this pass (the ticket is taken at a later pass).
  if (!context.canEnter()) return "deferred";
  if (!ours) {
    const observedAt = context.clock().toISOString();
    // The smart brain writes an app ticket's first mail: switched off, no assignment (the ticket would only be handed back).
    if (!savV2EntrySmartOn(context.env) || !await deps.entryAvailable(observedAt).catch(() => false)) {
      const attempts = (row?.processedCount ?? 0) + 1, final = attempts >= APP_TICKETS_MAX_ATTEMPTS;
      await writeRow(key, row, final ? "left_entry_unavailable" : "waiting", detail, attempts, context.clock(), "entry_unavailable");
      return final ? "left_entry_unavailable" : "waiting";
    }
    // Rule b: the ONE existing contact found by the ticket's address is associated first (never created), under its own right. No right yet: the ticket
    // waits (a renewal may grant it), then stays with the team, untouched.
    if (contact?.outcome === "contact_found_by_email") {
      const allowed = await deps.contactAllowed(observedAt).catch(() => false);
      const associated = allowed && await deps.associateContact(ticketId, contact.contactId!).then(() => true, () => false);
      if (!associated) {
        const attempts = (row?.processedCount ?? 0) + 1, final = attempts >= APP_TICKETS_MAX_ATTEMPTS;
        const left = allowed ? "left_contact_associate_failed" : "left_contact_right_missing";
        await writeRow(key, row, final ? left : "waiting", final ? finalDetail : detail, attempts, context.clock(), allowed ? "contact_associate_failed" : "contact_right_missing");
        return final ? left : "waiting";
      }
    }
    const transition = { key: `${APP_TICKET_TRANSITION_PREFIX}${ticketId}:${Date.parse(observedAt)}:${context.owner}`, observedAt };
    // The claim: only the pass that writes `assigning` from the state it read may assign.
    if (!await writeRow(key, row, "assigning", { ...detail, transition }, row?.processedCount ?? 0, context.clock())) return "seen";
    row = (await readRow(key))!;
    // Astra review 15/12 (under the setting): HubSpot has no conditional write, so the owner is read again just before the PATCH; a person who took the
    // ticket meanwhile keeps it, untouched. A read that fails is an assignment not made (retried below).
    const takenMeanwhile = appTicketsUnifiedOn(context.env) ? await deps.readTicket(ticketId).then(fresh => Boolean(fresh.ownerId), () => null) : false;
    if (takenMeanwhile) {
      await writeRow(key, row, "ignored_owned", finalDetail, row.processedCount, context.clock());
      return "ignored_owned";
    }
    try {
      if (takenMeanwhile === null) throw Error("SAV_APP_TICKET_OWNER_REREAD_FAILED");
      await deps.assign(ticketId, context.owner);
    } catch {
      // Applied or not, the next pass reads the owner again: ours = the entry follows; still none = assigned again; someone else = left.
      const attempts = row.processedCount + 1, final = attempts >= APP_TICKETS_MAX_ATTEMPTS;
      await writeRow(key, row, final ? "failed" : "assigning", { ...detail, transition }, attempts, context.clock(), "assign_failed");
      if (final) console.warn("sav_v2_app_tickets", { status: "assign_failed", ticketId });
      return final ? "failed" : "assigning";
    }
    if (!await writeRow(key, row, "assigned", { ...detail, transition }, row.processedCount, context.clock())) return "seen";
    return enterAssigned(context, key, (await readRow(key))!, { ...detail, transition });
  }
  if (!await writeRow(key, row, "assigned", detail, row!.processedCount, context.clock())) return "seen";
  return enterAssigned(context, key, (await readRow(key))!, detail);
}

/** SAV-233 point 3: the claim of the identification email (the claim time is the send's proof window), then the send. */
async function startIdentity(context: Context, key: string, row: Row | null, detail: AppTicketDetail, email: string): Promise<string> {
  const observedAt = context.clock().toISOString(), ticketId = key.slice(key.lastIndexOf(":") + 1);
  const transition = { key: `${APP_TICKET_TRANSITION_PREFIX}${ticketId}:${Date.parse(observedAt)}:${context.owner}`, observedAt };
  if (!await writeRow(key, row, "identity_sending", { ...detail, transition }, row?.processedCount ?? 0, context.clock())) return "seen";
  context.entered();
  return runIdentity(context, key, (await readRow(key))!, { ...detail, transition }, email);
}

/** A claimed identification email not proven yet: the ticket is read again (a person took it, closed, billing: never sent), then the same send. */
async function resumeIdentity(context: Context, key: string, row: Row, detail: AppTicketDetail): Promise<string> {
  if (!context.canEnter()) return "deferred";
  const ticketId = key.slice(key.lastIndexOf(":") + 1), now = context.clock();
  const ticket = await context.deps.readTicket(ticketId).catch(() => null);
  const contact = ticket ? await context.deps.findContact(ticketId).catch(() => null) : null;
  if (!ticket || ticket.id !== ticketId || !contact) return retryIdentity(context, key, row, detail, "identity_read_failed");
  if (ticket.ownerId && ticket.ownerId !== context.owner) { await writeRow(key, row, "ignored_owned", detail, row.processedCount, now); return "ignored_owned"; }
  if (ticket.archived || ticket.stage === SAV_HUBSPOT_SUPPORT.stages.closed) { await writeRow(key, row, "ignored_closed", detail, row.processedCount, now); return "ignored_closed"; }
  if (appTicketCategoryGated(ticket.categories)) return handBackRow(context.deps, key, row, detail, "app_ticket_team_category", "identity_team_category", row.processedCount, now);
  if (contact.outcome !== "contact_not_found" || !contact.email) return handBackRow(context.deps, key, row, detail, "app_ticket_identity_contact_changed", "identity_contact_changed", row.processedCount, now);
  context.entered();
  return runIdentity(context, key, row, detail, contact.email);
}

async function runIdentity(context: Context, key: string, row: Row, detail: AppTicketDetail, email: string): Promise<string> {
  const ticketId = key.slice(key.lastIndexOf(":") + 1), observedAt = detail.transition!.observedAt;
  // Astra review 15/12: paused or writes off, nothing written, nothing sent, no attempt counted; the claimed row is taken again after the pause.
  if (!await context.deps.actionAllowed().catch(() => false)) return "deferred";
  // Astra review 15/12, as before any Setup write: the owner is read again just before the PATCH; a person who took the ticket keeps it, nothing sent.
  const fresh = await context.deps.readTicket(ticketId).catch(() => null);
  if (!fresh || fresh.id !== ticketId) return retryIdentity(context, key, row, detail, "identity_owner_reread_failed");
  if (fresh.ownerId && fresh.ownerId !== context.owner) { await writeRow(key, row, "ignored_owned", detail, row.processedCount, context.clock()); return "ignored_owned"; }
  try {
    // Ugo 15/12: while the answer is awaited, the ticket is Setup's, « En attente de contact ».
    await context.deps.assign(ticketId, context.owner);
    await context.deps.setWaiting(ticketId);
    const sent = await context.deps.identify({ ticketId, recipient: email, observedAt });
    if (sent.status !== "sent" && sent.reason === "paused") return "deferred";
    if (sent.status !== "sent") return handBackRow(context.deps, key, row, detail, `app_ticket_identity_${sent.reason}`, `identity_${sent.reason}`, row.processedCount, context.clock());
    await writeRow(key, row, "identity_sent", { ...detail, identity: { threadId: sent.threadId, sentAt: sent.sentAt } }, row.processedCount, context.clock());
    return "identity_sent";
  } catch { return retryIdentity(context, key, row, detail, "identity_send_failed"); }
}

/** A failed step: retried at the next pass (the send is found by its Message-ID, never repeated); after the last attempt, the team, once. */
async function retryIdentity(context: Context, key: string, row: Row, detail: AppTicketDetail, error: string): Promise<string> {
  const attempts = row.processedCount + 1, now = context.clock();
  if (attempts >= APP_TICKETS_MAX_ATTEMPTS) return handBackRow(context.deps, key, row, detail, "app_ticket_identity_failed", "identity_failed", attempts, now);
  await writeRow(key, row, "identity_sending", detail, attempts, now, error);
  return "identity_sending";
}

/** A hand-back that could not run now (V2 paused, entry unavailable or switched off): nothing is written, the row is tried again at the next pass. */
const TRANSIENT_HAND_BACK = ["paused", "unavailable", "off"];

/**
 * Review 25/11: live switched to shadow (exit procedure: shadow for at least one pass, then off; `docs/SAV_HUBSPOT_MAPPING.md`). A live row left between
 * assignment and entry (`assigning`, `assigned`) is a ticket possibly in the agent's name that no pass will enter any more: it is handed back to the team ONCE
 * (final state `handed_back` or `failed`, visible in `app_tickets_report` mode live), under the live pass lease; a hand-back that cannot run now leaves the row
 * as it is for the next pass. No such row: one bounded read, no HubSpot call, nothing written. Off never runs it (off = strictly today's behaviour).
 */
async function releaseLiveRows(mode: "shadow", env: Env, clock: () => Date, handBack: Context["deps"]["handBack"]): Promise<number> {
  const stranded = await requireDb().select({ key: savSyncState.key }).from(savSyncState)
    .where(and(sql`${savSyncState.key} like ${APP_TICKET_ROW_PREFIX + "live:%"}`, inArray(savSyncState.status, ["assigning", "assigned"])))
    .orderBy(asc(savSyncState.updatedAt), asc(savSyncState.key)).limit(RETRY_BATCH);
  if (!stranded.length) return 0;
  const claimed = await claimPass("live", env, clock());
  if (!claimed) return 0;
  let released = 0;
  for (const { key } of stranded) {
    const row = await readRow(key), detail = parse(detailSchema, row?.cursor);
    if (!row || !["assigning", "assigned"].includes(row.status) || !detail?.transition) continue;
    const outcome = await handBackRow({ handBack }, key, row, detail, `app_ticket_mode_${mode}`, `mode_${mode}`, row.processedCount, clock(), TRANSIENT_HAND_BACK);
    if (outcome !== "kept") released++;
  }
  await finishPass("live", env, claimed.leaseAt, claimed.state, null, released, clock());
  return released;
}

const reminderSchema = z.object({ state: z.enum(["sending", "sent"]), at: z.string().max(40), attempts: z.number().int().nonnegative() }).strict();
type Reminder = z.infer<typeof reminderSchema>;
const reminderKey = (ticketId: string) => `${APP_IDENTITY_REMINDER_PREFIX}live:${ticketId}`;
async function readReminder(ticketId: string): Promise<Reminder | null> {
  const [row] = await requireDb().select({ cursor: savSyncState.cursor }).from(savSyncState).where(eq(savSyncState.key, reminderKey(ticketId)));
  return parse(reminderSchema, row?.cursor);
}
async function writeReminder(ticketId: string, reminder: Reminder, now: Date) {
  await requireDb().insert(savSyncState).values({ key: reminderKey(ticketId), status: reminder.state, cursor: JSON.stringify(reminder), updatedAt: now, startedAt: now })
    .onConflictDoUpdate({ target: savSyncState.key, set: { status: reminder.state, cursor: JSON.stringify(reminder), updatedAt: now } });
}
const CLOSING_NOTED = "identity>closing_noted";
export const appIdentityCloseFailedNote = (gmailThreadId: string) =>
  `Agent SAV : pas de réponse au mail d'identification ni à sa relance (boîte contact@limova.ai, fil Gmail ${gmailThreadId}), mais la fermeture du ticket a échoué à plusieurs reprises. Ticket rendu à l'équipe.`;
export const appIdentityClosingNote = (gmailThreadId: string) =>
  `Agent SAV : pas de réponse au mail d'identification ni à sa relance (boîte contact@limova.ai, fil Gmail ${gmailThreadId}). Ticket fermé, Setup reste propriétaire.`;

/**
 * SAV-233 (Ugo 15/12): an identification email left without an answer follows the rule of the other cases. At `nextJ2Slot(sent)` (24 real hours, then the
 * Monday-Friday 9 h-18 h Paris slot) ONE reminder in the same thread; at `nextJ2Slot(reminder)` the ticket is closed (Setup stays its owner) with a note.
 * Before each write, read now: the pauses, an answer on the thread (even one not yet handled), the owner still Setup, the stage still « En attente de
 * contact ». One write per pass, like the entries. No reminder text or right: nothing sent, nothing closed, the ticket goes to the team.
 */
async function followUpIdentities(context: Context, count: (status: string) => void) {
  const rows = await requireDb().select().from(savSyncState).where(and(sql`${savSyncState.key} like ${APP_TICKET_ROW_PREFIX + "live:%"}`, inArray(savSyncState.status, ["identity_sent", "identity_closing"])))
    .orderBy(asc(savSyncState.updatedAt), asc(savSyncState.key)).limit(APP_IDENTITY_FOLLOW_UP_SCAN);
  for (const row of rows) {
    if (!context.canEnter()) return;
    const outcome = await followUpIdentity(context, row);
    if (outcome !== "not_due") count(`identity_${outcome}`);
    if (outcome === "deferred") return;
  }
}

async function followUpIdentity(context: Context, row: Row): Promise<string> {
  const detail = parse(detailSchema, row.cursor), deps = context.deps, now = context.clock();
  if (!detail?.identity || !detail.transition) return "not_due";
  const ticketId = row.key.slice(row.key.lastIndexOf(":") + 1), thread = detail.identity.threadId;
  const reminder = await readReminder(ticketId);
  const closing = row.status === "identity_closing";
  const due = closing ? now : !reminder ? nextJ2Slot(new Date(detail.identity.sentAt)) : reminder.state === "sending" ? now : nextJ2Slot(new Date(reminder.at));
  if (now.getTime() < due.getTime()) return "not_due";
  // Astra review 16/12 (P2): a pass that runs late (pause, outage) never writes to the customer outside Monday-Friday 9 h-18 h Paris.
  if (!closing && !isWithinJ2Slot(now)) return "not_due";
  if (!await deps.actionAllowed().catch(() => false)) return "deferred";
  // An answer stored on the thread (handled or held by the Agent SAV's gate): never a reminder or a closing over it.
  if (await deps.answered(ticketId, thread, detail.identity.sentAt).catch(() => true)) {
    if (closing) await writeRow(row.key, row, "identity_sent", detail, row.processedCount, now);
    return "not_due";
  }
  const ticket = await deps.readTicket(ticketId).catch(() => null);
  if (!ticket || ticket.id !== ticketId) return "read_failed";
  if (ticket.ownerId !== context.owner) { await writeRow(row.key, row, "identity_owned", detail, row.processedCount, now); return "owned"; }
  // Closed by the team (not by the J2): `identity_left`, so a late answer is never reopened over the team's choice (a note only).
  if (!closing && (ticket.archived || ticket.stage === SAV_HUBSPOT_SUPPORT.stages.closed)) { await writeRow(row.key, row, "identity_left", detail, row.processedCount, now); return "closed"; }
  // Our own closing that was cut after its HubSpot write: finished now.
  if (closing && (ticket.archived || ticket.stage === SAV_HUBSPOT_SUPPORT.stages.closed)) {
    await writeRow(row.key, row, "identity_closed", { ...detail, entry: "identity>closed_no_answer" }, row.processedCount, now); return "closed_no_answer";
  }
  if (ticket.stage !== SAV_HUBSPOT_SUPPORT.stages.awaitingContact) { await writeRow(row.key, row, "identity_left", detail, row.processedCount, now); return "left"; }
  context.entered();
  const observedAt = now.toISOString(), transition = transitionInput(row.key, detail.transition);
  const toTeam = async (reason: string, expected: Row = row) => {
    const back = await deps.handBack(transition, reason).catch((): ThreadlessEntryResult => ({ status: "unavailable" }));
    if (back.status !== "human_wait" && back.status !== "existing_case") {
      console.warn("sav_v2_app_tickets", { status: "identity_follow_up_hand_back_failed", ticketId, reason, handBack: back.status });
      return "team_failed";
    }
    await writeRow(row.key, expected, "identity_team", { ...detail, entry: `identity>${reason}`.slice(0, 80) }, expected.processedCount, now);
    return "team";
  };
  if (!closing && (!reminder || reminder.state === "sending")) {
    const claim: Reminder = reminder ?? { state: "sending", at: observedAt, attempts: 0 };
    if (!reminder) await writeReminder(ticketId, claim, now);
    try {
      const sent = await deps.remind({ ticketId, gmailThreadId: thread, observedAt, claimedAt: new Date(claim.at) });
      if (sent.status === "sent") { await writeReminder(ticketId, { state: "sent", at: sent.sentAt, attempts: claim.attempts }, now); return "reminded"; }
      if (sent.reason === "paused") return "deferred";
      return await toTeam(`app_identity_${sent.reason}`);
    } catch {
      const attempts = claim.attempts + 1;
      if (attempts >= APP_TICKETS_MAX_ATTEMPTS) return await toTeam("app_identity_reminder_failed");
      await writeReminder(ticketId, { ...claim, attempts }, now);
      return "reminder_retry";
    }
  }
  // The reminder went out a J2 ago and nobody answered: closed, Setup stays the owner (Ugo 15/12: Setup handles it up to the closing).
  if (!await deps.closeAllowed(observedAt, transition.ownerTransitionKey).catch(() => false)) return await toTeam("app_identity_close_right_missing");
  // Astra review 16/12 (P1-B race): the row is claimed `identity_closing` first (an answer arriving now waits for the end), then the thread is read again:
  // an answer stored before the claim cancels the closing.
  let claimed = row;
  if (!closing) {
    // The closing counts its own attempts (from 0), apart from the identification email's.
    if (!await writeRow(row.key, row, "identity_closing", detail, 0, now)) return "seen";
    claimed = (await readRow(row.key))!;
    if (await deps.answered(ticketId, thread, detail.identity.sentAt).catch(() => true)) {
      await writeRow(row.key, claimed, "identity_sent", detail, row.processedCount, now);
      return "not_due";
    }
  }
  // Astra review 16/12 (P2): the note first, then the closing (a closed ticket always carries why); a note already written is not written again.
  let noted = parse(detailSchema, claimed.cursor)?.entry === CLOSING_NOTED;
  try {
    if (!noted) {
      await deps.noteTicket(ticketId, appIdentityClosingNote(thread));
      noted = true;
      if (await writeRow(row.key, claimed, "identity_closing", { ...detail, entry: CLOSING_NOTED }, claimed.processedCount, now)) claimed = (await readRow(row.key))!;
    }
    await deps.closeTicket(ticketId);
  } catch {
    // Astra review 16/12 (P2): a closing that keeps failing is capped: after the last attempt, the team (« Nouveau », no owner) with a note saying so.
    const attempts = claimed.processedCount + 1;
    if (attempts >= APP_TICKETS_MAX_ATTEMPTS) {
      await deps.noteTicket(ticketId, appIdentityCloseFailedNote(thread))
        .catch(() => console.warn("sav_v2_app_tickets", { status: "identity_close_failed_note_failed", ticketId }));
      return await toTeam("app_identity_close_failed", claimed);
    }
    await writeRow(row.key, claimed, "identity_closing", { ...detail, ...(noted ? { entry: CLOSING_NOTED } : {}) }, attempts, now, "identity_close_failed");
    return "close_retry";
  }
  await writeRow(row.key, claimed, "identity_closed", { ...detail, entry: "identity>closed_no_answer" }, row.processedCount, now);
  return "closed_no_answer";
}

export async function reconcileSavAppTickets(options: AppTicketsDeps = {}): Promise<AppTicketsResult> {
  const env = options.env ?? process.env, clock = options.now ?? (() => new Date());
  const mode = savAppTicketsMode(env);
  if (mode === "off") return { skipped: "off" };
  const released = mode === "shadow" ? await releaseLiveRows(mode, env, clock, options.handBack ?? defaultDeps(env).handBack) : 0;
  const withReleased = <T extends AppTicketsResult>(result: T): T => released ? { ...result, released } : result;
  const owner = v2HubspotOwnerId(env);
  if (!owner) return { skipped: "owner_unconfigured" };
  const sources = savAppTicketsSourceTypes(env);
  // SAV-233 (Ugo 15/12): under `SAV_APP_TICKETS_UNIFIED=on`, no list means every source type without mail (EMAIL stays V1's: `ignored_email_source`).
  const allSources = appTicketsUnifiedOn(env) && !sources.length;
  if (mode === "live" && !sources.length && !allSources) return { skipped: "source_types_unconfigured" };
  if (!options.search && !env.HUBSPOT_ACCESS_TOKEN) return { skipped: "token_missing" };
  const deadlineMs = options.deadlineMs ?? Date.now() + 120_000;
  if (Date.now() + 30_000 > deadlineMs) return { skipped: "deadline" };
  const claimed = await claimPass(mode, env, clock());
  if (!claimed) return withReleased({ skipped: "leased" });
  const { state, leaseAt } = claimed;
  const defaults = defaultDeps(env);
  const deps = { search: options.search ?? defaults.search, readTicket: options.readTicket ?? defaults.readTicket,
    entryAvailable: options.entryAvailable ?? defaults.entryAvailable, assign: options.assign ?? defaults.assign,
    enter: options.enter ?? defaults.enter, handBack: options.handBack ?? defaults.handBack, findContact: options.findContact ?? defaults.findContact,
    contactAllowed: options.contactAllowed ?? defaults.contactAllowed, associateContact: options.associateContact ?? defaults.associateContact,
    identityReady: options.identityReady ?? defaults.identityReady, actionAllowed: options.actionAllowed ?? defaults.actionAllowed, setWaiting: options.setWaiting ?? defaults.setWaiting, identify: options.identify ?? defaults.identify,
    answered: options.answered ?? defaults.answered, remind: options.remind ?? defaults.remind, closeAllowed: options.closeAllowed ?? defaults.closeAllowed,
    noteTicket: options.noteTicket ?? defaults.noteTicket, closeTicket: options.closeTicket ?? defaults.closeTicket };
  let entries = 0;
  const context: Context = { mode, env, owner, sources, allSources, clock, deps, entered: () => { entries++; },
    canEnter: () => entries < APP_TICKETS_MAX_ENTRIES && Date.now() + APP_TICKETS_ENTRY_MARGIN_MS <= deadlineMs };
  const decided: Record<string, number> = {};
  const count = (status: string) => { decided[status] = (decided[status] ?? 0) + 1; };
  let budget = APP_TICKETS_MAX_TICKETS, retried = 0;
  const timeLeft = () => Date.now() + 30_000 <= deadlineMs;

  // Rows left between two states (a read that failed, an entry not yet available, an assignment without its entry) come back from the database.
  const pending = await requireDb().select({ key: savSyncState.key, cursor: savSyncState.cursor }).from(savSyncState)
    .where(and(sql`${savSyncState.key} like ${APP_TICKET_ROW_PREFIX + mode + ":%"}`, inArray(savSyncState.status, [...PENDING]),
      lt(savSyncState.processedCount, APP_TICKETS_MAX_ATTEMPTS)))
    .orderBy(asc(savSyncState.updatedAt), asc(savSyncState.key)).limit(RETRY_BATCH);
  for (const row of pending) {
    if (!budget || !timeLeft()) break;
    budget--; retried++;
    count(await decide(context, row.key.slice(row.key.lastIndexOf(":") + 1), undefined));
    if (mode === "live" && !context.canEnter()) break;
  }

  const from = Math.max(state.floor, state.after - OVERLAP_MS);
  const tickets: { id: string; createdAt: number }[] = [];
  let pages = 0, exhausted = false;
  try {
    let after: string | undefined;
    for (let page = 0; page < APP_TICKETS_MAX_PAGES; page++) {
      const parsed = searchPageSchema.parse(await deps.search(appTicketsSearchBody(from, after)));
      pages++;
      for (const row of parsed.results) {
        // The search filters; the result is still checked, never trusted.
        const createdAt = Date.parse(row.properties.createdate ?? row.createdAt ?? "");
        if (row.properties.hubspot_owner_id || row.properties.hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId || !Number.isSafeInteger(createdAt)) continue;
        tickets.push({ id: row.id, createdAt });
      }
      after = parsed.paging?.next?.after;
      if (!after) { exhausted = true; break; }
    }
  } catch {
    await finishPass(mode, env, leaseAt, state, "app_tickets_search_failed", 0, clock());
    console.warn("sav_v2_app_tickets", { mode, status: "search_failed" });
    return withReleased({ mode, status: "search_failed", found: 0, decided, retried, pages });
  }
  tickets.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));

  let processedThrough: number | null = null, stopped = false;
  for (const ticket of tickets) {
    // A ticket already decided costs no HubSpot call (the overlap brings back the last ones).
    const known = await readRow(appTicketRowKey(mode, ticket.id));
    if (known) { processedThrough = ticket.createdAt; continue; }
    if (!budget || !timeLeft()) { stopped = true; break; }
    budget--;
    const outcome = await decide(context, ticket.id, ticket.createdAt);
    count(outcome);
    // Deferred: nothing was written for this ticket; the cursor stays before it, the next pass takes it.
    if (outcome === "deferred") { stopped = true; break; }
    processedThrough = ticket.createdAt;
  }
  if (mode === "live" && appTicketsIdentifyOn(env) && timeLeft()) await followUpIdentities(context, count);
  await requireDb().delete(savSyncState).where(and(sql`${savSyncState.key} like ${APP_TICKET_ROW_PREFIX + "%"}`,
    notInArray(savSyncState.status, [...PENDING, ...APP_IDENTITY_KEPT]), lt(savSyncState.updatedAt, new Date(clock().getTime() - RETENTION_MS))))
    .catch(() => console.warn("sav_v2_app_tickets", { mode, status: "retention_failed" }));
  const complete = exhausted && !stopped;
  // A bounded pass resumes exactly where it stopped; a complete one from its last ticket (minus the overlap at the next read).
  const next: CursorState = complete ? { ...state, after: Math.max(state.after, tickets.at(-1)?.createdAt ?? state.after) }
    : { ...state, after: Math.max(state.floor, processedThrough ?? state.after) };
  const total = Object.values(decided).reduce((sum, value) => sum + value, 0);
  await finishPass(mode, env, leaseAt, next, null, total, clock());
  const status = complete ? "ok" : "partial";
  console.info("sav_v2_app_tickets", { mode, status, found: tickets.length, retried, pages, released, ...decided });
  return withReleased({ mode, status, found: tickets.length, decided, retried, pages });
}

/** Admin report (MCP `app_tickets_report`): the recorded decisions, no ticket content (ids, states, source type, gate, dates). */
export async function readSavAppTicketsReport(input: { mode: Mode; limit: number }) {
  const db = requireDb();
  const [cursor] = await db.select().from(savSyncState).where(eq(savSyncState.key, appTicketsCursorKey(input.mode, process.env)));
  const prefix = APP_TICKET_ROW_PREFIX + input.mode + ":";
  const counts = await db.select({ status: savSyncState.status, total: sql<number>`count(*)::int` }).from(savSyncState)
    .where(sql`${savSyncState.key} like ${prefix + "%"}`).groupBy(savSyncState.status);
  const rows = await db.select().from(savSyncState).where(sql`${savSyncState.key} like ${prefix + "%"}`)
    .orderBy(sql`${savSyncState.updatedAt} desc`, asc(savSyncState.key)).limit(input.limit);
  const state = parse(cursorSchema, cursor?.cursor);
  // SAV-233: the contact cases a–e recorded (rows written before it carry none and are not counted).
  const contacts = await db.select({ contact: sql<string | null>`(${savSyncState.cursor}::jsonb)->>'contact'`, total: sql<number>`count(*)::int` })
    .from(savSyncState).where(and(sql`${savSyncState.key} like ${prefix + "%"}`, sql`${savSyncState.cursor} like '{%'`))
    .groupBy(sql`(${savSyncState.cursor}::jsonb)->>'contact'`);
  const contactCases = Object.fromEntries(Object.values(APP_TICKET_CONTACT_CASE).map(letter => [letter, 0]));
  for (const row of contacts) {
    const letter = row.contact ? APP_TICKET_CONTACT_CASE[row.contact as AppTicketContactOutcome] : undefined;
    if (letter) contactCases[letter] = (contactCases[letter] ?? 0) + Number(row.total);
  }
  return {
    mode: input.mode, configuredMode: savAppTicketsMode(),
    pass: cursor ? { status: cursor.status, lastError: cursor.lastError, completedAt: cursor.completedAt?.toISOString() ?? null,
      after: state ? new Date(state.after).toISOString() : null, floor: state ? new Date(state.floor).toISOString() : null } : null,
    counts: Object.fromEntries(counts.map(row => [row.status, Number(row.total)])),
    contactCases,
    tickets: rows.map(row => {
      const detail = parse(detailSchema, row.cursor);
      return { ticketId: row.key.slice(prefix.length), decision: row.status, attempts: row.processedCount, lastError: row.lastError,
        sourceType: detail?.sourceType ?? null, categoryGated: detail?.categoryGated ?? null, entry: detail?.entry ?? null,
        ...(detail?.contact ? { contact: APP_TICKET_CONTACT_CASE[detail.contact], contactProperty: detail.contactProperty ?? null } : {}),
        createdAt: detail?.createdAt ? new Date(detail.createdAt).toISOString() : null, decidedAt: row.updatedAt.toISOString() };
    }),
  };
}
