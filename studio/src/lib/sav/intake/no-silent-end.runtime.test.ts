/** SAV-242: a dead end of the sorting agent (attempts exhausted, blocked, held) gets ONE last resort, a team ticket, through the normal V1 claim and
 * save; the old blocked stock is taken by the new code, never refused. Setting off: main's claim and selection exactly. Synthetic data only. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { savMailboxes, savMessages, savThreads, savIntakeRuns, savIntakeJournal, savSyncState } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload, decryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig, type IntakeRuntimePayload } from "./runtime-contract";
import { claimSavIntakeRun, enqueueSavIntakeMessage, pendingSavIntakeLastResortRuns, pendingSavIntakeRuns, readSavIntakeCurrent } from "./runtime-store";
import { analyseSavIntakeRuntime } from "./runtime";
import { SAV_INTAKE_ATTEMPT_POLICY } from "./attempt-policy";
import { countIntakeWithoutHubspotAction, SAV_INTAKE_LAST_RESORT_KIND } from "./no-silent-end";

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

async function message(ageMs: number) {
  const [thread] = await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }).returning();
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
async function exhausted(on: boolean) {
  const m = await message(30 * HOUR);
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
