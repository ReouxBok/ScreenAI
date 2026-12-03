import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { savMailboxes, savThreads, savMessages, staffUsers, savIntakeExecutions, savIntakeEffects, savSyncState } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("../hubspot-transport", async importOriginal => {
    const { virtualSavHubspotTransportModule } = await import("../../../../test/sav-virtual-hubspot-transport");
    return virtualSavHubspotTransportModule(await importOriginal<typeof import("../hubspot-transport")>());
});
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
import { encryptSavPayload } from "../crypto";
import { planSavIntake } from "./engine";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";
import { savIntakeRuntimeConfig, intakeRuntimeHash, SAV_INTAKE_RUNTIME_REVISION } from "./runtime-contract";
import { approveIntakeExecutionPolicy, intakeExecutionConfig, type ExecutionPolicy } from "./execution-policy";
import { enqueueSavIntakeMessage, claimSavIntakeRun, saveSavIntakeResult } from "./runtime-store";
import { createIntakeExecutorAdapters, type GmailRequest } from "./execution-adapters";
import { admitIntakeExecution, getExecutionEffects } from "./execution-store";
import { executeIntakePass, reconcileIntakeExecutor, SAV_INTAKE_EXECUTION_BATCH } from "./executor";
import { SAV_AGENT_PAUSE_CODES, SAV_AGENT_PAUSE_REVISION, savAgentPauseKey } from "./agent-pause";
import type { ExecutionOptions } from "./execution-types";

/** SAV-188: a cron pass runs a bounded batch of executions through the unchanged executeIntakePass.
 * Fictional data only (example.invalid); real database, claims, leases, occupations and HTTP adapters. */
let f: Awaited<ReturnType<typeof createSavTestDb>>, p: ReturnType<typeof executionProvider>, options: ExecutionOptions, environment: Record<string, string | undefined>, mailboxId: string;
const template = "SYNTHETIC exact template.\nSignature kept exactly.";
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template"];
const gmailThreads = new Map<string, string>();
const ticketPosts = () => p.calls.filter(c => c.method === "POST" && c.path === "/crm/v3/objects/tickets").length;
const confirmed = async () => (await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.state, "confirmed"))).length;

