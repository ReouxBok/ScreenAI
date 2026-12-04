import { createHmac, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import {
  savCaseEffectExecutions, savCases, savIntakeEffects, savIntakeExecutionPolicies, savIntakeExecutions, savMailboxes, savMessages,
  auditLogs, savSyncState, savThreads, savWebhookReceipts, staffUsers,
} from "@/db/schema";
import { POST } from "@/app/api/webhooks/hubspot/route";
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { enqueueHandoffStage } from "./case-handoff-stage";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { runCaseTicketStagePass } from "./case-ticket-stage-store";
import type { EffectIntent } from "../intake/execution-types";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION } from "./case-types";
import { buildTicketStageIntent, type TicketStagePayload } from "./case-ticket-stage";
import { processPendingHubspotReceipts } from "../hubspot";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { savAgentPauseKey } from "../intake/agent-pause";
import type { ExecutionPolicy } from "../intake/execution-policy";
import { intakeRuntimeHash } from "../intake/runtime-contract";
import { listCaseEvents, readCaseByTicket, SAV_CASE_MAX_REATTRIBUTIONS, transitionCaseOwner } from "./case-store";
import { readThreadlessAuthority } from "./threadless-guard";
import { claimUnownedTicket } from "./unowned-ticket-claim";
import { assignmentsNotTaken, readOwnerHandoverReport, ticketsWithoutIssueOverOneHour } from "./owner-handover-report";
import { markContinuationStop, readContinuationStop } from "./continuation-stop";
import { OWNER_HANDOVER_POLL_KEY } from "./owner-handover-poll";
import { recordCaseAfterConfirmedIntake, sweepCaseRelays, type CaseBoundaryDeps } from "./intake-boundary";
import { runSavOwnerHandover, sweepDueOwnerHandovers } from "./owner-handover";
import {
  OWNER_HANDOVER_DELAY_MS, OWNER_HANDOVER_MAX_WAIT_MS, OWNER_HANDOVER_WAIT_RECHECK_MS, observeSavOwnerHandoverEvents, ownerHandoverGenerationKey,
  ownerHandoverMarkerKey, stampOwnerHandover, type OwnerHandoverTransition,
} from "./owner-handover-markers";

const fixture = vi.hoisted(() => ({
  db: null as unknown,
  after: [] as Array<() => Promise<unknown>>,
  refresh: vi.fn(),
  start: vi.fn<(_workflow: unknown, args: [OwnerHandoverTransition, string]) => Promise<unknown>>(),
  gmail: vi.fn(),
  continueCase: vi.fn(),
  threadless: vi.fn(),
  handBack: vi.fn(),
  blockEvidence: vi.fn(),
  relayDeps: {} as CaseBoundaryDeps,
}));
vi.mock("@/db", () => ({ requireDb: () => fixture.db }));
vi.mock("next/server", async original => ({
  ...await original<typeof import("next/server")>(), after: (callback: () => Promise<unknown>) => fixture.after.push(callback),
}));
vi.mock("workflow/api", () => ({ start: fixture.start }));
vi.mock("../observations", async original => ({
  ...await original<typeof import("../observations")>(), hasSavTicketObservation: async () => true,
  refreshSavTicketObservations: fixture.refresh,
}));
vi.mock("../gmail", async original => ({ ...await original<typeof import("../gmail")>(), requestSavGmail: fixture.gmail }));
vi.mock("./v2-entry", async original => ({
  ...await original<typeof import("./v2-entry")>(), v2EntryRelayDeps: () => fixture.relayDeps, continueCaseAfterCommit: fixture.continueCase,
  firstBlockEvidence: fixture.blockEvidence,
}));
// The hand-back itself (team case, stage, note, Slack) is the flow of threadless-handback.flow.test.ts; here only who is handed back, why, and once.
vi.mock("./threadless-entry", async original => {
  const { startV2FromThreadlessTicket } = await original<typeof import("./threadless-entry")>();
  return { startV2FromThreadlessTicket: fixture.threadless.mockImplementation(startV2FromThreadlessTicket), handBackOwnerHandoverTicket: fixture.handBack };
});

const MAILBOX = "contact@limova.ai", CLIENT = "client@example.invalid";
const SETTLED_EVENT_AT = Date.now() - OWNER_HANDOVER_DELAY_MS - 1_000;
const INBOUND_AT = SETTLED_EVENT_AT - 3_600_000;
const DUE = SETTLED_EVENT_AT + OWNER_HANDOVER_DELAY_MS;
const OWNER = "7001", HUMAN = "7002";
const CODE_REVISION = "a".repeat(40), SECRET = "synthetic-webhook-secret";
const URL = "https://studio.example.invalid/api/webhooks/hubspot";
const PORTAL = Number(SAV_HUBSPOT_SUPPORT.portalId);
const ACCESS = SAV_HUBSPOT_SUPPORT.categories.access;

let database: Awaited<ReturnType<typeof createSavTestDb>>;
let mailboxId: string, administratorId: string, policyId: string, policyHash: string, restrictedId: string, restrictedHash: string;
let grantedId: string, grantedHash: string;
let renewedId: string, renewedHash: string;
let stageId: string, stageHash: string, noNoteId: string, noNoteHash: string;
let nextTicket = Date.now() * 100;
const testTickets = new Set<string>();

function ownerEvent(ticketId: string, options: { at?: number; owner?: string; source?: string; portal?: number } = {}) {
  testTickets.add(ticketId);
  return {
    subscriptionType: "ticket.propertyChange", propertyName: "hubspot_owner_id", objectId: ticketId,
    occurredAt: options.at ?? SETTLED_EVENT_AT, propertyValue: options.owner ?? OWNER, changeSource: options.source ?? "CRM_UI",
    portalId: options.portal ?? PORTAL,
  };
}

function liveTicket(ticketId: string, options: {
  at?: number; owner?: string; stage?: string; category?: string; categoryOnRecheck?: string; source?: string;
  /** SAV-190: a person takes the ticket after the first read. */
  ownerOnRecheck?: string;
  emailBatch?: { id: string; properties: { hs_timestamp: string | null; hs_email_direction: string } }[];
  paginateEmails?: boolean;
  conversations?: { active?: unknown[]; archived?: unknown[] };
  crmDenied?: boolean;
  /** SAV-99: the ticket's one contact (manual handover of a mail V1 never executed). */
  contact?: string;
} = {}) {
  const owner = options.owner ?? OWNER, at = options.at ?? SETTLED_EVENT_AT;
  let ticketReads = 0;
  const read = vi.fn(async (url: string, init?: RequestInit) => {
    const request = new globalThis.URL(url);
    if (request.pathname === `/crm/v4/objects/tickets/${ticketId}/associations/emails`) {
      expect(init?.method ?? "GET").toBe("GET");
      if (options.crmDenied) return Response.json({}, { status: 403 });
      const results = options.emailBatch?.map(email => ({ toObjectId: Number(email.id) })) ?? [];
      if (options.paginateEmails) {
        if (!request.searchParams.has("after")) return Response.json({ results: results.slice(0, 1), paging: { next: { after: "next" } } });
        expect(request.searchParams.get("after")).toBe("next");
        return Response.json({ results: results.slice(1) });
      }
      return Response.json({ results });
    }
    if (request.pathname === `/crm/v4/objects/tickets/${ticketId}/associations/contacts`) return Response.json({ results: options.contact ? [{ toObjectId: 901 }] : [] });
    if (request.pathname === "/crm/v3/objects/contacts/901") return Response.json({ id: "901", properties: { email: options.contact } });
    if (request.pathname === "/crm/v3/objects/emails/batch/read") {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        inputs: options.emailBatch?.map(({ id }) => ({ id })),
        properties: ["hs_timestamp", "hs_email_direction"],
      });
      return Response.json({ status: "COMPLETE", results: options.emailBatch });
    }
    if (request.pathname === "/conversations/v3/conversations/threads") {
      expect(init?.method ?? "GET").toBe("GET");
      expect(request.searchParams.get("associatedTicketId")).toBe(ticketId);
      expect(request.searchParams.get("association")).toBe("TICKET");
      const threads = request.searchParams.get("archived") === "true" ? options.conversations?.archived : options.conversations?.active;
      return Response.json({ results: threads ?? [] });
    }
    expect(request.pathname).toBe(`/crm/v3/objects/tickets/${ticketId}`);
    expect(request.searchParams.get("propertiesWithHistory")).toBe("hubspot_owner_id");
    expect(request.searchParams.get("properties")?.split(",")).toContain("hs_ticket_category");
    expect(init?.method ?? "GET").toBe("GET");
    const recheck = ++ticketReads > 1, category = recheck ? options.categoryOnRecheck ?? options.category : options.category;
    const ownerNow = recheck ? options.ownerOnRecheck ?? owner : owner;
    return Response.json({
      id: ticketId, archived: false, properties: { hubspot_owner_id: ownerNow, hs_pipeline: "0", hs_pipeline_stage: options.stage ?? "1", hs_ticket_category: category ?? ACCESS },
      propertiesWithHistory: { hubspot_owner_id: [{ timestamp: new Date(at).toISOString(), sourceType: options.source ?? "CRM_UI", value: ownerNow }] },
    });
  });
  vi.stubGlobal("fetch", read);
  return read;
}

function crmEmail(id: string, timestamp: string | null, direction = "EMAIL") {
  return { id, properties: { hs_timestamp: timestamp, hs_email_direction: direction } };
}

function signedRequest(events: unknown[], signatureValid = true) {
  const body = JSON.stringify(events), timestamp = String(Date.now());
  const signature = createHmac("sha256", SECRET).update(`POST${URL}${body}${timestamp}`).digest("base64");
  return new Request(URL, { method: "POST", body, headers: {
    "x-hubspot-request-timestamp": timestamp, "x-hubspot-signature-v3": signatureValid ? signature : "wrong",
  } });
}

async function scheduled(ticketId = String(++nextTicket)) {
  await observeSavOwnerHandoverEvents([ownerEvent(ticketId)]);
  return fixture.start.mock.lastCall![1][0];
}

function wake(input: OwnerHandoverTransition, at = DUE) {
  return runSavOwnerHandover(input, { now: () => new Date(at), deadlineMs: DUE + 240_000 });
}

async function storedMail(ticketId: string, teamLast = false) {
  const threadId = randomUUID(), messageId = randomUUID(), gmailThreadId = `thread-${threadId}`, gmailId = `message-${messageId}`;
  const receivedAt = new Date(INBOUND_AT);
  await database.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId, customerEmail: CLIENT, hubspotTicketId: ticketId });
  await database.db.insert(savMessages).values({
    id: messageId, threadId, mailboxId, gmailMessageId: gmailId, direction: "inbound", fromEmail: CLIENT, toEmails: [MAILBOX],
    receivedAt, bodyCiphertext: encryptSavPayload({ text: "Demande synthétique." }),
  });
  const decision = { classification: "support", requests: [{ id: "request-1", kind: "support" }],
    disposition: { kind: "ticket", target: { operation: "link", ticketId, alreadyNew: true } } };
  const [execution] = await database.db.insert(savIntakeExecutions).values({
    messageId, threadId, runVersion: 1, policyId, policyHash, state: "confirmed", ticketId, payloadCiphertext: encryptSavPayload({ plan: { decision } }),
  }).returning();
  await database.db.insert(savIntakeEffects).values(["email_create", "email_associate"].map(kind => ({
    executionId: execution!.id, kind, permission: "associate_email", businessKey: `${kind}-${messageId}`, state: "confirmed",
    intentCiphertext: encryptSavPayload({ kind }), intentHash: "synthetic",
  })));
  fixture.gmail.mockResolvedValue({ id: gmailThreadId, messages: [
    { id: gmailId, threadId: gmailThreadId, internalDate: String(receivedAt.getTime()), payload: { headers: [{ name: "From", value: CLIENT }] } },
    ...(teamLast ? [{ id: "synthetic-sent", threadId: gmailThreadId, labelIds: ["SENT"], internalDate: String(receivedAt.getTime() + 1000),
      payload: { headers: [{ name: "From", value: MAILBOX }] } }] : []),
  ] });
  return { threadId, messageId, gmailThreadId, gmailId };
}

function admission(family: "access" | "usage" = "access"): CaseBoundaryDeps {
  const at = new Date(SETTLED_EVENT_AT).toISOString();
  return {
    env: process.env, readCreatedTicketOwner: async () => OWNER,
    readAdmissionPolicy: async () => ({ revision: "synthetic-policy", admittedFamilies: ["access", "usage"], qualifiedRules: [], approvedBy: administratorId, approvedAt: at }),
    readQualification: async ({ requests }) => ({
      requests: requests.map(({ requestId }) => ({ requestId, family, provenance: { kind: "human", staffUserId: administratorId, at } })),
      identity: { status: "confirmed", source: { type: "hubspot_object", id: "123" } }, crmContext: "complete", teamSignals: [],
    }),
  };
}

beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-owner-handover-fixture-key-32");
  database = await createSavTestDb();
  fixture.db = database.db;
  const [mailbox] = await database.db.insert(savMailboxes).values({ email: MAILBOX }).returning();
  const [administrator] = await database.db.insert(staffUsers).values({ clerkId: "synthetic-owner-admin", email: MAILBOX, role: "admin" }).returning();
  mailboxId = mailbox!.id;
  administratorId = administrator!.id;
  async function policyWith(mutations: ExecutionPolicy["mutations"], after = "2026-01-01T00:00:00Z") {
    const policy: ExecutionPolicy = {
      revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: CODE_REVISION, enginePolicyHash: "e".repeat(64),
      resourcesHash: "f".repeat(64), receivedAfter: after, createdAfter: after,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), maxDossiers: 1, mutations, admission: { kind: "automatic" },
    };
    const policyHash = intakeRuntimeHash(policy);
    const [row] = await database.db.insert(savIntakeExecutionPolicies).values({
      revision: policy.revision, administratorId, state: "approved", policyHash, payloadCiphertext: encryptSavPayload(policy),
    }).returning();
    return [row!.id, policyHash] as const;
  }
  [policyId, policyHash] = await policyWith(["start_case_owner_handover", "send_case_reply"]);
  [restrictedId, restrictedHash] = await policyWith(["send_case_reply"]);
  [grantedId, grantedHash] = await policyWith(["start_case_owner_handover", "send_case_reply", "assign_v2_owner"]);
  // SAV-190: an authority renewed after the assignment (a release), with the rights.
  [renewedId, renewedHash] = await policyWith(["start_case_owner_handover", "send_case_reply", "admit_case_hubspot_ticket"], new Date(SETTLED_EVENT_AT + 60_000).toISOString());
  // Review Astra 04/12: the hand-over stage and its note, WITHOUT start_case_owner_handover (the assignment waits) and WITHOUT assign_v2_owner.
  [stageId, stageHash] = await policyWith(["send_case_reply", SAV_CASE_EFFECT_PERMISSIONS.stage, SAV_CASE_EFFECT_PERMISSIONS.note]);
  // Review Astra r6 (point 3b): the stage's right without the note's.
  [noNoteId, noNoteHash] = await policyWith(["send_case_reply", SAV_CASE_EFFECT_PERMISSIONS.stage]);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  fixture.start.mockResolvedValue({});
  fixture.after.length = 0;
  fixture.relayDeps = admission();
  fixture.handBack.mockImplementation(async (_input: unknown, reason: string) => ({ status: "human_wait", caseId: randomUUID(), reason }));
  fixture.blockEvidence.mockImplementation(async (_env: unknown, _messageId: string, _gmailId: string, requests: { requestId: string }[]) => requests.map(({ requestId }) =>
    ({ requestId, family: "access", provenance: { kind: "human", staffUserId: administratorId, at: new Date(SETTLED_EVENT_AT).toISOString() } })));
  const env = {
    VERCEL_ENV: "production", SAV_CASE_RECORDING: "on", SAV_V2_ENTRY: "on", SAV_V2_OWNER_HANDOVER: "on",
    SAV_V2_HUBSPOT_OWNER_ID: OWNER, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: policyId, SAV_INTAKE_EXECUTION_POLICY_SHA256: policyHash,
    VERCEL_GIT_COMMIT_SHA: CODE_REVISION, HUBSPOT_ACCESS_TOKEN: "synthetic-token", HUBSPOT_CLIENT_SECRET: SECRET, HUBSPOT_WEBHOOK_PUBLIC_URL: URL,
    SAV_ENCRYPTION_KEY_V1: "synthetic-owner-handover-fixture-key-32",
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected external call"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  const ids = [...testTickets];
  await database.db.delete(savWebhookReceipts).where(and(eq(savWebhookReceipts.provider, "hubspot"),
    inArray(sql`${savWebhookReceipts.payload}->>'objectId'`, ids)));
  await database.db.delete(savSyncState).where(inArray(savSyncState.key, ids.map(id => `sav-v2-owner-handover:${id}`)));
  // Model r6: the pause history is global (every active time reads it): each test's pauses are removed.
  await database.db.delete(auditLogs).where(eq(auditLogs.action, "sav_agent_pause_set"));
  await database.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("intake")));
  testTickets.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => { await database.client.close(); });

