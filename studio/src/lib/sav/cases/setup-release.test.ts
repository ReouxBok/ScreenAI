import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { auditLogs, savCaseEffectExecutions, savCases, savIntakeConsole, savIntakeEffects, savIntakeExecutionPolicies, savIntakeExecutions, savMailboxes,
  savMessages, savSyncState, savThreads, staffUsers } from "@/db/schema";
import { encryptSavPayload } from "../crypto";
import { SAV_EXTERNAL_COMPLETION } from "../external-completion";
import { createSavHubspotTransport } from "../hubspot-transport";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { savAgentPauseKey } from "../intake/agent-pause";
import { emptyCaseBody, SAV_CASE_AWAITING_V2_ATTRIBUTION, SAV_CASE_CONTRACT_REVISION, type CaseOwner, type CasePhase } from "./case-types";
import { ownerHandoverMarkerKey } from "./owner-handover-markers";
import { SETUP_RELEASE_TICKET_PREFIX, setupReleaseTicketKey, sweepSetupTickets, type SetupReleaseRequest } from "./setup-release";
import { decideSetupRelease, parseSetupReleaseState, SETUP_RELEASE_STATE_KEY, setupReleaseMode, setupReleaseNoteText, type SetupReleaseFacts } from "./setup-release-rules";
import { v2DailyReport } from "./v2-daily-report";

const fixture = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => fixture.db }));

const MAILBOX = "support@exemple.invalid", SETUP = "7001", HUMAN = "7002", KEY = "synthetic-setup-release-fixture-key-32";
const { new: NEW, awaitingContact: WAITING, closed: CLOSED } = SAV_HUBSPOT_SUPPORT.stages;
const HOUR = 3_600_000, DAY = 24 * HOUR;
let database: Awaited<ReturnType<typeof createSavTestDb>>;
let mailboxId: string, policyId: string;
let nextTicket = Date.now() * 100, nextVersion = 0;

type Ticket = { id: string; owner: string; stage: string; pipeline?: string; modifiedAt: number };
type Fault = { status: number; retryAfter?: string } | "network";
/** A fictional HubSpot behind the REAL shared transport (429 handling included). Only search, ticket GET/PATCH and note POST exist; anything else fails. */
function hubspot(tickets: Ticket[], options: { staleIndex?: boolean } = {}) {
  const calls: string[] = [], notes: { ticketId: string; body: string }[] = [], patches: { ticketId: string; properties: Record<string, string> }[] = [];
  const faults: Record<string, Fault[]> = {};
  const answer = (fault: Fault | undefined) => {
    if (fault === "network") throw new TypeError("synthetic network failure");
    return Response.json({ message: "synthetic" }, { status: fault!.status, headers: fault!.retryAfter ? { "retry-after": fault!.retryAfter } : {} });
  };
  const network = vi.fn(async (url: string, init?: RequestInit) => {
    const request = new globalThis.URL(url), method = init?.method ?? "GET";
    const call = `${method} ${request.pathname}`;
    calls.push(call);
    const fault = faults[call.replace(/[0-9]{6,}/, ":id")]?.shift();
    if (fault) return answer(fault);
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
    if (method === "PATCH") {
      const { properties } = JSON.parse(String(init?.body)) as { properties: Record<string, string> };
      patches.push({ ticketId: ticket!.id, properties });
      ticket!.stage = properties.hs_pipeline_stage!;
      ticket!.owner = properties.hubspot_owner_id!;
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
const sweep = (request: SetupReleaseRequest, now = () => new Date()) => sweepSetupTickets({ request, now, deadlineMs: Date.now() + 240_000 });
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
async function caseExecution(caseId: string) {
  const [row] = await database.db.insert(savCaseEffectExecutions).values({ caseId, replyKey: `case-stage:${caseId}:handoff:handoff-v${++nextVersion}`, policyId,
    policyHash: "p".repeat(64), state: "waiting", payloadCiphertext: encryptSavPayload({}) }).returning();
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
}, 60_000);

beforeEach(() => {
  for (const [key, value] of Object.entries({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "on", SAV_V2_HUBSPOT_OWNER_ID: SETUP, HUBSPOT_SAV_OWNER_ID: "7999",
    HUBSPOT_ACCESS_TOKEN: "synthetic-token", SAV_ENCRYPTION_KEY_V1: KEY })) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected external call"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await database.db.delete(savSyncState).where(eq(savSyncState.key, SETUP_RELEASE_STATE_KEY));
  await database.db.delete(savSyncState).where(like(savSyncState.key, `${SETUP_RELEASE_TICKET_PREFIX}%`));
  await database.db.delete(savSyncState).where(like(savSyncState.key, "sav-agent-pause%"));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => { await database.client.close(); });

describe("SAV-223 setting", () => {
  it.each([
    ["absent", { SAV_V2_SETUP_RELEASE: "" }], ["any other value", { SAV_V2_SETUP_RELEASE: "true" }], ["outside production", { VERCEL_ENV: "preview" }],
  ])("is off with the setting %s: not one call, nothing written", async (_label, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fake = hubspot([ticket()]);
    await expect(sweep(fake.request)).resolves.toEqual({ skipped: "off" });
    expect(fake.calls).toEqual([]);
    expect(await state()).toEqual({ v: 1 });
  });

  it("reads only observe and on, exactly", () => {
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "observe" })).toBe("observe");
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "on" })).toBe("on");
    expect(setupReleaseMode({ VERCEL_ENV: "production", SAV_V2_SETUP_RELEASE: "ON" })).toBe("off");
  });

  it("is wired in the shared reconcile pass behind its setting only, and listed by get_sav_flags", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pass = readFileSync(path.join(dir, "../reconcile-pass.ts"), "utf8");
    expect(pass).toMatch(/setupReleaseMode\(\) !== "off"\s*\n?\s*\? await runStep/);
    expect(readFileSync(path.join(dir, "../../mcp/sav-flags.ts"), "utf8")).toContain("\"SAV_V2_SETUP_RELEASE\"");
  });
});

