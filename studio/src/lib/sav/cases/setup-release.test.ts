import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { and, eq, like, ne } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { auditLogs, savCaseEffectExecutions, savCases, savIntakeConsole, savIntakeEffects, savIntakeExecutionPolicies, savIntakeExecutions, savMailboxes,
  savMessages, savSyncState, savThreads, staffUsers } from "@/db/schema";
import { encryptSavPayload } from "../crypto";
import { SAV_V0_CUTOVER_KEY } from "../cutover";
import { markSavDossiersHandledExternally, SAV_EXTERNAL_COMPLETION } from "../external-completion";
import { createSavHubspotTransport } from "../hubspot-transport";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { savAgentPauseKey } from "../intake/agent-pause";
import { emptyCaseBody, SAV_CASE_AWAITING_V2_ATTRIBUTION, SAV_CASE_CONTRACT_REVISION, type CaseOwner, type CasePhase } from "./case-types";
import { ownerHandoverMarkerKey } from "./owner-handover-markers";
import { checkSetupTickets, drainSetupReleaseRequests, type SetupReleaseRequest } from "./setup-release";
import { requestSetupRelease, requestSetupReleaseForCase, requestSetupReleaseForMessage, SETUP_RELEASE_TICKET_PREFIX, setupReleaseTicketKey, threadTicketIds } from "./setup-release-request";
import { enqueueHandoffStages } from "./case-handoff-stage";
import { decideRequestedRelease, decideSetupRelease, parseSetupReleaseState, SETUP_RELEASE_STATE_KEY, setupReleaseMode, setupReleaseNoteText, type SetupReleaseFacts } from "./setup-release-rules";
import { v2DailyReport } from "./v2-daily-report";

const fixture = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => fixture.db }));
// The real functions, observed: the « off » test proves the manual close never reads the thread tickets.
vi.mock("./setup-release-request", async original => {
  const actual = await original<typeof import("./setup-release-request")>();
  return { ...actual, threadTicketIds: vi.fn(actual.threadTicketIds) };
});

const MAILBOX = "support@exemple.invalid", SETUP = "7001", HUMAN = "7002", KEY = "synthetic-setup-release-fixture-key-32";
const { new: NEW, awaitingContact: WAITING, closed: CLOSED } = SAV_HUBSPOT_SUPPORT.stages;
const HOUR = 3_600_000, DAY = 24 * HOUR;
let database: Awaited<ReturnType<typeof createSavTestDb>>;
let mailboxId: string, policyId: string;
let nextTicket = Date.now() * 100, nextVersion = 0;

type Ticket = { id: string; owner: string; stage: string; pipeline?: string; modifiedAt: number; missing?: boolean };
type Fault = { status: number; retryAfter?: string } | "network" | "applied_then_lost";
/** A fictional HubSpot behind the REAL shared transport (429 handling included). Only search, ticket GET/PATCH and note POST exist; anything else fails. */
function hubspot(tickets: Ticket[], options: { staleIndex?: boolean } = {}) {
  const calls: string[] = [], notes: { ticketId: string; body: string }[] = [], patches: { ticketId: string; properties: Record<string, string> }[] = [];
  const faults: Record<string, Fault[]> = {};
  const answer = (fault: Exclude<Fault, "applied_then_lost">) => {
    if (fault === "network") throw new TypeError("synthetic network failure");
    return Response.json({ message: "synthetic" }, { status: fault.status, headers: fault.retryAfter ? { "retry-after": fault.retryAfter } : {} });
  };
  const network = vi.fn(async (url: string, init?: RequestInit) => {
    const request = new globalThis.URL(url), method = init?.method ?? "GET";
    const call = `${method} ${request.pathname}`;
    calls.push(call);
    const fault = faults[call.replace(/[0-9]{6,}/, ":id")]?.shift();
    if (fault && fault !== "applied_then_lost") return answer(fault);
    if (call === "POST /crm/v3/objects/tickets/search") {
      const body = JSON.parse(String(init?.body)) as { filterGroups: { filters: { propertyName: string; value?: string; values?: string[] }[] }[] };
      const filter = (name: string) => body.filterGroups[0]!.filters.find(row => row.propertyName === name)!;
      const before = Number(filter("hs_lastmodifieddate").value);
      const results = tickets.filter(ticket => (options.staleIndex || ticket.owner === filter("hubspot_owner_id").value) && filter("hs_pipeline_stage").values!.includes(ticket.stage)
        && ticket.modifiedAt <= before).map(ticket => ({ id: ticket.id, properties: { hubspot_owner_id: options.staleIndex ? SETUP : ticket.owner,
          hs_pipeline: ticket.pipeline ?? "0", hs_pipeline_stage: ticket.stage, hs_lastmodifieddate: new Date(ticket.modifiedAt).toISOString() } }));
      return Response.json({ total: results.length, results });
    }
    if (call === "POST /crm/v3/objects/notes") {
      const body = JSON.parse(String(init?.body)) as { properties: { hs_note_body: string }; associations: { to: { id: string }; types: { associationTypeId: number }[] }[] };
      expect(body.associations[0]!.types[0]!.associationTypeId).toBe(228);
      notes.push({ ticketId: body.associations[0]!.to.id, body: body.properties.hs_note_body });
      return Response.json({ id: String(9_000_000 + notes.length) }, { status: 201 });
    }
    const ticket = tickets.find(row => request.pathname === `/crm/v3/objects/tickets/${row.id}`);
    expect(ticket, `unexpected HubSpot call ${call}`).toBeDefined();
    // Merged or deleted in HubSpot: every read answers 404.
    if (ticket!.missing) return Response.json({ message: "synthetic not found" }, { status: 404 });
    if (method === "PATCH") {
      const { properties } = JSON.parse(String(init?.body)) as { properties: Record<string, string> };
      patches.push({ ticketId: ticket!.id, properties });
      ticket!.stage = properties.hs_pipeline_stage!;
      ticket!.owner = properties.hubspot_owner_id!;
      if (fault === "applied_then_lost") throw new TypeError("synthetic answer lost after applying");
      return Response.json({ id: ticket!.id, properties });
    }
    expect(method).toBe("GET");
    return Response.json({ id: ticket!.id, properties: { hubspot_owner_id: ticket!.owner, hs_pipeline: ticket!.pipeline ?? "0", hs_pipeline_stage: ticket!.stage } });
  });
  const transport = createSavHubspotTransport(network as unknown as typeof fetch, { wait: async () => {} });
  const request: SetupReleaseRequest = (path, init, summarize) => transport(path, init, summarize);
  return { calls, notes, patches, request, failNext: (call: string, ...list: Fault[]) => { faults[call] = [...(faults[call] ?? []), ...list]; } };
}

