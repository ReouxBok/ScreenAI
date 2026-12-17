/** SAV-242, complete path (mail → V1 plan → admitted execution → HubSpot effects), with the real HubSpot readers and executor on a fake HubSpot:
 * unreadable history → mail attached to the thread's ticket, ticket back to « Nouveau » with its human owner, note with the real reason; dead end →
 * team ticket without owner, note; nothing sent to the customer. Synthetic data only (`@exemple.invalid`). */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { savMailboxes, savThreads, savMessages, savSyncState, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
vi.mock("../access", async importOriginal => ({ ...await importOriginal<typeof import("../access")>(),
  canAccessSav: (email: string, role: string) => email === "admin@exemple.invalid" && role === "admin" }));
import { encryptSavPayload } from "../crypto";
import { planSavIntake } from "./engine";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";
import { savIntakeRuntimeConfig, intakeRuntimeHash, SAV_INTAKE_RUNTIME_REVISION } from "./runtime-contract";
import { intakeExecutionConfig, approveIntakeExecutionPolicy, type ExecutionPolicy } from "./execution-policy";
import { enqueueSavIntakeMessage, claimSavIntakeRun, saveSavIntakeResult } from "./runtime-store";
import { createIntakeExecutorAdapters } from "./execution-adapters";
import { admitIntakeExecution, getExecutionEffects } from "./execution-store";
import { executeIntakePass } from "./executor";
import { savIntakeToValidatePolicy } from "./to-validate-rules";
import { intakeLastResortNote } from "./no-silent-end";
import type { ExecutionOptions } from "./execution-types";
import type { MessageAnalysis } from "./engine-types";

const SETUP = "777", REV = "d".repeat(40), ADMIN = "admin@exemple.invalid", CUSTOMER = "client@exemple.invalid", SUPPORT = "support@exemple.invalid", HUMAN = "901";
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template"];
let f: Awaited<ReturnType<typeof createSavTestDb>>;
vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function setup(kind: MessageAnalysis["requests"][number]["kind"], o: { owner?: string; stage?: "open" | "new"; rights?: ExecutionPolicy["mutations"]; env?: Record<string, string> } = {}) {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-execution-encryption-key-32-characters");
  await f.client.exec("TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; DELETE FROM public.staff_users; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key='sav-intake-execution-scan-v1'");
  await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "admin-fictif", email: ADMIN, name: "Admin fictif", role: "admin", active: true }).returning();
  state.user = { id: admin.clerkId, primaryEmailAddress: { emailAddress: admin.email, verification: { status: "verified" } } };
  const mailboxId = (await f.db.insert(savMailboxes).values({ email: SUPPORT }).returning())[0].id;
  const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread", customerEmail: CUSTOMER }).returning())[0].id;
  const [message] = await f.db.insert(savMessages).values({ threadId, mailboxId, direction: "inbound", gmailMessageId: randomUUID(), fromEmail: CUSTOMER,
    toEmails: [SUPPORT], subject: "Agent téléphonique (fictif)", receivedAt: new Date(),
    bodyCiphertext: encryptSavPayload({ text: "Mon agent téléphonique fictif ne répond plus.", headers: { "message-id": "<entrant@exemple.invalid>" }, attachments: [] }) }).returning();
  const enginePolicy = { relationRevision: "relations-fictives", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: {} };
  let environment: Record<string, string | undefined> = { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_NO_SILENT_END: "on", SAV_INTAKE_THREAD_ALWAYS_LINK: "on",
    SAV_INTAKE_RUNTIME_MODE: "observe", ...o.env, SAV_CODE_REVISION: REV, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake",
    SAV_ENCRYPTION_KEY_V1: process.env.SAV_ENCRYPTION_KEY_V1, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10_000).toISOString(), receivedAfter: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), codeRevision: REV, policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash([]), maxCalls: 30, maxNanoUsd: 3_000_000_000 }) };
  const runtime = savIntakeRuntimeConfig(environment)!;
  const policy: ExecutionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: REV, enginePolicyHash: runtime.policyHash, resourcesHash: runtime.resourcesHash,
    createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, maxDossiers: 10, mutations: [...mutations, ...o.rights ?? []], admission: { kind: "automatic" } };
  const grant = await approveIntakeExecutionPolicy(policy);
  environment = { ...environment, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
  const p = executionProvider(CUSTOMER);
  p.setGmail(message.gmailMessageId!, "gmail-thread");
  // The thread's ticket, owned by a person, open; one email logged on it that HubSpot returns without any body (the 43 dossiers).
  p.seedTicket({ id: "201", stage: o.stage ?? "open", ownerId: o.owner ?? HUMAN, createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString() });
  p.objects.emails["301"] = { id: "301", properties: { hs_timestamp: new Date(Date.now() - 86_400_000).toISOString(), hs_email_text: null, hs_email_html: null,
    hs_email_subject: "Ancien échange fictif", hs_email_from_email: CUSTOMER, hs_email_to_email: SUPPORT, hs_email_direction: "INCOMING_EMAIL" } };
  p.links.set("tickets:201:emails", ["301"]);
  const options: ExecutionOptions = { runtime, policy, config: intakeExecutionConfig(environment)!, env: () => environment, signal: AbortSignal.timeout(30_000),
    adapters: createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => environment }) };
  const runId = (await enqueueSavIntakeMessage(message.id, runtime))!, lease = (await claimSavIntakeRun(runId, runtime))!;
  const analysis: MessageAnalysis = { messageId: message.id, requests: [{ id: "r1", kind, currentMessageId: message.id }],
    ticketSummary: { title: "Agent téléphonique muet (fictif)", description: "L'agent téléphonique fictif ne répond plus.", requestIds: ["r1"] } };
  const execute = async (lastResort?: string, lastResortTicketId?: string) => {
    const toValidate = { ...savIntakeToValidatePolicy(environment, { threadTicketId: "201" }), ...(lastResort ? { lastResort } : {}) };
    const plan = await planSavIntake(lease.input, { ...createSavIntakeHubspotReaders({ network: p.network, includeContactCreatedAt: true, includeFailureCode: true }),
      analyseMessage: async () => structuredClone(analysis), assessIssues: async () => { throw Error("NO_COMPARISON_EXPECTED"); } },
      { ...runtime.policy, toValidate }, {}, () => new Date()).then(plan => lastResortTicketId ? { ...plan, lastResortTicketId } : plan);
    await saveSavIntakeResult(lease, runtime, { revision: SAV_INTAKE_RUNTIME_REVISION, effects: "not_connected", plan, input: lease.input }, "observed");
    const row = (await admitIntakeExecution(runId, options))!;
    await executeIntakePass(row.id, options);
    return { plan, effects: (await getExecutionEffects(row.id)).map(e => `${e.kind}:${e.state}`) };
  };
  return { p, execute, options };
}
const gmailSends = (p: ReturnType<typeof executionProvider>) => p.calls.filter(c => c.path === "gmail/messages/send").length;
const ticketPosts = (p: ReturnType<typeof executionProvider>) => p.calls.filter(c => c.method === "POST" && c.path === "/crm/v3/objects/tickets").length;
const notes = (p: ReturnType<typeof executionProvider>) => Object.values(p.objects.notes).map(n => String(n.properties.hs_note_body));