/** One dossier: its own thread, sender and HubSpot contact, analysed by the real engine with a synthetic model answer, then admitted. */
async function dossier(index: number, receivedAt = new Date(Date.now() - 3 * 86400_000)) {
    const sender = `client-${index}@example.invalid`, gmailThreadId = `gmail-thread-${index}`, gmailMessageId = randomUUID();
    const [thread] = await f.db.insert(savThreads).values({ mailboxId, gmailThreadId, customerEmail: sender }).returning();
    const [message] = await f.db.insert(savMessages).values({ threadId: thread.id, mailboxId, direction: "inbound", gmailMessageId, fromEmail: sender, toEmails: ["support@example.invalid"],
        subject: "Synthetic connection failure", bodyCiphertext: encryptSavPayload({ text: "The synthetic connection fails.", headers: { "message-id": `<m${index}@example.invalid>` }, attachments: [] }), receivedAt }).returning();
    gmailThreads.set(gmailThreadId, gmailMessageId);
    const id = (await enqueueSavIntakeMessage(message.id, options.runtime))!, lease = (await claimSavIntakeRun(id, options.runtime))!;
    const plan = await planSavIntake(lease.input, { ...createSavIntakeHubspotReaders({ network: p.network }),
        analyseMessage: async () => ({ messageId: message.id, requests: [{ id: "r1", kind: "support", currentMessageId: message.id }], ticketSummary: { title: "Synthetic connection failure", description: "The synthetic connection fails.", requestIds: ["r1"] } }),
        assessIssues: async ({ tickets, requests }) => ({ investigationComplete: true, tickets: tickets.map(({ ticket: t }) => ({ ticketId: t.id, relation: "same", requestIds: requests.map(r => r.id), evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`] })) })
    }, options.runtime.policy, {}, () => new Date());
    await saveSavIntakeResult(lease, options.runtime, { revision: SAV_INTAKE_RUNTIME_REVISION, effects: "not_connected", plan, input: lease.input }, "observed");
    const row = await admitIntakeExecution(id, options);
    expect(row).not.toBeNull();
    return row!;
}
async function stock(count: number) {
    p.setContacts(Array.from({ length: count + 5 }, (_, i) => ({ id: String(1000 + i), emails: [`client-${i}@example.invalid`] })));
    const rows = [];
    for (let i = 0; i < count; i++) rows.push(await dossier(i));
    // Old stock: every execution was last touched before this pass, oldest first.
    for (const [i, row] of rows.entries()) await f.db.update(savIntakeExecutions).set({ updatedAt: new Date(Date.now() - 3600_000 + i * 1000) }).where(eq(savIntakeExecutions.id, row.id));
    return rows;
}
const run = (deadlineMs = Date.now() + 270_000) => reconcileIntakeExecutor({ env: () => environment, adapters: options.adapters, deadlineMs });

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 120000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => { });
    vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
    vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-execution-encryption-key-32-characters");
    await f.client.exec("TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; DELETE FROM public.staff_users; TRUNCATE public.audit_logs; DELETE FROM sav.sync_state WHERE key like 'sav-agent-pause%'; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key='sav-intake-execution-scan-v1'");
    await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
    const [admin] = await f.db.insert(staffUsers).values({ clerkId: "synthetic-admin", email: "ugo@limova.ai", name: "Synthetic Admin", role: "admin", active: true }).returning();
    state.user = { id: admin.clerkId, primaryEmailAddress: { emailAddress: admin.email, verification: { status: "verified" } } };
    mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@example.invalid" }).returning())[0].id;
    gmailThreads.clear();
    const ref = { resourceId: "synthetic-template", revisionId: "v1", sha256: createHash("sha256").update(template).digest("hex") };
    const catalogue = [{ resource: ref, text: template, approvalId: "synthetic-approval", approvedBy: "synthetic-admin", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }];
    const enginePolicy = { relationRevision: "synthetic-relations", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: { identification: ref, registrationNotFound: ref } };
    environment = { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: "a".repeat(40), SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake", SAV_ENCRYPTION_KEY_V1: process.env.SAV_ENCRYPTION_KEY_V1,
        SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(catalogue),
        SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10000).toISOString(), receivedAfter: new Date(Date.now() - 30 * 86400_000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
            codeRevision: "a".repeat(40), policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash(catalogue), maxCalls: 30, maxNanoUsd: 3000000000 }) };
    const runtime = savIntakeRuntimeConfig(environment)!;
    const policy: ExecutionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: runtime.codeRevision, enginePolicyHash: runtime.policyHash, resourcesHash: runtime.resourcesHash,
        createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, maxDossiers: 100, mutations, admission: { kind: "automatic" } };
    const grant = await approveIntakeExecutionPolicy(policy);
    environment = { ...environment, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
    p = executionProvider();
    // Contact search answers the searched sender only; each Gmail thread holds its own incoming message.
    const network: typeof fetch = async (url, init) => {
        if (new URL(String(url)).pathname === "/crm/v3/objects/contacts/search") {
            const all = await (await p.network(url, init)).json() as { results: { properties: { email: string } }[] }, asked = String(init?.body ?? "");
            const results = all.results.filter(c => asked.includes(c.properties.email));
            return Response.json({ total: results.length, results });
        }
        return p.network(url, init);
    };
    const gmail: GmailRequest = async <T,>(mailbox: string, path: string, init?: RequestInit) => {
        const thread = path.match(/^threads\/([^?]+)/)?.[1];
        if (thread && gmailThreads.has(thread)) { p.calls.push({ path: `gmail/${path}`, method: "GET", body: undefined }); return { id: thread, messages: [{ id: gmailThreads.get(thread), labelIds: ["INBOX"] }] } as T; }
        return p.gmail<T>(mailbox, path, init);
    };
    options = { runtime, policy, config: intakeExecutionConfig(environment)!, env: () => environment, signal: AbortSignal.timeout(30000),
        adapters: createIntakeExecutorAdapters({ network, gmailRequest: gmail, gmailPermissions: async () => { }, env: () => environment }) };
    p.setContacts([]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("a stock of 50 dossiers drops by up to 5 per pass, each with exactly one ticket, never twice", async () => {
    const rows = await stock(50);
    const first = await run();
    expect(first).toMatchObject({ state: "confirmed", batch: { executed: SAV_INTAKE_EXECUTION_BATCH.maxExecutions, stop: "bound" } });
    expect(await confirmed()).toBe(5);
    expect(ticketPosts()).toBe(5);
    let left = 45, passes = 1;
    while (left > 0) {
        const result = await run() as { batch: { executed: number } };
        passes++;
        const now = 50 - await confirmed();
        expect(now).toBeLessThan(left);
        expect(result.batch.executed).toBeLessThanOrEqual(5);
        left = now;
    }
    expect(passes).toBe(10);
    // Oldest first, unchanged order; one ticket per dossier, never two.
    expect(ticketPosts()).toBe(50);
    const effects = await f.db.select().from(savIntakeEffects).where(inArray(savIntakeEffects.executionId, rows.map(r => r.id)));
    const creations = effects.filter(e => e.kind === "ticket_create");
    expect(new Set(creations.map(e => e.executionId)).size).toBe(50);
    expect(creations.every(e => e.state === "confirmed")).toBe(true);
    expect(await run()).toMatchObject({ skipped: "no_execution", batch: { executed: 0, stop: "empty" } });
}, 120000);

it("two passes in parallel on the same stock: every execution claimed once, one ticket per dossier", async () => {
    await stock(8);
    const results = await Promise.all([run(), run()]) as { batch: { executed: number } }[];
    // Each pass may have picked an execution the other one held: the lease refuses it, nothing is sent twice.
    expect(results.every(r => r.batch.executed <= 5)).toBe(true);
    while (await confirmed() < 8) await run();
    expect(ticketPosts()).toBe(8);
    const tickets = (await f.db.select().from(savIntakeExecutions)).map(r => r.ticketId);
    expect(new Set(tickets).size).toBe(8);
}, 120000);

it("a recent mail among the old stock is executed in the same pass, and the pass stops at its window", async () => {
    await stock(6);
    const recent = await dossier(6, new Date());
    // A recent admission is updated last: the unchanged order (oldest update first) still reaches it once the window allows.
    const tight = await run(Date.now() + SAV_INTAKE_EXECUTION_BATCH.reserveMs + 1000);
    // Window already over: only the first execution runs, exactly as before this change.
    expect(tight).toMatchObject({ batch: { executed: 1, stop: "deadline" } });
    await run(); await run();
    expect((await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, recent.id)))[0].state).toBe("confirmed");
    expect(ticketPosts()).toBe(7);
}, 120000);

it("an uncertain action in the batch is only verified, never sent again", async () => {
    const rows = await stock(3);
    // The first dossier's ticket POST answers nothing: the action is left uncertain after its durable marker.
    let lose = true;
    const dispatch = options.adapters.dispatch;
    options.adapters = { ...options.adapters, dispatch: async (intent, signal) => {
        const result = await dispatch(intent, signal);
        if (lose && intent.kind === "ticket_create") { lose = false; throw Error("SAV_SYNTHETIC_RESPONSE_LOST"); }
        return result;
    } };
    await run();
    expect(ticketPosts()).toBe(3);
    const uncertain = (await getExecutionEffects(rows[0].id)).find(e => e.kind === "ticket_create")!;
    expect(["dispatched", "uncertain", "confirmed"]).toContain(uncertain.state);
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(eq(savIntakeEffects.executionId, rows[0].id));
    await f.db.update(savIntakeExecutions).set({ leaseUntil: null }).where(eq(savIntakeExecutions.id, rows[0].id));
    for (let i = 0; i < 3 && await confirmed() < 3; i++) await run();
    // Verification found the lost ticket: still three POSTs, three confirmed dossiers.
    expect(ticketPosts()).toBe(3);
    expect(await confirmed()).toBe(3);
}, 120000);

it("a pause seen by the batch stops it: nothing more is claimed or sent", async () => {
    await stock(4);
    let calls = 0;
    const dispatch = options.adapters.dispatch;
    options.adapters = { ...options.adapters, dispatch: async (intent, signal) => {
        const result = await dispatch(intent, signal);
        if (++calls === 1) await f.db.insert(savSyncState).values({ key: savAgentPauseKey("intake"), status: "set", cursor: encryptSavPayload({ revision: SAV_AGENT_PAUSE_REVISION, agent: "intake",
            level: "actions_paused", setBy: "ugo@limova.ai", setAt: new Date().toISOString(), reason: "synthetic pause during a batch" }) });
        return result;
    } };
    const result = await run() as { batch: { executed: number; stop: string } };
    expect(result.batch).toMatchObject({ executed: 2, stop: "paused" });
    expect(ticketPosts()).toBe(1);
}, 120000);

it("old stock -> new code: executions left pending, waiting, running with an expired lease or uncertain by the previous code are resumed, never refused", async () => {
    const rows = await stock(4);
    // State written by the code before this change (one execution per pass): a pass interrupted mid-dossier, a CRM wait, a lost lease.
    await executeIntakePass(rows[1].id, options, { afterAck: async () => { throw Error("CRASH"); } });
    await f.db.update(savIntakeExecutions).set({ state: "running", leaseUntil: new Date(Date.now() - 1000) }).where(eq(savIntakeExecutions.id, rows[2].id));
    await f.db.update(savIntakeExecutions).set({ state: "waiting", updatedAt: new Date(Date.now() - 3600_000) }).where(eq(savIntakeExecutions.id, rows[3].id));
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(eq(savIntakeEffects.executionId, rows[1].id));
    await f.db.update(savIntakeExecutions).set({ leaseUntil: null, updatedAt: new Date(Date.now() - 7200_000) }).where(eq(savIntakeExecutions.id, rows[1].id));
    for (let i = 0; i < 3 && await confirmed() < 4; i++) await run();
    expect(await confirmed()).toBe(4);
    // The crashed dossier's ticket was sent once before the crash and only verified afterwards.
    expect(ticketPosts()).toBe(4);
}, 120000);

it("a dossier still eligible after its pass is not taken twice in the same pass (and is never sent twice)", async () => {
    const rows = await stock(3);
    // Test-only trigger: the first dossier stays pending whatever its pass writes, like a row another worker put back.
    await f.client.exec(`CREATE OR REPLACE FUNCTION sav.sav188_keep_pending() RETURNS trigger AS $$ BEGIN NEW.state := 'pending'; NEW.lease_until := null; NEW.lease_token := null; RETURN NEW; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER sav188_keep_pending BEFORE UPDATE ON sav.intake_executions FOR EACH ROW WHEN (NEW.id = '${rows[0].id}') EXECUTE FUNCTION sav.sav188_keep_pending();`);
    try {
        expect(await run()).toMatchObject({ batch: { executed: 3, stop: "empty" } });
        // The two other dossiers are done; the forced one lost its lease, so it sent nothing (never more than one ticket each).
        expect(await confirmed()).toBe(2);
        expect(ticketPosts()).toBe(2);
    } finally { await f.client.exec("DROP TRIGGER IF EXISTS sav188_keep_pending ON sav.intake_executions; DROP FUNCTION IF EXISTS sav.sav188_keep_pending();"); }
}, 120000);

it("Q3: two uncertain actions are verified in one pass, read only, even with execution off", async () => {
    const rows = await stock(3);
    for (const row of rows.slice(0, 2)) await executeIntakePass(row.id, options, { afterAck: async () => { throw Error("CRASH"); } });
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(inArray(savIntakeEffects.executionId, rows.map(r => r.id)));
    await f.db.update(savIntakeExecutions).set({ leaseUntil: null }).where(inArray(savIntakeExecutions.id, rows.map(r => r.id)));
    const posts = ticketPosts(), due = async () => (await f.db.select().from(savIntakeEffects).where(inArray(savIntakeEffects.state, ["dispatched", "acked", "uncertain"]))).length;
    expect(await due()).toBe(2);
    expect(await reconcileIntakeExecutor({ env: () => ({ SAV_INTAKE_EXECUTION_RECOVERY: "read_only" }), adapters: options.adapters })).toMatchObject({ skipped: "off", recovered: 2 });
    expect(await due()).toBe(0);
    expect(ticketPosts()).toBe(posts);
}, 120000);

it("the agent pause code list the batch stops on is the executor's own", () => {
    expect(Object.values(SAV_AGENT_PAUSE_CODES)).toContain("SAV_INTAKE_AGENT_ACTIONS_PAUSED");
});