describe("owner handover from HubSpot's existing webhook", () => {
  it("rejects an invalid v3 signature before a receipt or a workflow", async () => {
    expect((await POST(signedRequest([ownerEvent(String(++nextTicket))], false))).status).toBe(401);
    expect(fixture.after).toHaveLength(0);
    expect(await database.db.select().from(savWebhookReceipts)).toEqual([]);
  });

  it("considers owner events behind newer unrelated properties in the signed batch, and deduplicates retries", async () => {
    const ticketId = String(++nextTicket), owner = ownerEvent(ticketId);
    const body = [
      { ...owner, propertyName: "hs_pipeline_stage", occurredAt: SETTLED_EVENT_AT + 2000 },
      owner,
      { ...owner, attemptNumber: 1 },
      ownerEvent(String(++nextTicket), { source: "INTEGRATION" }),
      ownerEvent(String(++nextTicket), { portal: PORTAL + 1 }),
    ];
    expect((await POST(signedRequest(body))).status).toBe(204);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.after).toHaveLength(1);
    await fixture.after[0]!();
    expect(fixture.refresh).toHaveBeenCalledTimes(3);
    expect(fixture.start).toHaveBeenCalledExactlyOnceWith(expect.any(Function), [
      { ticketId, ownerTransitionKey: `hubspot-owner:${ticketId}:${SETTLED_EVENT_AT}:${OWNER}`, observedAt: new Date(SETTLED_EVENT_AT).toISOString() },
      new Date(DUE).toISOString(),
    ]);
    expect((await POST(signedRequest(body))).status).toBe(204);
    expect(fixture.after).toHaveLength(1);
  });

  it("does not replace a more recent human owner with an older event delivered last", async () => {
    const ticketId = String(++nextTicket);
    await observeSavOwnerHandoverEvents([ownerEvent(ticketId, { at: SETTLED_EVENT_AT + 1000, owner: HUMAN })]);
    await observeSavOwnerHandoverEvents([ownerEvent(ticketId)]);
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it("treats concurrent transitions as one wake, claim and threadless entry at +305 seconds", async () => {
    const ticketId = String(++nextTicket);
    liveTicket(ticketId, { source: "MOBILE" });
    await Promise.all([1, 2, 3].map(() => observeSavOwnerHandoverEvents([ownerEvent(ticketId, { source: "MOBILE" })])));
    expect(fixture.start).toHaveBeenCalledTimes(1);
    const input = fixture.start.mock.lastCall![1][0];
    await expect(wake(input, DUE - 1)).resolves.toEqual({ status: "not_due_or_claimed" });
    expect(fixture.threadless).not.toHaveBeenCalled();
    const outcomes = await Promise.all([wake(input), wake(input)]);
    expect(outcomes.map(result => result.status).sort()).toEqual(["new_thread_off", "not_due_or_claimed"]);
    expect(fixture.threadless).toHaveBeenCalledExactlyOnceWith(input);
    expect(fixture.gmail).not.toHaveBeenCalled();
  });

  it("catches up a due marker when the Workflow start fails, without dispatching another workflow", async () => {
    const ticketId = String(++nextTicket);
    liveTicket(ticketId);
    fixture.start.mockRejectedValueOnce(Error("synthetic start failed"));
    await scheduled(ticketId);
    await expect(sweepDueOwnerHandovers(Date.now() + 240_000)).resolves.toEqual({ new_thread_off: 1 });
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(fixture.threadless).toHaveBeenCalledTimes(1);
  });

  it("supersedes a scheduled wake with a newer owner event in the meantime", async () => {
    const input = await scheduled();
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: SETTLED_EVENT_AT + 1000, owner: HUMAN })]);
    await expect(wake(input)).resolves.toEqual({ status: "not_due_or_claimed" });
    expect(fixture.threadless).not.toHaveBeenCalled();
  });

  it.each([
    ["owner_changed", { owner: HUMAN }],
    ["owner_transition_changed", { at: SETTLED_EVENT_AT + 1000 }],
    ["ticket_closed", { stage: "4" }],
  ] as const)("refuses a fresh CRM read with the result %s", async (status, properties) => {
    const input = await scheduled();
    liveTicket(input.ticketId, properties);
    await expect(wake(input)).resolves.toEqual({ status });
    expect(fixture.threadless).not.toHaveBeenCalled();
    expect(fixture.continueCase).not.toHaveBeenCalled();
  });

  it("consumes a wake while paused without reading HubSpot or calling either entry", async () => {
    const input = await scheduled();
    await database.db.insert(savSyncState).values({ key: savAgentPauseKey("v2"), cursor: "synthetic-unreadable-pause" });
    try {
      await expect(wake(input)).resolves.toEqual({ status: "paused" });
      expect(fetch).not.toHaveBeenCalled();
      expect(fixture.threadless).not.toHaveBeenCalled();
    } finally {
      await database.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("v2")));
    }
  });

  it("requires the new grant on the signed execution policy", async () => {
    const input = await scheduled();
    liveTicket(input.ticketId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", restrictedId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", restrictedHash);
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    expect(fixture.threadless).not.toHaveBeenCalled();
  });

  it("gives the existing relay the original V1-confirmed Gmail thread after the wake, once", async () => {
    const input = await scheduled();
    const mail = await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const current = (await readCaseByTicket(input.ticketId))!;
    expect(current).toMatchObject({ owner: "agent", phase: "queued", threadIds: [mail.threadId] });
    const events = await listCaseEvents(current.caseId);
    expect(events[0]).toMatchObject({ kind: "inbound_confirmed", sourceRef: { id: mail.gmailId }, detail: { relay: { messageId: mail.messageId } } });
    expect(fixture.gmail).toHaveBeenCalledExactlyOnceWith(MAILBOX, `threads/${mail.gmailThreadId}?format=metadata&metadataHeaders=From`);
    expect(fixture.continueCase).toHaveBeenCalledExactlyOnceWith(current.caseId, "relay", { env: process.env, immediateDeadlineMs: DUE + 240_000 });
    expect(fixture.threadless).not.toHaveBeenCalled();
    await expect(wake(input)).resolves.toEqual({ status: "not_due_or_claimed" });
    const newerAt = SETTLED_EVENT_AT + 1000;
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: newerAt })]);
    liveTicket(input.ticketId, { at: newerAt });
    await expect(wake(fixture.start.mock.lastCall![1][0], DUE + 1000)).resolves.toEqual({ status: "case_preserved" });
    expect(await readCaseByTicket(input.ticketId)).toEqual(current);
    expect(fixture.continueCase).toHaveBeenCalledTimes(1);
  });

  it("makes the first V2 attribution await the customer when the latest Gmail message is from the team", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId, true);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "awaiting_customer" });
    const current = (await readCaseByTicket(input.ticketId))!;
    expect(current).toMatchObject({ owner: "agent", phase: "awaiting_customer" });
    expect((await listCaseEvents(current.caseId)).at(-1)).toMatchObject({ kind: "owner_changed", detail: { toPhase: "awaiting_customer" } });
    expect(fixture.continueCase).not.toHaveBeenCalled();
  });

  // SAV-99 (Ugo 19/11): the HubSpot category is often wrong and never decides; the content does (V1's accepted analysis for a mail, the V2 entry).
  it.each([
    SAV_HUBSPOT_SUPPORT.categories.billing,
    SAV_HUBSPOT_SUPPORT.categories.technical,
    `${ACCESS};${SAV_HUBSPOT_SUPPORT.categories.billing}`,
    "",
  ])("relays a Gmail-linked Access request whatever its HubSpot category (%j)", async category => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId, { category });
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent" });
    expect(fixture.continueCase).toHaveBeenCalledTimes(1);
    expect(fixture.threadless).not.toHaveBeenCalled();
  });

  it("does not stop a linked ticket recategorised during the wake", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId, { categoryOnRecheck: SAV_HUBSPOT_SUPPORT.categories.cancellation });
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent" });
  });

  it("hands a ticket without mail to the content-based entry whatever its category", async () => {
    const input = await scheduled();
    liveTicket(input.ticketId, { category: SAV_HUBSPOT_SUPPORT.categories.other });
    // The test profile has SAV_V2_NEW_THREAD off: a wait (review Astra r6, point 3a), never an end.
    await expect(wake(input)).resolves.toEqual({ status: "new_thread_off" });
    expect(fixture.threadless).toHaveBeenCalledExactlyOnceWith(input);
  });

  it("re-evaluates ONCE a handover dropped before the fix (category), on the same transition and attempt counter, without a duplicate", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    const key = `sav-v2-owner-handover:${input.ticketId}`;
    // The production state before the fix: wake claimed once, ended `complete` (outside_access), no outcome stored.
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: null, completedAt: new Date(DUE), updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, key));
    await asMainStock(input.ticketId);
    liveTicket(input.ticketId, { category: SAV_HUBSPOT_SUPPORT.categories.billing });
    await expect(sweepDueOwnerHandovers(Date.now() + 240_000)).resolves.toMatchObject({ adopted: 1, relayed: 1 });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent", phase: "queued" });
    const [marker] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, key));
    expect(marker).toMatchObject({ status: "complete", processedCount: 2, lastError: "outcome:relayed", cursor: input.ownerTransitionKey });
    // Replays: never reopened again, no second case, no second relay.
    const again = await sweepDueOwnerHandovers(Date.now() + 240_000);
    expect(again).not.toHaveProperty("adopted");
    expect(again).not.toHaveProperty("relayed");
    expect(fixture.continueCase).not.toHaveBeenCalled(); // the reconcile pass continues the queued case itself (catch-up)
    const events = await listCaseEvents((await readCaseByTicket(input.ticketId))!.caseId);
    expect(events.filter(event => event.kind === "inbound_confirmed")).toHaveLength(1);
  });

  it("never reopens a pre-fix handover whose owner changed since, nor one older than the poll's floor", async () => {
    const moved = await scheduled(), old = await scheduled();
    for (const input of [moved, old]) {
      await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: null, completedAt: new Date(DUE) })
        .where(eq(savSyncState.key, `sav-v2-owner-handover:${input.ticketId}`));
      await asMainStock(input.ticketId);
    }
    await database.db.update(savSyncState).set({ startedAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(savSyncState.key, `sav-v2-owner-handover:${old.ticketId}`));
    liveTicket(moved.ticketId, { owner: HUMAN });
    await expect(sweepDueOwnerHandovers(Date.now() + 240_000)).resolves.toMatchObject({ adopted: 1, owner_changed: 1 });
    expect(await readCaseByTicket(moved.ticketId)).toBeNull();
    const [oldMarker] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, `sav-v2-owner-handover:${old.ticketId}`));
    expect(oldMarker).toMatchObject({ status: "complete", lastError: null, processedCount: 1 });
  });

  /** « Traité hors Studio »: the team handled the mail outside the Studio; V1 has no execution for it at all. */
  async function mailV1NeverExecuted(ticketId: string) {
    const mail = await storedMail(ticketId);
    await database.db.delete(savIntakeEffects).where(inArray(savIntakeEffects.executionId,
      database.db.select({ id: savIntakeExecutions.id }).from(savIntakeExecutions).where(eq(savIntakeExecutions.messageId, mail.messageId))));
    await database.db.delete(savIntakeExecutions).where(eq(savIntakeExecutions.messageId, mail.messageId));
    return mail;
  }

  it("SAV-99 (Ugo 19/11, ticket 455114077405): a mail V1 never executed (« Traité hors Studio ») is TAKEN on its thread, no V1 proof asked; once, no duplicate", async () => {
    const input = await scheduled();
    const mail = await mailV1NeverExecuted(input.ticketId);
    liveTicket(input.ticketId, { contact: CLIENT });
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const handed = await readCaseByTicket(input.ticketId);
    expect(handed).toMatchObject({ owner: "agent", phase: "queued", threadIds: [mail.threadId] });
    const events = await listCaseEvents(handed!.caseId);
    const inbound = events.filter(event => event.kind === "inbound_confirmed");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]!.detail).toMatchObject({ messageId: mail.messageId, relay: { kind: "owner_handover_mail", messageId: mail.messageId, ticketId: input.ticketId } });
    // The agent's own reading of the mail (the V2 entry's block evidence on the stored mail), never V1's; the sender is the ticket's contact.
    expect(fixture.blockEvidence).toHaveBeenCalledOnce();
    expect(fixture.blockEvidence.mock.calls[0]!.slice(1, 4)).toEqual([mail.messageId, mail.gmailId, [{ requestId: `${mail.gmailId}/owner-handover`, kind: "support" }]]);
    expect(fixture.continueCase).toHaveBeenCalledOnce();
    expect(fixture.handBack).not.toHaveBeenCalled();
    // Replays: the marker is done, a direct relay of the same mail appends nothing.
    await expect(wake(input)).resolves.toEqual({ status: "not_due_or_claimed" });
    expect((await listCaseEvents(handed!.caseId)).filter(event => event.kind === "inbound_confirmed")).toHaveLength(1);
  });

  it("SAV-99: a manual handover keeps its guards: the team's reply is the latest (awaits the customer), a sender who is not the ticket's contact, sensitive wording", async () => {
    const waiting = await scheduled();
    const mail = await mailV1NeverExecuted(waiting.ticketId);
    fixture.gmail.mockResolvedValue({ id: mail.gmailThreadId, messages: [
      { id: mail.gmailId, threadId: mail.gmailThreadId, internalDate: String(INBOUND_AT), payload: { headers: [{ name: "From", value: CLIENT }] } },
      { id: "synthetic-sent", threadId: mail.gmailThreadId, labelIds: ["SENT"], internalDate: String(INBOUND_AT + 1000), payload: { headers: [{ name: "From", value: MAILBOX }] } },
    ] });
    liveTicket(waiting.ticketId, { contact: CLIENT });
    await expect(wake(waiting)).resolves.toEqual({ status: "awaiting_customer" });
    expect(fixture.continueCase).not.toHaveBeenCalled();

    const stranger = await scheduled();
    await mailV1NeverExecuted(stranger.ticketId);
    liveTicket(stranger.ticketId, { contact: "someone-else@example.invalid" });
    await expect(wake(stranger)).resolves.toEqual({ status: "handed_back:identity_mismatch" });
    expect(await readCaseByTicket(stranger.ticketId)).toBeNull();

    const sensitive = await scheduled();
    const sensitiveMail = await mailV1NeverExecuted(sensitive.ticketId);
    await database.db.update(savMessages).set({ bodyCiphertext: encryptSavPayload({ text: "Je veux résilier mon abonnement et être remboursé." }) }).where(eq(savMessages.id, sensitiveMail.messageId));
    liveTicket(sensitive.ticketId, { contact: CLIENT });
    await expect(wake(sensitive)).resolves.toEqual({ status: "handed_back:sensitive_request" });
    expect(await readCaseByTicket(sensitive.ticketId)).toBeNull();
    expect(fixture.handBack.mock.calls.map(call => call[1])).toEqual(["identity_mismatch", "sensitive_request"]);
  });

  it("SAV-99: a thread tied to another ticket, or V1's execution on another ticket, goes back to the team", async () => {
    const other = await scheduled();
    const mail = await storedMail(other.ticketId);
    await database.db.update(savIntakeExecutions).set({ ticketId: "999999999" }).where(eq(savIntakeExecutions.messageId, mail.messageId));
    liveTicket(other.ticketId, { contact: CLIENT });
    await expect(wake(other)).resolves.toEqual({ status: "handed_back:thread_ambiguous" });

    const tied = await scheduled();
    const tiedMail = await storedMail(tied.ticketId);
    await database.db.update(savThreads).set({ hubspotTicketId: "999999998" }).where(eq(savThreads.id, tiedMail.threadId));
    await database.db.update(savIntakeExecutions).set({ ticketId: tied.ticketId }).where(eq(savIntakeExecutions.messageId, tiedMail.messageId));
    liveTicket(tied.ticketId);
    await expect(wake(tied)).resolves.toEqual({ status: "handed_back:thread_ambiguous" });
    expect(fixture.continueCase).not.toHaveBeenCalled();
  });

  const recentCrmAt = new Date(INBOUND_AT + 1_000).toISOString();
  const priorCrmEmail = crmEmail("320", String(INBOUND_AT - 1_000));
  it.each([
    { reason: "newer CRM email on the second association page", emailBatch: [priorCrmEmail, crmEmail("321", recentCrmAt)], paginateEmails: true },
    { reason: "simultaneous CRM email", emailBatch: [crmEmail("321", String(INBOUND_AT))] },
    { reason: "newer CRM-only inbound email", emailBatch: [crmEmail("321", recentCrmAt, "INCOMING_EMAIL")] },
    { reason: "unreadable CRM timestamp", emailBatch: [crmEmail("321", null)] },
    { reason: "denied CRM read", crmDenied: true },
  ])(
    "awaits the customer without continuing for a $reason",
    async options => {
      const input = await scheduled();
      const mail = await storedMail(input.ticketId);
      liveTicket(input.ticketId, options);
      await expect(wake(input)).resolves.toEqual({ status: "awaiting_customer" });
      expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent", phase: "awaiting_customer" });
      expect(fixture.gmail).toHaveBeenCalledExactlyOnceWith(MAILBOX, `threads/${mail.gmailThreadId}?format=metadata&metadataHeaders=From`);
      expect(fixture.continueCase).not.toHaveBeenCalled();
      expect(fixture.threadless).not.toHaveBeenCalled();
    },
  );

  it("awaits the customer for a reply only in an archived HubSpot conversation", async () => {
    const input = await scheduled();
    const mail = await storedMail(input.ticketId);
    liveTicket(input.ticketId, { conversations: { archived: [{
      id: "500", archived: true, threadAssociations: { associatedTicketId: input.ticketId },
      latestMessageTimestamp: recentCrmAt, latestMessageSentTimestamp: recentCrmAt,
    }] } });
    await expect(wake(input)).resolves.toEqual({ status: "awaiting_customer" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent", phase: "awaiting_customer" });
    expect(fixture.gmail).toHaveBeenCalledExactlyOnceWith(MAILBOX, `threads/${mail.gmailThreadId}?format=metadata&metadataHeaders=From`);
    expect(fixture.continueCase).not.toHaveBeenCalled();
  });

  it("relays the Gmail inbound when the CRM outbound is older", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId, {
      emailBatch: [priorCrmEmail],
      conversations: { active: [{
        id: "501", archived: false, threadAssociations: { associatedTicketId: input.ticketId },
        latestMessageTimestamp: new Date(INBOUND_AT).toISOString(), latestMessageReceivedTimestamp: new Date(INBOUND_AT).toISOString(),
        latestMessageSentTimestamp: new Date(INBOUND_AT - 1_000).toISOString(),
      }] },
    });
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    expect(fixture.continueCase).toHaveBeenCalledTimes(1);
  });

  it("refuses a linked mail whose existing admission proves a family other than Access", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    fixture.relayDeps = admission("usage");
    // SAV-99 (Ugo 19/11): no longer left in the agent's name with nobody on it: given back to the team, once, with no mail.
    await expect(wake(input)).resolves.toEqual({ status: "handed_back:out_of_scope" });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "out_of_scope");
    expect(await readCaseByTicket(input.ticketId)).toBeNull();
    expect(fixture.continueCase).not.toHaveBeenCalled();
  });

  it("does not treat an unreadable existing thread as threadless", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    fixture.gmail.mockRejectedValueOnce(Error("synthetic 404"));
    await expect(wake(input)).resolves.toEqual({ status: "read_failed" });
    expect(fixture.threadless).not.toHaveBeenCalled();
  });

  it("reuses the same marker when confirmation of the stored inbound arrives after the first wake", async () => {
    const input = await scheduled();
    const mail = await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    const execution = eq(savIntakeExecutions.messageId, mail.messageId);
    await database.db.update(savIntakeExecutions).set({ state: "running" }).where(execution);
    await expect(wake(input)).resolves.toEqual({ status: "read_failed" });
    expect(await readCaseByTicket(input.ticketId)).toBeNull();
    await database.db.update(savIntakeExecutions).set({ state: "confirmed" }).where(execution);
    await expect(wake(input, DUE + 120_000)).resolves.toEqual({ status: "relayed" });
    expect(fixture.start).toHaveBeenCalledTimes(1);
    expect(fixture.continueCase).toHaveBeenCalledTimes(1);
  });

  it("blocks the original V1 owner shortcut before notification delivery when the switch is on", async () => {
    const ticketId = String(++nextTicket), mail = await storedMail(ticketId);
    liveTicket(ticketId);
    await expect(recordCaseAfterConfirmedIntake(mail.messageId, admission())).resolves.toMatchObject({ owner: "human" });
    expect(fixture.start).not.toHaveBeenCalled();
    const input = await scheduled(ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    expect((await readCaseByTicket(ticketId))?.owner).toBe("agent");
  });

  it("does no handover work with the switch absent, and preserves legacy webhook and V1 relay behavior", async () => {
    const pending = await scheduled();
    fixture.start.mockClear();
    vi.stubEnv("SAV_V2_OWNER_HANDOVER", undefined);
    const ticketId = String(++nextTicket);
    const mail = await storedMail(ticketId);
    expect((await POST(signedRequest([ownerEvent(ticketId)]))).status).toBe(204);
    await fixture.after[0]!();
    expect(fixture.refresh).toHaveBeenCalledExactlyOnceWith(ticketId);
    await expect(processPendingHubspotReceipts()).resolves.toEqual([]);
    await expect(wake(pending)).resolves.toEqual({ status: "off" });
    expect(fixture.start).not.toHaveBeenCalled();
    await expect(recordCaseAfterConfirmedIntake(mail.messageId, admission())).resolves.toMatchObject({ owner: "agent" });
    expect(fixture.gmail).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("SAV-190 (Ugo 03/12): an existing ticket with no owner goes to Setup at the transmission; a person's ticket is never touched", () => {
  const grant = () => { vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", grantedId); vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", grantedHash); };
  function relayDeps(owner: { value: string | null }, assign: (ticketId: string, ownerId: string) => Promise<void>, read?: () => Promise<string | null>): CaseBoundaryDeps {
    const reader = read ?? (async () => owner.value);
    return { ...admission(), readCreatedTicketOwner: reader, claimUnownedTicket: (ticketId, readOwner) => claimUnownedTicket(ticketId, readOwner, { env: process.env, assign }) };
  }

  it("with assign_v2_owner in the authority, a linked ticket with no owner is set to Setup (read, write, read) and the case is the agent's; without it, nothing is read or written", async () => {
    vi.stubEnv("SAV_V2_OWNER_HANDOVER", undefined);
    const owner = { value: null as string | null };
    const assign = vi.fn(async (_ticketId: string, ownerId: string) => { owner.value = ownerId; });
    const ticketId = String(++nextTicket), mail = await storedMail(ticketId);
    // Today's authority (no assign_v2_owner): the case waits exactly as before.
    await expect(recordCaseAfterConfirmedIntake(mail.messageId, relayDeps(owner, assign))).resolves.toMatchObject({ owner: "human" });
    expect(assign).not.toHaveBeenCalled();
    expect(await readCaseByTicket(ticketId)).toMatchObject({ owner: "human", body: { handoff: { reason: "awaiting_v2_attribution" } } });
    grant();
    const reads = vi.fn(async () => owner.value);
    await expect(recordCaseAfterConfirmedIntake(mail.messageId, relayDeps(owner, assign, reads))).resolves.toMatchObject({ owner: "agent" });
    expect(assign).toHaveBeenCalledExactlyOnceWith(ticketId, OWNER);
    // The relay's read, the read just before the write, the read after it.
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(3);
    await expect(recordCaseAfterConfirmedIntake(mail.messageId, relayDeps(owner, assign))).resolves.toMatchObject({ owner: "agent" });
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("never writes a person's ticket, nor a case not admitted, and a person seen just before or after the write keeps the ticket", async () => {
    vi.stubEnv("SAV_V2_OWNER_HANDOVER", undefined);
    grant();
    const assign = vi.fn(async () => {});
    const human = String(++nextTicket), humanMail = await storedMail(human);
    await expect(recordCaseAfterConfirmedIntake(humanMail.messageId, relayDeps({ value: HUMAN }, assign))).resolves.toMatchObject({ owner: "human" });
    const notAdmitted = String(++nextTicket), notAdmittedMail = await storedMail(notAdmitted);
    const refused = relayDeps({ value: null }, assign);
    refused.readAdmissionPolicy = async () => ({ revision: "synthetic-policy", admittedFamilies: ["usage"], qualifiedRules: [], approvedBy: administratorId, approvedAt: new Date(SETTLED_EVENT_AT).toISOString() });
    await expect(recordCaseAfterConfirmedIntake(notAdmittedMail.messageId, refused)).resolves.toMatchObject({ owner: "human" });
    // Empty at the relay's read, a person at the read just before the write: never written.
    const before = String(++nextTicket), beforeMail = await storedMail(before);
    const early: (string | null)[] = [null];
    await expect(recordCaseAfterConfirmedIntake(beforeMail.messageId, relayDeps({ value: null }, assign, async () => early.length ? early.shift()! : HUMAN))).resolves.toMatchObject({ owner: "human" });
    expect(assign).not.toHaveBeenCalled();
    // The window HubSpot leaves open: empty twice, a person after the write. The case is not the agent's.
    const race = String(++nextTicket), raceMail = await storedMail(race);
    const readings: (string | null)[] = [null, null, HUMAN];
    await expect(recordCaseAfterConfirmedIntake(raceMail.messageId, relayDeps({ value: null }, assign, async () => readings.length ? readings.shift()! : HUMAN))).resolves.toMatchObject({ owner: "human" });
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("old stock: a case already waiting for its attribution (recorded by the old code) is taken by the next relay catch-up once the right is granted", async () => {
    vi.stubEnv("SAV_V2_OWNER_HANDOVER", undefined);
    // One owner per ticket: the catch-up also reads the other waiting cases of this file.
    const owners = new Map<string, string>();
    const read = async (id: string) => owners.get(id) ?? null;
    const ticketId = String(++nextTicket), mail = await storedMail(ticketId);
    // The old code: no claim at all.
    await recordCaseAfterConfirmedIntake(mail.messageId, { ...admission(), readCreatedTicketOwner: read });
    expect(await readCaseByTicket(ticketId)).toMatchObject({ owner: "human", body: { handoff: { reason: "awaiting_v2_attribution" } } });
    const assign = vi.fn(async (id: string, ownerId: string) => { owners.set(id, ownerId); });
    grant();
    const outcome = await sweepCaseRelays({ limit: 200, deps: { ...admission(), readCreatedTicketOwner: read,
      claimUnownedTicket: (id, readOwner) => claimUnownedTicket(id, readOwner, { env: process.env, assign }) } });
    expect(outcome).toMatchObject({ failed: {} });
    expect((outcome as { recovered: number }).recovered).toBeGreaterThanOrEqual(1);
    expect(assign).toHaveBeenCalledWith(ticketId, OWNER);
    expect(await readCaseByTicket(ticketId)).toMatchObject({ owner: "agent" });
  });

  it("a person's assignment (relay on, right granted): a person who takes the ticket during the wake keeps it; « owner changed » is never an empty ticket", async () => {
    grant();
    const assign = vi.fn(async () => {});
    fixture.relayDeps = { ...admission(), claimUnownedTicket: (ticketId, readOwner) => claimUnownedTicket(ticketId, readOwner, { env: process.env, assign }) };
    const input = await scheduled();
    await storedMail(input.ticketId);
    // Setup at the wake's first read, a person at the relay's read.
    const crm = liveTicket(input.ticketId, { ownerOnRecheck: HUMAN });
    const { status } = await wake(input);
    expect(status).not.toBe("relayed");
    expect(assign).not.toHaveBeenCalled();
    expect(crm.mock.calls.every(([, init]) => (init?.method ?? "GET") !== "PATCH")).toBe(true);
    expect(await readCaseByTicket(input.ticketId)).not.toMatchObject({ owner: "agent" });
  });

  it("LIMIT kept on purpose (Astra P1-1): HubSpot has no conditional write, so a person between the last read and the PATCH is overwritten; hence no assign_v2_owner in the authority, and without it not one PATCH", async () => {
    // A CRM owner anyone can change, the relay's owner guard on (SAV_V2_OWNER_HANDOVER, beforeEach).
    const crm = { owner: "" as string, source: "CRM_UI", reads: 0 };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const ticketId = new globalThis.URL(url).pathname.split("/").at(-1)!;
      if (init?.method === "PATCH") {
        crm.owner = HUMAN; crm.source = "CRM_UI";  // the person, just before the PATCH lands
        crm.owner = JSON.parse(String(init.body)).properties.hubspot_owner_id; crm.source = "INTEGRATION";
        return Response.json({ id: ticketId });
      }
      crm.reads++;
      return Response.json({ id: ticketId, archived: false, properties: { hubspot_owner_id: crm.owner, hs_pipeline: "0", hs_pipeline_stage: "1", hs_ticket_category: ACCESS },
        propertiesWithHistory: { hubspot_owner_id: [{ timestamp: new Date().toISOString(), sourceType: crm.source, value: crm.owner }] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const deps = (): CaseBoundaryDeps => ({ ...admission(), readCreatedTicketOwner: async () => null,
      claimUnownedTicket: (ticketId, readOwner) => claimUnownedTicket(ticketId, readOwner, { env: process.env }) });
    // Today's authority (no assign_v2_owner): the ticket is read, never written; the case waits.
    const today = String(++nextTicket), todayMail = await storedMail(today);
    await expect(recordCaseAfterConfirmedIntake(todayMail.messageId, deps())).resolves.toMatchObject({ owner: "human" });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(0);
    // With the right: the PATCH replaces the person's assignment. This is the defect the right stays absent for.
    grant();
    const raced = String(++nextTicket), racedMail = await storedMail(raced);
    await recordCaseAfterConfirmedIntake(racedMail.messageId, deps());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    expect(crm.owner).toBe(OWNER);
  });

  it("the write is one HubSpot PATCH of hubspot_owner_id to Setup on that ticket, and nothing else", async () => {
    grant();
    const ticketId = String(++nextTicket);
    const fetchMock = vi.fn(async () => Response.json({ id: ticketId }));
    vi.stubGlobal("fetch", fetchMock);
    const readings: (string | null)[] = [null, OWNER];
    await expect(claimUnownedTicket(ticketId, async () => readings.shift()!, { env: process.env })).resolves.toBe(OWNER);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toMatch(new RegExp(`/crm/v3/objects/tickets/${ticketId}$`));
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ properties: { hubspot_owner_id: OWNER } });
    // A refused write leaves the ticket unowned and the case waiting, logged with a code only.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "synthetic" }, { status: 403 })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(claimUnownedTicket(ticketId, async () => null, { env: process.env })).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith("sav_v2_unowned_claim", { ticketId, outcome: "write_failed", errorCode: "HUBSPOT_HTTP_403" });
  });
});

async function marker(ticketId: string) {
  const [row] = await database.db.select().from(savSyncState).where(eq(savSyncState.key, ownerHandoverMarkerKey(ticketId)));
  return row!;
}

async function withPause<T>(run: () => Promise<T>) {
  await database.db.insert(savSyncState).values({ key: savAgentPauseKey("v2"), cursor: "synthetic-unreadable-pause" });
  try { return await run(); } finally { await database.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("v2"))); }
}

/** Model r6: a change of the agent's pause as the admin writes it (`agent-pause-admin.ts`): the pause row AND its audit row, both dated `atMs`. */
async function pauseAt(level: "running" | "fully_paused", atMs: number) {
  const at = new Date(atMs), setting = { revision: "sav-agent-pause.v1", agent: "intake", level, setBy: "synthetic-admin", setAt: at.toISOString(), reason: "synthetic pause" };
  await database.db.insert(savSyncState).values({ key: savAgentPauseKey("intake"), cursor: encryptSavPayload(setting), status: "active", updatedAt: at })
    .onConflictDoUpdate({ target: savSyncState.key, set: { cursor: encryptSavPayload(setting), updatedAt: at } });
  await database.db.insert(auditLogs).values({ actorEmail: "synthetic-admin@exemple.invalid", action: "sav_agent_pause_set", entityType: "sav_agent_pause", entityId: "intake",
    technicalMetadata: { previousLevel: level === "running" ? "fully_paused" : "running", nextLevel: level, reason: "synthetic pause" }, createdAt: at });
}
const MINUTE = 60_000;
const restrict = () => {
  vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", restrictedId);
  vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", restrictedHash);
};

/** The sweep is global: the owner-handover markers other tests left due are finished, so only these tickets are swept. */
async function parkOtherMarkers(ticketIds: readonly string[]) {
  const others = and(sql`${savSyncState.key} like 'sav-v2-owner-handover:%'`,
    sql`${savSyncState.key} not in (${sql.join(ticketIds.map(id => sql`${ownerHandoverMarkerKey(id)}`), sql`, `)})`);
  await database.db.update(savSyncState).set({ status: "complete", lastError: "outcome:synthetic_parked" })
    .where(and(others, inArray(savSyncState.status, ["pending", "running", "waiting", "failed"])));
  // r9: parked rows of other tests are this code's (stamped), never `main`'s stock to adopt.
  const rows = await database.db.select({ key: savSyncState.key, cursor: savSyncState.cursor }).from(savSyncState).where(others);
  for (const row of rows) await stampOwnerHandover(database.db, row.key);
}

/** SAV-190 r9: a marker as `main` (74aa794f) left it: `main` writes no generation stamp. */
async function asMainStock(ticketId: string) {
  await database.db.delete(savSyncState).where(eq(savSyncState.key, ownerHandoverGenerationKey(ticketId)));
}


/** The hand-over stage the existing sweep would queue for this case: what the executor writes, and its note. */
async function handoffStageOf(caseId: string) {
  for (const [key, value] of Object.entries({ SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: "5", SAV_V2_STAGE_CLOSED: "4",
    SAV_V2_HANDOFF_STAGE: "on", SAV_V2_HANDOFF_STAGE_SINCE: new Date(SETTLED_EVENT_AT - 86_400_000).toISOString() })) vi.stubEnv(key, value);
  const queued = await enqueueHandoffStage({ caseId, policy: { id: policyId, hash: policyHash }, env: () => process.env });
  if (!queued.ok) throw Error(`stage not queued: ${queued.reason}`);
  const [row] = await database.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.replyKey, queued.key));
  const payload = decryptSavPayload<TicketStagePayload>(row!.payloadCiphertext);
  const intent = buildTicketStageIntent(payload.intent, OWNER);
  return { properties: intent.properties, expectedOwnerId: intent.expectedOwnerId, note: payload.smartHandoffNote ?? "" };
}

async function caseRepliesQueued(caseId: string) {
  const rows = await database.db.select({ key: savCaseEffectExecutions.replyKey }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, caseId));
  return rows.filter(row => !row.key.startsWith("case-stage:")).length;
}

async function handedToTeam(ticketId: string, reason = "out_of_capability") {
  const current = (await readCaseByTicket(ticketId))!;
  return (await transitionCaseOwner({ caseId: current.caseId, expectedVersion: current.version, transition: "handoff", actor: { type: "agent" },
    commandKey: `synthetic-handoff.${randomUUID()}`, reason })).case;
}

describe("SAV-190 (Ugo 03/12): an assignment to the Agent SAV is never lost", () => {
  it("waits during a pause without consuming an attempt, then is taken once the pause is lifted", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await withPause(async () => {
      await expect(wake(input)).resolves.toEqual({ status: "paused" });
      await expect(wake(input, DUE + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "paused" });
    });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:paused", completedAt: null });
    expect(fetch).not.toHaveBeenCalled();
    // Not before the recheck delay, then taken: one case, the agent's.
    await expect(wake(input, DUE + OWNER_HANDOVER_WAIT_RECHECK_MS + 1)).resolves.toEqual({ status: "not_due_or_claimed" });
    await expect(wake(input, DUE + 2 * OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "relayed" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "complete", processedCount: 1, lastError: "outcome:relayed" });
    expect(fixture.continueCase).toHaveBeenCalledTimes(1);
  });

  it("waits for a missing right or an authority not yet renewed, then takes the ticket when the right is back", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", restrictedId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", restrictedHash);
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    // A release: the code revision changed, the authority is not renewed yet. Before SAV-190 a failed attempt (5 = lost).
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "b".repeat(40));
    for (let pass = 1; pass <= 6; pass++) await expect(wake(input, DUE + pass * OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "authority_missing" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:authority_missing" });
    // Review Astra point 4: an authority not configured at all in `execute` (id or hash missing) waits too, its 5 attempts kept.
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", undefined);
    for (let pass = 7; pass <= 13; pass++) await expect(wake(input, DUE + pass * OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "authority_missing" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:authority_missing" });
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", CODE_REVISION);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", policyId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", policyHash);
    await expect(wake(input, DUE + 14 * OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "relayed" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "agent" });
  });

  it("Ugo 04/12, model r6: after 1 h of ACTIVE time since the assignment (the pauses of its history NOT counted) goes back to the team with its real cause; paused now, it keeps waiting", async () => {
    expect(OWNER_HANDOVER_MAX_WAIT_MS).toBe(3_600_000);
    const input = await scheduled();
    liveTicket(input.ticketId);
    restrict();
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    // Nothing but the cause is kept: the active time is computed at every check.
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:permission_missing" });
    // A pause of 30 min (20 to 50 min after the assignment) no check saw: not counted.
    await pauseAt("fully_paused", SETTLED_EVENT_AT + 20 * MINUTE);
    await pauseAt("running", SETTLED_EVENT_AT + 50 * MINUTE);
    await expect(wake(input, SETTLED_EVENT_AT + 89 * MINUTE)).resolves.toEqual({ status: "permission_missing" });
    expect(fixture.handBack).not.toHaveBeenCalled();
    // Paused now, the hour over: nothing is handed back while paused; it keeps waiting, never lost.
    await pauseAt("fully_paused", SETTLED_EVENT_AT + 92 * MINUTE);
    await expect(wake(input, SETTLED_EVENT_AT + 95 * MINUTE)).resolves.toEqual({ status: "superseded_or_paused" });
    expect(fixture.handBack).not.toHaveBeenCalled();
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:superseded_or_paused" });
    await pauseAt("running", SETTLED_EVENT_AT + 96 * MINUTE);
    await expect(wake(input, SETTLED_EVENT_AT + 98 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "waited_permission_missing");
    // Model r6: requested, not done: it waits for HubSpot to confirm « Nouveau » (`settleHandBack`).
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", lastError: "waiting:handed_back_waited_permission_missing" });
    expect(fixture.threadless).not.toHaveBeenCalled();
  });

  it("after 1 h, a ticket that already has its case (with mail) goes back to the team for real: « Nouveau », note with the cause; once", async () => {
    const input = await scheduled();
    const mail = await storedMail(input.ticketId);
    // The case the relay recorded, waiting for its V2 owner (nobody on the ticket).
    await recordCaseAfterConfirmedIntake(mail.messageId, { ...admission(), readCreatedTicketOwner: async () => null });
    // Review Astra 04/12: HubSpot is read again before the hand-back (the assignment is still the latest one here).
    liveTicket(input.ticketId);
    const waiting = (await readCaseByTicket(input.ticketId))!;
    expect(waiting.body.handoff?.reason).toBe("awaiting_v2_attribution");
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", restrictedId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", restrictedHash);
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    const expired = SETTLED_EVENT_AT + OWNER_HANDOVER_MAX_WAIT_MS;
    await expect(wake(input, expired - OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "permission_missing" });
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    // The real return, not the ticket-without-case hand-back.
    expect(fixture.handBack).not.toHaveBeenCalled();
    const returned = (await readCaseByTicket(input.ticketId))!;
    expect(returned).toMatchObject({ caseId: waiting.caseId, owner: "human", phase: "handoff_pending", threadIds: [mail.threadId],
      body: { handoff: { reason: "waited_permission_missing" } } });
    const events = await listCaseEvents(returned.caseId);
    expect(events.filter(event => event.detail?.transition === "owner_handover_return").map(event => event.dedupeKey))
      .toEqual([`cmd:owner-handover-return.${input.ticketId}.${SETTLED_EVENT_AT}`]);
    const stage = await handoffStageOf(returned.caseId);
    // Model r6: `main`'s hand-over, « Nouveau » and no owner, written only while Setup has the ticket (`caseTicketStageWrites`).
    expect(stage).toMatchObject({ expectedOwnerId: OWNER, properties: { hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" } });
    expect(stage.note).toContain("pendant 1 h, hors pause");
    expect(stage.note).toContain("Remise à l'équipe demandée : le ticket repasse en « Nouveau », sans propriétaire.");
    expect(await caseRepliesQueued(returned.caseId)).toBe(0);
    // Requested, never handed back twice: the next check only settles it (the stage not confirmed yet, Setup still on the ticket).
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", lastError: "waiting:handed_back_waited_permission_missing" });
    await expect(wake(input, expired + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect((await listCaseEvents(returned.caseId)).filter(event => event.detail?.transition === "owner_handover_return")).toHaveLength(1);
  });

  it("a person assigning again a team case WITHOUT mail: the agent does not start the exchange, the ticket goes back to the team on that case", async () => {
    const input = await scheduled();
    await database.db.insert(savCases).values({ ticketId: input.ticketId, threadIds: [], owner: "human", phase: "handoff_pending", version: 1,
      contractRevision: SAV_CASE_CONTRACT_REVISION, payloadCiphertext: encryptSavPayload({ ...emptyCaseBody(), handoff: { reason: "no_block_match" } }) });
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "handed_back:reattribution_no_thread" });
    expect(fixture.threadless).not.toHaveBeenCalled();
    expect(fixture.handBack).not.toHaveBeenCalled();
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "human", phase: "handoff_pending", threadIds: [], body: { handoff: { reason: "reattribution_no_thread" } } });
  });

  it("old stock (review Astra P1-3): a marker the old code finished on a cause that passes is taken ONCE more, attempts kept, guards intact; never a replay", async () => {
    const lost = await scheduled();
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:paused", completedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(lost.ticketId)));
    await asMainStock(lost.ticketId);
    // Finished for good by the old code (a person took the ticket, a relay done): never reopened.
    const done = await scheduled();
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:owner_changed", completedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(done.ticketId)));
    await asMainStock(done.ticketId);
    const mail = await storedMail(lost.ticketId);
    liveTicket(lost.ticketId);
    // Not by a wake (the claim needs a due marker): only the sweep reopens it.
    await expect(wake(lost, DUE + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "not_due_or_claimed" });
    const deadline = Date.now() + 600_000;
    expect(await sweepDueOwnerHandovers(deadline)).toMatchObject({ adopted: 1, relayed: 1 });
    expect(await readCaseByTicket(lost.ticketId)).toMatchObject({ owner: "agent", threadIds: [mail.threadId] });
    // Same counter, one more attempt (1 -> 2), nothing reset; the other marker as it was.
    expect(await marker(lost.ticketId)).toMatchObject({ status: "complete", processedCount: 2, lastError: "outcome:relayed" });
    expect(await marker(done.ticketId)).toMatchObject({ status: "complete", processedCount: 1, lastError: "outcome:owner_changed" });
    // Once: a second sweep reopens nothing, relays nothing.
    expect(await sweepDueOwnerHandovers(deadline)).toEqual({});
    expect(fixture.continueCase).toHaveBeenCalledTimes(0);
  });

  it("old stock (model r6, no stored counter): a marker waiting since the old code, its assignment days old: the agent tries to take it once more, then it goes back at once", async () => {
    const input = await scheduled();
    liveTicket(input.ticketId);
    restrict();
    // Written by the old code three days ago: the cause only.
    await database.db.update(savSyncState).set({ status: "waiting", processedCount: 0, lastError: "waiting:permission_missing", updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
    await expect(wake(input, DUE + 3 * 86_400_000)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "waited_permission_missing");
  });

  it("relaxes the date bound for an owner assignment only (the poll's floor), the right still read today", async () => {
    const at = new Date(SETTLED_EVENT_AT).toISOString(), key = `hubspot-owner:123:${SETTLED_EVENT_AT}:${OWNER}`;
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", renewedId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", renewedHash);
    // No poll floor held: the authority's dates, as before.
    await expect(readThreadlessAuthority(process.env, "admit_case_hubspot_ticket", at, key)).resolves.toBeNull();
    const floor = SETTLED_EVENT_AT - 86_400_000;
    await database.db.insert(savSyncState).values({ key: OWNER_HANDOVER_POLL_KEY, status: "idle", cursor: JSON.stringify({ v: 1, after: floor, floor, complete: true }) });
    try {
      await expect(readThreadlessAuthority(process.env, "admit_case_hubspot_ticket", at, key)).resolves.toMatchObject({ mailboxId });
      // Never an app ticket, never without the key, never before the floor, never without the right today.
      await expect(readThreadlessAuthority(process.env, "admit_case_hubspot_ticket", at, `hubspot-app-ticket:123:${SETTLED_EVENT_AT}`)).resolves.toBeNull();
      await expect(readThreadlessAuthority(process.env, "admit_case_hubspot_ticket", at)).resolves.toBeNull();
      await expect(readThreadlessAuthority(process.env, "admit_case_hubspot_ticket", new Date(floor - 1).toISOString(), key)).resolves.toBeNull();
      await expect(readThreadlessAuthority(process.env, "send_case_new_thread", at, key)).resolves.toBeNull();
    } finally {
      await database.db.delete(savSyncState).where(eq(savSyncState.key, OWNER_HANDOVER_POLL_KEY));
    }
  });

  it("a person assigning again a ticket the agent gave back: the case returns to the agent, once per assignment", async () => {
    const input = await scheduled();
    const mail = await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const team = await handedToTeam(input.ticketId);
    expect(team).toMatchObject({ owner: "human", phase: "handoff_pending" });
    const againAt = SETTLED_EVENT_AT + 1000;
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: againAt })]);
    liveTicket(input.ticketId, { at: againAt });
    await expect(wake(fixture.start.mock.lastCall![1][0], DUE + 1000)).resolves.toEqual({ status: "relayed" });
    const back = (await readCaseByTicket(input.ticketId))!;
    expect(back).toMatchObject({ caseId: team.caseId, owner: "agent", phase: "queued", threadIds: [mail.threadId] });
    const events = await listCaseEvents(back.caseId);
    expect(events.filter(event => event.detail?.transition === "owner_reattribution")).toHaveLength(1);
    expect(events.filter(event => event.detail?.transition === "v2_attribution").map(event => event.dedupeKey))
      .toEqual([`cmd:v2-attribution.owner-read.${mail.messageId}`, `cmd:v2-attribution.owner-read.${mail.messageId}.reattribution-1`]);
    expect(fixture.continueCase).toHaveBeenCalledTimes(2);
  });

  it("keeps a finance or cancellation case with the team, and stops the back and forth after the limit", async () => {
    const sensitive = await scheduled();
    await storedMail(sensitive.ticketId);
    liveTicket(sensitive.ticketId);
    await expect(wake(sensitive)).resolves.toEqual({ status: "relayed" });
    const kept = await handedToTeam(sensitive.ticketId, "sensitive_family");
    const at = SETTLED_EVENT_AT + 1000;
    await observeSavOwnerHandoverEvents([ownerEvent(sensitive.ticketId, { at })]);
    liveTicket(sensitive.ticketId, { at });
    await expect(wake(fixture.start.mock.lastCall![1][0], DUE + 1000)).resolves.toEqual({ status: "handed_back:reattribution_sensitive" });
    // Review Astra P1-2: the person's assignment is not left in the agent's name. A new hand-over on the same case: « Nouveau », no owner, its reason; 0 mail.
    const returned = (await readCaseByTicket(sensitive.ticketId))!;
    expect(returned).toMatchObject({ caseId: kept.caseId, owner: "human", phase: "handoff_pending", body: { handoff: { reason: "reattribution_sensitive" } } });
    expect(returned.body.handoff?.humanSince).toBeUndefined();
    const stage = await handoffStageOf(returned.caseId);
    expect(stage.properties).toEqual({ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" });
    expect(stage.note).toContain("sensible");
    expect(await caseRepliesQueued(returned.caseId)).toBe(0);

    const looping = await scheduled();
    await storedMail(looping.ticketId);
    liveTicket(looping.ticketId);
    await expect(wake(looping)).resolves.toEqual({ status: "relayed" });
    for (let round = 1; round <= SAV_CASE_MAX_REATTRIBUTIONS + 1; round++) {
      await handedToTeam(looping.ticketId);
      const roundAt = SETTLED_EVENT_AT + round * 1000;
      await observeSavOwnerHandoverEvents([ownerEvent(looping.ticketId, { at: roundAt })]);
      liveTicket(looping.ticketId, { at: roundAt });
      const expected = round <= SAV_CASE_MAX_REATTRIBUTIONS ? "relayed" : "handed_back:reattribution_limit";
      await expect(wake(fixture.start.mock.lastCall![1][0], DUE + round * 1000)).resolves.toEqual({ status: expected });
    }
    expect(await readCaseByTicket(looping.ticketId)).toMatchObject({ owner: "human", phase: "handoff_pending", body: { handoff: { reason: "reattribution_limit" } } });
  });

  it("a reattribution the fresh admission refuses goes back to the team on the same case, with its reason (review Astra P1-2): never kept in the agent's name", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const team = await handedToTeam(input.ticketId);
    const at = SETTLED_EVENT_AT + 1000;
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at })]);
    liveTicket(input.ticketId, { at });
    // The family is no longer admitted: the fresh admission sends it to the team.
    fixture.relayDeps = admission("usage");
    fixture.relayDeps.readAdmissionPolicy = async () => ({ revision: "synthetic-policy", admittedFamilies: ["access"], qualifiedRules: [], approvedBy: administratorId,
      approvedAt: new Date(SETTLED_EVENT_AT).toISOString() });
    await expect(wake(fixture.start.mock.lastCall![1][0], DUE + 1000)).resolves.toEqual({ status: "handed_back:out_of_scope" });
    const after = (await readCaseByTicket(input.ticketId))!;
    expect(after).toMatchObject({ caseId: team.caseId, owner: "human", phase: "handoff_pending", body: { handoff: { reason: "out_of_scope" } } });
    expect((await listCaseEvents(after.caseId)).map(event => event.detail?.transition).filter(Boolean).slice(-2))
      .toEqual(["owner_reattribution", "owner_handover_return"]);
    expect((await handoffStageOf(after.caseId)).properties).toEqual({ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" });
  });
});