describe("SAV-242 complete path, setting on", () => {
  it("unreadable history: mail attached to the thread's ticket, ticket back to « Nouveau », human owner kept, note with the reason, nothing sent", async () => {
    const { p, execute } = await setup("support");
    const { plan, effects } = await execute();
    expect(plan.decision.disposition).toMatchObject({ kind: "ticket", target: { operation: "link", ticketId: "201" } });
    expect(effects).toEqual(expect.arrayContaining(["email_associate:confirmed", "stage_new:confirmed"]));
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: HUMAN });
    expect(notes(p).some(text => text.includes("Historique HubSpot du ticket #201 illisible (history_body_unavailable)"))).toBe(true);
    expect(ticketPosts(p)).toBe(0);
    expect(gmailSends(p)).toBe(0);
  });

  it("cancellation with unreadable history: a team ticket, never sent anything", async () => {
    const { p, execute } = await setup("cancellation");
    const { plan, effects } = await execute();
    expect(plan.decision.classification).toBe("cancellation");
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(gmailSends(p)).toBe(0);
    expect(effects).toContain("email_associate:confirmed");
  });

  it("dead end (last resort): a ticket for the team without owner, the mail on it, a note with the reason, nothing sent", async () => {
    const { p, execute } = await setup("support");
    const { plan, effects } = await execute(intakeLastResortNote("analyse automatique impossible, tentatives épuisées", "201"));
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(effects).toEqual(expect.arrayContaining(["ticket_create:confirmed", "email_associate:confirmed"]));
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(ticketPosts(p)).toBe(1);
    const created = Object.values(p.objects.tickets).find(t => t.id !== "201")!;
    expect(created.properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: null });
    expect(notes(p).some(text => text.includes("Dernier recours de l’agent de tri") && text.includes("Ticket du fil : #201"))).toBe(true);
    expect(gmailSends(p)).toBe(0);
  });
});

