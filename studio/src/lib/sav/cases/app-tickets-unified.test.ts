import { eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { savSyncState } from "@/db/schema";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { firstJ2SlotAtOrAfter, nextJ2Slot } from "./j2-calendar";
import type { AppTicketContact } from "./app-ticket-contact";
import {
  APP_TICKETS_MAX_ATTEMPTS, APP_TICKETS_MIN_AGE_MS, appTicketRowKey, appTicketsCursorKey, readSavAppTicketsReport, reconcileSavAppTickets, type AppTicketRead, type AppTicketsDeps,
} from "./app-tickets";
import type { ThreadlessEntryResult } from "./threadless-entry";
import type { AppIdentityResult } from "./app-ticket-identity";

const fixture = vi.hoisted(() => ({ db: null as unknown }));
/** A fixed send time for the J2 tests: Tuesday 8 December 2026, 10:00 Paris (inside the slot). */
const J2_SENT_AT = new Date("2026-12-08T09:00:00.000Z");
async function pinSentAt(ticketId: string, sentAt: Date) {
  const key = appTicketRowKey("live", ticketId);
  const [stored] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, key));
  const cursor = JSON.parse(stored!.cursor!);
  await database.db.update(savSyncState).set({ cursor: JSON.stringify({ ...cursor, identity: { ...cursor.identity, sentAt: sentAt.toISOString() } }) }).where(eq(savSyncState.key, key));
  return sentAt;
}
/** The pass clock of the J2 follow-up tests (the reminder's send time is read from it). */
const reminderClock = { now: () => new Date() };
vi.mock("@/db", () => ({ requireDb: () => fixture.db }));

/*
 * SAV-233 (Ugo 14/12): app tickets under the unified entry, `SAV_APP_TICKETS_UNIFIED=on`. FICTIONAL HubSpot in memory, every port a spy, no network.
 * Proven: live is no longer read as shadow; the contact rule a–e (shadow records it, the report counts it; live takes a and b, leaves c/d/e untouched);
 * rule b needs its right and associates before any owner change; the category gate and a human owner come first; the catch-up is explicit and bounded; an
 * old live cursor is never resumed; a row `main` left between two states is entered by this code; a pending row never carries a field `main` cannot read.
 */
const OWNER = "7101", HUMAN = "7102", APP_SOURCE = "FORM";
const { billing, technical } = SAV_HUBSPOT_SUPPORT.categories;
let database: Awaited<ReturnType<typeof createSavTestDb>>;
let nextTicket = Date.now() * 100 + 50;

type Ticket = Partial<Omit<AppTicketRead, "id">> & { id: string; createdAt: number; contact?: AppTicketContact };
// Born 15 minutes before the pass: old enough to be decided (a ticket under 10 minutes waits, proven on its own below).
const ticket = (extra: Partial<Ticket> = {}): Ticket => ({ id: String(++nextTicket), createdAt: Date.now() - 15 * 60_000, ...extra });
const A: AppTicketContact = { outcome: "contact_associated", contactId: "801" };
const B: AppTicketContact = { outcome: "contact_found_by_email", contactId: "802", property: "app_user_email" };
const C: AppTicketContact = { outcome: "contact_not_found", property: "subject", email: "collaborateur.fictif@example.invalid" };
const D: AppTicketContact = { outcome: "contact_ambiguous" };
const E: AppTicketContact = { outcome: "contact_missing" };

function hubspot(tickets: Ticket[]) {
  const search = vi.fn(async (body: unknown) => {
    const from = Number((body as { filterGroups: { filters: { propertyName: string; value?: string }[] }[] }).filterGroups[0]!.filters
      .find(filter => filter.propertyName === "createdate")!.value);
    return { results: tickets.filter(row => !row.ownerId && row.createdAt >= from).map(row => ({ id: row.id, properties: {
      hubspot_owner_id: null, hs_pipeline: "0", hs_pipeline_stage: "1", createdate: new Date(row.createdAt).toISOString() } })) };
  });
  const readTicket = vi.fn(async (id: string): Promise<AppTicketRead> => {
    const row = tickets.find(item => item.id === id)!;
    return { id, archived: false, ownerId: row.ownerId ?? null, pipeline: "0", stage: row.stage ?? "1", categories: row.categories ?? technical,
      sourceType: row.sourceType === undefined ? APP_SOURCE : row.sourceType, hasEmail: row.hasEmail ?? false };
  });
  const order: string[] = [];
  const assign = vi.fn(async (id: string, owner: string) => { order.push(`assign:${id}`); tickets.find(item => item.id === id)!.ownerId = owner; });
  const enter = vi.fn(async (input: { ticketId: string }): Promise<ThreadlessEntryResult> => ({ status: "queued", caseId: crypto.randomUUID(), validationId: "v", executionId: `e-${input.ticketId}` }));
  const handBack = vi.fn(async (_input: unknown, _reason: string): Promise<ThreadlessEntryResult> => ({ status: "human_wait", caseId: crypto.randomUUID(), reason: "x" }));
  const entryAvailable = vi.fn(async () => true);
  const findContact = vi.fn(async (id: string) => tickets.find(item => item.id === id)!.contact ?? A);
  const contactAllowed = vi.fn(async () => true);
  const associateContact = vi.fn(async (id: string, contactId: string) => { order.push(`associate:${id}:${contactId}`); });
  const identityReady = vi.fn(async () => true);
  const actionAllowed = vi.fn(async () => true);
  const setWaiting = vi.fn(async (id: string) => { order.push(`waiting:${id}`); tickets.find(item => item.id === id)!.stage = SAV_HUBSPOT_SUPPORT.stages.awaitingContact; });
  const identify = vi.fn(async (input: { ticketId: string; recipient: string }): Promise<AppIdentityResult> => {
    order.push(`identify:${input.ticketId}:${input.recipient}`); return { status: "sent", threadId: `gmail-${input.ticketId}`, sentAt: new Date().toISOString() };
  });
  const answered = vi.fn(async (_ticketId: string, _thread: string, _since: string) => false);
  const remind = vi.fn(async (input: { ticketId: string; claimedAt: Date }): Promise<AppIdentityResult> => {
    order.push(`remind:${input.ticketId}`); return { status: "sent", threadId: `gmail-${input.ticketId}`, sentAt: reminderClock.now().toISOString() };
  });
  const closeAllowed = vi.fn(async () => true);
  const noteTicket = vi.fn(async (id: string, _text: string) => { order.push(`note:${id}`); });
  const closeTicket = vi.fn(async (id: string) => { order.push(`close:${id}`); tickets.find(item => item.id === id)!.stage = SAV_HUBSPOT_SUPPORT.stages.closed; });
  const deps: AppTicketsDeps = { answered, remind, closeAllowed, noteTicket, closeTicket, search, readTicket, assign, enter, handBack, entryAvailable, findContact, contactAllowed, associateContact, identityReady, actionAllowed, setWaiting, identify,
    deadlineMs: Date.now() + 240_000 };
  return { deps, search, readTicket, assign, enter, handBack, entryAvailable, findContact, contactAllowed, associateContact, identityReady, actionAllowed, setWaiting, identify, order, answered, remind, closeAllowed, noteTicket, closeTicket };
}