const ticket = (extra: Partial<Ticket> = {}): Ticket => ({ id: String(++nextTicket), owner: SETUP, stage: NEW, modifiedAt: Date.now() - 2 * HOUR, ...extra });
const drain = (request: SetupReleaseRequest, now = () => new Date()) => drainSetupReleaseRequests({ request, now, deadlineMs: Date.now() + 240_000 });
const check = (request: SetupReleaseRequest, now = () => new Date()) => checkSetupTickets({ request, now, deadlineMs: Date.now() + 240_000 });
/** The Studio's real « Traité hors Studio » / « Autres » entry (the operator's own disposition), in its own transaction. */
const closeByHand = (threadId: string, messageId: string, disposition?: "other" | "to_validate") => markSavDossiersHandledExternally({ batchId: randomUUID(),
  receivedBefore: new Date().toISOString(), ...(disposition ? { disposition } : {}), messages: [{ threadId, messageId }] }, "ugo@limova.ai");
const state = async () => {
  const [row] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, SETUP_RELEASE_STATE_KEY));
  return parseSetupReleaseState(row?.cursor);
};
const ledger = async (ticketId: string) => (await database.db.select().from(savSyncState).where(eq(savSyncState.key, setupReleaseTicketKey(ticketId))))[0];

/** One V1 mail thread linked to the ticket (or not), with its latest inbound mail. */
async function thread(ticketId: string | null, options: { receivedAt?: Date; console?: { status: string } } = {}) {
  const [row] = await database.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), hubspotTicketId: ticketId, customerEmail: "client@exemple.invalid" }).returning();
  const [message] = await database.db.insert(savMessages).values({ mailboxId, threadId: row!.id, direction: "inbound", fromEmail: "client@exemple.invalid",
    bodyCiphertext: encryptSavPayload({ text: "Bonjour (fictif)" }), receivedAt: options.receivedAt ?? new Date(Date.now() - 3 * HOUR) }).returning();
  // The thread's console row exists (created with the thread): its projection is set as a finished pass would leave it.
  if (options.console) await database.db.insert(savIntakeConsole).values({ threadId: row!.id, mailboxId, status: options.console.status, epoch: 1, projectedEpoch: 1 })
    .onConflictDoUpdate({ target: savIntakeConsole.threadId, set: { status: options.console.status, epoch: 1, projectedEpoch: 1 } });
  return { threadId: row!.id, messageId: message!.id };
}
/** « Traité hors Studio »: the Studio's administrative disposition of the latest mail (the audit row the console reads). */
async function handledOutside(threadId: string, messageId: string, disposition?: "other" | "to_validate") {
  await database.db.insert(auditLogs).values({ actorEmail: "ugo@limova.ai", action: SAV_EXTERNAL_COMPLETION, entityType: "sav_message", entityId: messageId,
    technicalMetadata: { version: 1, threadId, batchId: randomUUID(), receivedBefore: new Date().toISOString(), reason: "processed_outside_studio", ...(disposition ? { disposition } : {}) } });
}
async function intakeExecution(ticketId: string | null, threadId: string, state = "waiting", updatedAt = new Date(Date.now() - 3 * HOUR)) {
  const [row] = await database.db.insert(savIntakeExecutions).values({ messageId: randomUUID(), threadId, runVersion: 1, policyId, policyHash: "p".repeat(64), state, ticketId,
    payloadCiphertext: encryptSavPayload({}), updatedAt }).returning();
  return row!.id;
}
async function effect(executionId: string, state: string) {
  await database.db.insert(savIntakeEffects).values({ businessKey: `synthetic:${randomUUID()}`, executionId, kind: "ticket_stage", permission: "set_case_ticket_stage", state,
    intentHash: "h".repeat(64), intentCiphertext: encryptSavPayload({}) });
}
async function caseFor(ticketId: string, input: { owner: CaseOwner; phase: CasePhase; handoff?: string; updatedAt?: Date; sensitivity?: string; contract?: string }) {
  const body = { ...emptyCaseBody(), ...(input.handoff ? { handoff: { reason: input.handoff } } : {}) };
  const [row] = await database.db.insert(savCases).values({ ticketId, owner: input.owner, phase: input.phase, sensitivity: input.sensitivity ?? "none",
    admissionTarget: input.owner === "agent" ? "agent" : "team",
    contractRevision: input.contract ?? SAV_CASE_CONTRACT_REVISION, payloadCiphertext: encryptSavPayload(body), updatedAt: input.updatedAt ?? new Date(Date.now() - 2 * HOUR) }).returning();
  return row!.id;
}
async function caseExecution(caseId: string, createdAt = new Date(), state = "waiting") {
  const [row] = await database.db.insert(savCaseEffectExecutions).values({ caseId, replyKey: `case-stage:${caseId}:handoff:handoff-v${++nextVersion}`, policyId,
    policyHash: "p".repeat(64), state, payloadCiphertext: encryptSavPayload({}), createdAt }).returning();
  return row!.id;
}

beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  database = await createSavTestDb();
  fixture.db = database.db;
  const [mailbox] = await database.db.insert(savMailboxes).values({ email: MAILBOX }).returning();
  mailboxId = mailbox!.id;
  const [administrator] = await database.db.insert(staffUsers).values({ clerkId: "synthetic-setup-release-admin", email: "admin@exemple.invalid", role: "admin" }).returning();
  const [policy] = await database.db.insert(savIntakeExecutionPolicies).values({ revision: "synthetic", administratorId: administrator!.id, state: "approved",
    policyHash: "p".repeat(64), payloadCiphertext: encryptSavPayload({}) }).returning();
  policyId = policy!.id;
  // The live mailbox (the manual close only applies to mails of the live cutover).
  await database.db.insert(savSyncState).values({ key: SAV_V0_CUTOVER_KEY, status: "active",
    cursor: JSON.stringify({ mailboxEmail: MAILBOX, receivedAfter: new Date(Date.now() - 60 * DAY).toISOString() }) });
}, 60_000);

