// SAV-233 (Ugo 14/12): a ticket WITHOUT mail that a person assigns to Setup, under the unified entry and `SAV_APP_TICKETS_UNIFIED=on`: billing / cancellation
// category → team, nothing sent, no Slack (not worked); no contact but an address in the ticket → the ONE existing contact is associated (never created) under
// its own right; none / several / no right → team, nothing sent. A human owner is never touched. Setting off: main's entry (no gate, no lookup, no call).
// Real entry and case store on PGlite; only HubSpot is a fake (every call recorded; any unexpected write or a Gmail call fails the test). FICTIONAL data.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));

import { savCases, savIntakeEffects, savMailboxes, staffUsers } from "@/db/schema";
import { approveIntakeExecutionPolicy, type ExecutionPolicy } from "../intake/execution-policy";
import type { EffectIntent } from "../intake/execution-types";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { APP_TICKET_CONTACT_PERMISSION, APP_TICKET_TRANSITION_PREFIX } from "./app-tickets-config";
import { enqueueHandoffNotices, runHandoffNoticePass } from "./case-handoff-notice-store";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { readCase, readCaseThreadlessSource } from "./case-store";
import { THREADLESS_ADMIT_PERMISSION, THREADLESS_CRM_PERMISSION, THREADLESS_SEND_PERMISSION } from "./threadless-config";
import { startV2FromThreadlessTicket } from "./threadless-entry";
import { THREADLESS_MAILBOX } from "./threadless-transport";
import { requireDb } from "@/db";

const OWNER = "820102", HUMAN = "820199", FOUND = "620501", OTHER = "620502";
const ADDRESS = "client.app@example.invalid";
const CODE_REVISION = "d".repeat(40);
const SUPPORT = { subject: "Google Sheet", content: "Charly ne remplit plus mon Google Sheet depuis hier." };
let f: Awaited<ReturnType<typeof createSavTestDb>>;
let mailboxId: string;
let seq = 840_000;

beforeAll(async () => {
  f = await createSavTestDb();
  state.db = f.db;
  const [staff] = await f.db.insert(staffUsers).values({ clerkId: "unified-manual", name: "Synthetic reviewer", role: "admin", email: THREADLESS_MAILBOX, active: true }).returning();
  state.user = { id: staff!.clerkId, primaryEmailAddress: { emailAddress: staff!.email, verification: { status: "verified" } } };
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: THREADLESS_MAILBOX, active: true }).returning();
  mailboxId = mailbox!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f?.client.close(); });

async function grant(withContactRight: boolean) {
  const before = new Date(Date.now() - 60 * 60_000).toISOString(), after = new Date(Date.now() + 60 * 60_000).toISOString();
  const policy: ExecutionPolicy = {
    revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: CODE_REVISION, enginePolicyHash: "b".repeat(64), resourcesHash: "c".repeat(64),
    receivedAfter: before, createdAfter: before, expiresAt: after, maxDossiers: 40,
    mutations: [THREADLESS_ADMIT_PERMISSION, THREADLESS_SEND_PERMISSION, THREADLESS_CRM_PERMISSION, SAV_CASE_EFFECT_PERMISSIONS.stage, SAV_CASE_EFFECT_PERMISSIONS.note,
      SAV_CASE_EFFECT_PERMISSIONS.handoff, ...(withContactRight ? [APP_TICKET_CONTACT_PERMISSION] : [])],
    admission: { kind: "automatic" },
  };
  const granted = await approveIntakeExecutionPolicy(policy);
  vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", granted.id);
  vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", granted.policyHash);
  return { policy, granted };
}

