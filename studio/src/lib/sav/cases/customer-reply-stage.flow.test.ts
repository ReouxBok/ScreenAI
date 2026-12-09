// SAV-224 (Ugo 09/12): a customer reply on an existing ticket sets it back to « Nouveau » and keeps its owner, then the Agent SAV takes it. Real case store, customer
// return route, stage queue, executor and ledger on PGlite; only HubSpot is a fake (one ticket, every PATCH recorded). SYNTHETIC data only (@exemple.invalid).
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));

import { savCaseEffectExecutions, savMailboxes, savMessages, savThreads, staffUsers } from "@/db/schema";
import { encryptSavPayload } from "../crypto";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { approveIntakeExecutionPolicy, type ExecutionPolicy } from "../intake/execution-policy";
import type { CaseAdmissionInput } from "./admission-policy";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { appendCaseEvent, lockCaseForWrite, openCaseEvent, readCase, updateCaseRecord } from "./case-store";
import { enqueueCaseTicketStage } from "./case-ticket-stage-queue";
import { runCaseTicketStagePass } from "./case-ticket-stage-store";
import { caseDedupeKey, caseRequestId, smartSupportProvenance } from "./case-types";
import { routeCustomerReturn, type CustomerReturnDeps } from "./customer-return-store";
// The staff address the console accepts (the support mailbox constant), as in threadless-handback.flow.test.ts.
import { THREADLESS_MAILBOX } from "./threadless-transport";

const SENDER = "client-224@exemple.invalid", V2_OWNER = "922402", PERSON = "922499", CODE_REVISION = "a".repeat(40);
const NEW = SAV_HUBSPOT_SUPPORT.stages.new, WAITING = "2", CLOSED = "4";
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId = "", staffId = "", ticketSeq = 7_224_500;
let executionPolicy: ExecutionPolicy, grant: Awaited<ReturnType<typeof approveIntakeExecutionPolicy>>;
/** The fake HubSpot: the ticket by id, and every stage PATCH in order. */
let tickets = new Map<string, { hs_pipeline: string; hs_pipeline_stage: string; hubspot_owner_id: string | null }>(), patches: Array<{ ticketId: string; properties: Record<string, string> }> = [];

beforeAll(async () => {
  f = await createSavTestDb(); state.db = f.db;
  const [staff] = await f.db.insert(staffUsers).values({ clerkId: "sav224-reply-stage", name: "Synthetic reviewer", role: "admin", email: THREADLESS_MAILBOX, active: true }).returning();
  staffId = staff!.id;
  state.user = { id: staff!.clerkId, primaryEmailAddress: { emailAddress: staff!.email, verification: { status: "verified" } } };
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: "support-224b@exemple.invalid" }).returning();
  mailboxId = mailbox!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "sav224-reply-stage-fixture-key-32-chars!");
  vi.spyOn(console, "info").mockImplementation(() => {});
  const before = new Date(Date.now() - 3_600_000).toISOString(), after = new Date(Date.now() + 3_600_000).toISOString();
  executionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: CODE_REVISION, enginePolicyHash: "b".repeat(64), resourcesHash: "c".repeat(64),
    receivedAfter: before, createdAfter: before, expiresAt: after, maxDossiers: 40, mutations: [SAV_CASE_EFFECT_PERMISSIONS.stage], admission: { kind: "automatic" } };
  grant = await approveIntakeExecutionPolicy(executionPolicy);
  for (const [key, value] of Object.entries({
    SAV_CASE_RECORDING: "on", SAV_V2_HUBSPOT_OWNER_ID: V2_OWNER, HUBSPOT_ACCESS_TOKEN: "synthetic", SAV_V2_SMART_AUTONOMY: "on", SAV_V2_ENTRY_SMART: "on",
    SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash,
    SAV_CODE_REVISION: CODE_REVISION, VERCEL_GIT_COMMIT_SHA: undefined, SAV_TEST_MODE: "false", SAV_WRITES_DISABLED: "false", SAV_INTAKE_EXECUTION_KILL_SWITCH: "0",
    SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: WAITING, SAV_V2_STAGE_CLOSED: CLOSED, SAV_V2_CUSTOMER_REPLY_STAGE_NEW: "on",
  })) vi.stubEnv(key, value);
  tickets = new Map(); patches = [];
  vi.stubGlobal("fetch", (async (url, init) => {
    const path = new URL(String(url)).pathname, id = path.split("/").at(-1)!, ticket = tickets.get(id);
    if (!/^\/crm\/v3\/objects\/tickets\/\d+$/.test(path) || !ticket) throw Error(`UNEXPECTED_SYNTHETIC_CALL ${init?.method ?? "GET"} ${path}`);
    if (init?.method === "PATCH") {
      const { properties } = JSON.parse(String(init.body)) as { properties: Record<string, string> };
      patches.push({ ticketId: id, properties });
      Object.assign(ticket, properties);
    }
    return Response.json({ id, properties: { ...ticket } });
  }) as typeof fetch);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const env = () => ({ ...process.env });