describe("SAV-190 2/2: no endless loop and the reconciliation", () => {
  it("ends the loop of an agent case whose ticket a person owns: one human_takeover, then never tried again (old stock: a stop already marked 3 times)", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const agent = (await readCaseByTicket(input.ticketId))!;
    for (let pass = 0; pass < 3; pass++) await markContinuationStop(agent.caseId, "sweep", "ticket_owner_human");
    const { continueCaseAfterCommit } = await vi.importActual<typeof import("./v2-entry")>("./v2-entry");
    const point = vi.fn(async () => ({ status: "skipped", reason: "ticket_owner_human" }));
    await continueCaseAfterCommit(agent.caseId, "sweep", { env: process.env, continuation: point });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ owner: "human", phase: "human_owned" });
    expect(await readContinuationStop(agent.caseId)).toBeNull();
    const after = await listCaseEvents(agent.caseId);
    expect(after.filter(event => event.detail?.transition === "human_takeover")).toEqual([expect.objectContaining({ detail: expect.objectContaining({ reason: "hubspot_owner_human" }) })]);
    // An unverified read (failed, empty) is not a person: the case stays the agent's, marked, tried again.
    const other = await scheduled();
    await storedMail(other.ticketId);
    liveTicket(other.ticketId);
    await wake(other);
    const kept = (await readCaseByTicket(other.ticketId))!;
    await continueCaseAfterCommit(kept.caseId, "sweep", { env: process.env, continuation: async () => ({ status: "skipped", reason: "ticket_owner_unverified" }) });
    expect(await readCaseByTicket(other.ticketId)).toMatchObject({ owner: "agent", version: kept.version });
    expect(await readContinuationStop(kept.caseId)).toMatchObject({ code: "ticket_owner_unverified" });
  });

  it("reconciles every assignment with one issue, gaps first, codes only", async () => {
    const now = new Date(SETTLED_EVENT_AT + 3 * 3_600_000);
    const tickets = ["treated", "waiting", "lost", "fresh", "handed", "superseded"].map(() => String(++nextTicket));
    tickets.forEach(id => testTickets.add(id));
    const row = (ticketId: string, status: string, lastError: string | null, at: number) =>
      ({ key: ownerHandoverMarkerKey(ticketId), cursor: `hubspot-owner:${ticketId}:${at}:${OWNER}`, status, lastError, startedAt: new Date(at), updatedAt: new Date(at) });
    await database.db.insert(savSyncState).values([
      row(tickets[0]!, "complete", "outcome:relayed", SETTLED_EVENT_AT), row(tickets[1]!, "waiting", "waiting:permission_missing", SETTLED_EVENT_AT),
      row(tickets[2]!, "complete", "outcome:paused", SETTLED_EVENT_AT), row(tickets[3]!, "pending", null, now.getTime() - 60_000),
      row(tickets[4]!, "complete", "outcome:human_wait", SETTLED_EVENT_AT),
      // Review Astra r3 (point 3): a later assignment to Setup never observed; Setup still has the ticket.
      row(tickets[5]!, "complete", "outcome:owner_transition_changed", SETTLED_EVENT_AT),
    ]);
    // Markers of this code (r9 stamp): their issue is read; `main`'s are a gap until re-evaluated (test « r9 »).
    for (const ticketId of tickets) await stampOwnerHandover(database.db, ownerHandoverMarkerKey(ticketId));
    const report = await readOwnerHandoverReport({ limit: 200 }, now);
    const mine = report.rows.filter(line => tickets.includes(line.ticketId));
    expect(mine).toEqual([
      ...[{ ticketId: tickets[2], source: "assignment", issue: "gap", code: "paused", ageHours: 3 },
        { ticketId: tickets[5], source: "assignment", issue: "gap", code: "owner_transition_changed", ageHours: 3 }].sort((a, b) => a.ticketId!.localeCompare(b.ticketId!)),
      // Model r6: waiting for 3 active hours, no hand-back requested yet: due (its age is its active time).
      { ticketId: tickets[1], source: "assignment", issue: "due", code: "permission_missing", ageHours: 3 },
      { ticketId: tickets[3], source: "assignment", issue: "in_progress", code: "pending", ageHours: 0 },
      // A finished marker of the code before r6; the hand-back itself is read from the ledger (`source: "handback"`).
      { ticketId: tickets[4], source: "assignment", issue: "team", code: "human_wait", ageHours: 3 },
      { ticketId: tickets[0], source: "assignment", issue: "treated", code: "relayed", ageHours: 3 },
    ]);
    // Review Astra point 7: tickets, not lines; a gap under one hour is not counted yet.
    expect(report.truncated).toBe(false);
    const all = await readOwnerHandoverReport({ limit: 10_000 }, now);
    expect(all.withoutIssueOverOneHour).toBe(ticketsWithoutIssueOverOneHour(all.rows));
    expect(ticketsWithoutIssueOverOneHour(mine)).toBe(3);
    expect(ticketsWithoutIssueOverOneHour([
      { ticketId: "1", issue: "gap", ageHours: 3 }, { ticketId: "1", issue: "gap", ageHours: 5 }, { ticketId: "2", issue: "gap", ageHours: 0 },
      { ticketId: "3", issue: "gap", ageHours: 1 }, { ticketId: "4", issue: "waiting", ageHours: 9 },
    ])).toBe(2);
    expect(JSON.stringify(report)).not.toMatch(/@|Demande/);
    // Model r6 (Ugo 04/12): separate counters with their reasons: open assignments (waiting, due) and hand-backs from the ledger (stage, note, done).
    const empty = { total: 0, reasons: {} };
    expect(assignmentsNotTaken(mine)).toEqual({ waiting: empty, due: { total: 1, reasons: { permission_missing: 1 } }, stageTodo: empty, noteTodo: empty, done: empty, humanTakeover: empty });
    expect(all.notTaken).toEqual(assignmentsNotTaken(all.rows));
    expect(assignmentsNotTaken([
      { source: "handback", issue: "team", code: "waited_permission_missing" }, { source: "handback", issue: "stage_todo", code: "thread_unreadable" },
      { source: "handback", issue: "team", code: "waited_permission_missing" }, { source: "handback", issue: "note_todo", code: "no_block_match" },
      { source: "assignment", issue: "due", code: "handback_unavailable" }, { source: "assignment", issue: "waiting", code: "read_failed" },
      { source: "assignment", issue: "team", code: "handed_back_x" }, { source: "case", issue: "team", code: "y" },
      // Review Astra r6 (point 4): a person took it before the write (nothing written); a hand-back requested, its stage not queued (no ledger row) or queued (one).
      { ticketId: "5", source: "handback", issue: "human_takeover", code: "owner_changed" },
      { ticketId: "6", source: "assignment", issue: "team_requested", code: "handed_back_waited_paused" },
      { ticketId: "7", source: "assignment", issue: "team_requested", code: "handed_back_waited_paused" }, { ticketId: "7", source: "handback", issue: "stage_todo", code: "waited_paused" },
    ])).toEqual({ waiting: { total: 1, reasons: { read_failed: 1 } }, due: { total: 1, reasons: { handback_unavailable: 1 } },
      stageTodo: { total: 3, reasons: { thread_unreadable: 1, waited_paused: 2 } }, noteTodo: { total: 1, reasons: { no_block_match: 1 } },
      done: { total: 2, reasons: { waited_permission_missing: 2 } }, humanTakeover: { total: 1, reasons: { owner_changed: 1 } } });
  });
});

