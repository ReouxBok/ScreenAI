import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { auditLogs, savMailboxes, savThreads, savMessages, staffUsers, savIntakeExecutions, savIntakeExecutionBudget, savIntakeModelCalls, savIntakeRuns, savSyncState, savIntakeEffects, savIntakeEffectJournal, savIntakeJournal } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown, start: vi.fn() }));
// Scheduling is covered by hubspot-transport.test.ts; keep business scenarios
// independent of real rate-limit waits without replacing readers or guards.
vi.mock("../hubspot-transport", async importOriginal => {
  const { virtualSavHubspotTransportModule } = await import("../../../../test/sav-virtual-hubspot-transport");
  return virtualSavHubspotTransportModule(await importOriginal<typeof import("../hubspot-transport")>());
});
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
vi.mock("workflow/api", () => ({ start: state.start }));
vi.mock("@/workflows/sav-intake", () => ({ processSavIntakeWakeWorkflow: vi.fn() }));
import { encryptSavPayload } from "../crypto";
import { SAV_EXTERNAL_COMPLETION, readSavExternalCompletion } from "../external-completion";
import { savIntakeRuntimeConfig, intakeRuntimeHash, type IntakeRuntimeConfig } from "./runtime-contract";
import { SAV_INTAKE_OPERATIONAL_PROFILE } from "./budget-profile";
import { approveIntakeExecutionPolicy, intakeExecutionConfig, readIntakeExecutionAuthority, revokeIntakeExecutionPolicy, type ExecutionPolicy } from "./execution-policy";
import { assertSavIntakeCallPlan, claimSavIntakeRun, enqueueSavIntakeMessage, failSavIntakeRun, pendingSavIntakeRuns, readSavIntakeBudget, reserveSavIntakeCall } from "./runtime-store";
import { createIntakeExecutorAdapters } from "./execution-adapters";
import { admitIntakeExecution, getExecutionEffects } from "./execution-store";
import { enqueueConfiguredSavIntake, reconcileSavIntakeRuntime } from "./runtime";
import { dispatchPendingSavIntakeWakes, readSavIntakeWake, requestSavIntakeWake, savIntakeWakeStage, SAV_INTAKE_WAKE_MAX_DISPATCHES } from "./event-dispatch";
import { analyseSavIntakeWake, executeSavIntakeWake, processSavIntakeWake, type SavIntakeWakeDeps } from "./event-pipeline";
import type { ExecutorAdapters } from "./execution-types";
import { reconcileIntakeExecutor } from "./executor";
import { readSavAgentPause, SAV_AGENT_PAUSE_CODES } from "./agent-pause";

let f: Awaited<ReturnType<typeof createSavTestDb>>, p: ReturnType<typeof executionProvider>, environment: Record<string, string | undefined>;
let runtime: IntakeRuntimeConfig, adapters: ExecutorAdapters, mailboxId: string, threadId: string, messageId: string, policyId: string;
let profile: "qualification" | "operational" = "qualification", modelHits = 0;
const known = new Set<string>();
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template"];
const template = "SYNTHETIC exact template.\nSignature kept exactly.";
const customer = "customer@example.invalid", subject = "Synthetic connection failure", body = "The synthetic connection fails.";
const ticketPosts = () => p.calls.filter(c => c.method === "POST" && c.path.endsWith("/tickets")).length;
const later = (ms: number) => new Date(Date.now() + ms);
const ledger = () => f.db.select().from(savIntakeModelCalls);
const runJournal = async (id: string) => (await f.db.select({ kind: savIntakeJournal.kind }).from(savIntakeJournal).where(eq(savIntakeJournal.runId, id))).map(r => r.kind);

/** Synthetic Gemini behind the real transport, ledger reservation and settlement.
 * Every other request goes to the in-memory HubSpot provider (reads only here). */