const ports = (owner: string | null = V2_OWNER): CustomerReturnDeps => ({ env: env(), readTicketOwner: async () => owner,
  readAcknowledgement: async () => false, readAutomated: async () => false, readV1Target: async () => "none", readMailAdmission: async () => null });
const pass = (owner: "v2" | "human" = "v2") => runCaseTicketStagePass({ env, network: fetch, deadlineMs: Date.now() + 60_000, readTicketOwner: async () => owner,
  context: { runtime: {} as never, policy: executionPolicy }, schemaInstalled: async () => true, limit: 10 });
const stageKeys = async (caseId: string) => (await f.db.select({ key: savCaseEffectExecutions.replyKey, state: savCaseEffectExecutions.state, reason: savCaseEffectExecutions.reason })
  .from(savCaseEffectExecutions).where(and(eq(savCaseEffectExecutions.caseId, caseId), like(savCaseEffectExecutions.replyKey, "case-stage:%"))));

async function storeMail(threadId: string, text: string, receivedAt = new Date()) {
  const id = randomUUID(), gmail = `gm-224b-${id.slice(0, 12)}`;
  await f.db.insert(savMessages).values({ id, threadId, mailboxId, direction: "inbound", fromEmail: SENDER, toEmails: ["support-224b@exemple.invalid"], subject: "Re: Brevo fictif",
    bodyCiphertext: encryptSavPayload({ text, attachments: [], headers: {} }), receivedAt, gmailMessageId: gmail });
  return { id, gmail };
}

/** A Setup ticket « En attente de contact »: the case was smart-admitted, the agent answered, the case waits for the customer. */
async function waitingSetupTicket() {
  const threadId = randomUUID(), ticketId = String(++ticketSeq);
  await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `thread-224b-${threadId}`, subject: "Brevo fictif", customerEmail: SENDER });
  const first = await storeMail(threadId, "Bonjour, la connexion Brevo fictive échoue.", new Date(Date.now() - 86_400_000));
  const requestId = caseRequestId(first.gmail, "r1"), at = new Date(Date.now() - 86_400_000);
  const admission: CaseAdmissionInput = { policy: null, qualification: { requests: [{ requestId, family: "other", provenance: smartSupportProvenance(at.toISOString()) }],
    identity: { status: "confirmed", source: { type: "hubspot_object", id: "contact-224b" } }, crmContext: "complete", teamSignals: [] } };
  const opened = (await openCaseEvent({ ticketId, threadId, admission, opens: [{ id: requestId, summary: "Connexion Brevo fictive." }], kind: "inbound_confirmed",
    dedupeKey: caseDedupeKey.inbound(first.gmail), sourceRef: { type: "email", id: first.gmail }, occurredAt: at.toISOString() })).case;
  const waiting = await updateCaseRecord({ caseId: opened.caseId, expectedVersion: opened.version, actor: { type: "agent" }, phase: "awaiting_customer" });
  tickets.set(ticketId, { hs_pipeline: SAV_HUBSPOT_SUPPORT.pipelineId, hs_pipeline_stage: WAITING, hubspot_owner_id: V2_OWNER });
  return { threadId, ticketId, caseId: waiting.caseId };
}

/** The agent's confirmed reply, as the reply driver records it: its outbound mail in the journal, then « attente de contact » queued in the same transaction. */
async function agentReply(caseId: string) {
  const gmail = `gm-224b-out-${randomUUID().slice(0, 8)}`, sentAt = new Date();
  await appendCaseEvent({ caseId, kind: "outbound_observed", direction: "agent_outbound", dedupeKey: `outbound:${gmail}`, sourceRef: { type: "email", id: gmail }, occurredAt: sentAt.toISOString() });
  return f.db.transaction(async tx => {
    const locked = await lockCaseForWrite(tx, caseId);
    return enqueueCaseTicketStage(tx, { snapshot: locked, trigger: { kind: "reply_confirmed", replyKey: `reply:${caseId}:inbound:${gmail}`, sentAt: sentAt.toISOString() },
      policy: { id: grant.id, hash: grant.policyHash }, env });
  });
}