/**
 * Review Astra 04/12 (point 2): the hand-back of an assignment, end to end, on the REAL stage executor (`runCaseTicketStagePass` with the HubSpot stage adapter)
 * against a simulated HubSpot ticket that changes: owner, stage, owner history (newest first), every PATCH recorded. `assign_v2_owner` is absent everywhere.
 */
type Crm = { owner: string | null; stage: string; history: { timestamp: string; sourceType: string; value: string }[]; patches: Record<string, string>[] };
function mutableCrm(ticketId: string, options: { beforePatch?: (assign: (owner: string | null, at: number) => void) => void; patchStatus?: () => number } = {}) {
  const crm: Crm = { owner: OWNER, stage: SAV_HUBSPOT_SUPPORT.stages.new, patches: [],
    history: [{ timestamp: new Date(SETTLED_EVENT_AT).toISOString(), sourceType: "CRM_UI", value: OWNER }] };
  const assign = (owner: string | null, at: number, sourceType = "CRM_UI") => {
    crm.owner = owner;
    crm.history.unshift({ timestamp: new Date(at).toISOString(), sourceType, value: owner ?? "" });
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new globalThis.URL(String(url)).pathname;
    // Other tests' stages are parked (`runStagePass`); anything else here is a call this flow must not make.
    expect(path).toBe(`/crm/v3/objects/tickets/${ticketId}`);
    if (init?.method === "PATCH") {
      options.beforePatch?.(assign);
      const status = options.patchStatus?.() ?? 200;
      if (status !== 200) return Response.json({ message: "synthetic refusal" }, { status });
      const { properties } = JSON.parse(String(init.body)) as { properties: Record<string, string> };
      crm.patches.push(properties);
      if (properties.hs_pipeline_stage) crm.stage = properties.hs_pipeline_stage;
      if ("hubspot_owner_id" in properties) assign(properties.hubspot_owner_id || null, Date.now(), "INTEGRATION");
      return Response.json({ id: ticketId, properties: { hubspot_owner_id: crm.owner, hs_pipeline: "0", hs_pipeline_stage: crm.stage } });
    }
    expect(init?.method ?? "GET").toBe("GET");
    return Response.json({ id: ticketId, archived: false,
      properties: { hubspot_owner_id: crm.owner, hs_pipeline: "0", hs_pipeline_stage: crm.stage, hs_ticket_category: ACCESS },
      propertiesWithHistory: { hubspot_owner_id: crm.history } });
  }));
  return { crm, assign };
}