let current: Awaited<ReturnType<typeof grant>>;
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-unified-manual-key-32-characters!");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const [key, value] of Object.entries({
    SAV_V2_NEW_THREAD: "on", SAV_CASE_RECORDING: "on", SAV_V2_ENTRY: "on", SAV_CASE_EFFECTS: "supervised", SAV_V2_HUBSPOT_OWNER_ID: OWNER, HUBSPOT_ACCESS_TOKEN: "synthetic",
    SAV_V2_ENTRY_SMART: "on", SAV_V2_UNIFIED_ENTRY: "on", SAV_APP_TICKETS_UNIFIED: "on", SAV_APP_TICKETS_EMAIL_PROPERTIES: "app_user_email",
    SAV_V2_QUALIFICATION_SCOPE_JSON: undefined, SAV_V2_SCOPE_MODE: undefined, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_CODE_REVISION: CODE_REVISION, VERCEL_GIT_COMMIT_SHA: undefined,
    SAV_TEST_MODE: "false", SAV_WRITES_DISABLED: "false", SAV_INTAKE_EXECUTION_KILL_SWITCH: "0",
    SAV_HANDOFF_NOTICE: "on", SAV_HANDOFF_SLACK_WORKED_ONLY: "on", SAV_HANDOFF_SLACK_BOT_TOKEN: "xoxb-" + "TEST".repeat(4), SAV_HANDOFF_SLACK_CHANNEL_ID: "CSYNCHANNEL1",
  })) vi.stubEnv(key, value);
  current = await grant(true);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A ticket without mail a person assigned to Setup, with its category, its associated contacts, the address the app put in it and the contacts HubSpot finds. */
function assigned(options: { category?: string; contacts?: string[]; address?: string | null; found?: string[]; owner?: string; key?: (id: string) => string; content?: string } = {}) {
  const ticketId = String(++seq);
  const observedAt = new Date(Date.now() - 5_000).toISOString();
  const input = { ticketId, ownerTransitionKey: options.key?.(ticketId) ?? `fixture-owner-${ticketId}`, observedAt };
  const contacts = [...(options.contacts ?? [])];
  const record = { id: ticketId, updatedAt: observedAt, properties: { ...SUPPORT, ...(options.content ? { content: options.content } : {}), hubspot_owner_id: options.owner ?? OWNER, hs_pipeline: "0",
    hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hs_ticket_category: options.category ?? SAV_HUBSPOT_SUPPORT.categories.technical,
    app_user_email: options.address === undefined ? ADDRESS : options.address } };
  const calls = { searches: [] as unknown[], associations: [] as string[], gmail: 0, writes: [] as string[] };
  vi.stubGlobal("fetch", (async (url, init) => {
    const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
    if (/gmail/.test(String(url))) { calls.gmail++; throw Error("UNEXPECTED_SYNTHETIC_GMAIL"); }
    const associations = `/crm/v4/objects/tickets/${ticketId}/associations`;
    if (method === "PUT" && path.startsWith(`${associations}/default/contacts/`)) {
      const id = path.split("/").at(-1)!;
      calls.associations.push(id);
      if (!contacts.includes(id)) contacts.push(id);
      return Response.json({});
    }
    if (method === "POST" && path === "/crm/v3/objects/contacts/search") {
      calls.searches.push(JSON.parse(String(init!.body)));
      const found = options.found ?? [];
      return Response.json({ total: found.length, results: found.map(id => ({ id, properties: { email: ADDRESS } })) });
    }
    if (method !== "GET" && path !== "/crm/v3/objects/notes/batch/read") { calls.writes.push(`${method} ${path}`); throw Error("UNEXPECTED_SYNTHETIC_WRITE"); }
    if (path === `/crm/v3/objects/tickets/${ticketId}`) return Response.json(record);
    if (path === `${associations}/emails`) return Response.json({ results: [] });
    if (path === `${associations}/contacts`) return Response.json({ results: contacts.map(toObjectId => ({ toObjectId })) });
    if (path === `${associations}/notes`) return Response.json({ results: [] });
    if (/^\/crm\/v3\/objects\/contacts\/\d+$/.test(path)) return Response.json({ id: path.split("/").at(-1), properties: { email: ADDRESS } });
    throw Error(`UNEXPECTED_SYNTHETIC_HUBSPOT_PATH ${path}`);
  }) as typeof fetch);
  return { input, calls };
}