const row = async (mode: "shadow" | "live", id: string) =>
  (await database.db.select().from(savSyncState).where(eq(savSyncState.key, appTicketRowKey(mode, id))))[0] ?? null;

beforeAll(async () => { database = await createSavTestDb(); fixture.db = database.db; }, 60_000);
beforeEach(() => {
  for (const [key, value] of Object.entries({ VERCEL_ENV: "production", SAV_APP_TICKETS_MODE: "live", SAV_V2_HUBSPOT_OWNER_ID: OWNER, SAV_APP_TICKETS_SOURCE_TYPES: APP_SOURCE,
    HUBSPOT_ACCESS_TOKEN: "synthetic-token", SAV_V2_ENTRY_SMART: "on", SAV_V2_UNIFIED_ENTRY: "on", SAV_APP_TICKETS_UNIFIED: "on" })) vi.stubEnv(key, value);
  // The fictional tickets are born 15 minutes before the pass: the cursor starts a day back (the default, no catch-up, is proven on its own below).
  vi.stubEnv("SAV_APP_TICKETS_CATCHUP_SINCE", new Date(Date.now() - 86_400_000).toISOString());
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected external call"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await database.db.delete(savSyncState).where(like(savSyncState.key, "sav-app-ticket%"));
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});
afterAll(async () => { await database.client.close(); });

/** Runs passes until nothing changes (one entry per pass). */
async function passes(deps: AppTicketsDeps, count: number) { for (let index = 0; index < count; index++) await reconcileSavAppTickets(deps); }

describe("setting off: main's behaviour", () => {
  it("under the unified entry, live is read as shadow and no contact is looked up", async () => {
    vi.stubEnv("SAV_APP_TICKETS_UNIFIED", "");
    const one = ticket(), two = ticket({ contact: C });
    const crm = hubspot([one, two]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ mode: "shadow", decided: { would_take: 2 } });
    expect(crm.findContact).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled();
    for (const item of [one, two]) expect(JSON.parse((await row("shadow", item.id))!.cursor!)).not.toHaveProperty("contact");
    expect(appTicketsCursorKey("live", process.env)).toBe("sav-app-tickets.v1:live");
  });
});

describe("shadow: each contact case is recorded and counted (measure before live)", () => {
  beforeEach(() => { vi.stubEnv("SAV_APP_TICKETS_MODE", "shadow"); });
  it("a–e per ticket, in the report, without any address; nothing assigned or entered", async () => {
    const tickets = [ticket({ contact: A }), ticket({ contact: B }), ticket({ contact: B }), ticket({ contact: C }), ticket({ contact: D }), ticket({ contact: E }),
      ticket({ categories: billing, contact: A })];
    const crm = hubspot(tickets);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ mode: "shadow", decided: { would_take: 6, team_category: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled(); expect(crm.associateContact).not.toHaveBeenCalled();
    // The category gate comes first: no contact read for a billing ticket.
    expect(crm.findContact).toHaveBeenCalledTimes(6);
    const report = await readSavAppTicketsReport({ mode: "shadow", limit: 50 });
    expect(report.contactCases).toEqual({ a: 1, b: 2, c: 1, d: 1, e: 1 });
    const b = report.tickets.find(item => item.ticketId === tickets[1]!.id);
    expect(b).toMatchObject({ decision: "would_take", contact: "b", contactProperty: "app_user_email" });
    expect(JSON.stringify(report)).not.toMatch(/@/);
  });
  it("a contact read that fails waits, then is retried (never a guess)", async () => {
    const one = ticket();
    const crm = hubspot([one]);
    crm.findContact.mockRejectedValueOnce(Error("HUBSPOT_HTTP_503"));
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { waiting: 1 } });
    expect(await row("shadow", one.id)).toMatchObject({ status: "waiting", lastError: "contact_read_failed" });
    await reconcileSavAppTickets(crm.deps);
    expect(JSON.parse((await row("shadow", one.id))!.cursor!)).toMatchObject({ contact: "contact_associated" });
  });
});