const stageSwitches = () => {
  for (const [key, value] of Object.entries({ SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: "5", SAV_V2_STAGE_CLOSED: "4", SAV_V2_REPLY_NOTE: "on",
    SAV_V2_HANDOFF_STAGE: "on", SAV_V2_HANDOFF_STAGE_SINCE: new Date(SETTLED_EVENT_AT - 86_400_000).toISOString(),
    SAV_INTAKE_EXECUTION_POLICY_ID: stageId, SAV_INTAKE_EXECUTION_POLICY_SHA256: stageHash })) vi.stubEnv(key, value);
};

/** Queues the case's hand-over stage (the existing sweep's step) and runs ONE pass of the real executor on it. Notes go to a recording fake. */
async function runStagePass(caseId: string, crm: Crm, overrides: Record<string, string> = {}) {
  stageSwitches();
  for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
  await enqueueHandoffStage({ caseId, policy: { id: stageId, hash: stageHash }, env: () => process.env });
  // Only this case's stage is due in this pass: the stages earlier tests left queued (never run) are closed, never run against this ticket.
  await database.db.update(savCaseEffectExecutions).set({ state: "refused", reason: "synthetic-earlier-test" })
    .where(and(sql`${savCaseEffectExecutions.caseId} <> ${caseId}`, sql`${savCaseEffectExecutions.replyKey} like 'case-stage:%'`,
      inArray(savCaseEffectExecutions.state, ["pending", "running", "waiting", "uncertain"])));
  const [row] = await database.db.select().from(savIntakeExecutionPolicies).where(eq(savIntakeExecutionPolicies.id, stageId));
  const notes: EffectIntent[] = [];
  const confirmed = async (_intent: EffectIntent, ack: { id?: string } | null) => ({ confirmed: true, attributed: true, ack: ack ?? undefined });
  await runCaseTicketStagePass({ env: () => process.env, network: fetch, deadlineMs: Date.now() + 60_000, limit: 5, schemaInstalled: async () => true,
    readTicketOwner: async () => crm.owner === OWNER ? "v2" : crm.owner ? "human" : "none",
    context: { runtime: {} as never, policy: decryptSavPayload<ExecutionPolicy>(row!.payloadCiphertext) },
    hubspotNotes: { dispatch: async (intent: EffectIntent) => { notes.push(intent); return { id: String(950_000 + notes.length) }; }, verify: confirmed } });
  const [stage] = await database.db.select().from(savCaseEffectExecutions)
    .where(and(eq(savCaseEffectExecutions.caseId, caseId), sql`${savCaseEffectExecutions.replyKey} like 'case-stage:%:handoff:%'`));
  return { state: stage?.state, notes: notes.filter(note => note.kind === "note_create").map(note => note.text ?? "") };
}