beforeEach(() => {
  for (const [key, value] of Object.entries({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "on", SAV_V2_HUBSPOT_OWNER_ID: SETUP, HUBSPOT_SAV_OWNER_ID: "7999",
    HUBSPOT_ACCESS_TOKEN: "synthetic-token", SAV_ENCRYPTION_KEY_V1: KEY, SAV_RELEASE_STAGE: "v0" })) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected external call"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await database.db.delete(savSyncState).where(eq(savSyncState.key, SETUP_RELEASE_STATE_KEY));
  await database.db.delete(savSyncState).where(like(savSyncState.key, `${SETUP_RELEASE_TICKET_PREFIX}%`));
  await database.db.delete(savSyncState).where(like(savSyncState.key, "sav-agent-pause%"));
  await database.db.delete(savSyncState).where(like(savSyncState.key, "sav-v2-setup-release.drain%"));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => { await database.client.close(); });

describe("SAV-223 setting", () => {
  it.each([
    ["absent", { SAV_V2_SETUP_RELEASE: "" }], ["any other value", { SAV_V2_SETUP_RELEASE: "true" }], ["outside production", { VERCEL_ENV: "preview" }],
  ])("is off with the setting %s: no request recorded, not one call, nothing written", async (_label, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await expect(closeByHand(threadId, messageId)).resolves.toMatchObject({ marked: 1 });
    expect(await ledger(target.id)).toBeUndefined();
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toEqual({ skipped: "off" });
    await expect(check(fake.request)).resolves.toEqual({ skipped: "off" });
    expect(fake.calls).toEqual([]);
    expect(await state()).toEqual({ v: 1 });
  });

  it("reads only observe and on, exactly", () => {
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "observe" })).toBe("observe");
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "on" })).toBe("on");
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "ON" })).toBe("off");
  });

  it("is wired in each exit's own flow and in the reconcile pass behind its setting, and listed by get_sav_flags", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url)), read = (file: string) => readFileSync(path.join(dir, file), "utf8");
    const pass = read("../reconcile-pass.ts");
    expect(pass).toMatch(/setupReleaseMode\(\) !== "off"\s*\n?\s*\? await runStep[^\n]*\n[^\n]*drainSetupReleaseRequests/);
    expect(pass).toMatch(/setupReleaseMode\(\) !== "off"\s*\n?\s*\? await runStep[^\n]*\n[^\n]*checkSetupTickets/);
    expect(read("../external-completion.ts")).toContain("await requestSetupRelease(tx, { ticketIds: await threadTicketIds(tx, closedThreads)");
    // Off: the manual close does not even read the thread tickets.
    expect(read("../external-completion.ts")).toContain("const closedThreads = setupReleaseMode() === \"off\" ? [] :");
    expect(read("../intake/runtime.ts")).toContain("requestSetupReleaseForMessage(messageId, \"intake_historical\")");
    expect(read("./case-handoff-stage.ts")).toContain("await requestSetupReleaseForCase(id, { stageQueued: result.ok, env: input.env() })");
    expect(read("../../mcp/sav-flags.ts")).toContain("\"SAV_V2_SETUP_RELEASE\"");
  });
});

describe("SAV-223 full path per exit: request in the exit's flow, then « Nouveau », no owner, one note with the real motive", () => {
  async function releasedOnce(target: Ticket, motive: RegExp) {
    expect((await ledger(target.id))?.status).toBe("requested");
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "ok", mode: "on", released: 1, failed: 0 });
    expect(fake.notes).toEqual([{ ticketId: target.id, body: expect.stringMatching(motive) }]);
    expect(fake.patches).toEqual([{ ticketId: target.id, properties: { hs_pipeline_stage: NEW, hubspot_owner_id: "" } }]);
    // The last look at the ticket, the note while Setup still owns it, then the stage. No search: the exit named the ticket.
    expect(fake.calls).toEqual([`GET /crm/v3/objects/tickets/${target.id}`, "POST /crm/v3/objects/notes", `PATCH /crm/v3/objects/tickets/${target.id}`]);
    expect((await ledger(target.id))?.status).toBe("released");
    expect(fake.notes[0]!.body).not.toMatch(/fictif|exemple\.invalid/);
    return fake;
  }

  it("exit 1: « Traité hors Studio » records the request in the close's own transaction", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await expect(closeByHand(threadId, messageId)).resolves.toMatchObject({ marked: 1 });
    await releasedOnce(target, /« Traité hors Studio »/);
  });

  it("exit 1: « Autres »", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await expect(closeByHand(threadId, messageId, "other")).resolves.toMatchObject({ marked: 1 });
    await releasedOnce(target, /« Autres »/);
  });

  it("exit 1: « Historique — hors automatisation » (a mail before the launch boundary, archived by the agent de tri)", async () => {
    const target = ticket();
    await database.db.insert(savSyncState).values({ key: `sav-intake-launch:${mailboxId}`, status: "intake_launch_v1",
      cursor: JSON.stringify({ receivedAfter: new Date(Date.now() - 10 * DAY).toISOString(), createdAfter: new Date(Date.now() - 10 * DAY).toISOString() }) })
      .onConflictDoNothing();
    const { threadId, messageId } = await thread(target.id, { receivedAt: new Date(Date.now() - 20 * DAY) });
    await database.db.update(savMessages).set({ createdAt: new Date(Date.now() - 20 * DAY) }).where(eq(savMessages.threadId, threadId));
    await expect(requestSetupReleaseForMessage(messageId, "intake_historical")).resolves.toBe(1);
    await releasedOnce(target, /Historique — hors automatisation/);
  });

  it("exit 2: the agent de tri created the ticket with Setup, stopped, and the dossier was closed by hand (linked only by its execution)", async () => {
    const target = ticket(), { threadId, messageId } = await thread(null);
    await intakeExecution(target.id, threadId);
    await expect(closeByHand(threadId, messageId)).resolves.toMatchObject({ marked: 1 });
    await releasedOnce(target, /« Traité hors Studio »/);
  });

  it("exit 3: a hand-over whose stage was queued more than an hour ago and never confirmed; not before the hour", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "admitted" });
    await caseExecution(caseId, new Date(Date.now() - 20 * 60_000));
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: true, env: process.env })).resolves.toBe(0);
    await caseExecution(caseId, new Date(Date.now() - 2 * HOUR));
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: true, env: process.env })).resolves.toBe(1);
    await releasedOnce(target, /le transfert à l’équipe a été décidé/);
  });

  it("exit 3: a stage already confirmed is not an exit", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "admitted" });
    await caseExecution(caseId, new Date(Date.now() - 2 * HOUR), "confirmed");
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: true, env: process.env })).resolves.toBe(0);
    expect(await ledger(target.id)).toBeUndefined();
  });

  it("exit 4: an admission refusal (identity not confirmed) whose stage will never be queued", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "identity_unconfirmed", updatedAt: new Date() });
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: false, env: process.env })).resolves.toBe(1);
    await releasedOnce(target, /Identité du client non confirmée/);
  });

  it("exit 4: an attribution pending, recorded by the real hand-over sweep, waits an hour for the attribution, then goes back to the team", async () => {
    for (const [key, value] of Object.entries({ SAV_CASE_RECORDING: "on", SAV_V2_HANDOFF_STAGE: "on", SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: WAITING, SAV_V2_STAGE_CLOSED: CLOSED, SAV_V2_HANDOFF_STAGE_SINCE: new Date(Date.now() - 30 * DAY).toISOString() })) vi.stubEnv(key, value);
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: SAV_CASE_AWAITING_V2_ATTRIBUTION, updatedAt: new Date(Date.now() - 10 * 60_000) });
    const sweep = await enqueueHandoffStages({ policy: { id: policyId, hash: "p".repeat(64) }, env: () => process.env, since: new Date(Date.now() - DAY) });
    expect(sweep.refused.handoff_not_current).toBeGreaterThanOrEqual(1);
    expect((await ledger(target.id))?.status).toBe("requested");
    // The sweep reads every case of the window: the other tests' hand-overs are not this test's tickets.
    await database.db.delete(savSyncState).where(and(like(savSyncState.key, `${SETUP_RELEASE_TICKET_PREFIX}%`), ne(savSyncState.key, setupReleaseTicketKey(target.id))));
    const early = hubspot([target]);
    await expect(drain(early.request)).resolves.toMatchObject({ released: 0, skipped: { handoff_recent: 1 } });
    expect(early.calls).toEqual([]);
    expect((await ledger(target.id))?.status).toBe("requested");
    await database.db.update(savCases).set({ updatedAt: new Date(Date.now() - 2 * HOUR) }).where(eq(savCases.id, caseId));
    await releasedOnce(target, /n’a jamais été confirmée/);
  });
});