describe("live under the unified entry", () => {
  it("a) associated contact: assigned once to Setup and entered; one new ticket per pass", async () => {
    const first = ticket({ contact: A }), second = ticket({ contact: A });
    const crm = hubspot([first, second]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ mode: "live", decided: { taken: 1 } });
    expect(crm.enter).toHaveBeenCalledTimes(1);
    expect(crm.assign).toHaveBeenCalledExactlyOnceWith(first.id, OWNER);
    await reconcileSavAppTickets(crm.deps);
    expect(crm.assign).toHaveBeenLastCalledWith(second.id, OWNER);
    expect(crm.enter).toHaveBeenCalledTimes(2);
    expect(crm.associateContact).not.toHaveBeenCalled();
  });
  it("b) one existing contact by email: associated BEFORE the owner changes, then entered", async () => {
    const one = ticket({ contact: B });
    const crm = hubspot([one]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { taken: 1 } });
    expect(crm.order).toEqual([`associate:${one.id}:802`, `assign:${one.id}`]);
    expect(crm.contactAllowed).toHaveBeenCalledTimes(1);
  });
  it("b) without the right: never associated nor assigned; waits, then stays with the team untouched", async () => {
    const one = ticket({ contact: B });
    const crm = hubspot([one]);
    crm.contactAllowed.mockResolvedValue(false);
    await passes(crm.deps, APP_TICKETS_MAX_ATTEMPTS + 1);
    expect(crm.associateContact).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "left_contact_right_missing" });
  });
  it("b) an association that fails is retried, never assigned in between", async () => {
    const one = ticket({ contact: B });
    const crm = hubspot([one]);
    crm.associateContact.mockRejectedValueOnce(Error("HUBSPOT_HTTP_502"));
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { waiting: 1 } });
    expect(crm.assign).not.toHaveBeenCalled();
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { taken: 1 } });
  });
  it.each([["c", C, "team_contact_not_found"], ["d", D, "team_contact_ambiguous"], ["e", E, "team_contact_missing"]] as const)(
    "%s) stays with the team: no owner change, no entry, no mail, decided once", async (_letter, contact, decision) => {
      const one = ticket({ contact });
      const crm = hubspot([one]);
      expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { [decision]: 1 } });
      expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled(); expect(crm.associateContact).not.toHaveBeenCalled();
      expect(JSON.parse((await row("live", one.id))!.cursor!)).toMatchObject({ contact: contact.outcome });
      crm.findContact.mockClear();
      await reconcileSavAppTickets(crm.deps);
      expect(crm.findContact).not.toHaveBeenCalled();
    });
  it("category billing / cancellation and a human owner come before any contact read: never touched", async () => {
    const bill = ticket({ categories: billing }), human = ticket({ ownerId: HUMAN });
    const crm = hubspot([bill, human]);
    crm.search.mockImplementation(async () => ({ results: [bill, human].map(row => ({ id: row.id, properties: { hubspot_owner_id: null, hs_pipeline: "0", hs_pipeline_stage: "1",
      createdate: new Date(row.createdAt).toISOString() } })) }));
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { team_category: 1, ignored_owned: 1 } });
    expect(crm.findContact).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled();
  });
  it("a pending row never carries the contact fields (main's strict schema can always read it back after a rollback)", async () => {
    const one = ticket({ contact: B });
    const crm = hubspot([one]);
    crm.contactAllowed.mockResolvedValue(false);
    await reconcileSavAppTickets(crm.deps);
    const pending = await row("live", one.id);
    expect(pending?.status).toBe("waiting");
    expect(JSON.parse(pending!.cursor!)).not.toHaveProperty("contact");
  });
});

describe("source types (Ugo 15/12: every app ticket)", () => {
  it("no list under the setting: every source type without mail is taken; EMAIL, a mail, a human owner and billing keep their guards", async () => {
    vi.stubEnv("SAV_APP_TICKETS_SOURCE_TYPES", "");
    const none = ticket({ sourceType: null }), phone = ticket({ sourceType: "PHONE" }), email = ticket({ sourceType: SAV_HUBSPOT_SUPPORT.source });
    const mailed = ticket({ sourceType: "CHAT", hasEmail: true }), bill = ticket({ sourceType: "FORM", categories: billing });
    const crm = hubspot([none, phone, email, mailed, bill]);
    await passes(crm.deps, 3);
    expect(crm.assign.mock.calls.map(([id]) => id).sort()).toEqual([none.id, phone.id].sort());
    expect((await row("live", email.id))?.status).toBe("ignored_email_source");
    expect((await row("live", mailed.id))?.status).toBe("ignored_has_email");
    expect((await row("live", bill.id))?.status).toBe("team_category");
  });
  it("a list still restricts the source types; without the setting an empty list still means no live pass (main)", async () => {
    const phone = ticket({ sourceType: "PHONE" });
    const listed = hubspot([phone]);
    expect(await reconcileSavAppTickets(listed.deps)).toMatchObject({ decided: { ignored_source: 1 } });
    vi.stubEnv("SAV_APP_TICKETS_SOURCE_TYPES", ""); vi.stubEnv("SAV_APP_TICKETS_UNIFIED", ""); vi.stubEnv("SAV_V2_UNIFIED_ENTRY", "off");
    expect(await reconcileSavAppTickets(hubspot([ticket({ sourceType: "PHONE" })]).deps)).toEqual({ skipped: "source_types_unconfigured" });
  });
});