const network: typeof fetch = async (url, init) => {
  if (String(url).startsWith("https://generativelanguage.googleapis.com/")) {
    modelHits++;
    const text = JSON.parse(String(init?.body)).contents[0].parts[0].text as string, data = JSON.parse(text);
    const mid = [...known].find(id => text.includes(id))!, catalogue = data.citationCatalogue as { id: string; sourceId: string }[];
    const answer = { messageId: mid, requests: [{ id: "r1", kind: "support", currentMessageId: mid, quoteId: catalogue.find(x => x.sourceId === "current")!.id }],
      ticketSummary: { title: "Panne de connexion fictive", description: "La connexion fictive ne marche plus.", requestIds: ["r1"] } };
    await new Promise(resolve => setTimeout(resolve, 5));
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 } });
  }
  return p.network(url, init);
};
const deps = (over: Partial<SavIntakeWakeDeps> = {}): SavIntakeWakeDeps => ({ env: () => environment, network, adapters, ...over });
const stubEnvironment = () => { for (const [k, v] of Object.entries(environment)) vi.stubEnv(k, v ?? ""); };
const run = async (id: string) => (await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, id)))[0];
const logged = () => JSON.stringify([...vi.mocked(console.info).mock.calls, ...vi.mocked(console.error).mock.calls]);
async function storedMessage(thread = threadId, options: { at?: Date; mailbox?: string; createdAt?: Date } = {}) {
  const [m] = await f.db.insert(savMessages).values({ threadId: thread, mailboxId: options.mailbox ?? mailboxId, direction: "inbound", gmailMessageId: randomUUID(), fromEmail: customer,
    toEmails: ["support@example.invalid"], subject, bodyCiphertext: encryptSavPayload({ text: body, headers: { "message-id": "<incoming@example.invalid>" }, attachments: [] }),
    receivedAt: options.at ?? new Date(), ...(options.createdAt ? { createdAt: options.createdAt } : {}) }).returning();
  known.add(m.id); return m;
}
const woken = (id: string) => requestSavIntakeWake(id, { env: environment, start: state.start });
const lossy = (kind: string): ExecutorAdapters => { let lose = true; return { ...adapters, dispatch: async (intent, signal) => {
  const result = await adapters.dispatch(intent, signal);
  if (lose && intent.kind === kind) { lose = false; throw Error("SAV_SYNTHETIC_RESPONSE_LOST"); }
  return result;
} }; };

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30000);
afterAll(async () => { await f?.client.close(); });
async function setup() {
  await f.client.exec("TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; DELETE FROM public.staff_users; TRUNCATE public.audit_logs; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key='sav-intake-execution-scan-v1'");
  await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "synthetic-admin", email: "ugo@limova.ai", name: "Synthetic Admin", role: "admin", active: true }).returning();
  state.user = { id: admin.clerkId, primaryEmailAddress: { emailAddress: admin.email, verification: { status: "verified" } } };
  mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@example.invalid" }).returning())[0].id;
  threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread", customerEmail: customer }).returning())[0].id;
  known.clear(); messageId = (await storedMessage()).id;
  const ref = { resourceId: "synthetic-template", revisionId: "v1", sha256: createHash("sha256").update(template).digest("hex") };
  const catalogue = [{ resource: ref, text: template, approvalId: "synthetic-approval", approvedBy: "synthetic-admin", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }];
  const enginePolicy = { relationRevision: "synthetic-relations", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: { identification: ref, registrationNotFound: ref } };
  const operational = profile === "operational" ? { budgetProfile: SAV_INTAKE_OPERATIONAL_PROFILE, maxRollingNanoUsd: 90_000_000_000 } : {};
  environment = { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: "a".repeat(40), SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake",
    SAV_ENCRYPTION_KEY_V1: process.env.SAV_ENCRYPTION_KEY_V1, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(catalogue),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10000).toISOString(), receivedAfter: new Date(Date.now() - 3600000).toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(), codeRevision: "a".repeat(40), policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash(catalogue), maxCalls: 30, maxNanoUsd: 3000000000, ...operational }) };
  runtime = savIntakeRuntimeConfig(environment)!;
  const policy: ExecutionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: runtime.codeRevision, enginePolicyHash: runtime.policyHash, resourcesHash: runtime.resourcesHash,
    createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, maxDossiers: 10, mutations, admission: { kind: "automatic" },
    ...(profile === "operational" ? { budgetProfile: SAV_INTAKE_OPERATIONAL_PROFILE } : {}) };
  const grant = await approveIntakeExecutionPolicy(policy); policyId = grant.id;
  environment = { ...environment, SAV_INTAKE_EVENT_DISPATCH: "on", SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
  p = executionProvider();
  p.setGmail((await f.db.select().from(savMessages).where(eq(savMessages.id, messageId)))[0].gmailMessageId!, "gmail-thread");
  adapters = createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => environment });
}
beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-execution-encryption-key-32-characters");
  state.start.mockReset(); state.start.mockResolvedValue({ runId: "wrun_synthetic" }); modelHits = 0; profile = "qualification";
  await setup();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("is OFF unless SAV_INTAKE_EVENT_DISPATCH=on; once on it starts after the run commit", async () => {
  stubEnvironment(); vi.stubEnv("SAV_INTAKE_EVENT_DISPATCH", "");
  const off = await enqueueConfiguredSavIntake(messageId) as { runId: string };
  expect(state.start).not.toHaveBeenCalled(); expect(await readSavIntakeWake(off.runId)).toBeNull();
  for (const value of ["true", "1", "ON"]) expect(await requestSavIntakeWake(off.runId, { env: { ...environment, SAV_INTAKE_EVENT_DISPATCH: value } })).toMatchObject({ reason: "event_dispatch_off" });
  vi.stubEnv("SAV_INTAKE_EVENT_DISPATCH", "on");
  const seen: (string | undefined)[] = [];
  state.start.mockImplementation(async (_workflow: unknown, [id]: [string]) => { seen.push((await run(id))?.state); });
  expect(await requestSavIntakeWake(off.runId)).toMatchObject({ dispatched: true, stage: "analysis" });
  expect(state.start.mock.calls[0][1]).toEqual([off.runId]); expect(seen).toEqual(["pending"]);
});

it("runs the real runtime with simulated providers: one model call settled, full confirmation, id-only logs", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!; await woken(id);
  const result = await processSavIntakeWake(id, deps());
  expect(result.analysis.state).toBe("observed"); expect(result.execution).toMatchObject({ state: "confirmed" });
  expect(modelHits).toBe(1);
  expect((await ledger()).map(r => r.state)).toEqual(["settled"]);
  expect((await readSavIntakeBudget(runtime)).callCount).toBe(1);
  expect(ticketPosts()).toBe(1);
  expect(result.timings).toMatchObject({ startToAnalysedMs: expect.any(Number), analysedToConfirmedMs: expect.any(Number) });
  expect(logged()).toContain("\"fullyConfirmed\":true");
  expect(logged()).not.toMatch(/customer@example\.invalid|Synthetic connection|synthetic connection fails|connexion fictive/i);
});

it("duplicating the same event during processing: one analysis, one effect", async () => {
  stubEnvironment();
  const a = await enqueueConfiguredSavIntake(messageId) as { runId: string }, b = await enqueueConfiguredSavIntake(messageId) as { runId: string };
  expect(b.runId).toBe(a.runId); expect(state.start).toHaveBeenCalledTimes(1);
  await Promise.all([processSavIntakeWake(a.runId, deps()), processSavIntakeWake(a.runId, deps()), processSavIntakeWake(a.runId, deps())]);
  expect(modelHits).toBe(1); expect(await ledger()).toHaveLength(1);
  expect(ticketPosts()).toBe(1); expect(await f.db.select().from(savIntakeExecutions)).toHaveLength(1);
  expect((await run(a.runId)).attempts).toBe(1);
});

it("interruption after an observed analysis resumes admission without any model call", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  expect((await analyseSavIntakeWake(id, deps())).state).toBe("observed"); // process dies here
  expect(await savIntakeWakeStage(id)).toBe("admission");
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 1 });
  expect(state.start.mock.calls[0][0]).toBe(id);
  const resumed = await processSavIntakeWake(id, deps());
  expect(resumed.analysis).toMatchObject({ state: "done", reason: "admission" });
  expect(resumed.execution).toMatchObject({ state: "confirmed" });
  expect(modelHits).toBe(1); expect(await ledger()).toHaveLength(1); expect(ticketPosts()).toBe(1);
});