describe("SAV-223 never touches", () => {
  it("a ticket a person took between the exit and the release: read again, nothing written, the request ends", async () => {
    const target = ticket({ owner: HUMAN }), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, notApplied: 1 });
    expect(fake.calls).toEqual([`GET /crm/v3/objects/tickets/${target.id}`]);
    expect((await ledger(target.id))?.status).toBe("not_applied");
    await expect(drain(fake.request)).resolves.toMatchObject({ requests: 0 });
  });

  it("SAV-232: a ticket already « Nouveau » WITHOUT owner (never Setup's) is already released: read once, counted released, no note, no PATCH", async () => {
    const target = ticket({ owner: "" }), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1, notApplied: 0, failed: 0 });
    expect(fake.calls).toEqual([`GET /crm/v3/objects/tickets/${target.id}`]);
    expect([fake.notes, fake.patches]).toEqual([[], []]);
    expect((await ledger(target.id))?.status).toBe("released");
  });

  it("SAV-232 COUNTER-TEST: a ticket without owner in another stage is still not written by the release (the V2 hand-over stage owns that write)", async () => {
    const target = ticket({ owner: "", stage: WAITING }), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, notApplied: 1 });
    expect([fake.notes, fake.patches]).toEqual([[], []]);
    expect((await ledger(target.id))?.status).toBe("not_applied");
  });

  it("a ticket waiting for the customer after the agent's reply: the agent's case holds it, the request is dropped, nothing written", async () => {
    const target = ticket({ stage: WAITING });
    await caseFor(target.id, { owner: "agent", phase: "awaiting_customer" });
    await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test" });
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, dropped: 1, skipped: { case_active: 1 } });
    expect(fake.calls).toEqual([]);
    expect((await ledger(target.id))?.status).toBe("dropped");
  });

  it("a closed ticket or one of another pipeline: read, nothing written", async () => {
    const closed = ticket({ stage: CLOSED }), commercial = ticket({ pipeline: "999" });
    for (const target of [closed, commercial]) { const { threadId, messageId } = await thread(target.id); await closeByHand(threadId, messageId); }
    const fake = hubspot([closed, commercial]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, notApplied: 2 });
    expect(fake.patches).toEqual([]);
    expect(fake.notes).toEqual([]);
  });

  it("an assignment in progress or an effect already sent waits (the request stays, nothing written)", async () => {
    const assigned = ticket(), engaged = ticket();
    const assignedThread = await thread(assigned.id);
    await closeByHand(assignedThread.threadId, assignedThread.messageId);
    await database.db.insert(savSyncState).values({ key: ownerHandoverMarkerKey(assigned.id), status: "pending" });
    const caseId = await caseFor(engaged.id, { owner: "human", phase: "handoff_pending", handoff: "smart_transfer" });
    await effect(await caseExecution(caseId, new Date(Date.now() - 2 * HOUR)), "dispatched");
    await requestSetupReleaseForCase(caseId, { stageQueued: true, env: process.env });
    const fake = hubspot([assigned, engaged]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, skipped: { owner_handover_pending: 1, effect_engaged: 1 } });
    expect(fake.calls).toEqual([]);
    expect((await ledger(assigned.id))?.status).toBe("requested");
    expect((await ledger(engaged.id))?.status).toBe("requested");
    await database.db.delete(savSyncState).where(eq(savSyncState.key, ownerHandoverMarkerKey(assigned.id)));
  });

  it("writes nothing while the agent is paused or in observe; the request stays for later", async () => {
    await database.db.insert(savSyncState).values({ key: savAgentPauseKey("v2"), cursor: encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "v2", level: "actions_paused",
      setBy: "admin@exemple.invalid", setAt: new Date().toISOString(), reason: "synthetic pause" }) });
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, wouldRelease: 1, writesHeld: "v2_paused" });
    await database.db.delete(savSyncState).where(like(savSyncState.key, "sav-agent-pause%"));
    vi.stubEnv("SAV_V2_SETUP_RELEASE", "observe");
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, wouldRelease: 1, writesHeld: "observe" });
    expect(fake.calls).toEqual([]);
    expect((await ledger(target.id))?.status).toBe("requested");
  });
});