describe("catch-up and cursors", () => {
  it("default (no catch-up, Ugo 15/12): only tickets created after the first live pass; none from before it, not even within the old 60-minute lookback", async () => {
    vi.stubEnv("SAV_APP_TICKETS_CATCHUP_SINCE", "");
    const old = ticket({ createdAt: Date.now() - 3 * 86_400_000 }), recent = ticket({ createdAt: Date.now() - 30 * 60_000 });
    const crm = hubspot([old, recent]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ found: 0 });
    const after = ticket({ createdAt: Date.now() + 1_000 });
    const later = hubspot([old, recent, after]);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    // Taken once it is 10 minutes old (the age rule below).
    expect(await reconcileSavAppTickets({ ...later.deps, now: () => new Date(Date.now() + APP_TICKETS_MIN_AGE_MS) })).toMatchObject({ found: 1, decided: { taken: 1 } });
    expect(later.assign).toHaveBeenCalledExactlyOnceWith(after.id, OWNER);
    expect(crm.assign).not.toHaveBeenCalled();
  });
  it("a catch-up date in the future is ignored: the first live pass starts at its own time", async () => {
    vi.stubEnv("SAV_APP_TICKETS_CATCHUP_SINCE", new Date(Date.now() + 3_600_000).toISOString());
    const crm = hubspot([ticket({ createdAt: Date.now() - 10 * 60_000 })]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ found: 0 });
  });
  it("explicit catch-up date: the still-« Nouveau » unowned tickets since that date, one entry per pass", async () => {
    vi.stubEnv("SAV_APP_TICKETS_CATCHUP_SINCE", new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10));
    const older = ticket({ createdAt: Date.now() - 3 * 86_400_000 }), newer = ticket({ createdAt: Date.now() - 2 * 86_400_000 });
    const crm = hubspot([older, newer]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ found: 2, decided: { taken: 1 } });
    expect(crm.assign).toHaveBeenCalledExactlyOnceWith(older.id, OWNER);
  });
  it("a catch-up beyond 14 days is ignored", async () => {
    vi.stubEnv("SAV_APP_TICKETS_CATCHUP_SINCE", new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10));
    const crm = hubspot([ticket({ createdAt: Date.now() - 3 * 86_400_000 })]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ found: 0 });
  });
  it("an old live cursor of main (v1) is never resumed: the unified live pass starts on its own cursor", async () => {
    const at = Date.now() - 10 * 86_400_000;
    await database.db.insert(savSyncState).values({ key: appTicketsCursorKey("live"), status: "idle", cursor: JSON.stringify({ v: 1, after: at, floor: at }), updatedAt: new Date(at) });
    const crm = hubspot([ticket({ createdAt: Date.now() - 5 * 86_400_000 })]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ found: 0 });
    expect(appTicketsCursorKey("live", process.env)).toBe("sav-app-tickets.v2:live");
    expect((await database.db.select().from(savSyncState).where(eq(savSyncState.key, "sav-app-tickets.v2:live")))[0]?.status).toBe("idle");
  });
});

describe("live: a ticket under 10 minutes old is left to the team's people first (Astra review 15/12)", () => {
  const later = (deps: AppTicketsDeps) => ({ ...deps, now: () => new Date(Date.now() + APP_TICKETS_MIN_AGE_MS) });
  it("created 30 s ago: not decided, nothing read or written; the same ticket 10 minutes later is taken (the cursor kept it)", async () => {
    const older = ticket(), young = ticket({ createdAt: Date.now() - 30_000 });
    const crm = hubspot([older, young]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ status: "partial", decided: { taken: 1, deferred: 1 } });
    expect(crm.assign).toHaveBeenCalledExactlyOnceWith(older.id, OWNER);
    expect(crm.readTicket.mock.calls.map(([id]) => id)).not.toContain(young.id);
    expect(crm.findContact.mock.calls.map(([id]) => id)).not.toContain(young.id);
    expect(await row("live", young.id)).toBeNull();
    expect(JSON.parse((await database.db.select().from(savSyncState).where(eq(savSyncState.key, appTicketsCursorKey("live", process.env))))[0]!.cursor!).after)
      .toBeLessThan(young.createdAt);
    expect(await reconcileSavAppTickets(later(crm.deps))).toMatchObject({ decided: { taken: 1 } });
    expect(crm.assign).toHaveBeenLastCalledWith(young.id, OWNER);
    expect(crm.assign).toHaveBeenCalledTimes(2);
  });
  it("a person takes it within the 10 minutes: never touched (dropped by the search, or read again as owned)", async () => {
    const young = ticket({ createdAt: Date.now() - 30_000 });
    const crm = hubspot([young]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { deferred: 1 } });
    young.ownerId = HUMAN;
    expect(await reconcileSavAppTickets(later(crm.deps))).toMatchObject({ found: 0 });
    // A search index late by a few seconds still returns it: the fresh read sees the person.
    crm.search.mockImplementation(async () => ({ results: [{ id: young.id, properties: { hubspot_owner_id: null, hs_pipeline: "0", hs_pipeline_stage: "1",
      createdate: new Date(young.createdAt).toISOString() } }] }));
    expect(await reconcileSavAppTickets(later(crm.deps))).toMatchObject({ decided: { ignored_owned: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled(); expect(crm.findContact).not.toHaveBeenCalled();
    expect(crm.associateContact).not.toHaveBeenCalled();
  });
  it("a person takes it between the first read and the owner write: the owner is read again just before, never overwritten", async () => {
    const one = ticket();
    const crm = hubspot([one]);
    crm.findContact.mockImplementation(async () => { one.ownerId = HUMAN; return A; });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { ignored_owned: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.enter).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "ignored_owned" });
    await reconcileSavAppTickets(crm.deps);
    expect(crm.assign).not.toHaveBeenCalled();
  });
  it("the owner read again fails: no owner write in this pass, retried at the next one", async () => {
    const one = ticket();
    const crm = hubspot([one]);
    const read = crm.readTicket.getMockImplementation()!;
    crm.readTicket.mockImplementationOnce(read).mockRejectedValueOnce(Error("HUBSPOT_HTTP_503"));
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { assigning: 1 } });
    expect(crm.assign).not.toHaveBeenCalled();
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { taken: 1 } });
    expect(crm.assign).toHaveBeenCalledExactlyOnceWith(one.id, OWNER);
  });
});