it("interruption after admission resumes that same execution, without a new admission", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  await analyseSavIntakeWake(id, deps());
  const config = intakeExecutionConfig(environment)!, { policy } = await readIntakeExecutionAuthority(config);
  const admitted = (await admitIntakeExecution(id, { runtime, policy, config, env: () => environment, adapters, signal: AbortSignal.timeout(30000) }))!; // process dies here
  expect(await savIntakeWakeStage(id)).toBe("execution");
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 1 });
  const resumed = await processSavIntakeWake(id, deps());
  expect(resumed.execution).toMatchObject({ state: "confirmed" });
  const executions = await f.db.select().from(savIntakeExecutions);
  expect(executions.map(e => e.id)).toEqual([admitted.id]);
  expect((await f.db.select().from(savIntakeExecutionBudget))[0].admitted).toBe(1);
  expect(modelHits).toBe(1); expect(ticketPosts()).toBe(1);
  // Confirmed: no durable work, no wake, no model call.
  expect(await savIntakeWakeStage(id)).toBeNull();
  expect(await requestSavIntakeWake(id, { env: environment, start: state.start, now: later(600_000) })).toMatchObject({ dispatched: false, reason: "no_durable_work" });
  expect((await processSavIntakeWake(id, deps())).execution).toBeNull();
  expect(modelHits).toBe(1); expect(ticketPosts()).toBe(1);
});

it("an uncertain effect is reconciled on resume, never re-sent", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  const first = await processSavIntakeWake(id, deps({ adapters: lossy("ticket_create") }));
  expect(first.execution?.state).toBe("uncertain"); expect(ticketPosts()).toBe(1);
  expect(first.timings?.analysedToConfirmedMs).toBeNull();
  expect(await savIntakeWakeStage(id)).toBe("execution");
  const again = await executeSavIntakeWake(id, deps());
  expect(["uncertain", "waiting", "confirmed"]).toContain(again.state);
  expect(ticketPosts()).toBe(1); expect(modelHits).toBe(1);
  const execution = (await f.db.select().from(savIntakeExecutions))[0];
  expect((await getExecutionEffects(execution.id)).filter(e => e.kind === "ticket_create")).toHaveLength(1);
});

it("a partial confirmation never reports a full confirmation metric", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  await woken(id);
  const result = await processSavIntakeWake(id, deps({ adapters: lossy("email_associate") }));
  const effects = await getExecutionEffects((await f.db.select().from(savIntakeExecutions))[0].id);
  expect(effects.find(e => e.kind === "ticket_create")?.state).toBe("confirmed");
  expect(effects.find(e => e.kind === "email_associate")?.state).not.toBe("confirmed");
  expect(result.execution?.state).not.toBe("confirmed");
  expect(result.timings?.analysedToConfirmedMs).toBeNull();
  expect(logged()).toContain("\"fullyConfirmed\":false");
});

it("pause, revocation, newer message and external handling are refused", async () => {
  // Pause: claim refuses, no model call, attempts untouched.
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  await f.db.update(savThreads).set({ aiPaused: true }).where(eq(savThreads.id, threadId));
  expect((await processSavIntakeWake(id, deps())).analysis.state).not.toBe("observed");
  expect(modelHits).toBe(0); expect((await run(id)).attempts).toBe(0);
  await f.db.update(savThreads).set({ aiPaused: false }).where(eq(savThreads.id, threadId));
  // External handling: the directly imported canonical reader fences the wake.
  await f.db.insert(auditLogs).values({ actorEmail: "ugo@limova.ai", action: SAV_EXTERNAL_COMPLETION, entityType: "sav_message", entityId: messageId,
    technicalMetadata: { version: 1, threadId, batchId: randomUUID(), receivedBefore: later(60_000).toISOString(), reason: "processed_outside_studio" } });
  expect(await analyseSavIntakeWake(id, deps())).toMatchObject({ state: "skipped", reason: "external_completion" });
  expect(await analyseSavIntakeWake(id, deps({ readExternalCompletion: undefined }))).toMatchObject({ state: "skipped", reason: "external_completion" });
  await f.db.delete(auditLogs).where(eq(auditLogs.action, SAV_EXTERNAL_COMPLETION));
  expect(modelHits).toBe(0);
  // Revocation after analysis: no admission, no effect.
  expect((await analyseSavIntakeWake(id, deps())).state).toBe("observed");
  await revokeIntakeExecutionPolicy(policyId, "synthetic revocation for the event test");
  expect(await executeSavIntakeWake(id, deps())).toMatchObject({ state: "waiting", reason: "SAV_INTAKE_EXECUTION_PERMISSION_REVOKED" });
  expect(ticketPosts()).toBe(0);
  // Newer inbound: the old run is fenced, then superseded and never woken.
  await setup();
  const old = (await enqueueSavIntakeMessage(messageId, runtime))!;
  expect((await analyseSavIntakeWake(old, deps())).state).toBe("observed");
  const newer = await storedMessage(threadId, { at: later(1000), createdAt: later(1000) });
  expect((await executeSavIntakeWake(old, deps())).state).not.toBe("confirmed");
  await enqueueSavIntakeMessage(newer.id, runtime);
  expect(await requestSavIntakeWake(old, { env: environment, start: state.start })).toMatchObject({ reason: "no_durable_work" });
  expect(ticketPosts()).toBe(0);
});

it("historical and other-mailbox messages are never woken", async () => {
  stubEnvironment();
  const historical = await storedMessage(threadId, { createdAt: new Date(Date.parse(runtime.createdAfter) - 1000), at: later(1000) });
  expect(await enqueueConfiguredSavIntake(historical.id)).not.toMatchObject({ runId: expect.any(String) });
  const otherMailbox = (await f.db.insert(savMailboxes).values({ email: "other@example.invalid" }).returning())[0].id;
  const otherThread = (await f.db.insert(savThreads).values({ mailboxId: otherMailbox, gmailThreadId: "other", customerEmail: customer }).returning())[0].id;
  expect(await enqueueConfiguredSavIntake((await storedMessage(otherThread, { mailbox: otherMailbox })).id)).not.toMatchObject({ runId: expect.any(String) });
  expect(state.start).not.toHaveBeenCalled();
});

