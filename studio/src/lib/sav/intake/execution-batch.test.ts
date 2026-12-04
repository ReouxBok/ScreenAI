import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { savMailboxes, savThreads, savMessages, staffUsers, savIntakeExecutions, savIntakeEffects, savIntakeEffectJournal, savSyncState } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown, onCompletionList: null as null | (() => Promise<void>) }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("../hubspot-transport", async importOriginal => {
    const { virtualSavHubspotTransportModule } = await import("../../../../test/sav-virtual-hubspot-transport");
    return virtualSavHubspotTransportModule(await importOriginal<typeof import("../hubspot-transport")>());
});
// Test seam: the selection of the next execution reads the externally completed messages first; a test can let time pass there.
vi.mock("../external-completion", async importOriginal => {
    const original = await importOriginal<typeof import("../external-completion")>();
    return { ...original, listSavExternalCompletionMessageIds: async (...args: Parameters<typeof original.listSavExternalCompletionMessageIds>) => {
        await state.onCompletionList?.();
        return original.listSavExternalCompletionMessageIds(...args);
    } };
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
import { executeIntakePass, reconcileIntakeExecutor, SAV_INTAKE_EXECUTION_BATCH, SAV_INTAKE_EFFECT_CALL_MS } from "./executor";
import { executeSavIntakeWake } from "./event-pipeline";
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
/** Provider writes only: HubSpot searches are reads sent as POST. */
const allPosts = () => p.calls.filter(c => c.method !== "GET" && !c.path.endsWith("/search")).length;
const markers = async () => (await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.kind, "dispatched"))).length;
const executionState = async (id: string) => (await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, id)))[0].state;
type Batch = { selected: number; claimed: number; sent: number; confirmed: number; verifications: number; stop: string };
const gmailSends = () => p.calls.filter(c => c.path === "gmail/messages/send").length;
const effectMarkers = async (executionId: string) => (await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.executionId, executionId))).filter(j => j.kind === "dispatched").length;
/** Lets time pass for the executor's own clock (Date.now) without waiting: `skew.ms` is added from now on. */
const skew = { ms: 0 };
function skewClock() { const realNow = Date.now.bind(Date); skew.ms = 0; vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew.ms); }

