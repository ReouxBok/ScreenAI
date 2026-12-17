/** SAV-242: a dead end of the sorting agent (attempts exhausted, blocked, held) gets ONE last resort, a team ticket, through the normal V1 claim and
 * save; the old blocked stock is taken by the new code, never refused. Setting off: main's claim and selection exactly. Synthetic data only. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { auditLogs, savMailboxes, savMessages, savThreads, savIntakeRuns, savIntakeJournal, savSyncState } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload, decryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig, type IntakeRuntimePayload } from "./runtime-contract";
import { claimSavIntakeRun, enqueueSavIntakeMessage, pendingSavIntakeLastResortRuns, pendingSavIntakeRuns, readSavIntakeCurrent } from "./runtime-store";
import { analyseSavIntakeRuntime } from "./runtime";
import { SAV_INTAKE_ATTEMPT_POLICY } from "./attempt-policy";
import { countIntakeWithoutHubspotAction, SAV_INTAKE_LAST_RESORT_KIND } from "./no-silent-end";
import { SAV_EXTERNAL_COMPLETION } from "../external-completion";

const KEY = "synthetic-intake-runtime-encryption-key";
const HOUR = 3_600_000;
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string, pins: { receivedAfter: string; createdAfter: string; expiresAt: string };
function env(codeRevision: string, on: boolean) {
  const policy = { relationRevision: "synthetic-no-associations", admittedRelations: [], resources: {} };
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: codeRevision, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model", HUBSPOT_ACCESS_TOKEN: "fake-crm",
    SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, ...pins, codeRevision, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash([]), maxNanoUsd: 3_000_000_000, maxCalls: 30 }),
    SAV_INTAKE_ZERO_TO_VALIDATE: "on", ...(on ? { SAV_INTAKE_NO_SILENT_END: "on" } : {}) } as Record<string, string | undefined>;
}
const revision = (n: number) => String(n % 10).repeat(40);
const configOf = (n: number, on: boolean) => savIntakeRuntimeConfig(env(revision(n), on))!;

async function message(ageMs: number, ticketId: string | null = null) {
  const [thread] = await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid", hubspotTicketId: ticketId }).returning();
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId: thread.id, direction: "inbound", fromEmail: "client@exemple.invalid", toEmails: ["support@exemple.invalid"],
    subject: "Résiliation fictive", gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text: "Je souhaite résilier mon abonnement.", attachments: [], headers: {} }),
    receivedAt: new Date(Date.now() - ageMs), createdAt: new Date(Date.now() - 1000), analysisStatus: "pending" }).returning();
  return m;
}
async function observe(runId: string) {
  const [run] = await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, runId));
  const payload = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
  await f.db.update(savIntakeRuns).set({ attempts: run.attempts + 1, state: "observed", leaseUntil: null, leaseToken: null,
    payloadCiphertext: encryptSavPayload({ ...payload, plan: { synthetic: true } }) }).where(eq(savIntakeRuns.id, runId));
}
/** Lifetime attempts used up by successive deployments (production pattern), the last version never claimed and without marker. */
async function exhausted(on: boolean, ticketId: string | null = null) {
  const m = await message(30 * HOUR, ticketId);
  let id = (await enqueueSavIntakeMessage(m.id, configOf(0, on)))!;
  for (let i = 1; i <= SAV_INTAKE_ATTEMPT_POLICY.totalPerMessage; i++) { await observe(id); id = (await enqueueSavIntakeMessage(m.id, configOf(i, on)))!; }
  return { m, runId: id, config: configOf(SAV_INTAKE_ATTEMPT_POLICY.totalPerMessage, on), n: SAV_INTAKE_ATTEMPT_POLICY.totalPerMessage };
}
const journal = async (runId: string) => (await f.db.select().from(savIntakeJournal).where(eq(savIntakeJournal.runId, runId))).map(j => j.kind);
const mark = (runId: string, kind: string) => f.db.insert(savIntakeJournal).values({ runId, kind, payloadCiphertext: encryptSavPayload({ reason: kind }) });

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("EXTERNAL_NETWORK_FORBIDDEN"); }));
  await f.client.exec("TRUNCATE sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs; DELETE FROM sav.sync_state WHERE key LIKE 'sav-agent-pause%' OR key LIKE 'sav-intake-launch:%'");
  const now = Date.now();
  pins = { receivedAfter: new Date(now - 30 * 24 * HOUR).toISOString(), createdAfter: new Date(now - 600_000).toISOString(), expiresAt: new Date(now + HOUR).toISOString() };
  mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@exemple.invalid" }).returning())[0].id;
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("setting on: one last resort per dead end", () => {
  it("attempts exhausted: a team ticket plan (cancellation mail: nothing sent), no model and no HubSpot call, exactly once", async () => {
    const { m, runId, config, n } = await exhausted(true);
    const network = vi.fn(async () => { throw Error("EXTERNAL_NETWORK_FORBIDDEN"); });
    expect((await pendingSavIntakeRuns(config)).map(r => r.id)).not.toContain(runId);
    expect((await pendingSavIntakeLastResortRuns(config)).map(r => r.id)).toEqual([runId]);
    const result = await analyseSavIntakeRuntime(runId, config, { env: () => env(revision(n), true), network });
    expect(result).toMatchObject({ runId, state: "observed" });
    expect(network).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const current = (await readSavIntakeCurrent(m.threadId, config))!;
    expect(current.payload.reason).toBe("SAV_INTAKE_LAST_RESORT");
    expect(current.payload.plan?.decision.disposition.kind).toBe("sender_ticket");
    expect(current.payload.plan?.newTicket).toMatchObject({ owner: "leave_unassigned", stage: "new" });
    expect(current.payload.plan?.noteText).toContain("analyse automatique impossible, tentatives épuisées");
    expect(current.payload.plan?.steps.map(s => s.mutation)).not.toContain("send_identity_template");
    expect(await journal(runId)).toEqual(expect.arrayContaining([SAV_INTAKE_LAST_RESORT_KIND, "claimed", "observed"]));
    expect(await journal(runId)).not.toContain("attempts_exhausted");
    // Never a second one.
    await f.db.update(savIntakeRuns).set({ state: "waiting" }).where(eq(savIntakeRuns.id, runId));
    expect(await pendingSavIntakeLastResortRuns(config)).toEqual([]);
    expect(await claimSavIntakeRun(runId, config, new Date(), { noSilentEnd: true })).toBeNull();
    expect((await f.db.select().from(savIntakeJournal).where(eq(savIntakeJournal.kind, SAV_INTAKE_LAST_RESORT_KIND)))).toHaveLength(1);
  });

  it("old stock: a dossier the previous code left « à traiter à la main » (rescue_failed) is taken by the new code, never refused", async () => {
    const { m, runId, config, n } = await exhausted(true);
    await mark(runId, "attempts_exhausted"); await mark(runId, "rescue_failed");
    expect((await pendingSavIntakeLastResortRuns(config)).map(r => r.id)).toEqual([runId]);
    await analyseSavIntakeRuntime(runId, config, { env: () => env(revision(n), true) });
    const current = (await readSavIntakeCurrent(m.threadId, config))!;
    expect(current.payload.plan?.decision.disposition.kind).toBe("sender_ticket");
    expect(current.payload.plan?.noteText).toContain("même après la reprise");
  });

  it("a blocking marker the last resort cannot carry (deterministic_block) stays blocked", async () => {
    const { runId, config } = await exhausted(true);
    await mark(runId, "deterministic_block");
    expect(await pendingSavIntakeLastResortRuns(config)).toEqual([]);
    expect(await claimSavIntakeRun(runId, config, new Date(), { noSilentEnd: true })).toBeNull();
  });
});