describe("SAV-223 full path per exit: « Nouveau », no owner, one note with the real motive", () => {
  async function releasedOnce(target: Ticket, motive: RegExp) {
    const fake = hubspot([target]);
    const result = await sweep(fake.request);
    expect(result).toMatchObject({ status: "ok", mode: "on", released: 1, failed: 0 });
    expect(fake.notes).toEqual([{ ticketId: target.id, body: expect.stringMatching(motive) }]);
    expect(fake.patches).toEqual([{ ticketId: target.id, properties: { hs_pipeline_stage: NEW, hubspot_owner_id: "" } }]);
    // The note is written while Setup still owns the ticket, then the stage.
    expect(fake.calls.filter(call => !call.includes("search"))).toEqual([`GET /crm/v3/objects/tickets/${target.id}`, "POST /crm/v3/objects/notes", `PATCH /crm/v3/objects/tickets/${target.id}`]);
    expect((await ledger(target.id))?.status).toBe("released");
    expect(fake.notes[0]!.body).not.toMatch(/fictif|exemple\.invalid/);
    return fake;
  }

  it("exit 1: « Historique — hors automatisation » (a mail before the launch boundary)", async () => {
    const target = ticket();
    await database.db.insert(savSyncState).values({ key: `sav-intake-launch:${mailboxId}`, status: "intake_launch_v1",
      cursor: JSON.stringify({ receivedAfter: new Date(Date.now() - 10 * DAY).toISOString(), createdAfter: new Date(Date.now() - 10 * DAY).toISOString() }) })
      .onConflictDoNothing();
    const { threadId } = await thread(target.id, { receivedAt: new Date(Date.now() - 20 * DAY) });
    await database.db.update(savMessages).set({ createdAt: new Date(Date.now() - 20 * DAY) }).where(eq(savMessages.threadId, threadId));
    await releasedOnce(target, /Historique — hors automatisation/);
  });

  it("exit 1: « Traité hors Studio »", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId);
    await releasedOnce(target, /Traité hors Studio/);
  });

  it("exit 2: the agent de tri created the ticket with Setup, stopped, and the dossier was closed by hand (linked only by its execution)", async () => {
    const target = ticket(), { threadId, messageId } = await thread(null);
    await intakeExecution(target.id, threadId, "waiting");
    await handledOutside(threadId, messageId);
    await releasedOnce(target, /Traité hors Studio/);
  });

  it("exit 3: a hand-over decided more than an hour ago whose stage was never written", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "smart_transfer" });
    await caseExecution(caseId);
    await releasedOnce(target, /le transfert à l’équipe a été décidé/);
  });

  it("exit 4: an admission refusal (identity not confirmed) that wrote nothing", async () => {
    const target = ticket();
    await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "identity_unconfirmed" });
    await releasedOnce(target, /Identité du client non confirmée/);
  });

  it("exit 4: an attribution still pending after an hour", async () => {
    const target = ticket();
    await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: SAV_CASE_AWAITING_V2_ATTRIBUTION });
    await releasedOnce(target, /prise en charge par l’Agent SAV n’a jamais été confirmée/);
  });

  it("waits an hour for a hand-over's own writer before releasing it", async () => {
    const target = ticket({ modifiedAt: Date.now() - 40 * 60_000 });
    await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "smart_transfer", updatedAt: new Date(Date.now() - 40 * 60_000) });
    const fake = hubspot([target]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, skipped: { handoff_recent: 1 } });
    expect(fake.notes).toEqual([]);
    expect(fake.patches).toEqual([]);
  });
});