/** One mail: its own thread, sender and HubSpot contact, analysed by the real engine with a synthetic model answer (observed, not admitted). */
async function observed(index: number, receivedAt = new Date(Date.now() - 3 * 86400_000)) {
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
    return id;
}
/** One dossier: an observed mail, admitted. */
async function dossier(index: number, receivedAt?: Date) {
    const row = await admitIntakeExecution(await observed(index, receivedAt), options);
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
afterEach(() => { state.onCompletionList = null; vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("a stock of 50 dossiers drops by up to 5 per pass, each with exactly one ticket, never twice", async () => {
    const rows = await stock(50);
    const first = await run() as { batch: Batch };
    expect(first).toMatchObject({ state: "confirmed", batch: { selected: SAV_INTAKE_EXECUTION_BATCH.maxExecutions, claimed: 5, verifications: 0, stop: "bound" } });
    expect(await confirmed()).toBe(5);
    expect(ticketPosts()).toBe(5);
    // Exact counts: provider calls of this pass that answered (one marker each) and effects it confirmed, checked against the database.
    const done = await f.db.select().from(savIntakeEffects);
    expect(first.batch.sent).toBe(await markers());
    expect(first.batch.sent).toBe(done.filter(e => e.dispatchedAt).length);
    expect(first.batch.confirmed).toBe(done.filter(e => e.state === "confirmed").length);
    expect(first.batch.confirmed).toBeGreaterThanOrEqual(5);
    let left = 45, passes = 1;
    while (left > 0) {
        const result = await run() as { batch: Batch };
        passes++;
        const now = 50 - await confirmed();
        expect(now).toBeLessThan(left);
        expect(result.batch.selected).toBeLessThanOrEqual(5);
        left = now;
    }
    expect(passes).toBe(10);
    // Oldest first, unchanged order; one ticket per dossier, never two.
    expect(ticketPosts()).toBe(50);
    const effects = await f.db.select().from(savIntakeEffects).where(inArray(savIntakeEffects.executionId, rows.map(r => r.id)));
    const creations = effects.filter(e => e.kind === "ticket_create");
    expect(new Set(creations.map(e => e.executionId)).size).toBe(50);
    expect(creations.every(e => e.state === "confirmed")).toBe(true);
    expect(await run()).toMatchObject({ skipped: "no_execution", batch: { selected: 0, claimed: 0, sent: 0, confirmed: 0, verifications: 0, stop: "empty" } });
}, 120000);

it("two passes in parallel on the same stock: every execution claimed once, one ticket per dossier", async () => {
    await stock(8);
    const results = await Promise.all([run(), run()]) as { batch: Batch }[];
    // Each pass may have picked an execution the other one held: the lease refuses it, nothing is sent twice.
    expect(results.every(r => r.batch.selected <= 5)).toBe(true);
    while (await confirmed() < 8) results.push(await run() as { batch: Batch });
    expect(ticketPosts()).toBe(8);
    // Review 04/12: each pass counts only its own calls, so the counters of concurrent passes add up exactly (audit T+10/T+60).
    const effects = await f.db.select().from(savIntakeEffects);
    expect(results.reduce((n, r) => n + r.batch.sent, 0)).toBe(await markers());
    expect(results.reduce((n, r) => n + r.batch.sent, 0)).toBe(effects.filter(e => e.dispatchedAt).length);
    expect(results.reduce((n, r) => n + r.batch.confirmed, 0)).toBe(effects.filter(e => e.state === "confirmed").length);
    const tickets = (await f.db.select().from(savIntakeExecutions)).map(r => r.ticketId);
    expect(new Set(tickets).size).toBe(8);
}, 120000);

it("a recent mail woken while 6 old dossiers wait is executed at once, before any cron pass", async () => {
    await stock(6);
    const recent = await observed(6, new Date());
    // The fast wake does not queue behind the stock: admission and execution of this mail only.
    const woken = await executeSavIntakeWake(recent, { env: () => ({ ...environment, SAV_INTAKE_EVENT_DISPATCH: "on" }), adapters: options.adapters, readExternalCompletion: async () => null });
    expect(woken).toMatchObject({ stage: "execution", state: "confirmed" });
    expect(await confirmed()).toBe(1);
    expect(ticketPosts()).toBe(1);
    const [execution] = await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.runId, recent));
    expect(execution.state).toBe("confirmed");
}, 120000);

it("without its wake, a recent mail behind 6 old dossiers is reached on the 2nd cron pass (the 7th with one execution per pass)", async () => {
    await stock(6);
    const recent = await dossier(6, new Date());
    const first = await run() as { batch: Batch };
    expect(first.batch).toMatchObject({ selected: 5, claimed: 5, stop: "bound" });
    expect(await executionState(recent.id)).not.toBe("confirmed");
    const second = await run() as { batch: Batch };
    expect(second.batch).toMatchObject({ selected: 2, claimed: 2, stop: "empty" });
    expect(await executionState(recent.id)).toBe("confirmed");
    expect(ticketPosts()).toBe(7);
}, 120000);

it("window already over: only the first execution runs, exactly as before this change", async () => {
    await stock(3);
    const tight = await run(Date.now() + SAV_INTAKE_EXECUTION_BATCH.reserveMs + 1000) as { batch: Batch };
    expect(tight.batch).toMatchObject({ selected: 1, claimed: 1, stop: "deadline" });
    expect(await confirmed()).toBe(1);
    expect(ticketPosts()).toBe(1);
}, 120000);

it("Ugo 04/12: slow 2nd recovery leaves 15 s of the 55 s; the send still starts and is sent once in the same pass (no start margin)", async () => {
    const rows = await stock(3);
    for (const row of rows.slice(0, 2)) await executeIntakePass(row.id, options, { afterAck: async () => { throw Error("CRASH"); } });
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(inArray(savIntakeEffects.executionId, rows.map(r => r.id)));
    await f.db.update(savIntakeExecutions).set({ leaseUntil: null }).where(inArray(savIntakeExecutions.id, rows.map(r => r.id)));
    skewClock();
    // The second read-only verification takes 40 s of the first execution's 55 s: 15 s are left, less than the provider call needs.
    let reads = 0;
    const verify = options.adapters.verify;
    options.adapters = { ...options.adapters, verify: async (...args) => {
        if (++reads === 2) skew.ms += 40_000;
        return verify(...args);
    } };
    expect(55_000 - 40_000).toBeLessThan(SAV_INTAKE_EFFECT_CALL_MS);
    const tickets = ticketPosts();
    const short = await run() as { state: string; executionId: string; batch: Batch };
    // Less time left than the provider bound: the dossier is executed anyway, its calls under their own 20 s signal.
    expect(short).toMatchObject({ state: "confirmed", executionId: rows[2].id });
    expect(short.batch).toMatchObject({ verifications: 2 });
    expect(await executionState(rows[2].id)).toBe("confirmed");
    expect(ticketPosts()).toBe(tickets + 1);
    const creation = (await getExecutionEffects(rows[2].id)).find(e => e.kind === "ticket_create")!;
    expect(creation.state).toBe("confirmed");
    expect((await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.effectId, creation.id))).filter(j => j.kind === "dispatched")).toHaveLength(1);
    expect(ticketPosts()).toBe(3);
}, 120000);