describe("setting off: main exactly", () => {
  it("the exhausted dossier is never claimed and is marked attempts_exhausted, as today", async () => {
    const { runId, config, n } = await exhausted(false);
    const result = await analyseSavIntakeRuntime(runId, config, { env: () => env(revision(n), false) });
    expect(result).toMatchObject({ skipped: "not_claimed" });
    expect(await journal(runId)).toContain("attempts_exhausted");
    expect(await journal(runId)).not.toContain(SAV_INTAKE_LAST_RESORT_KIND);
    const [run] = await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, runId));
    expect(run.state).toBe("waiting");
  });
});

describe("counter: customer mails without any HubSpot action after 2 h", () => {
  it("counts the silent mail older than 2 h, not a recent one", async () => {
    await f.db.insert(savSyncState).values({ key: `sav-intake-launch:${mailboxId}`, status: "intake_launch_v1", cursor: JSON.stringify({ revision: "sav-intake-launch.v1", mailboxId,
      receivedAfter: pins.receivedAfter, createdAfter: pins.createdAfter, actorId: randomUUID(), recordedAt: new Date().toISOString() }) });
    const old = await exhausted(true), recent = await message(30 * 60_000);
    const report = await countIntakeWithoutHubspotAction(f.db as never);
    expect(report).toMatchObject({ count: 1, messageIds: [old.m.id], truncated: false });
    expect(report.oldestHours).toBeGreaterThanOrEqual(29);
    expect(report.messageIds).not.toContain(recent.id);
  });
});