describe("SAV-242 last resort, one open ticket per client", () => {
  it("the thread's open ticket takes the mail: back to « Nouveau », human owner kept, note, no new ticket, nothing sent", async () => {
    const { p, execute } = await setup("support");
    const { plan, effects } = await execute(intakeLastResortNote("analyse automatique impossible, tentatives épuisées", "201"), "201");
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(effects).toEqual(expect.arrayContaining(["email_associate:confirmed", "stage_new:confirmed"]));
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(effects).not.toContain("ticket_create:confirmed");
    expect(ticketPosts(p)).toBe(0);
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: HUMAN });
    expect(p.links.get("tickets:201:notes")?.length).toBe(1);
    expect(notes(p).some(text => text.includes("Dernier recours de l’agent de tri"))).toBe(true);
    expect(gmailSends(p)).toBe(0);
  });
  it("the thread's ticket closed 20 days ago (over 15) is not usable: a team ticket instead, nothing sent", async () => {
    const { p, execute } = await setup("support");
    Object.assign(p.objects.tickets["201"].properties, { hs_pipeline_stage: "4", createdate: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      hs_last_closed_date: new Date(Date.now() - 20 * 86_400_000).toISOString() });
    const { effects } = await execute(intakeLastResortNote("analyse automatique impossible, tentatives épuisées", "201"), "201");
    expect(effects).toEqual(expect.arrayContaining(["ticket_create:confirmed", "email_associate:confirmed"]));
    expect(ticketPosts(p)).toBe(1);
    expect(p.objects.tickets["201"].properties.hs_pipeline_stage).toBe("4");
    expect(gmailSends(p)).toBe(0);
  });
});

describe("SAV-242 last resort on the thread's ticket held by Setup (Ugo 17/12)", () => {
  const LAST = intakeLastResortNote("analyse automatique impossible, tentatives épuisées", "201");
  const setupOn = { owner: SETUP, rights: ["release_setup_ticket_owner"] as ExecutionPolicy["mutations"], env: { SAV_V2_HUBSPOT_OWNER_ID: SETUP } };
  const ownerPatches = (p: ReturnType<typeof executionProvider>) => p.calls.filter(c => c.method === "PATCH" && c.path === "/crm/v3/objects/tickets/201"
    && Object.hasOwn((c.body as { properties?: object } | undefined)?.properties ?? {}, "hubspot_owner_id")).length;
  it("Setup's ticket goes back to the team: « Nouveau », no owner, note, no new ticket, nothing sent", async () => {
    const { p, execute } = await setup("support", setupOn);
    const { effects } = await execute(LAST, "201");
    expect(effects).toEqual(expect.arrayContaining(["email_associate:confirmed", "stage_new:confirmed"]));
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(p.objects.tickets["201"].properties.hs_pipeline_stage).toBe("1");
    expect(p.objects.tickets["201"].properties.hubspot_owner_id).toBe("");
    expect(ownerPatches(p)).toBe(1);
    expect(notes(p).some(text => text.includes("Dernier recours de l’agent de tri"))).toBe(true);
    expect(ticketPosts(p)).toBe(0);
    expect(gmailSends(p)).toBe(0);
  });
  it("Setup's ticket already « Nouveau »: its owner is cleared too", async () => {
    const { p, execute } = await setup("support", { ...setupOn, stage: "new" });
    const { effects } = await execute(LAST, "201");
    expect(effects).toContain("stage_new:confirmed");
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: "" });
    expect(ticketPosts(p)).toBe(0);
  });
  it("a person's ticket keeps its owner, even with the right and Setup configured", async () => {
    const { p, execute } = await setup("support", { ...setupOn, owner: HUMAN });
    const { effects } = await execute(LAST, "201");
    expect(effects).toContain("stage_new:confirmed");
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: HUMAN });
    expect(ownerPatches(p)).toBe(0);
  });
  it("a person who takes Setup's ticket just before the PATCH keeps it (owner read again before writing)", async () => {
    const { p, execute, options } = await setup("support", setupOn);
    const read = options.adapters.setupOwnerOfTicket!;
    options.adapters.setupOwnerOfTicket = async (ticketId, signal) => {
      const owner = await read(ticketId, signal);
      p.objects.tickets["201"].properties.hubspot_owner_id = HUMAN;
      return owner;
    };
    const { effects } = await execute(LAST, "201");
    expect(effects).toContain("stage_new:confirmed");
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: HUMAN });
    expect(ownerPatches(p)).toBe(0);
  });
  it("without the new right in the authority: Setup stays (the stage only, as before)", async () => {
    const { p, execute } = await setup("support", { ...setupOn, rights: [] });
    const { effects } = await execute(LAST, "201");
    expect(effects).toContain("stage_new:confirmed");
    expect(p.objects.tickets["201"].properties).toMatchObject({ hs_pipeline_stage: "1", hubspot_owner_id: SETUP });
    expect(ownerPatches(p)).toBe(0);
  });
  it("setting off: the owner is never written (main)", async () => {
    const { p, execute } = await setup("support", { ...setupOn, env: { ...setupOn.env, SAV_INTAKE_NO_SILENT_END: "off" } });
    const { effects } = await execute(LAST, "201");
    expect(effects.filter(e => !e.endsWith(":confirmed"))).toEqual([]);
    expect(p.objects.tickets["201"].properties.hubspot_owner_id).toBe(SETUP);
    expect(ownerPatches(p)).toBe(0);
  });
});