describe("SAV-223 never touches", () => {
  it("a ticket a person owns: not in the search, and refused again at the last read when a person took it meanwhile", async () => {
    const human = ticket({ owner: HUMAN }), raced = ticket();
    for (const target of [human, raced]) { const { threadId, messageId } = await thread(target.id); await handledOutside(threadId, messageId); }
    const fake = hubspot([human, raced]);
    const original = fake.request;
    const racing: SetupReleaseRequest = async (path, init, summarize) => {
      if (init.method === "GET" && path.startsWith(`/crm/v3/objects/tickets/${raced.id}`)) raced.owner = HUMAN;
      return original(path, init, summarize);
    };
    fake.calls.length = 0;
    const result = await sweep(racing);
    expect(result).toMatchObject({ found: 1, released: 0 });
    expect(fake.notes).toEqual([]);
    expect(fake.patches).toEqual([]);
    expect(human.owner).toBe(HUMAN);
  });

  it("a ticket waiting for the customer after the agent's reply (case at work, or inside the follow-up window)", async () => {
    const replied = ticket({ stage: WAITING }), recent = ticket({ stage: WAITING, modifiedAt: Date.now() - 2 * DAY });
    await caseFor(replied.id, { owner: "agent", phase: "awaiting_customer" });
    const { threadId, messageId } = await thread(recent.id);
    await handledOutside(threadId, messageId);
    const fake = hubspot([replied, recent]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, skipped: { case_active: 1, awaiting_customer_window: 1 } });
    expect(fake.patches).toEqual([]);
    expect(fake.notes).toEqual([]);
  });

  it("but a ticket left « En attente de contact » with no active dossier past the follow-up window goes back to the team", async () => {
    const old = ticket({ stage: WAITING, modifiedAt: Date.now() - 8 * DAY }), { threadId, messageId } = await thread(old.id, { receivedAt: new Date(Date.now() - 9 * DAY) });
    await handledOutside(threadId, messageId);
    const fake = hubspot([old]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 1 });
    expect(fake.patches).toEqual([{ ticketId: old.id, properties: { hs_pipeline_stage: NEW, hubspot_owner_id: "" } }]);
  });

  it("a closed ticket, a ticket of another pipeline, a ticket with no local dossier, a dossier still in the agent de tri, an assignment in progress", async () => {
    const closed = ticket({ stage: CLOSED }), commercial = ticket({ pipeline: "999" }), unlinked = ticket(), working = ticket(), assigned = ticket();
    for (const target of [closed, commercial]) { const { threadId, messageId } = await thread(target.id); await handledOutside(threadId, messageId); }
    await thread(working.id, { console: { status: "processing" } });
    const assignedThread = await thread(assigned.id);
    await handledOutside(assignedThread.threadId, assignedThread.messageId);
    await database.db.insert(savSyncState).values({ key: ownerHandoverMarkerKey(assigned.id), status: "pending" });
    const fake = hubspot([closed, commercial, unlinked, working, assigned]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ found: 3, released: 0, skipped: { unlinked: 1, intake_active: 1, owner_handover_pending: 1 } });
    expect(fake.patches).toEqual([]);
    expect(fake.notes).toEqual([]);
    await database.db.delete(savSyncState).where(eq(savSyncState.key, ownerHandoverMarkerKey(assigned.id)));
  });

  it("a ticket with an effect already sent or uncertain (only its verification goes on)", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "smart_transfer" });
    await effect(await caseExecution(caseId), "dispatched");
    const fake = hubspot([target]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, skipped: { effect_engaged: 1 } });
    expect(fake.patches).toEqual([]);
  });

  it("writes nothing while the agent is paused, and still measures", async () => {
    await database.db.insert(savSyncState).values({ key: savAgentPauseKey("v2"), cursor: encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "v2", level: "actions_paused",
      setBy: "admin@exemple.invalid", setAt: new Date().toISOString(), reason: "synthetic pause" }) });
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId);
    const fake = hubspot([target]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, wouldRelease: 1, writesHeld: "v2_paused" });
    expect(fake.patches).toEqual([]);
    expect((await state()).last?.stale).toEqual([{ ticketId: target.id, motive: "intake_handled_externally" }]);
  });
});