it("wake bound is separate from business retries and never blocks the cron fallback", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  let at = Date.now(), dispatched = 0;
  for (let i = 0; i < SAV_INTAKE_WAKE_MAX_DISPATCHES + 2; i++) { at += 150_000; if ((await requestSavIntakeWake(id, { env: environment, start: state.start, now: new Date(at) })).dispatched) dispatched++; }
  expect(dispatched).toBe(SAV_INTAKE_WAKE_MAX_DISPATCHES);
  expect((await readSavIntakeWake(id))?.technicalMetadata.state).toBe("abandoned");
  expect((await run(id)).attempts).toBe(0);
  expect((await pendingSavIntakeRuns(runtime)).map(r => r.id)).toContain(id); // cron still owns it
  // SAV-188 (Ugo 03/12, Q1): a run analysed once whose retry is due (none scheduled) is woken once more; the second
  // attempt is the last one of the version, as before; a third is never woken.
  await setup();
  // A settled but unusable model answer: the attempt is consumed and accounted for.
  const failing: typeof fetch = async (url, init) => String(url).startsWith("https://generativelanguage.googleapis.com/")
    ? Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{invalid-json" }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 } })
    : p.network(url, init);
  const second = (await enqueueSavIntakeMessage(messageId, runtime))!;
  const failed = await analyseSavIntakeWake(second, deps({ network: failing }));
  expect(failed.state).toBe("waiting");
  expect(await run(second)).toMatchObject({ attempts: 1, leaseUntil: null });
  expect(await savIntakeWakeStage(second)).toBe("analysis");
  expect((await pendingSavIntakeRuns(runtime)).map(r => r.id)).toContain(second);
  state.start.mockClear();
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 1 });
  expect(state.start).toHaveBeenCalledWith(second);
  const again = await analyseSavIntakeWake(second, deps({ network: failing }));
  expect(again.state).toBe("waiting");
  expect((await run(second)).attempts).toBe(2);
  expect(await savIntakeWakeStage(second)).toBeNull();
  expect(await analyseSavIntakeWake(second, deps())).toMatchObject({ state: "skipped", reason: "no_durable_work" });
  expect(modelHits).toBe(0);
  state.start.mockClear();
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start, now: later(300_000) })).toEqual({ dispatched: 0 });
  // Two attempts: the version's bound, unchanged; neither a wake nor the cron starts a third.
  expect((await pendingSavIntakeRuns(runtime, later(300_000))).map(r => r.id)).not.toContain(second);
});

it("SAV-188 Q1: a run in a scheduled provider retry chain is never woken, even past its due time; the cron keeps its pace", async () => {
  const unavailable: typeof fetch = async (url, init) => String(url).startsWith("https://generativelanguage.googleapis.com/") ? new Response("busy", { status: 503 }) : p.network(url, init);
  const invalid: typeof fetch = async (url, init) => String(url).startsWith("https://generativelanguage.googleapis.com/")
    ? Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{invalid-json" }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 } })
    : p.network(url, init);
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  await analyseSavIntakeWake(id, deps({ network: invalid }));
  expect(await run(id)).toMatchObject({ attempts: 1, leaseUntil: null });
  // Second attempt during a provider outage: the attempt is given back and a retry is scheduled (unchanged policy).
  await analyseSavIntakeWake(id, deps({ network: unavailable }));
  const scheduled = await run(id);
  expect(scheduled.attempts).toBe(1);
  expect(scheduled.leaseUntil?.getTime()).toBeGreaterThan(Date.now());
  expect(await runJournal(id)).toContain("retry_scheduled");
  for (const at of [later(0), later(scheduled.leaseUntil!.getTime() - Date.now() + 60_000)]) {
    state.start.mockClear();
    expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start, now: at })).toEqual({ dispatched: 0 });
    expect(await requestSavIntakeWake(id, { env: environment, start: state.start, now: at })).toMatchObject({ dispatched: false, reason: "no_durable_work" });
  }
  // The cron still owns it once due, exactly as before.
  expect((await pendingSavIntakeRuns(runtime, later(scheduled.leaseUntil!.getTime() - Date.now() + 60_000))).map(r => r.id)).toContain(id);
});

it("operational_utc_v1: distinct messages processed concurrently keep budget and admission accounting", async () => {
  profile = "operational"; await setup();
  expect(runtime.budgetProfile).toBe(SAV_INTAKE_OPERATIONAL_PROFILE);
  const otherThread = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread-b", customerEmail: customer }).returning())[0].id;
  const other = await storedMessage(otherThread);
  const ids = [(await enqueueSavIntakeMessage(messageId, runtime))!, (await enqueueSavIntakeMessage(other.id, runtime))!];
  // This accounting scenario compares two analyses of the initial CRM snapshot.
  // Synchronize their execution fences explicitly instead of relying on search
  // rate-limit sleeps to keep the first write behind the second analysis.
  const executionArrivals = new Set<string>();
  const fenceCalls = new Map<string, number>();
  let release!: () => void;
  const bothAnalysed = new Promise<void>(resolve => { release = resolve; });
  const concurrentDeps = deps({ readExternalCompletion: async message => {
    const calls = (fenceCalls.get(message.id) ?? 0) + 1;
    fenceCalls.set(message.id, calls);
    if (calls === 2) {
      executionArrivals.add(message.id);
      if (executionArrivals.size === ids.length) release();
      await bothAnalysed;
    }
    // Re-read the real fence after waiting; no completion or pause is bypassed.
    return readSavExternalCompletion(message);
  } });
  const results = await Promise.all(ids.map(id => processSavIntakeWake(id, concurrentDeps)));
  expect(executionArrivals).toEqual(new Set([messageId, other.id]));
  expect(results.map(r => r.analysis.state), JSON.stringify(results)).toEqual(["observed", "observed"]);
  expect(modelHits).toBe(2);
  const rows = await ledger();
  expect(rows.map(r => r.state)).toEqual(["settled", "settled"]);
  const budget = await readSavIntakeBudget(runtime);
  expect(budget.callCount).toBe(2); expect(budget.chargedNanoUsd).toBe(rows.reduce((sum, r) => sum + r.chargedNanoUsd, 0));
  const executions = await f.db.select().from(savIntakeExecutions);
  expect((await f.db.select().from(savIntakeExecutionBudget))[0].admitted).toBe(executions.length);
  // Same contact: the occupation lets at most one write at a time, never a doubled ticket per message.
  expect(ticketPosts()).toBeLessThanOrEqual(executions.length);
});


it("keeps the external-completion test seam while defaulting to the canonical reader", async () => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  const read = vi.fn(async () => ({ synthetic: true }));
  expect(await analyseSavIntakeWake(id, deps({ readExternalCompletion: read }))).toMatchObject({ state: "skipped", reason: "external_completion" });
  expect(read).toHaveBeenCalledWith({ id: messageId, threadId, receivedAt: (await f.db.select().from(savMessages).where(eq(savMessages.id, messageId)))[0].receivedAt });
  expect(modelHits).toBe(0); expect((await run(id)).attempts).toBe(0);
});