const caseOf = async (ticketId: string) => (await f.db.select().from(savCases).where(eq(savCases.ticketId, ticketId)))[0];

/** The Slack hand-over pass, Slack itself a spy: what would be posted for this ticket. */
async function slackFor(ticketId: string) {
  const slack: EffectIntent[] = [];
  const confirmed = async (_intent: EffectIntent, ack: { id?: string } | null) => ({ confirmed: true, attributed: true, ack: ack ?? undefined });
  await enqueueHandoffNotices({ policy: { id: current.granted.id, hash: current.granted.policyHash }, env: () => process.env, since: new Date(Date.now() - 3_600_000) });
  await runHandoffNoticePass({ env: () => process.env, network: fetch, deadlineMs: Date.now() + 60_000, context: { runtime: {} as never, policy: current.policy },
    schemaInstalled: async () => true, limit: 10, crm: async () => ({ ticket: { id: ticketId, archived: false }, contacts: [] }),
    adapters: { dispatch: async (intent: EffectIntent) => { slack.push(intent); return { id: `ts-${slack.length}`, channel: "CSYNCHANNEL1" }; }, verify: confirmed },
    hubspot: { dispatch: async () => ({ id: "850001" }), verify: confirmed } });
  return slack.filter(intent => intent.ticketId === ticketId || JSON.stringify(intent).includes(`/${ticketId}`));
}
const newThreadSends = () => requireDb().select().from(savIntakeEffects).where(eq(savIntakeEffects.kind, "new_thread_send"));

describe("setting on: category gate on a manual assignment", () => {
  it.each([SAV_HUBSPOT_SUPPORT.categories.billing, SAV_HUBSPOT_SUPPORT.categories.cancellation, `${SAV_HUBSPOT_SUPPORT.categories.technical};${SAV_HUBSPOT_SUPPORT.categories.billing}`])(
    "category %j with support content: the team, no model, nothing sent, no Slack", async category => {
      const { input, calls } = assigned({ category, contacts: [FOUND] });
      expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "sensitive_request" });
      expect(await readCase((await caseOf(input.ticketId))!.id)).toMatchObject({ owner: "human", threadIds: [] });
      expect(await slackFor(input.ticketId)).toEqual([]);
      expect(await newThreadSends()).toEqual([]);
      expect(calls.gmail).toBe(0);
      expect(calls.associations).toEqual([]);
    });
  it("billing category, no contact, one existing contact for the ticket's address: the team, never associated (no HubSpot write)", async () => {
    const { input, calls } = assigned({ category: SAV_HUBSPOT_SUPPORT.categories.billing, found: [FOUND] });
    expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait" });
    expect(calls.associations).toEqual([]);
    expect(calls.searches).toEqual([]);
    expect(calls.gmail).toBe(0);
  });
});