describe("SAV-224 cause 1: a customer reply on a Setup ticket sets it back to « Nouveau », owner kept", () => {
  it("customer reply → « Nouveau » (Setup kept) → agent reply → « attente de contact »", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Toujours la même erreur fictive.");
    expect(await routeCustomerReturn(reply.id, ports())).toMatchObject({ route: { route: "continue" }, written: true });
    expect(await stageKeys(t.caseId)).toEqual([{ key: `case-stage:${t.caseId}:customer_reply:inbound:${reply.gmail}`, state: "pending", reason: null }]);
    await pass();
    expect(tickets.get(t.ticketId)).toEqual({ hs_pipeline: "0", hs_pipeline_stage: NEW, hubspot_owner_id: V2_OWNER });
    expect(patches).toEqual([{ ticketId: t.ticketId, properties: { hs_pipeline_stage: NEW } }]);
    expect(await agentReply(t.caseId)).toMatchObject({ ok: true, created: true });
    await pass();
    expect(tickets.get(t.ticketId)).toEqual({ hs_pipeline: "0", hs_pipeline_stage: WAITING, hubspot_owner_id: V2_OWNER });
    expect(patches.map(row => row.properties.hs_pipeline_stage)).toEqual([NEW, WAITING]);
    expect((await stageKeys(t.caseId)).map(row => row.state)).toEqual(["confirmed", "confirmed"]);
  });

  it("race, the agent reply comes first: « Nouveau » is cancelled before any write, « attente de contact » stays", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Toujours la même erreur fictive.");
    await routeCustomerReturn(reply.id, ports());
    await agentReply(t.caseId);
    await pass();
    expect(patches.map(row => row.properties.hs_pipeline_stage)).toEqual([WAITING]);
    expect(tickets.get(t.ticketId)!.hs_pipeline_stage).toBe(WAITING);
    const rows = await stageKeys(t.caseId);
    expect(rows.find(row => row.key.includes(":customer_reply:"))).toMatchObject({ state: "refused" });
    // Another pass never revives it.
    await pass();
    expect(patches).toHaveLength(1);
  });

  it("idempotency: a replayed customer reply, a second route call or a second pass queue and write « Nouveau » once", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Relance fictive.");
    await Promise.all([routeCustomerReturn(reply.id, ports()), routeCustomerReturn(reply.id, ports())]);
    await routeCustomerReturn(reply.id, ports());
    expect(await stageKeys(t.caseId)).toHaveLength(1);
    await pass(); await pass();
    expect(patches).toEqual([{ ticketId: t.ticketId, properties: { hs_pipeline_stage: NEW } }]);
  });

  it("a person's ticket is never written: taken before the write, the executor's last read refuses (no PATCH)", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Relance fictive.");
    await routeCustomerReturn(reply.id, ports());
    tickets.get(t.ticketId)!.hubspot_owner_id = PERSON;
    await pass("human");
    expect(patches).toEqual([]);
    expect(tickets.get(t.ticketId)).toMatchObject({ hs_pipeline_stage: WAITING, hubspot_owner_id: PERSON });
  });

  it("a person already owns the ticket when the reply arrives: the case goes to the team, nothing is queued", async () => {
    const t = await waitingSetupTicket();
    tickets.get(t.ticketId)!.hubspot_owner_id = PERSON;
    const reply = await storeMail(t.threadId, "Relance fictive.");
    expect(await routeCustomerReturn(reply.id, ports(PERSON))).toMatchObject({ route: { route: "hand_to_team", reason: "human_owner" } });
    expect(await stageKeys(t.caseId)).toEqual([]);
    expect(patches).toEqual([]);
  });

  it("a closed ticket is never reopened by « Nouveau »", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Relance fictive.");
    await routeCustomerReturn(reply.id, ports());
    tickets.get(t.ticketId)!.hs_pipeline_stage = CLOSED;
    await pass();
    expect(patches).toEqual([]);
  });

  it("setting off (absent) or observe: nothing queued, no write: identical to main", async () => {
    for (const value of [undefined, "observe", "true"]) {
      vi.stubEnv("SAV_V2_CUSTOMER_REPLY_STAGE_NEW", value);
      const t = await waitingSetupTicket();
      const reply = await storeMail(t.threadId, "Relance fictive.");
      expect(await routeCustomerReturn(reply.id, ports())).toMatchObject({ route: { route: "continue" }, written: true });
      expect(await stageKeys(t.caseId)).toEqual([]);
      expect((await readCase(t.caseId))!.owner).toBe("agent");
      // Observe logs what it would queue (read without the case's row lock), and only observe does.
      const logged = vi.mocked(console.info).mock.calls.filter(call => call[0] === "sav_v2_customer_reply_stage");
      expect(logged).toEqual(value === "observe" ? [["sav_v2_customer_reply_stage", { status: "observe", wouldQueue: true, reason: null }]] : []);
      vi.mocked(console.info).mockClear();
    }
    await pass();
    expect(patches).toEqual([]);
  });

  it("switched off after the queue: held, not written, not cancelled", async () => {
    const t = await waitingSetupTicket();
    const reply = await storeMail(t.threadId, "Relance fictive.");
    await routeCustomerReturn(reply.id, ports());
    vi.stubEnv("SAV_V2_CUSTOMER_REPLY_STAGE_NEW", "off");
    await pass();
    expect(patches).toEqual([]);
    expect((await stageKeys(t.caseId))[0]!.state).not.toBe("confirmed");
    expect((await stageKeys(t.caseId))[0]!.state).not.toBe("refused");
  });
});