it.each(["pending", "observed", "admitted"] as const)("recovery skips more than LIMIT blocked %s dossiers before pagination, across passes", async stage => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  if (stage !== "pending") await analyseSavIntakeWake(id, deps());
  const source = await run(id);
  let execution: typeof savIntakeExecutions.$inferSelect | undefined;
  if (stage === "admitted") {
    const config = intakeExecutionConfig(environment)!, { policy } = await readIntakeExecutionAuthority(config);
    execution = (await admitIntakeExecution(id, { runtime, policy, config, env: () => environment, adapters, signal: AbortSignal.timeout(30000) }))!;
  }
  const blocked: string[] = [];
  const now = new Date(), old = new Date(now.getTime() - 600_000);
  // Each family alone exceeds LIMIT=4. No cursor, attempts or business state
  // is rewritten to get past paused, handled, leased or exhausted older rows.
  for (const kind of ["paused", "external", "lease", "exhausted", "stale", "config", "recent"] as const) {
    for (let n = 0; n < 5; n++) {
      const thread = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: customer, aiPaused: kind === "paused" }).returning())[0];
      const message = await storedMessage(thread.id);
      const copy = (await f.db.insert(savIntakeRuns).values({ ...source, id: randomUUID(), threadId: thread.id, messageId: message.id,
        configHash: kind === "config" ? "stale-config" : source.configHash, createdAt: old, updatedAt: old,
        ...(kind === "lease" && stage !== "admitted" ? { leaseToken: randomUUID(), leaseUntil: later(600_000) } : {}) }).returning())[0];
      blocked.push(copy.id);
      if (execution) await f.db.insert(savIntakeExecutions).values({ ...execution, id: randomUUID(), runId: copy.id, threadId: thread.id, messageId: message.id, createdAt: old, updatedAt: old,
        ...(kind === "lease" ? { leaseToken: randomUUID(), leaseUntil: later(600_000) } : {}) });
      if (kind === "external") await f.db.insert(auditLogs).values({ actorEmail: "ugo@limova.ai", action: SAV_EXTERNAL_COMPLETION, entityType: "sav_message", entityId: message.id,
        technicalMetadata: { version: 1, threadId: thread.id, batchId: randomUUID(), receivedBefore: later(60_000).toISOString(), reason: "processed_outside_studio" } });
      // A genuinely newer mail: received AND stored later. A provider date alone in the future is
      // bounded by storage time (étape 1), which made this fixture tie with the older mail.
      if (kind === "stale") await storedMessage(thread.id, { at: later(1000), createdAt: later(1000) });
      if (kind === "exhausted" || kind === "recent") await f.db.insert(auditLogs).values({ actorEmail: "system", action: "sav_intake_wake_requested", entityType: "sav_intake_wake", entityId: copy.id,
        technicalMetadata: { state: kind === "exhausted" ? "abandoned" : "running", dispatches: kind === "exhausted" ? SAV_INTAKE_WAKE_MAX_DISPATCHES : 1,
          lastDispatchedAt: kind === "exhausted" ? old.toISOString() : now.toISOString() } });
    }
  }
  const eligible = [id];
  for (let n = 0; n < 5; n++) {
    const thread = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: customer }).returning())[0];
    // Deterministic order: each copy's mail is received and stored 1 ms after the previous one (no wall-clock ties under load).
    const at = new Date(now.getTime() + n + 1);
    const message = await storedMessage(thread.id, { at, createdAt: at });
    const copy = (await f.db.insert(savIntakeRuns).values({ ...source, id: randomUUID(), threadId: thread.id, messageId: message.id, createdAt: at, updatedAt: at }).returning())[0];
    eligible.push(copy.id);
    if (execution) await f.db.insert(savIntakeExecutions).values({ ...execution, id: randomUUID(), runId: copy.id, threadId: thread.id, messageId: message.id, createdAt: at, updatedAt: at });
  }
  const attempts = (await f.db.select().from(savIntakeRuns)).map(r => [r.id, r.attempts]);
  const budget = await readSavIntakeBudget(runtime), admitted = (await f.db.select().from(savIntakeExecutionBudget))[0]?.admitted;
  for (let pass = 0; pass < 3; pass++) {
    state.start.mockReset();
    // SAV-92 fix 4: every fixture mail is recent, so the analysis lane serves the newest first (observed/admitted keep their order).
    const page = (stage === "pending" ? [...eligible].reverse() : eligible).slice(pass * 4, (pass + 1) * 4);
    expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start, limit: 4 })).toEqual({ dispatched: page.length });
    expect(state.start.mock.calls.map(call => call[0])).toEqual(page);
  }
  expect((await f.db.select().from(savIntakeRuns)).map(r => [r.id, r.attempts])).toEqual(attempts);
  expect(await readSavIntakeBudget(runtime)).toEqual(budget);
  expect((await f.db.select().from(savIntakeExecutionBudget))[0]?.admitted).toBe(admitted);
  expect(modelHits).toBe(stage === "pending" ? 0 : 1); expect(ticketPosts()).toBe(0);
  expect(await f.db.select().from(savThreads).then(rows => rows.filter(t => t.aiPaused))).toHaveLength(5);
  expect(blocked).not.toContain(id);
});

it.each(["observed", "admitted"] as const)("a terminal wake hint cannot hide durable %s work after a transient skip or lost step", async stage => {
  const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
  await woken(id);
  await analyseSavIntakeWake(id, deps());
  if (stage === "admitted") {
    const config = intakeExecutionConfig(environment)!, { policy } = await readIntakeExecutionAuthority(config);
    await admitIntakeExecution(id, { runtime, policy, config, env: () => environment, adapters, signal: AbortSignal.timeout(30000) });
  } else {
    // Temporary execution OFF leaves admission durable and must stay waiting.
    expect(await executeSavIntakeWake(id, deps({ env: () => ({ ...environment, SAV_INTAKE_EXECUTION_MODE: "off" }) }))).toMatchObject({ state: "skipped", reason: "execution_off" });
    expect((await readSavIntakeWake(id))?.technicalMetadata.state).toBe("waiting");
  }
  // Legacy terminal marker / workflow dies between steps: neither is business truth.
  const marker = (await readSavIntakeWake(id))!;
  await f.db.update(auditLogs).set({ technicalMetadata: { ...marker.technicalMetadata, state: "completed", lastDispatchedAt: new Date(Date.now() - 150_000).toISOString() } }).where(eq(auditLogs.id, marker.id));
  state.start.mockReset();
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 1 });
  expect(state.start.mock.calls.map(call => call[0])).toEqual([id]);
  expect((await readSavIntakeWake(id))?.technicalMetadata.dispatches).toBe(2);
  expect((await processSavIntakeWake(id, deps())).execution).toMatchObject({ state: "confirmed" });
  expect((await processSavIntakeWake(id, deps())).execution).toBeNull();
  expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 0 });
  expect(modelHits).toBe(1); expect(ticketPosts()).toBe(1);
  expect((await run(id)).attempts).toBe(1);
});