describe("old stock → new code", () => {
  it("a live row main left `assigned` (old detail, no contact field) is entered by this code, no contact read again", async () => {
    const one = ticket({ ownerId: OWNER });
    const observedAt = new Date(Date.now() - 120_000).toISOString();
    await database.db.insert(savSyncState).values({ key: appTicketRowKey("live", one.id), status: "assigned", processedCount: 0, updatedAt: new Date(Date.now() - 120_000),
      cursor: JSON.stringify({ v: 1, sourceType: APP_SOURCE, categoryGated: false, createdAt: one.createdAt,
        transition: { key: `hubspot-app-ticket:${one.id}:${Date.parse(observedAt)}:${OWNER}`, observedAt } }) });
    const crm = hubspot([one]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ retried: 1, decided: { taken: 1 } });
    expect(crm.enter).toHaveBeenCalledTimes(1);
    expect(crm.findContact).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled();
  });
});

describe("identification email for rule c (SAV-233 point 3, SAV_APP_TICKETS_IDENTIFY)", () => {
  const MAIL = "collaborateur.fictif@example.invalid";
  const identifyOn = () => { for (const key of ["SAV_APP_TICKETS_IDENTIFY", "SAV_V2_ENTRY", "SAV_CASE_RECORDING"]) vi.stubEnv(key, "on"); };
  it.each(["SAV_V2_ENTRY", "SAV_CASE_RECORDING"])("on, but %s off (nobody would read the reply): the team as this morning, no email", async off => {
    identifyOn();
    vi.stubEnv(off, "off");
    const crm = hubspot([ticket({ contact: C })]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { team_contact_not_found: 1 } });
    expect(crm.identify).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.identityReady).not.toHaveBeenCalled();
  });
  it("Astra 15/12 : un ticket de moins de 10 minutes ne reçoit pas d'email d'identification (rien lu, rien écrit) ; 10 minutes plus tard, un seul", async () => {
    identifyOn();
    const young = ticket({ contact: C, createdAt: Date.now() - 30_000 });
    const crm = hubspot([young]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { deferred: 1 } });
    expect(crm.identify).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.setWaiting).not.toHaveBeenCalled();
    expect(crm.findContact).not.toHaveBeenCalled(); expect(crm.readTicket).not.toHaveBeenCalled();
    expect(await row("live", young.id)).toBeNull();
    expect(await reconcileSavAppTickets({ ...crm.deps, now: () => new Date(Date.now() + APP_TICKETS_MIN_AGE_MS) })).toMatchObject({ decided: { identity_sent: 1 } });
    expect(crm.identify).toHaveBeenCalledOnce();
  });
  it("Astra 15/12 : une personne prend le ticket juste avant l'écriture de Setup → le propriétaire est relu, rien écrit, aucun email", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    crm.identityReady.mockImplementation(async () => { one.ownerId = HUMAN; return true; });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { ignored_owned: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.setWaiting).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "ignored_owned" });
    await passes(crm.deps, 2);
    expect(crm.identify).not.toHaveBeenCalled(); expect(one.ownerId).toBe(HUMAN);
  });
  it("Astra 15/12 : la relecture du propriétaire échoue → pas d'écriture ni d'email maintenant, la passe suivante réessaie", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    const read = crm.readTicket.getMockImplementation()!;
    crm.readTicket.mockImplementationOnce(read).mockImplementationOnce(async () => { throw Error("synthetic HubSpot failure"); });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sending: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled();
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sent: 1 } });
    expect(crm.identify).toHaveBeenCalledOnce();
  });
  it("Astra 15/12 : un ticket attribué à la main n'entre jamais dans l'identification (aucune lecture de contact, aucun email), quel que soit son texte", async () => {
    identifyOn();
    const manual = ticket({ contact: C, ownerId: OWNER });
    const crm = hubspot([manual]);
    // An owned ticket is not this pass's: it enters by the owner hand-over (configured properties only, `text: false`), which never sends this email.
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: {} });
    expect(crm.findContact).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled();
    expect(await row("live", manual.id)).toBeNull();
  });
  it("Astra 15/12 : agent en pause (ou écritures coupées) → aucune écriture HubSpot, aucun email, ni envoi à l'équipe ; reprise après la pause, un seul email", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    crm.actionAllowed.mockResolvedValue(false);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { deferred: 1 } });
    await passes(crm.deps, 2);
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.setWaiting).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled();
    expect(crm.handBack).not.toHaveBeenCalled(); expect(crm.associateContact).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toBeNull();
    crm.actionAllowed.mockResolvedValue(true);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sent: 1 } });
    expect(crm.order).toEqual([`assign:${one.id}`, `waiting:${one.id}`, `identify:${one.id}:${MAIL}`]);
  });
  it("Astra 15/12 : pause pendant un envoi déjà réclamé (reprise d'une ligne en cours) → rien écrit ni envoyé, aucun essai compté ; reprise après la pause", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    crm.identify.mockImplementationOnce(async () => { throw Error("synthetic send failure"); });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sending: 1 } });
    const pending = await row("live", one.id);
    crm.assign.mockClear(); crm.setWaiting.mockClear(); crm.identify.mockClear();
    crm.actionAllowed.mockResolvedValue(false);
    await passes(crm.deps, 3);
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.setWaiting).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_sending", processedCount: pending!.processedCount });
    crm.actionAllowed.mockResolvedValue(true);
    await passes(crm.deps, 1);
    expect(crm.identify).toHaveBeenCalledOnce();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_sent" });
  });
  it("setting off: rule c stays with the team, untouched (the morning of 15/12)", async () => {
    const crm = hubspot([ticket({ contact: C })]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { team_contact_not_found: 1 } });
    expect(crm.identify).not.toHaveBeenCalled(); expect(crm.assign).not.toHaveBeenCalled(); expect(crm.identityReady).not.toHaveBeenCalled();
  });
  it("on: Setup, then « En attente de contact », then ONE identification email to the ticket's address; never again on later passes", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sent: 1 } });
    await passes(crm.deps, 3);
    expect(crm.order).toEqual([`assign:${one.id}`, `waiting:${one.id}`, `identify:${one.id}:${MAIL}`]);
    expect(crm.enter).not.toHaveBeenCalled(); expect(crm.associateContact).not.toHaveBeenCalled();
    const stored = await row("live", one.id);
    expect(stored?.status).toBe("identity_sent");
    expect(stored?.cursor).not.toContain(MAIL);
    expect(JSON.parse(stored!.cursor!)).toMatchObject({ contact: "contact_not_found", identity: { threadId: `gmail-${one.id}` } });
  });
  it("on, but the email cannot leave now (right, template or new thread missing): the team as this morning, nothing assigned", async () => {
    identifyOn();
    const crm = hubspot([ticket({ contact: C })]);
    crm.identityReady.mockResolvedValue(false);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { team_contact_not_found: 1 } });
    expect(crm.assign).not.toHaveBeenCalled(); expect(crm.identify).not.toHaveBeenCalled();
  });
  it("on: billing or cancellation, a human owner, rules a, b, d, e: never an identification email", async () => {
    identifyOn();
    const crm = hubspot([ticket({ contact: C, categories: billing }), ticket({ contact: C, ownerId: HUMAN }), ticket({ contact: D }), ticket({ contact: E })]);
    await passes(crm.deps, 2);
    expect(crm.identify).not.toHaveBeenCalled();
  });
  it("on: a failed send is retried (the transport finds an email already sent by its Message-ID), then the team once after the last attempt", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    crm.identify.mockRejectedValueOnce(Error("GMAIL_503"));
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sending: 1 } });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ retried: 1, decided: { identity_sent: 1 } });
    const failing = hubspot([ticket({ contact: C })]);
    failing.identify.mockRejectedValue(Error("GMAIL_503"));
    await passes(failing.deps, APP_TICKETS_MAX_ATTEMPTS + 1);
    expect(failing.handBack).toHaveBeenCalledTimes(1);
    expect(failing.handBack.mock.calls[0]![1]).toBe("app_ticket_identity_failed");
  });
  it("on: a person takes the ticket before the email is proven: nothing more is sent, the row is left", async () => {
    identifyOn();
    const one = ticket({ contact: C });
    const crm = hubspot([one]);
    crm.identify.mockRejectedValueOnce(Error("GMAIL_503"));
    await reconcileSavAppTickets(crm.deps);
    one.ownerId = HUMAN;
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { ignored_owned: 1 } });
    expect(crm.identify).toHaveBeenCalledTimes(1);
  });
  it("on: an unavailable send after the claim goes to the team once (« Nouveau », no owner, a note: the hand-back)", async () => {
    identifyOn();
    const crm = hubspot([ticket({ contact: C })]);
    crm.identify.mockResolvedValue({ status: "unavailable", reason: "template_missing" });
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { handed_back: 1 } });
    expect(crm.handBack.mock.calls[0]![1]).toBe("app_ticket_identity_template_missing");
  });
  it("old stock → new code: a ticket the morning left with the team is never emailed; a ticket still waiting from the morning is", async () => {
    const left = ticket({ contact: C }), waiting = ticket({ contact: C });
    await database.db.insert(savSyncState).values([
      { key: appTicketRowKey("live", left.id), status: "team_contact_not_found", processedCount: 0, updatedAt: new Date(), cursor: JSON.stringify({ v: 1, contact: "contact_not_found" }) },
      { key: appTicketRowKey("live", waiting.id), status: "waiting", processedCount: 1, updatedAt: new Date(), cursor: JSON.stringify({ v: 1, createdAt: waiting.createdAt }) },
    ]);
    identifyOn();
    const crm = hubspot([left, waiting]);
    await passes(crm.deps, 2);
    expect(crm.identify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ticketId: waiting.id }));
  });
});