it("review 03/12: a later dossier's time is checked again after its selection; past the window it is not claimed", async () => {
    const rows = await stock(3);
    skewClock();
    // While the 2nd dossier is selected (after the check that precedes the selection), 100 s pass: its 55 s no longer end inside the window.
    state.onCompletionList = async () => { if (!skew.ms && await confirmed() >= 1) skew.ms = 100_000; };
    const result = await run() as { batch: Batch };
    expect(result.batch).toMatchObject({ selected: 1, claimed: 1, stop: "deadline" });
    expect(await executionState(rows[0].id)).toBe("confirmed");
    expect(await executionState(rows[1].id)).toBe("pending");
    expect(await getExecutionEffects(rows[1].id)).toHaveLength(0);
    expect(ticketPosts()).toBe(1);
}, 120000);

it("Ugo 04/12, wake path: 15 s left of the wake's 55 s, the send still starts and is sent once by the wake itself", async () => {
    p.setContacts([{ id: "1000", emails: ["client-0@example.invalid"] }]);
    const id = await observed(0);
    skewClock();
    const history = options.adapters.prepareTicketHistory!;
    options.adapters = { ...options.adapters, prepareTicketHistory: async (...args) => { skew.ms = 40_000; return history(...args); } };
    const woken = await executeSavIntakeWake(id, { env: () => ({ ...environment, SAV_INTAKE_EVENT_DISPATCH: "on" }), adapters: options.adapters, readExternalCompletion: async () => null });
    expect(woken).toMatchObject({ stage: "execution", state: "confirmed" });
    expect(await markers()).toBeGreaterThan(0);
    const [execution] = await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.runId, id));
    expect(await executionState(execution.id)).toBe("confirmed");
    expect(ticketPosts()).toBe(1);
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
    const result = await run() as { batch: Batch };
    // Exact counts: two dossiers selected, the second refused by the pause before its claim; one provider call made and confirmed,
    // the next action of the first dossier withdrawn by the pause after its marker (its marker is gone).
    expect(result.batch).toMatchObject({ selected: 2, claimed: 1, sent: 1, confirmed: 1, stop: "paused" });
    expect(ticketPosts()).toBe(1);
}, 120000);

it("Ugo 04/12: a dossier that spends 40 s before its first marker is still executed, and the batch goes on with the next one", async () => {
    const rows = await stock(2);
    skewClock();
    // The first dossier spends 40 s before its first marker: 15 s left of its 55 s. The window (150 s) still holds 55 s for the next.
    const history = options.adapters.prepareTicketHistory!;
    let calls = 0;
    options.adapters = { ...options.adapters, prepareTicketHistory: async (...args) => { if (++calls === 1) skew.ms += 40_000; return history(...args); } };
    const result = await run() as { state: string; reason: string; batch: Batch };
    expect(result).toMatchObject({ state: "confirmed", executionId: rows[0].id });
    expect(result.batch).toMatchObject({ selected: 2, claimed: 2, stop: "empty" });
    expect(await effectMarkers(rows[0].id)).toBeGreaterThan(0);
    expect(await executionState(rows[0].id)).toBe("confirmed");
    expect(await executionState(rows[1].id)).toBe("confirmed");
    expect(ticketPosts()).toBe(2);
}, 120000);

it("Ugo 04/12, identity_send: 15 s left, less than the provider bound → marker and exactly 1 Gmail POST in the same pass", async () => {
    const row = await dossier(0);
    skewClock();
    // The Gmail permission read just before the send takes 40 s: 15 s left, less than the provider bound.
    const permissions = options.adapters.gmailPermissions!;
    options.adapters = { ...options.adapters, gmailPermissions: async (...args) => { if (!skew.ms) skew.ms = 40_000; return permissions(...args); } };
    const short = await run() as { state: string };
    expect(short).toMatchObject({ state: "confirmed" });
    expect(gmailSends()).toBe(1);
    expect((await getExecutionEffects(row.id)).find(e => e.kind === "identity_send")!.state).toBe("confirmed");
    expect(await effectMarkers(row.id)).toBe(1);
}, 120000);