describe("SAV-223 finance and cancellation", () => {
  it("a sensitive case keeps its own hand-over path while it runs; once stuck, it goes to the team with the sensitive label, and nothing but stage, owner and note is written", async () => {
    const running = ticket(), stuck = ticket();
    const runningCase = await caseFor(running.id, { owner: "human", phase: "handoff_pending", handoff: "sensitive_family", sensitivity: "finance" });
    await effect(await caseExecution(runningCase), "uncertain");
    await caseFor(stuck.id, { owner: "human", phase: "handoff_pending", handoff: "case_sensitive", sensitivity: "cancellation" });
    const fake = hubspot([running, stuck]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 1, skipped: { effect_engaged: 1 } });
    expect(fake.notes).toEqual([{ ticketId: stuck.id, body: expect.stringContaining("Dossier finance ou résiliation : traité par l'équipe") }]);
    expect(fake.patches).toEqual([{ ticketId: stuck.id, properties: { hs_pipeline_stage: NEW, hubspot_owner_id: "" } }]);
  });
});

describe("SAV-223 release of old stock", () => {
  it("a case written by an older contract and a hand-over stage queued by main that sent nothing are released by the new code", async () => {
    const target = ticket(), caseId = await caseFor(target.id, { owner: "human", phase: "handoff_pending", handoff: "out_of_capability", contract: "sav-case-2026-10-27.v9" });
    await effect(await caseExecution(caseId), "planned");
    const fake = hubspot([target]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 1 });
    expect(fake.notes[0]!.body).toContain("Hors des capacités de l'agent");
  });

  it("a V1 dossier of the old automation, refused, relayed or sensitive, reads its console status", async () => {
    const refused = ticket(), routed = ticket(), sensitive = ticket(), relayed = ticket();
    await thread(refused.id, { console: { status: "refused" } });
    await thread(routed.id, { console: { status: "routed_forwarded" } });
    await thread(sensitive.id, { console: { status: "sensitive_team" } });
    await thread(relayed.id, { console: { status: "confirmed" } });
    const fake = hubspot([refused, routed, sensitive, relayed]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 4 });
    expect(fake.notes.map(note => note.body.match(/Motif : ([^.]+)/)![1])).toEqual([
      "l’Agent de tri a arrêté le traitement de ce dossier", "l’Agent de tri a transféré ou archivé ce mail", "dossier sensible : la décision revient à l’équipe",
      "l’Agent de tri a transmis le dossier, mais l’Agent SAV ne l’a pas pris en charge"]);
  });
});