// ---- Review corrections (Astra, 17/12): routing end, one open ticket per client, sensitive dossiers, counter ----
const audit = (messageId: string, action: string, actorEmail = "studio-intake", technicalMetadata: Record<string, string | number | boolean | null> = {}) =>
  f.db.insert(auditLogs).values({ actorEmail, action, entityType: "sav_message", entityId: messageId, technicalMetadata });
async function storedPlan(runId: string, plan: unknown, state: "waiting" | "observed", attempts: number) {
  const [run] = await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, runId));
  const payload = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
  await f.db.update(savIntakeRuns).set({ state, attempts, leaseUntil: null, leaseToken: null, payloadCiphertext: encryptSavPayload({ ...payload, plan }) }).where(eq(savIntakeRuns.id, runId));
}
const collectContext = (classification = "support") => ({ decision: { classification, disposition: { kind: "collect_context", reasons: ["history_incomplete"] } }, progress: { kind: "waiting" } });
const humanChoice = (classification: string) => ({ decision: { classification, disposition: { kind: "collect_context", reasons: ["human_choice"] } }, progress: { kind: "human_choice" } });
/** One version, its analysis used twice (production pattern of a waiting collect_context re-analysed once). */
async function waitingTwice(ageMs: number, plan: unknown, ticketId: string | null = null) {
  const m = await message(ageMs, ticketId);
  const runId = (await enqueueSavIntakeMessage(m.id, configOf(0, true)))!;
  await storedPlan(runId, plan, "waiting", 2);
  return { m, runId, config: configOf(0, true) };
}
/** A confirmed HubSpot effect, on the mail's own V1 execution or on a V2 execution with the given reply key (foreign keys off: rows only). */
async function confirmedEffect(m: { id: string; threadId: string }, replyKey?: string) {
  await f.client.exec("SET session_replication_role = replica");
  try {
    const executionId = randomUUID(), policyId = randomUUID(), payload = encryptSavPayload({});
    if (replyKey) await f.client.query(`insert into sav.case_effect_executions (id, case_id, reply_key, thread_id, policy_id, policy_hash, payload_ciphertext) values ($1, $2, $3, $4, $5, 'h', $6)`,
      [executionId, randomUUID(), replyKey, m.threadId, policyId, payload]);
    else await f.client.query(`insert into sav.intake_executions (id, message_id, thread_id, run_version, policy_id, policy_hash, payload_ciphertext) values ($1, $2, $3, 1, $4, 'h', $5)`,
      [executionId, m.id, m.threadId, policyId, payload]);
    await f.client.query(`insert into sav.intake_effects (business_key, execution_id, kind, permission, state, intent_hash, intent_ciphertext, confirmed_at) values ($1, $2, 'identity_send', 'send_identity_template', 'confirmed', 'h', $3, now())`,
      [randomUUID(), executionId, payload]);
  } finally { await f.client.exec("SET session_replication_role = DEFAULT"); }
}
const launch = () => f.db.insert(savSyncState).values({ key: `sav-intake-launch:${mailboxId}`, status: "intake_launch_v1", cursor: JSON.stringify({ revision: "sav-intake-launch.v1", mailboxId,
  receivedAfter: pins.receivedAfter, createdAfter: pins.createdAfter, actorId: randomUUID(), recordedAt: new Date().toISOString() }) });