describe("SAV-223 finance and cancellation", () => {
  it("a sensitive hand-over keeps its own stage path; only a stage stuck for an hour is released, and nothing but stage, owner and note is written", async () => {
    const running = ticket(), stuck = ticket();
    const runningCase = await caseFor(running.id, { owner: "human", phase: "handoff_pending", handoff: "sensitive_family", sensitivity: "finance" });
    await caseExecution(runningCase, new Date(Date.now() - 2 * HOUR), "confirmed");
    const stuckCase = await caseFor(stuck.id, { owner: "human", phase: "handoff_pending", handoff: "sensitive_family", sensitivity: "finance" });
    await caseExecution(stuckCase, new Date(Date.now() - 2 * HOUR));
    await expect(requestSetupReleaseForCase(runningCase, { stageQueued: true, env: process.env })).resolves.toBe(0);
    await expect(requestSetupReleaseForCase(stuckCase, { stageQueued: true, env: process.env })).resolves.toBe(1);
    const fake = hubspot([running, stuck]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1 });
    expect(fake.patches).toEqual([{ ticketId: stuck.id, properties: { hs_pipeline_stage: NEW, hubspot_owner_id: "" } }]);
    expect(fake.calls).not.toContain(`GET /crm/v3/objects/tickets/${running.id}`);
  });
});

describe("SAV-223 release of old stock", () => {
  it("a case written by an older contract with a hand-over stage queued by main that sent nothing is released by the new code", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "admitted", contract: "sav-case-2026-10-27.v9" });
    await effect(await caseExecution(caseId, new Date(Date.now() - 3 * HOUR)), "planned");
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: true, env: process.env })).resolves.toBe(1);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1 });
  });

  it("dossiers closed by the old code (no request) are listed by the daily check, with V1's old console statuses, and nothing is written", async () => {
    const closed = ticket(), refused = ticket(), routed = ticket(), sensitive = ticket();
    const closedThread = await thread(closed.id);
    await handledOutside(closedThread.threadId, closedThread.messageId);
    await thread(refused.id, { console: { status: "refused" } });
    await thread(routed.id, { console: { status: "routed_forwarded" } });
    await thread(sensitive.id, { console: { status: "sensitive_team" } });
    const fake = hubspot([closed, refused, routed, sensitive]);
    await expect(check(fake.request)).resolves.toMatchObject({ status: "ok", found: 4, stale: 4 });
    expect(fake.calls).toEqual(["POST /crm/v3/objects/tickets/search"]);
    expect((await state()).last?.stale.map(row => row.motive).sort()).toEqual(["intake_handled_externally", "intake_intake_refused", "intake_routed", "intake_sensitive_team"]);
    for (const target of [closed, refused, routed, sensitive]) expect(await ledger(target.id)).toBeUndefined();
  });
});

describe("SAV-223 idempotency and HubSpot rate limits", () => {
  it("two exits on one ticket, two passes: one request, one note, one stage; a replayed exit within a day records nothing", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    await expect(requestSetupRelease(database.db, { ticketIds: [target.id, target.id], motive: "intake_human_other", source: "test" })).resolves.toBe(0);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1 });
    await expect(drain(fake.request)).resolves.toMatchObject({ requests: 0 });
    await expect(requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_human_other", source: "test" })).resolves.toBe(0);
    expect(fake.notes).toHaveLength(1);
    expect(fake.patches).toHaveLength(1);
    expect(fake.notes[0]!.body).toMatch(/« Traité hors Studio »/);
  });

  it("a stage whose answer was lost is sent again by the next pass, never followed by a second note", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    fake.failNext("PATCH /crm/v3/objects/tickets/:id", "network");
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, failed: 1 });
    expect((await ledger(target.id))?.status).toBe("stage_uncertain");
    fake.calls.length = 0;
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1 });
    expect(fake.calls).toEqual([`GET /crm/v3/objects/tickets/${target.id}`, `PATCH /crm/v3/objects/tickets/${target.id}`]);
    expect(fake.notes).toHaveLength(1);
  });

  it("a 429 on the stage stops the pass, keeps the note, holds the next pass until HubSpot's due time, then writes the stage only", async () => {
    const first = ticket(), second = ticket();
    for (const target of [first, second]) { const { threadId, messageId } = await thread(target.id); await closeByHand(threadId, messageId); }
    const fake = hubspot([first, second]);
    fake.failNext("PATCH /crm/v3/objects/tickets/:id", { status: 429, retryAfter: "30" });
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "rate_limited", released: 0 });
    expect(fake.notes).toHaveLength(1);
    const [hold] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, "sav-v2-setup-release.drain.v1"));
    const due = parseSetupReleaseState(hold?.cursor).retryAt!;
    expect(due).toBeGreaterThan(Date.now());
    fake.calls.length = 0;
    await expect(drain(fake.request)).resolves.toEqual({ skipped: "rate_limited" });
    expect(fake.calls).toEqual([]);
    await expect(drain(fake.request, () => new Date(due + 1_000))).resolves.toMatchObject({ released: 2 });
    expect(fake.notes).toHaveLength(2);
    expect(fake.patches).toHaveLength(2);
    expect(new Set(fake.notes.map(note => note.ticketId))).toEqual(new Set([first.id, second.id]));
  });
});