describe("relance J2 puis fermeture d'un email d'identification sans réponse (Ugo 15/12, même règle que les autres dossiers)", () => {
  const MAIL = "collaborateur.fictif@example.invalid";
  const identifyOn = () => { for (const key of ["SAV_APP_TICKETS_IDENTIFY", "SAV_V2_ENTRY", "SAV_CASE_RECORDING"]) vi.stubEnv(key, "on"); };
  /** One ticket whose identification email went out now; then passes at chosen instants (the J2 slots of `j2-calendar.ts`). */
  async function sent(extra: Partial<Ticket> = {}) {
    identifyOn();
    const one = ticket({ contact: C, ...extra });
    const crm = hubspot([one]);
    expect(await reconcileSavAppTickets(crm.deps)).toMatchObject({ decided: { identity_sent: 1 } });
    // The J2 slots depend on the send time: a fixed Tuesday 10:00 Paris, never the machine's clock (a run at 16:30 or on a Saturday gives the same slots).
    const sentAt = await pinSentAt(one.id, J2_SENT_AT);
    const at = async (instant: Date) => { reminderClock.now = () => instant; try { return await reconcileSavAppTickets({ ...crm.deps, now: () => instant }); } finally { reminderClock.now = () => new Date(); } };
    return { one, crm, sentAt, at };
  }
  const before = (instant: Date) => new Date(instant.getTime() - 60_000);
  /** A time inside the Monday-Friday 9 h-18 h Paris slot, at or after the machine's clock. */
  const inSlotNow = () => firstJ2SlotAtOrAfter(new Date(Date.now() + 60_000));

  it("sans réponse : rien avant la J2, UNE relance à la J2 (jamais deux), puis fermeture à la J2 suivante avec une note ; Setup reste propriétaire", async () => {
    const { one, crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt);
    await at(before(first));
    expect(crm.remind).not.toHaveBeenCalled();
    expect(await at(first)).toMatchObject({ decided: { identity_reminded: 1 } });
    await at(new Date(first.getTime() + 60_000)); await at(new Date(first.getTime() + 3_600_000));
    expect(crm.remind).toHaveBeenCalledOnce();
    const second = nextJ2Slot(first);
    await at(before(second));
    expect(crm.closeTicket).not.toHaveBeenCalled();
    expect(await at(second)).toMatchObject({ decided: { identity_closed_no_answer: 1 } });
    expect(crm.order.filter(step => /^(remind|close|note):/.test(step))).toEqual([`remind:${one.id}`, `note:${one.id}`, `close:${one.id}`]);
    expect(crm.noteTicket.mock.calls[0]![1]).toContain(`gmail-${one.id}`);
    expect(crm.noteTicket.mock.calls[0]![1]).not.toContain(MAIL);
    expect(one.ownerId).toBe(OWNER);
    expect(crm.assign).toHaveBeenCalledOnce();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_closed" });
    await at(new Date(second.getTime() + 86_400_000 * 7));
    expect(crm.remind).toHaveBeenCalledOnce(); expect(crm.closeTicket).toHaveBeenCalledOnce();
  });
  it("envoyé un vendredi à 17 h (Paris) : la relance attend le lundi 9 h, pas le samedi", async () => {
    const { crm, at } = await sent();
    // The row's send time is set to a Friday 17:00 Paris (16:00 UTC in December).
    const friday = new Date("2026-12-18T16:00:00.000Z");
    const key = appTicketRowKey("live", crm.order[0]!.split(":")[1]!);
    const [stored] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, key));
    const cursor = JSON.parse(stored!.cursor!);
    await database.db.update(savSyncState).set({ cursor: JSON.stringify({ ...cursor, identity: { ...cursor.identity, sentAt: friday.toISOString() } }) }).where(eq(savSyncState.key, key));
    expect(nextJ2Slot(friday).toISOString()).toBe("2026-12-21T08:00:00.000Z");
    await at(new Date("2026-12-19T16:00:00.000Z"));
    await at(new Date("2026-12-21T07:59:00.000Z"));
    expect(crm.remind).not.toHaveBeenCalled();
    await at(new Date("2026-12-21T08:00:00.000Z"));
    expect(crm.remind).toHaveBeenCalledOnce();
  });
  it("une réponse est arrivée sur le fil (même pas encore traitée) : ni relance ni fermeture", async () => {
    const { crm, sentAt, at } = await sent();
    crm.answered.mockResolvedValue(true);
    await at(nextJ2Slot(sentAt)); await at(nextJ2Slot(nextJ2Slot(sentAt)));
    expect(crm.remind).not.toHaveBeenCalled(); expect(crm.closeTicket).not.toHaveBeenCalled(); expect(crm.noteTicket).not.toHaveBeenCalled();
  });
  it("une réponse arrive entre la relance et la fermeture : pas de fermeture", async () => {
    const { crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt);
    await at(first);
    expect(crm.remind).toHaveBeenCalledOnce();
    crm.answered.mockResolvedValue(true);
    await at(nextJ2Slot(first));
    expect(crm.closeTicket).not.toHaveBeenCalled(); expect(crm.noteTicket).not.toHaveBeenCalled();
  });
  it("une personne prend le ticket, ou l'équipe change l'étape : rien n'est envoyé ni fermé, le fil est clos pour l'agent", async () => {
    const taken = await sent();
    taken.one.ownerId = HUMAN;
    await taken.at(nextJ2Slot(taken.sentAt));
    expect(taken.crm.remind).not.toHaveBeenCalled();
    expect(await row("live", taken.one.id)).toMatchObject({ status: "identity_owned" });
    const moved = await sent();
    moved.one.stage = SAV_HUBSPOT_SUPPORT.stages.new;
    await moved.at(nextJ2Slot(moved.sentAt));
    expect(moved.crm.remind).not.toHaveBeenCalled(); expect(moved.crm.closeTicket).not.toHaveBeenCalled();
    expect(await row("live", moved.one.id)).toMatchObject({ status: "identity_left" });
  });
  it("pause : ni relance ni fermeture pendant la pause, reprise après", async () => {
    const { crm, sentAt, at } = await sent();
    crm.actionAllowed.mockResolvedValue(false);
    const first = nextJ2Slot(sentAt);
    await at(first); await at(new Date(first.getTime() + 3_600_000));
    expect(crm.remind).not.toHaveBeenCalled();
    crm.actionAllowed.mockResolvedValue(true);
    await at(new Date(first.getTime() + 7_200_000));
    expect(crm.remind).toHaveBeenCalledOnce();
  });
  it("panne après l'envoi de la relance (preuve perdue) : la passe suivante reprend le MÊME envoi (même heure de réclamation), jamais une 2e relance", async () => {
    const { crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt);
    crm.remind.mockImplementationOnce(async () => { throw Error("synthetic lost answer"); });
    expect(await at(first)).toMatchObject({ decided: { identity_reminder_retry: 1 } });
    await at(new Date(first.getTime() + 60_000));
    expect(crm.remind).toHaveBeenCalledTimes(2);
    expect(crm.remind.mock.calls[1]![0].claimedAt).toEqual(crm.remind.mock.calls[0]![0].claimedAt);
    await at(new Date(first.getTime() + 120_000));
    expect(crm.remind).toHaveBeenCalledTimes(2);
  });
  it("modèle d'identification absent ou droit d'envoi manquant : pas de relance ni de fermeture, le ticket à l'équipe", async () => {
    const { one, crm, sentAt, at } = await sent();
    crm.remind.mockResolvedValueOnce({ status: "unavailable", reason: "template_missing" });
    await at(nextJ2Slot(sentAt));
    expect(crm.handBack).toHaveBeenCalledWith(expect.anything(), "app_identity_template_missing");
    expect(crm.closeTicket).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_team" });
  });
  it("droit de fermeture ou de note manquant : rien fermé, le ticket à l'équipe", async () => {
    const { one, crm, sentAt, at } = await sent();
    crm.closeAllowed.mockResolvedValue(false);
    const first = nextJ2Slot(sentAt);
    await at(first); await at(nextJ2Slot(first));
    expect(crm.closeTicket).not.toHaveBeenCalled(); expect(crm.noteTicket).not.toHaveBeenCalled();
    expect(crm.handBack).toHaveBeenCalledWith(expect.anything(), "app_identity_close_right_missing");
    expect(await row("live", one.id)).toMatchObject({ status: "identity_team" });
  });
  it("Astra 16/12 (P2) : une passe en retard (pause, panne) arrivée un samedi n'écrit pas au client ; la relance part le lundi 9 h", async () => {
    const { crm, sentAt, at } = await sent();
    // The first Saturday 10:00 UTC after the reminder was due.
    const saturdayAt = new Date(nextJ2Slot(sentAt));
    saturdayAt.setUTCHours(10, 0, 0, 0);
    while (saturdayAt.getUTCDay() !== 6 || saturdayAt.getTime() < nextJ2Slot(sentAt).getTime()) saturdayAt.setUTCDate(saturdayAt.getUTCDate() + 1);
    await at(saturdayAt);
    expect(crm.remind).not.toHaveBeenCalled();
    await at(new Date(saturdayAt.getTime() + 2 * 86_400_000 - 2 * 3_600_000));
    expect(crm.remind).toHaveBeenCalledOnce();
  });
  it("Astra 16/12 (P1-B, course) : une réponse arrive pendant la fermeture (après la 1re lecture, avant la prise) → fermeture annulée, ligne rendue, rien écrit dans HubSpot", async () => {
    const { one, crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt);
    await at(first);
    crm.answered.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await at(nextJ2Slot(first));
    expect(crm.closeTicket).not.toHaveBeenCalled(); expect(crm.noteTicket).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_sent" });
  });
  it("Astra 16/12 (P2) : la note avant la fermeture ; fermeture coupée après l'écriture HubSpot → la passe suivante finit, une seule note", async () => {
    const { one, crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt);
    await at(first);
    crm.closeTicket.mockImplementationOnce(async (id: string) => { one.stage = SAV_HUBSPOT_SUPPORT.stages.closed; throw Error(`synthetic cut after closing ${id}`); });
    expect(await at(nextJ2Slot(first))).toMatchObject({ decided: { identity_close_retry: 1 } });
    expect(await row("live", one.id)).toMatchObject({ status: "identity_closing" });
    await at(new Date(nextJ2Slot(first).getTime() + 60_000));
    expect(await row("live", one.id)).toMatchObject({ status: "identity_closed" });
    expect(crm.noteTicket).toHaveBeenCalledOnce();
  });
  it("Astra 16/12 (P2) : une fermeture qui échoue à chaque passe est plafonnée : 5 tentatives, une seule note de fermeture, puis le ticket à l'équipe avec une note", async () => {
    const { one, crm, sentAt, at } = await sent();
    const first = nextJ2Slot(sentAt), second = nextJ2Slot(first);
    await at(first);
    crm.closeTicket.mockImplementation(async (id: string) => { throw Error(`synthetic HubSpot refusal ${id}`); });
    for (const minutes of [0, 5, 10, 15]) expect(await at(new Date(second.getTime() + minutes * 60_000))).toMatchObject({ decided: { identity_close_retry: 1 } });
    expect(crm.handBack).not.toHaveBeenCalled();
    await at(new Date(second.getTime() + 20 * 60_000));
    expect(crm.closeTicket).toHaveBeenCalledTimes(5);
    expect(crm.handBack).toHaveBeenCalledOnce();
    expect(crm.handBack).toHaveBeenCalledWith(expect.anything(), "app_identity_close_failed");
    expect(crm.noteTicket).toHaveBeenCalledTimes(2);
    expect(crm.noteTicket.mock.calls[1]![1]).toContain("fermeture du ticket a échoué");
    expect(await row("live", one.id)).toMatchObject({ status: "identity_team" });
    await at(new Date(second.getTime() + 60 * 60_000));
    expect(crm.closeTicket).toHaveBeenCalledTimes(5);
  });
  it("le ticket fermé par l'équipe avant la J2 : identity_left (jamais rouvert par l'agent), rien envoyé", async () => {
    const { one, crm, sentAt, at } = await sent();
    one.stage = SAV_HUBSPOT_SUPPORT.stages.closed;
    await at(nextJ2Slot(sentAt));
    expect(crm.remind).not.toHaveBeenCalled();
    expect(await row("live", one.id)).toMatchObject({ status: "identity_left" });
  });
  it("ancien stock : une ligne identity_sent de la version de ce soir (sans relance), vieille de plus de 30 jours, est gardée et relancée", async () => {
    const { one, crm, at } = await sent();
    const key = appTicketRowKey("live", one.id), old = new Date(Date.now() - 40 * 86_400_000);
    const [stored] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, key));
    const cursor = JSON.parse(stored!.cursor!);
    await database.db.update(savSyncState).set({ updatedAt: old, cursor: JSON.stringify({ ...cursor, identity: { ...cursor.identity, sentAt: old.toISOString() } }) })
      .where(eq(savSyncState.key, key));
    await at(inSlotNow());
    expect(await row("live", one.id)).not.toBeNull();
    expect(crm.remind).toHaveBeenCalledOnce();
  });
  it("les lignes d'identification closes ne sont plus effacées après 30 jours (une réponse tardive trouve encore son fil)", async () => {
    const { one, crm } = await sent();
    const key = appTicketRowKey("live", one.id);
    await database.db.update(savSyncState).set({ status: "identity_team", updatedAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(savSyncState.key, key));
    await reconcileSavAppTickets(crm.deps);
    expect(await row("live", one.id)).toMatchObject({ status: "identity_team" });
  });
});