describe("P1-A: a mail V1 already routed to its end never gets a last resort", () => {
  it("safe archive (collect_context, waiting, 2 analyses): no selection, no claim, no plan; the same dossier without the archive is taken", async () => {
    const archived = await waitingTwice(30 * HOUR, collectContext());
    await audit(archived.m.id, "sav_intake_routing_confirmed");
    const open = await waitingTwice(30 * HOUR, collectContext());
    expect((await pendingSavIntakeLastResortRuns(open.config, new Date(), 10)).map(r => r.id)).toEqual([open.runId]);
    expect(await claimSavIntakeRun(archived.runId, archived.config, new Date(), { noSilentEnd: true })).toBeNull();
    expect(await journal(archived.runId)).not.toContain(SAV_INTAKE_LAST_RESORT_KIND);
  });
  it("forward to Sacha left uncertain: excluded too", async () => {
    const { m, runId, config } = await exhausted(true);
    await audit(m.id, "sav_intake_routing_uncertain");
    expect(await pendingSavIntakeLastResortRuns(config)).toEqual([]);
    expect(await claimSavIntakeRun(runId, config, new Date(), { noSilentEnd: true })).toBeNull();
  });
});

describe("one open ticket per client: the last resort names the thread's ticket for the executor", () => {
  it("support: the plan carries the thread's ticket (the executor attaches the mail to it); no thread ticket: team ticket", async () => {
    const withTicket = await exhausted(true, "201");
    await analyseSavIntakeRuntime(withTicket.runId, withTicket.config, { env: () => env(revision(withTicket.n), true) });
    const plan = (await readSavIntakeCurrent(withTicket.m.threadId, withTicket.config))!.payload.plan!;
    expect(plan).toMatchObject({ lastResortTicketId: "201", decision: { disposition: { kind: "sender_ticket" } } });
    expect(plan.noteText).toContain("Ticket du fil : #201.");
  });
  it("finance or cancellation in the stored analysis: never the existing ticket, a team ticket", async () => {
    const { m, runId, config } = await waitingTwice(30 * HOUR, collectContext("cancellation"), "201");
    await analyseSavIntakeRuntime(runId, config, { env: () => env(revision(0), true) });
    const plan = (await readSavIntakeCurrent(m.threadId, config))!.payload.plan!;
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.lastResortTicketId).toBeUndefined();
  });
});

describe("sensitive mail left to the team's choice", () => {
  it("no HubSpot action 2 h after reception: one last resort (team ticket, note « sensible »); before 2 h or support: none", async () => {
    const due = await message(3 * HOUR, "201"), early = await message(HOUR), support = await message(3 * HOUR);
    const ids = await Promise.all([due, early, support].map(async m => (await enqueueSavIntakeMessage(m.id, configOf(0, true)))!));
    await storedPlan(ids[0], humanChoice("finance"), "observed", 1);
    await storedPlan(ids[1], humanChoice("cancellation"), "observed", 1);
    await storedPlan(ids[2], humanChoice("support"), "observed", 1);
    const config = configOf(0, true);
    expect((await pendingSavIntakeLastResortRuns(config, new Date(), 10)).map(r => r.id)).toEqual([ids[0]]);
    expect(await claimSavIntakeRun(ids[1], config, new Date(), { noSilentEnd: true })).toBeNull();
    expect(await claimSavIntakeRun(ids[2], config, new Date(), { noSilentEnd: true })).toBeNull();
    await analyseSavIntakeRuntime(ids[0], config, { env: () => env(revision(0), true) });
    const plan = (await readSavIntakeCurrent(due.threadId, config))!.payload.plan!;
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.lastResortTicketId).toBeUndefined();
    expect(plan.noteText).toContain("sensible : décision de l’équipe restée sans action HubSpot");
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
    expect(await pendingSavIntakeLastResortRuns(config, new Date(), 10)).toEqual([]);
  });
  it("setting off: the sensitive choice stays with the team, as in main", async () => {
    const m = await message(3 * HOUR);
    const runId = (await enqueueSavIntakeMessage(m.id, configOf(0, false)))!;
    await storedPlan(runId, humanChoice("finance"), "observed", 1);
    expect(await claimSavIntakeRun(runId, configOf(0, false))).toBeNull();
  });
});