describe("SAV-223 review corrections (Astra 09/12)", () => {
  it("P1: tickets HubSpot no longer has (404) are parked and never hold the queue: the sixth request is released within 3 passes", async () => {
    const gone = Array.from({ length: 5 }, () => ticket({ missing: true })), alive = ticket();
    // The five missing tickets are requested first: they head the queue.
    for (const [index, target] of [...gone, alive].entries()) {
      await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test", now: new Date(Date.now() - (60 - index) * 60_000) });
    }
    const fake = hubspot([...gone, alive]);
    for (let pass = 0; pass < 3 && (await ledger(alive.id))?.status !== "released"; pass++) await drain(fake.request);
    expect((await ledger(alive.id))?.status).toBe("released");
    for (const target of gone) expect((await ledger(target.id))?.status).toBe("parked");
    expect(fake.notes.map(note => note.ticketId)).toEqual([alive.id]);
    expect(fake.patches.map(patch => patch.ticketId)).toEqual([alive.id]);
  });

  it("r2: a 401 or 403 (token, rights) parks nothing and stops the pass; after recovery the three tickets are released", async () => {
    const targets = [ticket(), ticket(), ticket()];
    for (const target of targets) await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test" });
    const fake = hubspot(targets);
    fake.failNext("GET /crm/v3/objects/tickets/:id", { status: 401 });
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "rate_limited", released: 0, failed: 0 });
    expect(fake.calls).toHaveLength(1);
    for (const target of targets) expect((await ledger(target.id))?.status).toBe("requested");
    const [hold] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, "sav-v2-setup-release.drain.v1"));
    const due = parseSetupReleaseState(hold?.cursor).retryAt!;
    fake.failNext("GET /crm/v3/objects/tickets/:id", { status: 403 });
    await expect(drain(fake.request, () => new Date(due + 1_000))).resolves.toMatchObject({ status: "rate_limited", failed: 0 });
    for (const target of targets) expect((await ledger(target.id))?.status).toBe("requested");
    const [again] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, "sav-v2-setup-release.drain.v1"));
    const recovered = parseSetupReleaseState(again?.cursor).retryAt! + 1_000;
    await expect(drain(fake.request, () => new Date(recovered))).resolves.toMatchObject({ status: "ok", released: 3 });
    for (const target of targets) expect((await ledger(target.id))?.status).toBe("released");
  });

  it("r2: a ticket read that fails with a 5xx counts one failure per pass and is parked at the third, with nothing written", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    fake.failNext("GET /crm/v3/objects/tickets/:id", ...Array.from({ length: 12 }, () => ({ status: 503 })));
    const statuses: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, failed: 1 });
      statuses.push((await ledger(target.id))!.status);
    }
    expect(statuses).toEqual(["failing", "failing", "parked"]);
    expect((await ledger(target.id))?.processedCount).toBe(3);
    await expect(drain(fake.request)).resolves.toMatchObject({ requests: 0 });
    expect(fake.notes).toEqual([]);
    expect(fake.patches).toEqual([]);
  });

  it("r2: with the setting off, the manual close reads nothing more (same queries as without this code) and writes no request", async () => {
    vi.stubEnv("SAV_V2_SETUP_RELEASE", "off");
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await intakeExecution(target.id, threadId);
    vi.mocked(threadTicketIds).mockClear();
    await expect(closeByHand(threadId, messageId)).resolves.toMatchObject({ marked: 1 });
    expect(threadTicketIds).not.toHaveBeenCalled();
    // The same close with the setting on does read them (the check above is not vacuous).
    vi.stubEnv("SAV_V2_SETUP_RELEASE", "on");
    const other = await thread(ticket().id);
    await closeByHand(other.threadId, other.messageId);
    expect(threadTicketIds).toHaveBeenCalledTimes(1);
    expect(await ledger(target.id)).toBeUndefined();
  });

  it("P2: a stage HubSpot applied but whose answer was lost is recorded as released at the next read, with no second write", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await closeByHand(threadId, messageId);
    const fake = hubspot([target]);
    fake.failNext("PATCH /crm/v3/objects/tickets/:id", "applied_then_lost");
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, failed: 1 });
    expect((await ledger(target.id))?.status).toBe("stage_uncertain");
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 1, notApplied: 0 });
    expect((await ledger(target.id))?.status).toBe("released");
    expect(fake.patches).toHaveLength(1);
    expect(fake.notes).toHaveLength(1);
  });

  it("P2: a request never started for more than 24 h (observe then on, a request left behind) is dropped, nothing written", async () => {
    const target = ticket();
    await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test", now: new Date(Date.now() - 25 * HOUR) });
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, dropped: 1, skipped: { request_expired: 1 } });
    expect(fake.calls).toEqual([]);
    expect((await ledger(target.id))?.status).toBe("dropped");
  });

  it("P2: a relay of the agent de tri whose V2 case is not created yet waits an hour", async () => {
    const target = ticket();
    await thread(target.id, { receivedAt: new Date(Date.now() - 10 * 60_000), console: { status: "confirmed" } });
    await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test" });
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ released: 0, skipped: { relay_recent: 1 } });
    expect(fake.calls).toEqual([]);
    expect((await ledger(target.id))?.status).toBe("requested");
  });
});

describe("SAV-223 daily check (read only) and the daily report", () => {
  it("runs once a day, writes nothing to HubSpot, and the daily report raises the alert with ids and codes only", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId, "other");
    const fake = hubspot([target]);
    await expect(check(fake.request)).resolves.toMatchObject({ status: "ok", found: 1, stale: 1 });
    await expect(check(fake.request)).resolves.toEqual({ skipped: "not_due" });
    expect(fake.calls).toEqual(["POST /crm/v3/objects/tickets/search"]);
    await expect(check(fake.request, () => new Date(Date.now() + DAY))).resolves.toMatchObject({ status: "ok" });
    expect(fake.patches).toEqual([]);
    expect(fake.notes).toEqual([]);
    // An empty creation cohort: the Setup check is a snapshot of the last check, independent of the window.
    const report = await v2DailyReport({ from: "2020-01-01T00:00:00Z", until: "2020-01-02T00:00:00Z" });
    expect(report.setupTickets).toMatchObject({ staleOver30Min: 1, alert: true, tickets: [{ ticketId: target.id, motive: "intake_human_other" }], releaseRequestsOpen: 0 });
    expect(JSON.stringify(report.setupTickets)).not.toMatch(/exemple\.invalid|fictif/);
  });

  it("a 429 on the search keeps the previous summary and holds the check until HubSpot's due time", async () => {
    const target = ticket(), fake = hubspot([target]);
    fake.failNext("POST /crm/v3/objects/tickets/search", { status: 429, retryAfter: "30" });
    await expect(check(fake.request)).resolves.toMatchObject({ status: "rate_limited" });
    const due = (await state()).retryAt!;
    expect((await state()).last).toBeUndefined();
    await expect(check(fake.request)).resolves.toEqual({ skipped: "rate_limited" });
    await expect(check(fake.request, () => new Date(due + 1_000))).resolves.toMatchObject({ status: "ok" });
  });
});