describe("setting on: contact rule on a manual assignment", () => {
  it("a) the associated contact: unchanged, no lookup", async () => {
    const { input, calls } = assigned({ contacts: [FOUND] });
    await startV2FromThreadlessTicket(input);
    expect(calls.searches).toEqual([]);
    expect((await readCaseThreadlessSource(requireDb(), (await caseOf(input.ticketId))!.id))?.source.contact).toEqual({ id: FOUND, email: ADDRESS });
  });
  it("b) no contact, the ticket's address, exactly one existing contact: associated (never created), then the entry reads it", async () => {
    const { input, calls } = assigned({ found: [FOUND] });
    const result = await startV2FromThreadlessTicket(input);
    expect(result.status).not.toBe("off");
    expect(calls.associations).toEqual([FOUND]);
    expect(calls.searches).toEqual([{ filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: ADDRESS }] }], properties: ["email"], limit: 2 }]);
    expect(calls.writes).toEqual([]);
    const row = (await caseOf(input.ticketId))!;
    expect((await readCaseThreadlessSource(requireDb(), row.id))?.source.contact).toEqual({ id: FOUND, email: ADDRESS });
    // Not `crm_missing_primary`: the ticket is no longer handed to the team for its contact.
    if (result.status === "human_wait") expect(result.reason).not.toBe("crm_missing_primary");
  });
  it("b) without the right: nothing associated, the team as today", async () => {
    current = await grant(false);
    const { input, calls } = assigned({ found: [FOUND] });
    expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "crm_missing_primary" });
    expect(calls.associations).toEqual([]);
  });
  it.each<[string, { found?: string[]; address?: null }]>([["c) none found", { found: [] }], ["d) several found", { found: [FOUND, OTHER] }], ["e) no address", { address: null }]])(
    "%s: the team, nothing associated, nothing sent", async (_label, options) => {
      const { input, calls } = assigned(options);
      expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "crm_missing_primary" });
      expect(calls.associations).toEqual([]);
      expect(calls.gmail).toBe(0);
    });
  it("an address only in the description (maybe a third party's): no lookup, no association, the team as before (Astra review 15/12)", async () => {
    const { input, calls } = assigned({ address: null, found: [FOUND], content: `Merci d'écrire à ${ADDRESS} pour la suite.` });
    expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "crm_missing_primary" });
    expect(calls.searches).toEqual([]); expect(calls.associations).toEqual([]);
    expect(calls.gmail).toBe(0);
  });
  it("d) several associated contacts: the team as today, no lookup", async () => {
    const { input, calls } = assigned({ contacts: [FOUND, OTHER] });
    expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "multiple_contacts" });
    expect(calls.searches).toEqual([]);
  });
  it("a human owner: never touched (no case, no lookup, no write)", async () => {
    const { input, calls } = assigned({ owner: HUMAN, found: [FOUND] });
    expect(await startV2FromThreadlessTicket(input)).toEqual({ status: "owner_changed" });
    expect(await caseOf(input.ticketId)).toBeUndefined();
    expect(calls.searches).toEqual([]); expect(calls.associations).toEqual([]);
  });
});

describe("setting off: main's entry, byte for byte", () => {
  beforeEach(() => { vi.stubEnv("SAV_APP_TICKETS_UNIFIED", ""); });
  it("no category gate on a manual assignment (Ugo 19/11): a billing category is not refused for its category", async () => {
    const { input } = assigned({ category: SAV_HUBSPOT_SUPPORT.categories.billing, contacts: [FOUND] });
    const result = await startV2FromThreadlessTicket(input);
    if (result.status === "human_wait") expect(result.reason).not.toBe("sensitive_request");
  });
  it("no contact: no lookup, no association, the team with `crm_missing_primary`", async () => {
    const { input, calls } = assigned({ found: [FOUND] });
    expect(await startV2FromThreadlessTicket(input)).toMatchObject({ status: "human_wait", reason: "crm_missing_primary" });
    expect(calls.searches).toEqual([]); expect(calls.associations).toEqual([]);
  });
  it("an app ticket key under the unified entry is refused (`off`), as on main", async () => {
    const { input } = assigned({ contacts: [FOUND], key: id => `${APP_TICKET_TRANSITION_PREFIX}${id}:1:${OWNER}` });
    expect(await startV2FromThreadlessTicket(input)).toEqual({ status: "off" });
  });
});

describe("setting on: an app ticket key enters again", () => {
  it("is no longer refused under the unified entry", async () => {
    const { input } = assigned({ contacts: [FOUND], key: id => `${APP_TICKET_TRANSITION_PREFIX}${id}:1:${OWNER}` });
    expect((await startV2FromThreadlessTicket(input)).status).not.toBe("off");
    expect(await caseOf(input.ticketId)).toBeDefined();
  });
});