describe("counter: what is NOT a silent mail", () => {
  it("noise (no_ticket), safe archive, Sacha, identification sent, handled outside the Studio, confirmed effect: none counted; the silent one is", async () => {
    await launch();
    const silent = await waitingTwice(3 * HOUR, collectContext());
    const noise = await waitingTwice(3 * HOUR, { decision: { classification: "support", disposition: { kind: "no_ticket" } }, progress: { kind: "done" } });
    const archived = await waitingTwice(3 * HOUR, collectContext()); await audit(archived.m.id, "sav_intake_routing_confirmed");
    const sacha = await waitingTwice(3 * HOUR, collectContext()); await audit(sacha.m.id, "sav_intake_routing_confirmed");
    const identified = await waitingTwice(3 * HOUR, collectContext()); await confirmedEffect(identified.m);
    const outside = await waitingTwice(3 * HOUR, collectContext());
    await audit(outside.m.id, SAV_EXTERNAL_COMPLETION, "ugo@limova.ai", { version: 1, threadId: outside.m.threadId, batchId: randomUUID(),
      receivedBefore: new Date().toISOString(), reason: "processed_outside_studio" });
    const report = await countIntakeWithoutHubspotAction(f.db as never);
    expect(report).toMatchObject({ count: 1, messageIds: [silent.m.id], truncated: false });
    expect(noise.m.id).not.toBe(silent.m.id);
  });
  it("a V2 reminder on the thread is not an action for the new customer mail; a V2 effect triggered by that mail is", async () => {
    await launch();
    const { m } = await waitingTwice(3 * HOUR, collectContext());
    await confirmedEffect(m, `reply:${randomUUID()}:timer:${randomUUID()}`);
    expect((await countIntakeWithoutHubspotAction(f.db as never)).messageIds).toEqual([m.id]);
    await confirmedEffect(m, `reply:${randomUUID()}:inbound:${m.gmailMessageId}`);
    expect((await countIntakeWithoutHubspotAction(f.db as never)).count).toBe(0);
  });
  it("more than 500 « no ticket » mails do not hide an older silent one (complete read); beyond 7 days nothing is counted", async () => {
    await launch();
    const old = await message(8 * 24 * HOUR);
    const threads = Array.from({ length: 520 }, () => ({ id: randomUUID(), mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }));
    await f.db.insert(savThreads).values(threads);
    await f.db.insert(savMessages).values(threads.map((t, i) => ({ mailboxId, threadId: t.id, direction: "inbound" as const, fromEmail: "client@exemple.invalid",
      toEmails: ["support@exemple.invalid"], subject: "Lettre d’information fictive", gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text: "Bruit fictif.", attachments: [], headers: {} }),
      receivedAt: new Date(Date.now() - (2.5 * HOUR + i * 10_000)), createdAt: new Date(Date.now() - 1000), analysisStatus: "pending" })));
    const stored = await f.db.select({ id: savMessages.id }).from(savMessages).where(eq(savMessages.subject, "Lettre d’information fictive"));
    // Each one analysed « no ticket » (noise): filtered after the SQL page, so the pages must be read to the end.
    for (const { id } of stored) await enqueueSavIntakeMessage(id, configOf(0, true));
    await f.client.query(`update sav.intake_runs set payload_ciphertext = $1 where message_id = any($2::uuid[])`,
      [encryptSavPayload({ plan: { decision: { disposition: { kind: "no_ticket" } } } }), stored.map(row => row.id)]);
    // Older than all 520: only a complete read (second page) finds it.
    const blocked = await waitingTwice(30 * HOUR, collectContext());
    const report = await countIntakeWithoutHubspotAction(f.db as never);
    expect(report).toMatchObject({ count: 1, messageIds: [blocked.m.id], truncated: false });
    expect(stored).toHaveLength(520);
    expect(report.messageIds).not.toContain(old.id);
    // 520 mails and runs are written first: an explicit budget, the default 5 s is too short under the full suite's load.
  }, 60_000);
});