async function reportRow(ticketId: string, now: Date) {
  const report = await readOwnerHandoverReport({ limit: 1000 }, now);
  const mine = report.rows.filter(row => row.ticketId === ticketId);
  return { row: mine.find(row => row.source === "assignment"), handBacks: mine.filter(row => row.source === "handback"), withoutIssue: ticketsWithoutIssueOverOneHour(mine), report };
}

/** A ticket assigned to Setup, its mail relayed into a case waiting for its V2 owner, the right to take it missing: it waits; at `expired` its active hour is over. */
async function waitingOneHour() {
  const input = await scheduled();
  const mail = await storedMail(input.ticketId);
  await recordCaseAfterConfirmedIntake(mail.messageId, { ...admission(), readCreatedTicketOwner: async () => null });
  stageSwitches();
  await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
  await expect(wake(input, SETTLED_EVENT_AT + OWNER_HANDOVER_MAX_WAIT_MS - 1)).resolves.toEqual({ status: "permission_missing" });
  // Past the hour whichever way it is counted (since the assignment here; since the first check in r5), so a test is red on r5 for its defect only.
  return { input, mail, expired: DUE + OWNER_HANDOVER_MAX_WAIT_MS + OWNER_HANDOVER_WAIT_RECHECK_MS };
}
const caseOfTicket = async (ticketId: string) => (await readCaseByTicket(ticketId))!.caseId;

describe("model r6: the hand-back on the real executor, on a CRM that changes (assign_v2_owner absent)", () => {
  it("Setup read: one PATCH « Nouveau » + no owner, the note first; the marker ends only once HubSpot confirmed it, the ledger reports it", async () => {
    const { input, expired } = await waitingOneHour();
    const { crm } = mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(crm.patches).toEqual([]);
    expect((await reportRow(input.ticketId, new Date(expired))).row).toMatchObject({ issue: "team_requested", code: "handed_back_waited_permission_missing", ageHours: 1 });
    const pass = await runStagePass(await caseOfTicket(input.ticketId), crm);
    expect(pass.state).toBe("confirmed");
    expect(crm.patches).toEqual([{ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" }]);
    expect(crm).toMatchObject({ owner: null, stage: SAV_HUBSPOT_SUPPORT.stages.new });
    expect(pass.notes).toHaveLength(1);
    expect(pass.notes[0]).toContain("pendant 1 h, hors pause");
    expect(pass.notes[0]).toContain("Remise à l'équipe demandée");
    await expect(wake(input, expired + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "complete", lastError: "outcome:handed_back_waited_permission_missing" });
    const read = await reportRow(input.ticketId, new Date(expired + OWNER_HANDOVER_WAIT_RECHECK_MS));
    expect(read.row).toMatchObject({ issue: "team" });
    expect(read.handBacks).toEqual([expect.objectContaining({ issue: "team", code: "waited_permission_missing" })]);
    expect(read.withoutIssue).toBe(0);
    expect(await caseRepliesQueued(await caseOfTicket(input.ticketId))).toBe(0);
  });

  it("a later assignment with no webhook seen before the decision: nothing is handed back (the decision's own read)", async () => {
    const before = await waitingOneHour();
    const early = mutableCrm(before.input.ticketId);
    early.assign(OWNER, SETTLED_EVENT_AT + 500);
    await expect(wake(before.input, before.expired)).resolves.toEqual({ status: "owner_transition_changed" });
    expect(await readCaseByTicket(before.input.ticketId)).toMatchObject({ body: { handoff: { reason: "awaiting_v2_attribution" } } });
    expect(early.crm.patches).toEqual([]);
    // Review Astra r3 (point 3): Setup still has the ticket, so the report never says « team ».
    expect((await reportRow(before.input.ticketId, new Date(before.expired + 2 * 3_600_000))).row).toMatchObject({ issue: "gap", code: "owner_transition_changed", ageHours: 2 });
    expect(ticketsWithoutIssueOverOneHour([{ ticketId: "1", issue: "team_requested", ageHours: 1 }, { ticketId: "2", issue: "team_requested", ageHours: 0 },
      { ticketId: "3", issue: "team", ageHours: 9 }, { ticketId: "4", issue: "due", ageHours: 0 }, { ticketId: "5", issue: "stage_todo", ageHours: 1 },
      { ticketId: "6", issue: "note_todo", ageHours: 0 }, { ticketId: "7", issue: "note_todo", ageHours: 2 }])).toBe(4);
  });

  it("review Astra r5 point 1 (`main`, Ugo's answer pending): a person who took the ticket before the executor's read gets nothing (0 PATCH, no note); the marker ends `owner_changed`", async () => {
    const taken = await waitingOneHour();
    const first = mutableCrm(taken.input.ticketId);
    await expect(wake(taken.input, taken.expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    first.assign(HUMAN, Date.now());
    first.crm.stage = SAV_HUBSPOT_SUPPORT.stages.awaitingContact;
    const pass = await runStagePass(await caseOfTicket(taken.input.ticketId), first.crm);
    expect(pass.state).toBe("refused");
    expect([first.crm.patches, pass.notes]).toEqual([[], []]);
    expect(first.crm).toMatchObject({ owner: HUMAN, stage: SAV_HUBSPOT_SUPPORT.stages.awaitingContact });
    await expect(wake(taken.input, taken.expired + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "owner_changed" });
    expect(await marker(taken.input.ticketId)).toMatchObject({ status: "complete", lastError: "outcome:owner_changed" });
    const read = await reportRow(taken.input.ticketId, new Date(taken.expired + 2 * 3_600_000));
    // Review Astra r6 (point 4): nothing written, so a human takeover, never a hand-back « done ».
    expect(read.handBacks).toEqual([expect.objectContaining({ issue: "human_takeover", code: "owner_changed" })]);
    expect(assignmentsNotTaken(read.handBacks)).toMatchObject({ done: { total: 0 }, humanTakeover: { total: 1, reasons: { owner_changed: 1 } } });
    expect(read.withoutIssue).toBe(0);

    // LIMIT kept from `main` (accepted by Ugo): HubSpot has no conditional write; a person assigning the ticket between the executor's read (Setup) and its
    // PATCH is cleared. The window is that one round trip.
    const race = await waitingOneHour();
    const second = mutableCrm(race.input.ticketId, { beforePatch: assign => assign(HUMAN, Date.now()) });
    await expect(wake(race.input, race.expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    await runStagePass(await caseOfTicket(race.input.ticketId), second.crm);
    expect(second.crm.patches).toEqual([{ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" }]);
    expect(second.crm.owner).toBeNull();
  });

  it("review Astra r5 point 1: a V2 hand-over (a sensitive mail) of a ticket a person already has, HIGH priority switched on: ZERO PATCH, no note, exactly as on `main`", async () => {
    vi.stubEnv("SAV_V2_HANDOFF_PRIORITY", "high");
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const kept = await handedToTeam(input.ticketId, "sensitive_family");
    const { crm, assign } = mutableCrm(input.ticketId);
    assign(HUMAN, SETTLED_EVENT_AT + 500);
    crm.stage = SAV_HUBSPOT_SUPPORT.stages.awaitingContact;
    const pass = await runStagePass(kept.caseId, crm, { SAV_V2_HANDOFF_PRIORITY: "high" });
    expect(pass.state).toBe("refused");
    expect([crm.patches, pass.notes]).toEqual([[], []]);
    expect(crm).toMatchObject({ owner: HUMAN, stage: SAV_HUBSPOT_SUPPORT.stages.awaitingContact });
  });

  it("a PATCH HubSpot refuses writes nothing and stays « requested » (the ledger says « stage to do »); the next pass confirms it", async () => {
    const { input, expired } = await waitingOneHour();
    let refuse = true;
    const { crm } = mutableCrm(input.ticketId, { patchStatus: () => refuse ? 403 : 200 });
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const caseId = await caseOfTicket(input.ticketId);
    expect((await runStagePass(caseId, crm)).state).not.toBe("confirmed");
    expect(crm).toMatchObject({ owner: OWNER, patches: [] });
    const pending = await reportRow(input.ticketId, new Date(expired));
    expect(pending.row).toMatchObject({ issue: "team_requested" });
    expect(pending.handBacks).toEqual([expect.objectContaining({ issue: "stage_todo", code: "waited_permission_missing" })]);
    refuse = false;
    expect((await runStagePass(caseId, crm)).state).toBe("confirmed");
    expect(crm).toMatchObject({ owner: null, stage: SAV_HUBSPOT_SUPPORT.stages.new });
    expect(crm.patches).toEqual([{ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" }]);
    expect((await reportRow(input.ticketId, new Date(expired))).handBacks).toEqual([expect.objectContaining({ issue: "team" })]);
  });

  it("sensitive -> 1 h -> assigned again: the sensitive reason survives the hand-back, the ticket goes back to the team, 0 send", async () => {
    const input = await scheduled();
    await storedMail(input.ticketId);
    liveTicket(input.ticketId);
    await expect(wake(input)).resolves.toEqual({ status: "relayed" });
    const kept = await handedToTeam(input.ticketId, "sensitive_family");
    // A person gives it to Setup; the right to take it is missing; 1 h of active time later it goes back to the team with the wait's reason.
    const firstAt = SETTLED_EVENT_AT + 1000;
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: firstAt })]);
    const first = fixture.start.mock.lastCall![1][0];
    stageSwitches();
    await expect(wake(first, DUE + 1000)).resolves.toEqual({ status: "permission_missing" });
    const { crm, assign } = mutableCrm(input.ticketId);
    assign(OWNER, firstAt);
    await expect(wake(first, firstAt + OWNER_HANDOVER_MAX_WAIT_MS - 1)).resolves.toEqual({ status: "permission_missing" });
    await expect(wake(first, firstAt + OWNER_HANDOVER_MAX_WAIT_MS + OWNER_HANDOVER_WAIT_RECHECK_MS)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ caseId: kept.caseId, body: { handoff: { reason: "waited_permission_missing" } } });
    expect((await runStagePass(kept.caseId, crm)).state).toBe("confirmed");
    expect(crm.owner).toBeNull();
    // A person gives it to Setup again, the right now granted: the earlier sensitive hand-over still refuses it.
    const againAt = SETTLED_EVENT_AT + 2000;
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: againAt })]);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", policyId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", policyHash);
    liveTicket(input.ticketId, { at: againAt });
    fixture.continueCase.mockClear();
    await expect(wake(fixture.start.mock.lastCall![1][0], DUE + 2000)).resolves.toEqual({ status: "handed_back:reattribution_sensitive" });
    expect(await readCaseByTicket(input.ticketId)).toMatchObject({ caseId: kept.caseId, owner: "human", phase: "handoff_pending" });
    expect(await caseRepliesQueued(kept.caseId)).toBe(0);
    expect(fixture.continueCase).not.toHaveBeenCalled();
    // Gmail is only read (the thread's end), never written to.
    expect(fixture.gmail.mock.calls.every(([, path]) => /^threads\/[^/]+\?format=metadata/.test(String(path)))).toBe(true);
  });
});

/** Several tickets assigned to Setup by a person (at SETTLED_EVENT_AT unless scheduled later); `unreadable()` true: every HubSpot read throws (a network error). */
function liveTickets(ticketIds: readonly string[], unreadable: () => boolean = () => false, assignedAt: (ticketId: string) => number = () => SETTLED_EVENT_AT) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (unreadable()) throw Error("synthetic network error");
    const ticketId = new globalThis.URL(url).pathname.split("/").at(-1)!;
    expect(ticketIds).toContain(ticketId);
    expect(init?.method ?? "GET").toBe("GET");
    return Response.json({ id: ticketId, archived: false, properties: { hubspot_owner_id: OWNER, hs_pipeline: "0", hs_pipeline_stage: "1", hs_ticket_category: ACCESS },
      propertiesWithHistory: { hubspot_owner_id: [{ timestamp: new Date(assignedAt(ticketId)).toISOString(), sourceType: "CRM_UI", value: OWNER }] } });
  }));
}
/** A ticket assigned to Setup by a person at `at` (a real past time: the webhook refuses a future one). */
async function scheduledAt(at: number) {
  const ticketId = String(++nextTicket);
  await observeSavOwnerHandoverEvents([ownerEvent(ticketId, { at })]);
  return fixture.start.mock.lastCall![1][0] as OwnerHandoverTransition;
}