describe("SAV-223 rule (pure)", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const base: SetupReleaseFacts = { ticketId: "1", stage: NEW, ticketModifiedMs: now - 2 * HOUR, ownerHandoverPending: false, effectEngaged: false, case: null,
    intake: { threads: 1, exit: "handled_externally", active: false, lastActivityMs: now - 2 * HOUR } };
  it.each([
    ["29 quiet minutes", { ticketModifiedMs: now - 29 * 60_000 }, { release: false, reason: "recent_activity" }],
    ["30 quiet minutes", { ticketModifiedMs: now - 30 * 60_000, intake: { ...base.intake, lastActivityMs: null } }, { release: true, motive: "intake_handled_externally" }],
    ["local activity 10 min ago", { intake: { ...base.intake, lastActivityMs: now - 10 * 60_000 } }, { release: false, reason: "recent_activity" }],
    ["an agent case at work", { case: { owner: "agent", phase: "acting", updatedAtMs: now - 2 * HOUR, handoffReason: null } }, { release: false, reason: "case_active" }],
    ["a held case", { case: { owner: "system_hold", phase: "acting", updatedAtMs: now - 2 * HOUR, handoffReason: null } }, { release: false, reason: "case_held" }],
    ["a resolved case", { case: { owner: "agent", phase: "resolved", updatedAtMs: now - 2 * HOUR, handoffReason: null } }, { release: true, motive: "case_finished" }],
    ["a blocked case", { case: { owner: "agent", phase: "blocked_technical", updatedAtMs: now - 2 * HOUR, handoffReason: null } }, { release: true, motive: "case_blocked" }],
    ["a person's takeover", { case: { owner: "human", phase: "human_owned", updatedAtMs: now - 2 * HOUR, handoffReason: null } }, { release: true, motive: "human_took_over" }],
    ["an admitted case handed over", { case: { owner: "human", phase: "handoff_pending", updatedAtMs: now - 2 * HOUR, handoffReason: "admitted" } }, { release: true, motive: "handoff_not_written" }],
    ["a qualification refusal", { case: { owner: "human", phase: "handoff_pending", updatedAtMs: now - 2 * HOUR, handoffReason: "qualification_unproven" } }, { release: true, motive: "admission_qualification_unproven" }],
    ["V1 done, no case for 59 min", { ticketModifiedMs: now - 59 * 60_000, intake: { threads: 1, exit: null, active: false, lastActivityMs: null } }, { release: false, reason: "relay_recent" }],
  ] as const)("%s", (_label, patch, expected) => {
    expect(decideSetupRelease({ ...base, ...patch } as SetupReleaseFacts, now)).toEqual(expected);
  });
  it.each([
    ["an owner handover in progress", { ownerHandoverPending: true }, { release: false, reason: "owner_handover_pending", drop: false }],
    ["an effect in flight", { effectEngaged: true }, { release: false, reason: "effect_engaged", drop: false }],
    ["an agent case at work", { case: { owner: "agent", phase: "awaiting_customer", updatedAtMs: now, handoffReason: null } }, { release: false, reason: "case_active", drop: true }],
    ["a dossier back in the agent de tri", { intake: { ...base.intake, exit: null, active: true } }, { release: false, reason: "intake_active", drop: true }],
    ["an attribution 10 min old", { case: { owner: "human", phase: "handoff_pending", updatedAtMs: now - 10 * 60_000, handoffReason: SAV_CASE_AWAITING_V2_ATTRIBUTION } }, { release: false, reason: "handoff_recent", drop: false }],
    ["a relay without its V2 case, 10 min old", { intake: { threads: 1, exit: null, active: false, relayed: true, lastActivityMs: now - 10 * 60_000 } }, { release: false, reason: "relay_recent", drop: false }],
    ["a manual close 1 min ago (no quiet window for an exit)", { ticketModifiedMs: now - 60_000, intake: { ...base.intake, lastActivityMs: now - 60_000 } }, { release: true }],
  ] as const)("a recorded request: %s", (_label, patch, expected) => {
    expect(decideRequestedRelease({ ...base, ...patch } as SetupReleaseFacts, now)).toEqual(expected);
  });
  it("names every motive in fixed words", () => {
    expect(setupReleaseNoteText("admission_identity_unconfirmed")).toBe("Ticket rendu à l’équipe par l’Agent SAV (propriétaire Setup retiré, statut « Nouveau »). Motif : "
      + "l’Agent SAV n’a pas pris le dossier (Identité du client non confirmée : qualification par l'équipe). Aucun traitement automatique n’est en cours sur ce ticket.");
    expect(setupReleaseNoteText("intake_historical")).toContain("Historique — hors automatisation");
  });
});