it("review 04/12, identity_send: enough time → marker, then the pass signal expires during the Gmail POST; the send completes once and is confirmed", async () => {
    const row = await dossier(0);
    // Every AbortSignal.timeout is recorded; the simulated POST makes every timer longer than the provider bound (the pass's 55 s) expire,
    // then behaves like fetch: an aborted signal fails the request before Gmail accepts anything.
    const timers: { delay: number; controller: AbortController }[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(delay => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), delay).unref?.();
        timers.push({ delay, controller });
        return controller.signal;
    });
    const dispatch = options.adapters.dispatch;
    let passExpired = 0;
    options.adapters = { ...options.adapters, dispatch: async (intent, signal) => {
        if (intent.kind === "identity_send") {
            for (const t of timers) if (t.delay > SAV_INTAKE_EFFECT_CALL_MS && !t.controller.signal.aborted) { t.controller.abort(new DOMException("timeout", "TimeoutError")); passExpired++; }
            if (signal.aborted) throw new DOMException("aborted", "AbortError");
        }
        return dispatch(intent, signal);
    } };
    const result = await run() as { state: string; batch: Batch };
    expect(passExpired).toBeGreaterThan(0);
    expect(gmailSends()).toBe(1);
    expect(await effectMarkers(row.id)).toBe(1);
    expect((await getExecutionEffects(row.id)).find(e => e.kind === "identity_send")!.state).toBe("confirmed");
    expect(result.batch).toMatchObject({ selected: 1, claimed: 1, sent: 1 });
}, 120000);

it("review 04/12: the pass deadline reached between the marker and the provider call → back to planned (nothing left), sent once later", async () => {
    const row = await dossier(0);
    const pass = new AbortController();
    const short = await executeIntakePass(row.id, { ...options, signal: pass.signal, deadlineMs: Date.now() + 55_000 }, { afterMarker: async () => { pass.abort(); } });
    expect(short).toMatchObject({ state: "waiting" });
    expect(gmailSends() + ticketPosts()).toBe(0);
    const journal = (await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.executionId, row.id))).map(j => j.kind);
    expect(journal).toContain("dispatch_withdrawn");
    expect((await getExecutionEffects(row.id)).every(e => e.state === "planned" && e.dispatchedAt === null)).toBe(true);
    await f.db.update(savIntakeExecutions).set({ updatedAt: new Date(Date.now() - 120_000) }).where(eq(savIntakeExecutions.id, row.id));
    await run();
    expect(gmailSends()).toBe(1);
    expect(await executionState(row.id)).not.toBe("uncertain");
}, 120000);

it("review 04/12 r4: live() passes its signal check at 54 s but its SQL ends at 62 s → 0 POST on this pass (marker withdrawn), exactly 1 on resumption", async () => {
    const row = await dossier(0);
    const start = Date.now(), pass = new AbortController();
    let entered = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        vi.setSystemTime(start);
        const short = await executeIntakePass(row.id, { ...options, signal: pass.signal, deadlineMs: start + 55_000 }, { afterMarker: async () => {
            // live() reads the signal at 54 s (not aborted yet); its transaction then takes 8 s and the pass expires meanwhile.
            vi.setSystemTime(start + 54_000);
            const transaction = f.db.transaction.bind(f.db);
            vi.spyOn(f.db, "transaction").mockImplementationOnce(async (...args) => {
                entered = true;
                vi.setSystemTime(start + 62_000);
                pass.abort();
                return transaction(...args);
            });
        } });
        expect(entered).toBe(true);
        expect(short).toMatchObject({ state: "waiting", reason: "SAV_INTAKE_EXECUTION_PASS_EXPIRED" });
        expect(gmailSends() + ticketPosts()).toBe(0);
        const journal = (await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.executionId, row.id))).map(j => j.kind);
        expect(journal).toContain("dispatch_withdrawn");
        expect((await getExecutionEffects(row.id)).every(e => e.state === "planned" && e.dispatchedAt === null)).toBe(true);
    } finally { vi.useRealTimers(); }
    await f.db.update(savIntakeExecutions).set({ updatedAt: new Date(Date.now() - 120_000), leaseUntil: null }).where(eq(savIntakeExecutions.id, row.id));
    await run();
    expect(gmailSends()).toBe(1);
    expect((await getExecutionEffects(row.id)).find(e => e.kind === "identity_send")!.state).toBe("confirmed");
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
        expect(await run()).toMatchObject({ batch: { selected: 3, stop: "empty" } });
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