describe("model r6 (review Astra r4 and r5): the active time is computed, never stored; a hand-back is never lost and always visible", () => {
  it("review Astra r4 point 2: 58 active min, a read error at 60, readable at 62: handed back at 62 (not 122); nothing is reset (nothing is stored)", async () => {
    const input = await scheduled();
    let unreadable = false;
    liveTickets([input.ticketId], () => unreadable);
    restrict();
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    await expect(wake(input, SETTLED_EVENT_AT + 58 * MINUTE)).resolves.toEqual({ status: "permission_missing" });
    unreadable = true;
    // The hour is over: the hand-back's HubSpot read fails; it waits (never `failed`), its attempt given back.
    await expect(wake(input, SETTLED_EVENT_AT + 60 * MINUTE)).resolves.toEqual({ status: "read_failed" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0, lastError: "waiting:read_failed" });
    expect(fixture.handBack).not.toHaveBeenCalled();
    unreadable = false;
    await expect(wake(input, SETTLED_EVENT_AT + 62 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "waited_permission_missing");
  });

  it("review Astra r4 point 2: six read errors in a row after the hour: the ticket goes back as soon as HubSpot is readable; a `failed` marker of the old code is taken back", async () => {
    const input = await scheduled();
    let unreadable = true;
    liveTickets([input.ticketId], () => unreadable);
    restrict();
    for (let check = 0; check < 6; check++) {
      await expect(wake(input, SETTLED_EVENT_AT + (60 + 2 * check) * MINUTE)).resolves.toEqual({ status: "read_failed" });
      expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", processedCount: 0 });
    }
    unreadable = false;
    await expect(wake(input, SETTLED_EVENT_AT + 72 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    // A marker the code before r5 left `failed` after five errors is taken back by the sweep, as a waiting one (its counter untouched).
    const old = await scheduled();
    await database.db.update(savSyncState).set({ status: "failed", processedCount: 5, lastError: "owner_handover_read_or_relay_failed", completedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(old.ticketId)));
    await asMainStock(old.ticketId);
    await parkOtherMarkers([old.ticketId]);
    liveTickets([old.ticketId]);
    expect(await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(DUE))).toMatchObject({ adopted: 1, permission_missing: 1 });
    expect(await marker(old.ticketId)).toMatchObject({ status: "waiting", processedCount: 5, lastError: "waiting:permission_missing" });
  });

  it("point 7 (Ugo 04/12, choice 1) and review Astra r4 point 4: no case and no right to open one: `due`, counted in withoutIssueOverOneHour and notTaken.due; the team takes it by hand", async () => {
    const input = await scheduled();
    liveTickets([input.ticketId]);
    fixture.handBack.mockResolvedValue({ status: "unavailable" });
    restrict();
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    await expect(wake(input, SETTLED_EVENT_AT + 60 * MINUTE)).resolves.toEqual({ status: "handback_unavailable" });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "waited_permission_missing");
    const read = await reportRow(input.ticketId, new Date(SETTLED_EVENT_AT + 60 * MINUTE));
    expect(read.row).toMatchObject({ issue: "due", code: "handback_unavailable" });
    expect(read.withoutIssue).toBe(1);
    expect(read.report.notTaken.due.reasons.handback_unavailable).toBeGreaterThanOrEqual(1);
    // Tried again on every check; done once possible.
    fixture.handBack.mockResolvedValue({ status: "human_wait", caseId: randomUUID(), reason: "waited_permission_missing" });
    await expect(wake(input, SETTLED_EVENT_AT + 62 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(fixture.handBack).toHaveBeenCalledTimes(2);
  });

  it("review Astra r5 point 2: the scheduled sweep every 5 min, a pause from 59 to 61: 63 active min at the pass of 65, handed back THERE (not at 70)", async () => {
    const input = await scheduled();
    await parkOtherMarkers([input.ticketId]);
    liveTickets([input.ticketId]);
    restrict();
    const backAt: number[] = [];
    for (let tick = 1; tick <= 14; tick++) {
      const at = SETTLED_EVENT_AT + tick * 5 * MINUTE + 10_000;
      if (at >= SETTLED_EVENT_AT + 59 * MINUTE && at < SETTLED_EVENT_AT + 61 * MINUTE + 5 * MINUTE && backAt.length === 0) {
        // The admin's pause and its lift, each written when it happens (the sweep of 60 sees the pause).
        if (at < SETTLED_EVENT_AT + 61 * MINUTE) await pauseAt("fully_paused", SETTLED_EVENT_AT + 59 * MINUTE);
        else await pauseAt("running", SETTLED_EVENT_AT + 61 * MINUTE);
      }
      fixture.handBack.mockClear();
      await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(at));
      if (fixture.handBack.mock.calls.length) backAt.push(tick * 5);
    }
    expect(backAt).toEqual([65]);
  });

  it("cadence by the scheduled sweep (every 5 min, 5 new + 5 waiting): 7 waiting tickets all go back between 60 and 70 active min, none starved by new ones", async () => {
    const inputs = [];
    for (let i = 0; i < 7; i++) inputs.push(await scheduled());
    const waitingIds = inputs.map(input => input.ticketId), ids = [...waitingIds];
    const assigned = new Map<string, number>(waitingIds.map(id => [id, SETTLED_EVENT_AT]));
    await parkOtherMarkers(ids);
    liveTickets(ids, () => false, id => assigned.get(id) ?? SETTLED_EVENT_AT);
    restrict();
    const backAt = new Map<string, number>();
    for (let tick = 0; tick <= 16; tick++) {
      const at = DUE + tick * 5 * MINUTE;
      // Around the hour, 5 NEW assignments (made now) arrive before every pass: they never take the waiting ones' places.
      if (tick >= 11 && tick <= 14) for (let i = 0; i < 5; i++) {
        const fresh = await scheduledAt(Date.now() - OWNER_HANDOVER_WAIT_RECHECK_MS);
        ids.push(fresh.ticketId);
        assigned.set(fresh.ticketId, Date.parse(fresh.observedAt));
      }
      fixture.handBack.mockClear();
      await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(at));
      for (const [input] of fixture.handBack.mock.calls as [OwnerHandoverTransition][]) if (!backAt.has(input.ticketId)) backAt.set(input.ticketId, (at - SETTLED_EVENT_AT) / MINUTE);
    }
    for (const id of waitingIds) {
      expect(backAt.get(id)).toBeGreaterThanOrEqual(60);
      expect(backAt.get(id)).toBeLessThanOrEqual(70);
    }
  });

  it("review Astra r5 point 3: the new-thread switch off at 60 (`handback_off`) only postpones; switched back at 70, the ticket goes back", async () => {
    const input = await scheduled();
    liveTickets([input.ticketId]);
    restrict();
    fixture.handBack.mockResolvedValueOnce({ status: "off" });
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    await expect(wake(input, DUE + 60 * MINUTE)).resolves.toEqual({ status: "handback_off" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", lastError: "waiting:handback_off" });
    await expect(wake(input, DUE + 70 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(fixture.handBack).toHaveBeenCalledTimes(2);
  });

  it("review Astra r5 point 3: a claim interrupted at its 6th attempt (`running`, lease expired) is taken back by the sweep, its attempts never a limit", async () => {
    const input = await scheduled();
    await parkOtherMarkers([input.ticketId]);
    liveTickets([input.ticketId]);
    restrict();
    await database.db.update(savSyncState).set({ status: "running", processedCount: 6, lastError: "waiting:permission_missing", updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
    expect(await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(SETTLED_EVENT_AT + 70 * MINUTE)))
      .toMatchObject({ "handed_back:waited_permission_missing": 1 });
    expect(fixture.handBack).toHaveBeenCalledExactlyOnceWith(input, "waited_permission_missing");
  });

  it("review Astra r5 point 4: the stage not written 59 min after the request: counted; the note switched off: « note to do »; a webhook replacing the marker erases nothing", async () => {
    // The stage never written (switched off, held): the assignment's active time is over the hour, the ticket is counted.
    const held = await waitingOneHour();
    mutableCrm(held.input.ticketId);
    await expect(wake(held.input, held.expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const late = await reportRow(held.input.ticketId, new Date(held.expired + 59 * MINUTE));
    expect(late.row).toMatchObject({ issue: "team_requested", ageHours: 2 });
    expect(late.withoutIssue).toBe(1);

    // Review Astra r6 (point 4): the stage not even queued (stages switched off when it was requested): counted in « stage to do » too.
    expect(assignmentsNotTaken([late.row!, ...late.handBacks]).stageTodo).toEqual({ total: 1, reasons: { waited_permission_missing: 1 } });

    // A real hand-back (1 PATCH, 1 note): HubSpot's webhook of the owner cleared replaces the marker; the hand-back is still read from the ledger, once, « done ».
    const done = await waitingOneHour();
    const { crm } = mutableCrm(done.input.ticketId);
    await expect(wake(done.input, done.expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const pass = await runStagePass(await caseOfTicket(done.input.ticketId), crm);
    expect([pass.state, pass.notes.length, crm.patches.length]).toEqual(["confirmed", 1, 1]);
    await observeSavOwnerHandoverEvents([ownerEvent(done.input.ticketId, { at: Date.now() - 1000, owner: "" })]);
    expect(await marker(done.input.ticketId)).toMatchObject({ status: "ignored" });
    const later = await reportRow(done.input.ticketId, new Date(done.expired + 2 * 3_600_000));
    expect(later.handBacks).toEqual([expect.objectContaining({ issue: "team", code: "waited_permission_missing" })]);
    expect(assignmentsNotTaken(later.handBacks).done).toEqual({ total: 1, reasons: { waited_permission_missing: 1 } });
  });
});

describe("review Astra r6: a switch off only postpones, the note is never left behind, the counters say what was written", () => {
  /** The real threadless entry AND the real hand-back (no double), as Astra's probes run them. */
  async function realEntry() {
    const actual = await vi.importActual<typeof import("./threadless-entry")>("./threadless-entry");
    fixture.handBack.mockImplementation(actual.handBackOwnerHandoverTicket);
    await database.db.insert(savSyncState).values({ key: "sav-case-schema-v10", status: "installed" }).onConflictDoUpdate({ target: savSyncState.key, set: { status: "installed" } });
    stageSwitches();
    vi.stubEnv("SAV_CASE_EFFECTS", "supervised");
  }

  it("point 3a: SAV_V2_NEW_THREAD off at the hour on the real entry: a REPORT (waiting), never complete/outcome:off; switched back on, a new attempt opens the case", async () => {
    const input = await scheduled();
    await realEntry();
    liveTicket(input.ticketId);
    restrict();
    await expect(wake(input)).resolves.toEqual({ status: "permission_missing" });
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", policyId);
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", policyHash);
    vi.stubEnv("SAV_V2_NEW_THREAD", "off");
    // The right is back, the entry switched off: the take waits; the hour is over, the real hand-back is switched off too: it waits.
    const off = await wake(input, DUE + 60 * MINUTE);
    expect(["new_thread_off", "handback_off"]).toContain(off.status);
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", completedAt: null });
    expect((await marker(input.ticketId)).lastError).not.toMatch(/outcome:off/);
    expect(await readCaseByTicket(input.ticketId)).toBeNull();
    // Before the hour, the entry switched off is a wait of its own.
    const early = await scheduled();
    liveTicket(early.ticketId);
    await expect(wake(early, DUE + MINUTE)).resolves.toEqual({ status: "new_thread_off" });
    expect(await marker(early.ticketId)).toMatchObject({ status: "waiting", lastError: "waiting:new_thread_off" });
    // Switched back on at 70: the scheduled sweep takes the marker again and the REAL entry is tried again (no longer `off`). Here the admission's own right
    // is not granted in this database, so the entry is `unavailable` and the real hand-back too: still waiting, counted « due » (point 7, choice 1).
    vi.stubEnv("SAV_V2_NEW_THREAD", "on");
    await parkOtherMarkers([input.ticketId]);
    liveTicket(input.ticketId);
    fixture.threadless.mockClear();
    const pass = await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(DUE + 70 * MINUTE));
    expect(fixture.threadless).toHaveBeenCalledTimes(1);
    expect(await fixture.threadless.mock.results[0]!.value).not.toEqual({ status: "off" });
    expect(pass).toEqual({ handback_unavailable: 1 });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting", lastError: "waiting:handback_unavailable", completedAt: null });
    expect((await reportRow(input.ticketId, new Date(DUE + 70 * MINUTE))).row).toMatchObject({ issue: "due" });
  });

  it("point 3b: SAV_V2_REPLY_NOTE off: the stage is HELD with its note (0 PATCH, Setup kept, « stage to do »); switched on, note then stage, one PATCH; done only then", async () => {
    const { input, expired } = await waitingOneHour();
    const { crm } = mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const caseId = await caseOfTicket(input.ticketId);
    const off = await runStagePass(caseId, crm, { SAV_V2_REPLY_NOTE: "off" });
    expect(off.state).not.toBe("confirmed");
    expect([off.notes, crm.patches, crm.owner]).toEqual([[], [], OWNER]);
    // Not done: the marker keeps waiting, the ledger says « stage to do ».
    await expect(wake(input, expired + 2 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "waiting" });
    const pending = await reportRow(input.ticketId, new Date(expired + 2 * MINUTE));
    expect(pending.handBacks).toEqual([expect.objectContaining({ issue: "stage_todo" })]);
    // Switched back on: the note is written, then « Nouveau » once.
    const on = await runStagePass(caseId, crm, { SAV_V2_REPLY_NOTE: "on" });
    expect([on.state, on.notes.length]).toEqual(["confirmed", 1]);
    expect(crm.patches).toEqual([{ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" }]);
    await expect(wake(input, expired + 4 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(await marker(input.ticketId)).toMatchObject({ status: "complete" });
    const read = await reportRow(input.ticketId, new Date(expired + 70 * MINUTE));
    expect(read.handBacks).toEqual([expect.objectContaining({ issue: "team" })]);
  });

  it("point 3b: the note's right missing (append_case_note): the stage of a hand-back is held too, never written without its note", async () => {
    const { input, expired } = await waitingOneHour();
    const { crm } = mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    // The authority read at the note's plan is the configured one: a policy with the stage's right and without the note's.
    const pass = await runStagePass(await caseOfTicket(input.ticketId), crm, { SAV_INTAKE_EXECUTION_POLICY_ID: noNoteId, SAV_INTAKE_EXECUTION_POLICY_SHA256: noNoteHash });
    expect(pass.state).not.toBe("confirmed");
    expect([pass.notes, crm.patches, crm.owner]).toEqual([[], [], OWNER]);
    // Review Astra r7 (point 4): the report says why it is held, not the hand-back's first reason.
    expect((await reportRow(input.ticketId, new Date(expired + 5 * MINUTE))).handBacks).toEqual([expect.objectContaining({ issue: "stage_todo", code: "HOLD_NOTE_NOT_GRANTED" })]);
  });

  it("r8 (review Astra r7, point 3): a person takes the ticket while the stage waits for its note: theirs (0 PATCH, 0 note), counted humanTakeover, never « stage to do » nor late", async () => {
    const { input, expired } = await waitingOneHour();
    const { crm, assign } = mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const caseId = await caseOfTicket(input.ticketId);
    expect((await runStagePass(caseId, crm, { SAV_V2_REPLY_NOTE: "off" })).state).not.toBe("confirmed");
    assign(HUMAN, Date.now());
    await observeSavOwnerHandoverEvents([ownerEvent(input.ticketId, { at: Date.now(), owner: HUMAN })]);
    const pass = await runStagePass(caseId, crm, { SAV_V2_REPLY_NOTE: "off" });
    expect([pass.state, crm.owner, crm.patches.length, pass.notes.length]).toEqual(["refused", HUMAN, 0, 0]);
    const read = await reportRow(input.ticketId, new Date(expired + 72 * MINUTE));
    expect(assignmentsNotTaken(read.handBacks)).toMatchObject({ stageTodo: { total: 0 }, done: { total: 0 }, humanTakeover: { total: 1, reasons: { owner_changed: 1 } } });
    expect(read.withoutIssue).toBe(0);
  });

  it("r8 (review Astra r7, point 1) old stock of `main`: SAV_V2_NEW_THREAD off, main ended the assignment `complete/outcome:off` after one attempt; switched on, the sweep tries the real entry again", async () => {
    const input = await scheduled();
    liveTicket(input.ticketId);
    // Exactly what `main` (74aa794f) writes for an entry switched off: its run returns `off` and finishes the marker (Astra's probe on main's code:
    // `/private/tmp/astra190r7.SRTiNU/main.log`).
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:off", completedAt: new Date(DUE), updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
    await asMainStock(input.ticketId);
    await parkOtherMarkers([input.ticketId]);
    vi.stubEnv("SAV_V2_NEW_THREAD", "on");
    fixture.threadless.mockClear();
    const pass = await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(DUE + 70 * MINUTE));
    expect(pass).toMatchObject({ adopted: 1 });
    expect(fixture.threadless).toHaveBeenCalledExactlyOnceWith(input);
    expect((await marker(input.ticketId)).lastError).not.toBe("outcome:off");
  });
});

/**
 * SAV-190 r9 (review Astra r8, stopping rule): the new code never trusts a state `main` (74aa794f) left unfinished. Each state below is one `main` writes
 * (its own markers: claimed, retried, failed, finished on a cause that passes, on `off`, on `human_wait`, its lease lost). Written by `main` = a state this
 * code did not stamp: here, the row rewritten after this code's last write, exactly as `main` overwrites it.
 */
describe("r9: everything `main` left unfinished is re-evaluated once, from zero", () => {
  const MAIN_STATES = [
    { status: "pending", processedCount: 0, lastError: null }, { status: "pending", processedCount: 3, lastError: "owner_handover_read_or_relay_failed" },
    { status: "running", processedCount: 2, lastError: null }, { status: "failed", processedCount: 5, lastError: "owner_handover_read_or_relay_failed" },
    { status: "complete", processedCount: 1, lastError: null }, { status: "complete", processedCount: 1, lastError: "outcome:paused" },
    { status: "complete", processedCount: 5, lastError: "outcome:off" }, { status: "complete", processedCount: 1, lastError: "outcome:human_wait" },
    { status: "complete", processedCount: 2, lastError: "outcome:authority_missing" },
  ] as const;

  it("generic: every unfinished state of 74aa794f is adopted ONCE, its counter kept, evaluated by the r8 rules; a second sweep adopts nothing", async () => {
    const tickets: { input: OwnerHandoverTransition; state: (typeof MAIN_STATES)[number] }[] = [];
    for (const state of MAIN_STATES) {
      const input = await scheduled();
      await database.db.update(savSyncState).set({ ...state, completedAt: state.status === "complete" ? new Date(DUE) : null, updatedAt: new Date(DUE) })
        .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
      tickets.push({ input, state });
    }
    // Finished for good by `main` (a person took it, the agent took it): never adopted.
    const finished = await scheduled();
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:owner_changed", completedAt: new Date(DUE), updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(finished.ticketId)));
    await parkOtherMarkers([...tickets.map(ticket => ticket.input.ticketId), finished.ticketId]);
    liveTickets(tickets.map(ticket => ticket.input.ticketId));
    const before = (await readOwnerHandoverReport({ limit: 1000 }, new Date(DUE + 70 * MINUTE))).rows.filter(row => tickets.some(ticket => ticket.input.ticketId === row.ticketId));
    // Before its re-evaluation, a state of `main` is never read for its meaning: a gap (never « team », never « treated »).
    expect(new Set(before.map(row => `${row.issue}:${row.code}`))).toEqual(new Set(["gap:legacy_not_reevaluated"]));
    const adopted: number[] = [];
    for (let pass = 0; pass < 4; pass++) {
      const counts = await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(DUE + (70 + pass) * MINUTE));
      adopted.push(counts.adopted ?? 0);
    }
    expect(adopted.reduce((sum, count) => sum + count, 0)).toBe(MAIN_STATES.length);
    expect(adopted.at(-1)).toBe(0);
    for (const { input, state } of tickets) {
      const row = await marker(input.ticketId);
      // Re-evaluated by the r8 rules (the real entry tried, here switched off; past the active hour, handed back to the team), never left on `main`'s
      // state; its counter never reset; at most one hand-back.
      expect(row.lastError).toMatch(/^waiting:(new_thread_off|handed_back_waited_new_thread_off)$/);
      expect(row.processedCount).toBeGreaterThanOrEqual(state.processedCount);
      expect(fixture.threadless.mock.calls.filter(([call]) => call.ticketId === input.ticketId).length).toBeGreaterThanOrEqual(1);
      expect(fixture.handBack.mock.calls.filter(([call]) => call.ticketId === input.ticketId).length).toBeLessThanOrEqual(1);
    }
    expect(await marker(finished.ticketId)).toMatchObject({ status: "complete", lastError: "outcome:owner_changed", processedCount: 1 });
  }, 60_000);

  it("generic, hand-back of `main` planned and never sent (HIGH, note off): 0 call as queued; the re-evaluation cancels it and hands back by the r8 rules (note first, one PATCH, never HIGH), once", async () => {
    vi.stubEnv("SAV_V2_HANDOFF_PRIORITY", "high");
    const { input, expired } = await waitingOneHour();
    const { crm } = mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const caseId = await caseOfTicket(input.ticketId);
    // What `main` leaves: its stage queued in its format (no generation, no `ownerHandBack`), its effect planned with main's intent (HIGH at dispatch,
    // as Astra's probe on main's own driver, `/private/tmp/astra190r8.5Cvgvh/advanced.log`), the assignment `complete/outcome:human_wait`.
    stageSwitches();
    vi.stubEnv("SAV_V2_HANDOFF_PRIORITY", "high");
    await enqueueHandoffStage({ caseId, policy: { id: stageId, hash: stageHash }, env: () => process.env });
    const [queued] = await database.db.select().from(savCaseEffectExecutions)
      .where(and(eq(savCaseEffectExecutions.caseId, caseId), sql`${savCaseEffectExecutions.replyKey} like 'case-stage:%:handoff:%'`));
    const { ownerHandBack, generation, ...mainPayload } = decryptSavPayload<TicketStagePayload>(queued!.payloadCiphertext);
    expect([ownerHandBack, generation]).toEqual([true, 9]);
    await database.db.update(savCaseEffectExecutions).set({ payloadCiphertext: encryptSavPayload(mainPayload) }).where(eq(savCaseEffectExecutions.id, queued!.id));
    const mainIntent = buildTicketStageIntent(mainPayload.intent, OWNER);
    expect(mainIntent).not.toHaveProperty("keepPriority");
    await database.db.insert(savIntakeEffects).values({ businessKey: mainIntent.key, executionId: queued!.id, kind: "ticket_stage", permission: SAV_CASE_EFFECT_PERMISSIONS.stage,
      state: "planned", intentHash: intakeRuntimeHash(mainIntent), intentCiphertext: encryptSavPayload(mainIntent) });
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:human_wait", completedAt: new Date(DUE), updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
    // 1. The executor never runs it as queued, note on or off: 0 note, 0 PATCH, Setup kept.
    for (const note of ["off", "on"]) {
      const held = await runStagePass(caseId, crm, { SAV_V2_REPLY_NOTE: note });
      expect([held.notes, crm.patches, crm.owner]).toEqual([[], [], OWNER]);
    }
    // 2. The sweep adopts the assignment once: `main`'s stage cancelled (its effect never dispatched), the ticket handed back again on the case.
    await parkOtherMarkers([input.ticketId]);
    const pass = await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(expired + 5 * MINUTE));
    expect(pass).toMatchObject({ adopted: 1, "handed_back:waited_permission_missing": 1 });
    const [cancelled] = await database.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, queued!.id));
    expect([cancelled!.state, cancelled!.reason]).toEqual(["refused", "SAV_TICKET_STAGE_CANCELLED_LEGACY_REEVALUATED"]);
    const [effect] = await database.db.select().from(savIntakeEffects).where(eq(savIntakeEffects.executionId, queued!.id));
    expect([effect!.state, effect!.dispatchedAt]).toEqual(["planned", null]);
    // 3. The hand-back of this code: the note first, then « Nouveau » with no owner, ONE PATCH, never the priority.
    const done = await runStagePass(caseId, crm);
    expect(done.notes).toHaveLength(1);
    expect(crm.patches).toEqual([{ hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" }]);
    // 4. Once: the next sweeps adopt nothing and write nothing more; the report counts the hand-back done, from the re-evaluation.
    await expect(wake(input, expired + 10 * MINUTE)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    expect(await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(expired + 20 * MINUTE))).not.toHaveProperty("adopted");
    await runStagePass(caseId, crm);
    expect(crm.patches).toHaveLength(1);
    const read = await reportRow(input.ticketId, new Date(expired + 70 * MINUTE));
    expect(read.row).toMatchObject({ issue: "team" });
    expect(assignmentsNotTaken(read.handBacks)).toMatchObject({ done: { total: 1 }, stageTodo: { total: 0 } });
  });

  it("a hand-back stage `main` already SENT (its effect dispatched) is only verified: never cancelled, never planned a second time", async () => {
    const { input, expired } = await waitingOneHour();
    mutableCrm(input.ticketId);
    await expect(wake(input, expired)).resolves.toEqual({ status: "handed_back:waited_permission_missing" });
    const caseId = await caseOfTicket(input.ticketId);
    stageSwitches();
    await enqueueHandoffStage({ caseId, policy: { id: stageId, hash: stageHash }, env: () => process.env });
    const [queued] = await database.db.select().from(savCaseEffectExecutions)
      .where(and(eq(savCaseEffectExecutions.caseId, caseId), sql`${savCaseEffectExecutions.replyKey} like 'case-stage:%:handoff:%'`));
    const { ownerHandBack, generation, ...mainPayload } = decryptSavPayload<TicketStagePayload>(queued!.payloadCiphertext);
    expect([ownerHandBack, generation]).toEqual([true, 9]);
    await database.db.update(savCaseEffectExecutions).set({ state: "uncertain", payloadCiphertext: encryptSavPayload(mainPayload) }).where(eq(savCaseEffectExecutions.id, queued!.id));
    const mainIntent = buildTicketStageIntent(mainPayload.intent, OWNER);
    await database.db.insert(savIntakeEffects).values({ businessKey: mainIntent.key, executionId: queued!.id, kind: "ticket_stage", permission: SAV_CASE_EFFECT_PERMISSIONS.stage,
      state: "uncertain", intentHash: intakeRuntimeHash(mainIntent), intentCiphertext: encryptSavPayload(mainIntent), dispatchedAt: new Date() });
    await database.db.update(savSyncState).set({ status: "complete", processedCount: 1, lastError: "outcome:human_wait", updatedAt: new Date(DUE) })
      .where(eq(savSyncState.key, ownerHandoverMarkerKey(input.ticketId)));
    await parkOtherMarkers([input.ticketId]);
    const pass = await sweepDueOwnerHandovers(Date.now() + 600_000, process.env, () => new Date(expired + 5 * MINUTE));
    expect(pass).toMatchObject({ adopted: 1, "handed_back:waited_permission_missing": 1 });
    // The ordinary sweep's queue step finds no new hand-back version: no second stage, no second return of the ticket.
    await enqueueHandoffStage({ caseId, policy: { id: stageId, hash: stageHash }, env: () => process.env });
    expect((await listCaseEvents(caseId)).filter(event => event.dedupeKey.endsWith(".reevaluated"))).toEqual([]);
    const stages = await database.db.select().from(savCaseEffectExecutions)
      .where(and(eq(savCaseEffectExecutions.caseId, caseId), sql`${savCaseEffectExecutions.replyKey} like 'case-stage:%:handoff:%'`));
    expect(stages.map(stage => stage.state)).toEqual(["uncertain"]);
  });
});