describe("SAV-234 the whole queue is read, a person's ticket is not asked again in a loop", () => {
  /** Requests recorded oldest first (the drain reads the queue by `updatedAt`). */
  const requestInOrder = async (targets: Ticket[]) => {
    for (const [index, target] of targets.entries()) {
      await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test", now: new Date(Date.now() - (60 - index) * 60_000) });
    }
  };

  it("20 requests on tickets a person took: all 20 read and ended in one pass, nothing written", async () => {
    const targets = Array.from({ length: 20 }, () => ticket({ owner: HUMAN }));
    await requestInOrder(targets);
    const fake = hubspot(targets);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "ok", requests: 20, notApplied: 20, released: 0, failed: 0 });
    expect(fake.calls).toHaveLength(20);
    expect([fake.notes, fake.patches]).toEqual([[], []]);
    for (const target of targets) expect((await ledger(target.id))?.status).toBe("not_applied");
  });

  it("6 real Setup tickets: 5 written in the first pass, the sixth left for the next pass", async () => {
    const targets = Array.from({ length: 6 }, () => ticket());
    await requestInOrder(targets);
    const fake = hubspot(targets);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "partial", released: 5 });
    expect(fake.patches.map(patch => patch.ticketId)).toEqual(targets.slice(0, 5).map(target => target.id));
    expect((await ledger(targets[5]!.id))?.status).toBe("requested");
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "ok", requests: 1, released: 1 });
    expect(fake.notes).toHaveLength(6);
    expect(fake.patches).toHaveLength(6);
    for (const target of targets) expect(target).toMatchObject({ owner: "", stage: NEW });
  });

  it("a mix (person's, already unowned, gone, Setup) at the head of the queue: only real writes take a slot", async () => {
    const human = Array.from({ length: 8 }, () => ticket({ owner: HUMAN })), unowned = [ticket({ owner: "" }), ticket({ owner: "" })];
    const gone = [ticket({ missing: true })], setup = Array.from({ length: 6 }, () => ticket());
    await requestInOrder([...human, ...unowned, ...gone, ...setup]);
    const fake = hubspot([...human, ...unowned, ...gone, ...setup]);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "partial", requests: 17, notApplied: 8, released: 7, failed: 1 });
    expect(fake.patches.map(patch => patch.ticketId)).toEqual(setup.slice(0, 5).map(target => target.id));
    for (const target of human) expect(target.owner).toBe(HUMAN);
    expect((await ledger(setup[5]!.id))?.status).toBe("requested");
  });

  it("old stock: rows already `requested` by the previous code are carried out normally by this one", async () => {
    const human = ticket({ owner: HUMAN }), setup = ticket(), at = new Date(Date.now() - HOUR);
    for (const target of [human, setup]) {
      await database.db.insert(savSyncState).values({ key: setupReleaseTicketKey(target.id), status: "requested", cursor: JSON.stringify({ motive: "handoff_not_written" }),
        processedCount: 0, lastError: null, updatedAt: at, startedAt: at, completedAt: null });
    }
    const fake = hubspot([human, setup]);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "ok", requests: 2, notApplied: 1, released: 1 });
    expect(fake.patches.map(patch => patch.ticketId)).toEqual([setup.id]);
    expect((await ledger(human.id))?.status).toBe("not_applied");
    expect((await ledger(setup.id))?.status).toBe("released");
  });

  it("a person's ticket (not_applied) is not requested again by the next hand-over sweep turns; after 24 h it can be", async () => {
    const target = ticket({ owner: HUMAN });
    const caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "identity_unconfirmed" });
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: false, env: process.env })).resolves.toBe(1);
    const fake = hubspot([target]);
    await expect(drain(fake.request)).resolves.toMatchObject({ notApplied: 1 });
    for (let turn = 0; turn < 3; turn++) await expect(requestSetupReleaseForCase(caseId, { stageQueued: false, env: process.env })).resolves.toBe(0);
    expect((await ledger(target.id))?.status).toBe("not_applied");
    await expect(drain(fake.request)).resolves.toMatchObject({ requests: 0 });
    expect(fake.calls).toHaveLength(1);
    const later = new Date(Date.now() + 25 * HOUR);
    await expect(requestSetupReleaseForCase(caseId, { stageQueued: false, env: process.env, now: later })).resolves.toBe(1);
    expect((await ledger(target.id))?.status).toBe("requested");
  });

  it.each([["a 5xx", { status: 503 }], ["a network failure or timeout", "network"]] as const)(
    "a slow or failing HubSpot (%s on the read) stops the pass at the first failed read: 1 ticket tried, the 19 others wait for the next pass", async (_label, fault) => {
      const targets = Array.from({ length: 20 }, () => ticket());
      await requestInOrder(targets);
      const fake = hubspot(targets);
      fake.failNext("GET /crm/v3/objects/tickets/:id", ...Array.from({ length: 40 }, () => fault));
      await expect(drain(fake.request)).resolves.toMatchObject({ status: "partial", requests: 20, failed: 1, released: 0 });
      expect(new Set(fake.calls)).toEqual(new Set([`GET /crm/v3/objects/tickets/${targets[0]!.id}`]));
      expect((await ledger(targets[0]!.id))?.status).toBe("failing");
      for (const target of targets.slice(1)) expect((await ledger(target.id))?.status).toBe("requested");
      expect([fake.notes, fake.patches]).toEqual([[], []]);
    });

  it("a ticket HubSpot no longer has (404) does not stop the pass: the next requests are still carried out", async () => {
    const gone = [ticket({ missing: true }), ticket({ missing: true }), ticket({ missing: true })], alive = ticket();
    await requestInOrder([...gone, alive]);
    const fake = hubspot([...gone, alive]);
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "ok", failed: 3, released: 1 });
    expect(fake.patches.map(patch => patch.ticketId)).toEqual([alive.id]);
  });

  it("a note HubSpot refused (4xx) was a write sent: it takes a slot, 5 refused notes end the pass, the sixth request waits", async () => {
    const targets = Array.from({ length: 6 }, () => ticket());
    await requestInOrder(targets);
    const fake = hubspot(targets);
    fake.failNext("POST /crm/v3/objects/notes", ...Array.from({ length: 6 }, () => ({ status: 400 })));
    await expect(drain(fake.request)).resolves.toMatchObject({ status: "partial", failed: 5, released: 0 });
    expect(fake.calls.filter(call => call === "POST /crm/v3/objects/notes")).toHaveLength(5);
    expect(fake.patches).toEqual([]);
    expect((await ledger(targets[5]!.id))?.status).toBe("requested");
  });

  it("the released hold is unchanged: not requested again within 24 h, requested again after", async () => {
    const target = ticket();
    await requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test" });
    await expect(drain(hubspot([target]).request)).resolves.toMatchObject({ released: 1 });
    await expect(requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test", now: new Date(Date.now() + 23 * HOUR) })).resolves.toBe(0);
    await expect(requestSetupRelease(database.db, { ticketIds: [target.id], motive: "intake_handled_externally", source: "test", now: new Date(Date.now() + 25 * HOUR) })).resolves.toBe(1);
  });
});