describe("SAV-223 idempotency and HubSpot rate limits", () => {
  it("two passes, one note and one stage, even when the search index still shows the ticket with Setup", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId);
    const fake = hubspot([target], { staleIndex: true });
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 1 });
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, skipped: { already_released: 1 } });
    expect(fake.notes).toHaveLength(1);
    expect(fake.patches).toHaveLength(1);
  });

  it("a stage whose answer was lost is never followed by a second note", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId);
    const fake = hubspot([target]);
    fake.failNext("PATCH /crm/v3/objects/tickets/:id", "network");
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 0, failed: 1 });
    expect((await ledger(target.id))?.status).toBe("stage_uncertain");
    await expect(sweep(fake.request)).resolves.toMatchObject({ released: 1 });
    expect(fake.notes).toHaveLength(1);
    expect(fake.patches).toHaveLength(1);
  });

  it("a 429 on the search holds the sweep until HubSpot's due time, then it resumes", async () => {
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId);
    const fake = hubspot([target]);
    // Retry-After beyond the transport's own window: the shared transport does not retry and keeps HubSpot's due time.
    fake.failNext("POST /crm/v3/objects/tickets/search", { status: 429, retryAfter: "30" });
    await expect(sweep(fake.request)).resolves.toMatchObject({ status: "rate_limited", released: 0 });
    const due = (await state()).retryAt!;
    expect(due).toBeGreaterThan(Date.now() + 20_000);
    fake.calls.length = 0;
    await expect(sweep(fake.request)).resolves.toEqual({ skipped: "rate_limited" });
    expect(fake.calls).toEqual([]);
    await expect(sweep(fake.request, () => new Date(due + 1_000))).resolves.toMatchObject({ released: 1 });
  });

  it("a 429 on the stage stops the pass, keeps the note, and the next pass writes the stage only", async () => {
    const first = ticket(), second = ticket();
    for (const target of [first, second]) { const { threadId, messageId } = await thread(target.id); await handledOutside(threadId, messageId); }
    const fake = hubspot([first, second]);
    fake.failNext("PATCH /crm/v3/objects/tickets/:id", { status: 429 });
    await expect(sweep(fake.request)).resolves.toMatchObject({ status: "rate_limited", released: 0 });
    expect(fake.notes.map(note => note.ticketId)).toEqual([first.id]);
    const due = (await state()).retryAt!;
    await expect(sweep(fake.request, () => new Date(due + 1_000))).resolves.toMatchObject({ released: 2 });
    expect(fake.notes.map(note => note.ticketId)).toEqual([first.id, second.id]);
    expect(fake.patches.map(patch => patch.ticketId)).toEqual([first.id, second.id]);
  });
});

describe("SAV-223 observe mode and the daily report", () => {
  it("observe reads and records what it would release, writes nothing to HubSpot, and the daily report shows it (ids and codes only)", async () => {
    vi.stubEnv("SAV_V2_SETUP_RELEASE", "observe");
    const target = ticket(), { threadId, messageId } = await thread(target.id);
    await handledOutside(threadId, messageId, "other");
    const fake = hubspot([target]);
    await expect(sweep(fake.request)).resolves.toMatchObject({ mode: "observe", released: 0, wouldRelease: 1, writesHeld: "observe" });
    expect(fake.calls).toEqual(["POST /crm/v3/objects/tickets/search"]);
    expect(await ledger(target.id)).toBeUndefined();
    // An empty creation cohort: the Setup check is a snapshot of the last sweep, independent of the window.
    const report = await v2DailyReport({ from: "2020-01-01T00:00:00Z", until: "2020-01-02T00:00:00Z" });
    expect(report.setupTickets).toMatchObject({ mode: "observe", staleOver30Min: 1, tickets: [{ ticketId: target.id, motive: "intake_human_other" }], releasedLastPass: 0 });
    expect(JSON.stringify(report.setupTickets)).not.toMatch(/exemple\.invalid|fictif/);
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
  it("names every motive in fixed words", () => {
    expect(setupReleaseNoteText("admission_identity_unconfirmed")).toBe("Ticket rendu à l’équipe par l’Agent SAV (propriétaire Setup retiré, statut « Nouveau »). Motif : "
      + "l’Agent SAV n’a pas pris le dossier (Identité du client non confirmée : qualification par l'équipe). Aucun traitement automatique n’est en cours sur ce ticket.");
    expect(setupReleaseNoteText("intake_historical")).toContain("Historique — hors automatisation");
  });
});