describe("SAV-33 agent pause", () => {
  const PAUSE_KEY = "sav-agent-pause.v1:intake";
  async function setPause(level: "running" | "actions_paused" | "fully_paused", cursor?: string) {
    const values = { key: PAUSE_KEY, status: "active", updatedAt: new Date(), cursor: cursor ?? encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "intake", level,
      setBy: "ugo@limova.ai", setAt: new Date().toISOString(), reason: "synthetic pause" }) };
    await f.db.insert(savSyncState).values(values).onConflictDoUpdate({ target: savSyncState.key, set: values });
  }
  const journalKinds = async (id: string) => (await f.db.select({ kind: savIntakeJournal.kind }).from(savIntakeJournal).where(eq(savIntakeJournal.runId, id))).map(r => r.kind);
  const writes = () => p.calls.filter(c => c.method !== "GET" && !c.path.endsWith("/search") && !c.path.endsWith("/read")).length;
  afterEach(async () => { vi.useRealTimers(); await f.db.delete(savSyncState).where(eq(savSyncState.key, PAUSE_KEY)); });

  it("REVIEW pause after dispatch marker remains resumable without a phantom uncertain action", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    await analyseSavIntakeWake(id, deps());
    const config = intakeExecutionConfig(environment)!, { policy } = await readIntakeExecutionAuthority(config);
    const options = { runtime, policy, config, env: () => environment, adapters, signal: AbortSignal.timeout(30000) };
    const execution = (await admitIntakeExecution(id, options))!;
    const { executeIntakePass } = await import("./executor");
    await executeIntakePass(execution.id, options, { afterMarker: async () => setPause("fully_paused") });
    expect(ticketPosts()).toBe(0);
    await setPause("running");
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(eq(savIntakeEffects.executionId, execution.id));
    await executeIntakePass(execution.id, options);
    expect(ticketPosts()).toBe(1);
  });

  describe.each(["actions_paused", "fully_paused"] as const)("dispatch boundary under %s", level => {
    async function admitted() {
      const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
      await analyseSavIntakeWake(id, deps());
      const config = intakeExecutionConfig(environment)!, { policy } = await readIntakeExecutionAuthority(config);
      const options = { runtime, policy, config, env: () => environment, adapters, signal: AbortSignal.timeout(30000) };
      const { executeIntakePass } = await import("./executor");
      return { options, execution: (await admitIntakeExecution(id, options))!, executeIntakePass };
    }
    const effectKinds = async (executionId: string) => (await f.db.select({ kind: savIntakeEffectJournal.kind }).from(savIntakeEffectJournal)
      .where(eq(savIntakeEffectJournal.executionId, executionId))).map(r => r.kind);
    const states = async (executionId: string) => (await getExecutionEffects(executionId)).map(e => [e.kind, e.state, e.reconcileAttempts]);

    it("before the marker: nothing marked, nothing sent, the pass waits and resumes once", async () => {
      const { options, execution, executeIntakePass } = await admitted();
      expect(await executeIntakePass(execution.id, options, { beforeMarker: async () => setPause(level) })).toMatchObject({ state: "waiting", reason: SAV_AGENT_PAUSE_CODES[level] });
      expect(await states(execution.id)).toEqual([["ticket_create", "planned", 0]]);
      expect(await effectKinds(execution.id)).not.toContain("dispatched");
      expect(ticketPosts()).toBe(0);
      await setPause("running");
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ state: "confirmed" });
      expect(ticketPosts()).toBe(1);
    });

    it("after the marker, before the provider call: the marker is withdrawn, never uncertain, and a second pass sends exactly once", async () => {
      const { options, execution, executeIntakePass } = await admitted();
      expect(await executeIntakePass(execution.id, options, { afterMarker: async () => setPause(level) })).toMatchObject({ state: "waiting", reason: SAV_AGENT_PAUSE_CODES[level] });
      expect(await states(execution.id)).toEqual([["ticket_create", "planned", 0]]);
      expect(await effectKinds(execution.id)).toEqual(expect.arrayContaining(["dispatched", "dispatch_withdrawn"]));
      expect(await effectKinds(execution.id)).not.toContain("uncertain");
      expect((await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, execution.id)))[0]).toMatchObject({ state: "waiting", leaseToken: null });
      // Still paused: two more passes and the cron change nothing.
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ skipped: SAV_AGENT_PAUSE_CODES[level] });
      expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: SAV_AGENT_PAUSE_CODES[level], recovered: 0 });
      expect(ticketPosts()).toBe(0);
      await setPause("running");
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ state: "confirmed" });
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ skipped: "occupied" });
      expect(ticketPosts()).toBe(1);
    });

    it("after the send with its acknowledgement: the admitted action finishes and is verified, never sent again", async () => {
      const { options, execution, executeIntakePass } = await admitted();
      expect(await executeIntakePass(execution.id, options, { afterAck: async () => setPause(level) })).toMatchObject({ state: "waiting", reason: SAV_AGENT_PAUSE_CODES[level] });
      expect(await states(execution.id)).toEqual([["ticket_create", "confirmed", 0]]);
      expect(await effectKinds(execution.id)).not.toContain("dispatch_withdrawn");
      await setPause("running");
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ state: "confirmed" });
      expect(ticketPosts()).toBe(1);
    });

    it("after the send with a lost acknowledgement: the action stays verify-only, is never withdrawn nor sent again", async () => {
      const { options, execution, executeIntakePass } = await admitted();
      const lost: ExecutorAdapters = { ...adapters, dispatch: async (intent, signal) => {
        await adapters.dispatch(intent, signal); await setPause(level); throw Error("SAV_SYNTHETIC_RESPONSE_LOST");
      } };
      expect(await executeIntakePass(execution.id, { ...options, adapters: lost })).toMatchObject({ state: "uncertain", reason: "SAV_SYNTHETIC_RESPONSE_LOST" });
      expect(await states(execution.id)).toEqual([["ticket_create", "uncertain", 1]]);
      expect(await effectKinds(execution.id)).not.toContain("dispatch_withdrawn");
      await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(eq(savIntakeEffects.executionId, execution.id));
      // Read-only recovery runs during the pause and confirms the ticket that was really created.
      expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: SAV_AGENT_PAUSE_CODES[level], recovered: 1 });
      expect((await states(execution.id))[0].slice(0, 2)).toEqual(["ticket_create", "confirmed"]);
      await setPause("running");
      expect(await executeIntakePass(execution.id, options)).toMatchObject({ state: "confirmed" });
      expect(ticketPosts()).toBe(1);
    });
  });

  it("fully_paused: no claim, no model reservation, no wake; incoming mail is stored and waits", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    await setPause("fully_paused");
    expect(await woken(id)).toMatchObject({ dispatched: false, reason: "SAV_INTAKE_AGENT_FULLY_PAUSED" });
    expect(await readSavIntakeWake(id)).toBeNull();
    expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toMatchObject({ skipped: "SAV_INTAKE_AGENT_FULLY_PAUSED" });
    const before = await journalKinds(id);
    expect(await claimSavIntakeRun(id, runtime)).toBeNull();
    // A wake started just before the pause reaches the claim and stops there.
    expect((await analyseSavIntakeWake(id, deps())).state).not.toBe("observed");
    expect(modelHits).toBe(0); expect(await ledger()).toHaveLength(0);
    expect(await run(id)).toMatchObject({ attempts: 0, state: "pending", leaseToken: null });
    expect(await journalKinds(id)).toEqual(before);
    // A new mail is stored and queued during the pause, without any wake.
    stubEnvironment();
    const otherThread = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread-b", customerEmail: customer }).returning())[0].id;
    const incoming = await enqueueConfiguredSavIntake((await storedMessage(otherThread)).id) as { runId: string };
    expect(incoming.runId).toEqual(expect.any(String));
    expect(state.start).not.toHaveBeenCalled();
    expect((await pendingSavIntakeRuns(runtime)).map(r => r.id)).toEqual(expect.arrayContaining([id, incoming.runId]));
  });

  it("a pause during an analysis refuses the reservation and gives the attempt back", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!, lease = (await claimSavIntakeRun(id, runtime))!;
    expect(lease.run.attempts).toBe(1);
    await setPause("fully_paused");
    await expect(reserveSavIntakeCall(lease, runtime, "paused-call")).rejects.toThrow("SAV_INTAKE_AGENT_FULLY_PAUSED");
    await expect(assertSavIntakeCallPlan(messageId, runtime, [intakeRuntimeHash("paused-plan")])).rejects.toThrow("SAV_INTAKE_AGENT_FULLY_PAUSED");
    expect(await ledger()).toHaveLength(0);
    await failSavIntakeRun(lease, { revision: "sav-intake-runtime.v1", effects: "not_connected", reason: "SAV_INTAKE_AGENT_FULLY_PAUSED" } as never);
    expect(await run(id)).toMatchObject({ attempts: 0, state: "waiting" });
    expect(await journalKinds(id)).toContain("agent_paused");
    expect(await journalKinds(id)).not.toContain("attempts_exhausted");
    // Real runtime: the pause lands while the CRM is read; nothing is published, the attempt is refunded.
    await setPause("running");
    let paused = false;
    const pausing: typeof fetch = async (url, init) => {
      if (!paused && !String(url).startsWith("https://generativelanguage.googleapis.com/")) { paused = true; await setPause("fully_paused"); }
      return network(url, init);
    };
    expect((await analyseSavIntakeWake(id, deps({ network: pausing }))).state).toBe("waiting");
    expect(paused).toBe(true);
    expect(await run(id)).toMatchObject({ attempts: 0, state: "waiting" });
    expect(await savIntakeWakeStage(id)).toBe("analysis");
    await setPause("running");
    expect((await analyseSavIntakeWake(id, deps())).state).toBe("observed");
    expect((await run(id)).attempts).toBe(1);
  });

  it("actions_paused: analysis continues, no admission, no effect, no execution wake; resume executes once", async () => {
    await setPause("actions_paused");
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    expect(await woken(id)).toMatchObject({ dispatched: true, stage: "analysis" });
    const first = await processSavIntakeWake(id, deps());
    expect(first.analysis.state).toBe("observed");
    expect(first.execution).toMatchObject({ state: "skipped", reason: "SAV_INTAKE_AGENT_ACTIONS_PAUSED" });
    expect(await requestSavIntakeWake(id, { env: environment, start: state.start, now: later(600_000) })).toMatchObject({ dispatched: false, reason: "SAV_INTAKE_AGENT_ACTIONS_PAUSED" });
    expect((await readSavIntakeWake(id))?.technicalMetadata.dispatches).toBe(1);
    expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: "SAV_INTAKE_AGENT_ACTIONS_PAUSED" });
    expect(await f.db.select().from(savIntakeExecutions)).toHaveLength(0);
    expect(writes()).toBe(0); expect(ticketPosts()).toBe(0);
    await setPause("running");
    expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start, now: later(600_000) })).toEqual({ dispatched: 1 });
    expect((await processSavIntakeWake(id, deps())).execution).toMatchObject({ state: "confirmed" });
    expect(modelHits).toBe(1); expect(ticketPosts()).toBe(1);
  });

  it("a pause between two effects stops the next dispatch while in-flight reconciliation continues", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    const pausing: ExecutorAdapters = { ...adapters, dispatch: async (intent, signal) => {
      const result = await adapters.dispatch(intent, signal);
      if (intent.kind === "ticket_create") await setPause("fully_paused");
      return result;
    } };
    const first = await processSavIntakeWake(id, deps({ adapters: pausing }));
    expect(first.execution).toMatchObject({ state: "waiting", reason: "SAV_INTAKE_AGENT_FULLY_PAUSED" });
    const execution = (await f.db.select().from(savIntakeExecutions))[0];
    // The acknowledged create was still verified read-only and confirmed; nothing else left.
    expect((await getExecutionEffects(execution.id)).map(e => [e.kind, e.state])).toEqual([["ticket_create", "confirmed"]]);
    expect(ticketPosts()).toBe(1);
    expect(await executeSavIntakeWake(id, deps())).toMatchObject({ state: "skipped", reason: "SAV_INTAKE_AGENT_FULLY_PAUSED" });
    expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: "SAV_INTAKE_AGENT_FULLY_PAUSED" });
    expect((await getExecutionEffects(execution.id))).toHaveLength(1);
    await setPause("running");
    expect(await executeSavIntakeWake(id, deps())).toMatchObject({ state: "confirmed" });
    expect(ticketPosts()).toBe(1);
  });

  it("read-only reconciliation of a lost acknowledgement continues during a full pause, without a second dispatch", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    expect((await processSavIntakeWake(id, deps({ adapters: lossy("ticket_create") }))).execution?.state).toBe("uncertain");
    const execution = (await f.db.select().from(savIntakeExecutions))[0];
    await setPause("fully_paused");
    await f.db.update(savIntakeEffects).set({ nextReconcileAt: null }).where(eq(savIntakeEffects.executionId, execution.id));
    expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: "SAV_INTAKE_AGENT_FULLY_PAUSED", recovered: 1 });
    expect((await getExecutionEffects(execution.id)).map(e => [e.kind, e.state])).toEqual([["ticket_create", "confirmed"]]);
    expect(ticketPosts()).toBe(1); expect(writes()).toBe(1);
  });

  it("a corrupted setting fails closed as fully paused with its own code", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    await setPause("running", "not-a-valid-ciphertext");
    expect(await readSavAgentPause(f.db)).toMatchObject({ level: "fully_paused", invalid: true });
    expect(await woken(id)).toMatchObject({ dispatched: false, reason: "SAV_INTAKE_AGENT_PAUSE_INVALID" });
    expect(await claimSavIntakeRun(id, runtime)).toBeNull();
    expect(await reconcileIntakeExecutor({ env: () => environment, adapters })).toMatchObject({ skipped: "SAV_INTAKE_AGENT_PAUSE_INVALID" });
    // A valid row for another agent is not a valid intake row.
    await setPause("running", encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "v2", level: "running", setBy: "ugo@limova.ai", setAt: new Date().toISOString(), reason: "synthetic" }));
    expect(await readSavAgentPause(f.db)).toMatchObject({ level: "fully_paused", invalid: true });
    expect(modelHits).toBe(0); expect((await run(id)).attempts).toBe(0);
  });

  it("env OFF still wins: a running switch never enables what the environment disables", async () => {
    const id = (await enqueueSavIntakeMessage(messageId, runtime))!;
    await setPause("running");
    expect(await requestSavIntakeWake(id, { env: { ...environment, SAV_INTAKE_EVENT_DISPATCH: "" }, start: state.start })).toMatchObject({ reason: "event_dispatch_off" });
    expect(await reconcileIntakeExecutor({ env: () => ({ ...environment, SAV_INTAKE_EXECUTION_MODE: "off" }), adapters })).toMatchObject({ skipped: "off" });
    await setPause("actions_paused");
    expect(await reconcileIntakeExecutor({ env: () => ({ ...environment, SAV_INTAKE_EXECUTION_MODE: "off" }), adapters })).toMatchObject({ skipped: "off" });
    expect(state.start).not.toHaveBeenCalled();
  });

  it("resume after midnight: dossiers deferred before the pause and mail received during it restart through cron and wakes (SAV-21 path)", async () => {
    profile = "operational"; await setup();
    // Analysis only, with an operational term long enough to cross midnight UTC.
    const pins = { ...JSON.parse(environment.SAV_INTAKE_RUNTIME_CONFIG!), expiresAt: new Date(Date.now() + 5 * 86400000).toISOString() };
    environment = { ...environment, SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify(pins), SAV_INTAKE_EXECUTION_MODE: "off" };
    runtime = savIntakeRuntimeConfig(environment)!;
    // 3.27 USD already counted today: above the 3 USD daily cap, well within the rolling cap.
    await f.db.insert(savIntakeModelCalls).values(Array.from({ length: 4 }, (_, i) => ({ messageKey: intakeRuntimeHash(`fill-${i}`), requestHash: intakeRuntimeHash(`fill-req-${i}`),
      state: "settled", reservedNanoUsd: 817152000, chargedNanoUsd: 817152000, createdAt: new Date(),
      payloadCiphertext: encryptSavPayload({ metadata: { inputTokens: 1048576, outputTokens: 8192, thoughtTokens: 0, totalTokens: 1056768 } }) })));
    const deferred = (await enqueueSavIntakeMessage(messageId, runtime))!;
    // Budget-exhausted evening: every wake of the deferred dossier is spent.
    let at = Date.now();
    for (let i = 0; i < SAV_INTAKE_WAKE_MAX_DISPATCHES; i++) { at += 150_000; await requestSavIntakeWake(deferred, { env: environment, start: state.start, now: new Date(at) }); expect(await claimSavIntakeRun(deferred, runtime)).toBeNull(); }
    expect(await journalKinds(deferred)).toContain("budget_deferred_before_attempt");
    expect(await run(deferred)).toMatchObject({ attempts: 0, state: "waiting" });
    await setPause("fully_paused");
    const otherThread = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread-b", customerEmail: customer }).returning())[0].id;
    const during = (await enqueueSavIntakeMessage((await storedMessage(otherThread)).id, runtime))!;
    expect(await woken(during)).toMatchObject({ dispatched: false });
    // Next UTC day, resume, then the ordinary cron ticks only (no manual replay or reset).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.parse(new Date().toISOString().slice(0, 10) + "T00:05:00Z") + 86400000));
    await setPause("running");
    stubEnvironment(); vi.stubGlobal("fetch", network); state.start.mockReset(); state.start.mockResolvedValue({ runId: "wrun_synthetic" });
    expect(await dispatchPendingSavIntakeWakes({ env: environment, start: state.start })).toEqual({ dispatched: 1 });
    expect(state.start.mock.calls.map(call => call[0])).toEqual([during]);
    for (let tick = 0; tick < 3; tick++) await reconcileSavIntakeRuntime();
    expect((await run(deferred)).state, JSON.stringify(await journalKinds(deferred))).toBe("observed");
    expect((await run(during)).state, JSON.stringify(await journalKinds(during))).toBe("observed");
    expect([(await run(deferred)).attempts, (await run(during)).attempts]).toEqual([1, 1]);
  });
});
