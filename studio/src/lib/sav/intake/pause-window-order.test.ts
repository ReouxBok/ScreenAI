/**
 * SAV-211 D — ordre du stock après une pause : les mails reçus depuis le début de la pause passent avant le stock plus
 * ancien (ils comptent comme « récents »), pendant la pause et jusqu'à 6 h après sa levée. Données fictives uniquement.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { auditLogs, savMailboxes, savMessages, savSyncState, savThreads, savIntakeRuns } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, staff: { id: "a", email: "admin@exemple.invalid", role: "admin", active: true } }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
vi.mock("./execution-policy", async importOriginal => ({ ...await importOriginal<typeof import("./execution-policy")>(), executionAdministrator: async () => state.staff }));
import { encryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig, type IntakeRuntimeConfig } from "./runtime-contract";
import { catchupSavIntake, enqueueSavIntakeMessage, pendingSavIntakeRuns } from "./runtime-store";
import { setSavAgentPause } from "./agent-pause-admin";
import { readSavAgentPauseWindow } from "./agent-pause";

const KEY = "synthetic-pause-window-encryption-key-32-characters", HOUR = 3_600_000, DAY = 24 * HOUR;
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string, config: IntakeRuntimeConfig;

function runtime(code = "a".repeat(40)) {
  const policy = { relationRevision: "relations-fictives", admittedRelations: [], resources: {} };
  return savIntakeRuntimeConfig({ SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: code, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model",
    HUBSPOT_ACCESS_TOKEN: "fake-crm", SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, receivedAfter: "2020-01-01T00:00:00.000Z", createdAfter: "2020-01-01T00:00:00.000Z", expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
      codeRevision: code, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash([]), maxNanoUsd: 3_000_000_000, maxCalls: 300,
      budgetProfile: "operational_utc_v1", maxRollingNanoUsd: 90_000_000_000 }) })!;
}
/** One mail on its own thread, received at `at`, queued and left waiting for analysis as at `at`. */
async function queuedAt(at: Date) {
  const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }).returning())[0].id;
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId, direction: "inbound", fromEmail: "client@exemple.invalid", toEmails: ["support@exemple.invalid"],
    subject: "Demande fictive", gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text: "Demande fictive.", attachments: [], headers: {} }),
    receivedAt: at, createdAt: at, analysisStatus: "pending" }).returning();
  const id = (await enqueueSavIntakeMessage(m.id, config))!;
  await f.db.update(savIntakeRuns).set({ updatedAt: at, createdAt: at }).where(eq(savIntakeRuns.id, id));
  return id;
}
/** November stock (examined long ago) and weekend mail received during the pause, more than 6 h before the resume. */
async function weekend(pauseStart: number) {
  const november: string[] = [], during: string[] = [];
  for (let i = 0; i < 4; i++) november.push(await queuedAt(new Date(pauseStart - 7 * DAY + i * 60_000)));
  for (let i = 0; i < 4; i++) during.push(await queuedAt(new Date(pauseStart + HOUR + i * HOUR)));
  return { november, during };
}
const order = async (now = new Date()) => (await pendingSavIntakeRuns(config, now, undefined, 10)).map(r => r.id);
/** The pause administration with a controlled clock: the audit rows take that time too. */
async function pauseAt(at: number, level: "fully_paused" | "actions_paused" | "running") {
  vi.setSystemTime(at);
  await setSavAgentPause({ agent: "intake", level, reason: "Pause fictive du week-end" });
  // The database stamps the audit row with the real clock, later than every simulated instant: the newest row is this one.
  const [last] = await f.db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.action, "sav_agent_pause_set")).orderBy(desc(auditLogs.createdAt)).limit(1);
  await f.db.update(auditLogs).set({ createdAt: new Date(at) }).where(eq(auditLogs.id, last!.id));
}

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  await f.client.exec("TRUNCATE sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs; DELETE FROM sav.sync_state WHERE key LIKE 'sav-agent-pause%'");
  mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@exemple.invalid" }).returning())[0].id;
  config = runtime();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("ordre du stock après une pause (SAV-211 D)", () => {
  it("without any pause: the plain 6 h window, the older mail goes after the stock slot (unchanged)", async () => {
    const t = Date.now() - 3 * DAY, { november, during } = await weekend(t);
    // Received 2 to 3 days ago: neither batch is recent; the stock is least recently examined first.
    expect(await order()).toEqual([...november, ...during].slice(0, 8));
  });

  it("after a weekend pause lifted by the new code: mail received during the pause passes first, newest first, one slot kept for the stock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now() - 3 * DAY;
    await pauseAt(start, "fully_paused");
    const { november, during } = await weekend(start);
    await pauseAt(start + 60 * HOUR, "running");
    expect(await readSavAgentPauseWindow(f.db)).toEqual({ startedAt: new Date(start).toISOString(), resumedAt: new Date(start + 60 * HOUR).toISOString() });
    expect(await order(new Date(start + 61 * HOUR))).toEqual([...[...during].reverse(), ...november.slice(0, 4)]);
    expect((await pendingSavIntakeRuns(config, new Date(start + 61 * HOUR))).map(r => r.id)).toEqual([...[...during].reverse().slice(0, 3), november[0]]);
    // 6 h after the resume, the plain window again.
    expect(await order(new Date(start + 66 * HOUR + 1))).toEqual([...november, ...during]);
  });

  it("ancien stock → nouveau code: a pause begun by the previous release (no window row, only its audit) is found at the resume", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now() - 3 * DAY;
    // What 74aa794f writes: the pause row and its audit row, no window row.
    await f.db.insert(savSyncState).values({ key: "sav-agent-pause.v1:intake", status: "active", updatedAt: new Date(start),
      cursor: encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "intake", level: "fully_paused", setBy: "admin@exemple.invalid", setAt: new Date(start).toISOString(), reason: "Pause fictive" }) });
    await f.db.insert(auditLogs).values({ actorEmail: "admin@exemple.invalid", action: "sav_agent_pause_set", entityType: "sav_agent_pause", entityId: "intake",
      technicalMetadata: { previousLevel: "running", nextLevel: "fully_paused", reason: "Pause fictive" }, createdAt: new Date(start) });
    const { november, during } = await weekend(start);
    expect(await readSavAgentPauseWindow(f.db)).toBeNull();
    // Rehearsal on Sunday: fully_paused → actions_paused, then running, both by the new code.
    await pauseAt(start + 50 * HOUR, "actions_paused");
    expect(await readSavAgentPauseWindow(f.db)).toEqual({ startedAt: new Date(start).toISOString(), resumedAt: null });
    expect((await order(new Date(start + 50 * HOUR + 1))).slice(0, 4)).toEqual([...during].reverse());
    await pauseAt(start + 60 * HOUR, "running");
    expect(await readSavAgentPauseWindow(f.db)).toMatchObject({ startedAt: new Date(start).toISOString() });
    expect((await order(new Date(start + 61 * HOUR))).slice(0, 4)).toEqual([...during].reverse());
    expect(november).toHaveLength(4);
  });

  it("a later pause starts a new window; a change of level during a pause keeps its start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now() - 5 * DAY;
    await pauseAt(start, "fully_paused");
    await pauseAt(start + HOUR, "actions_paused");
    expect((await readSavAgentPauseWindow(f.db))?.startedAt).toBe(new Date(start).toISOString());
    await pauseAt(start + 2 * HOUR, "running");
    await pauseAt(start + 3 * DAY, "fully_paused");
    expect(await readSavAgentPauseWindow(f.db)).toEqual({ startedAt: new Date(start + 3 * DAY).toISOString(), resumedAt: null });
  });

  it("after a pause and a release (Astra r1): the catch-up queues the pause mail before the older stock, then it is due", async () => {
    // 5 old mails and 1 mail of the pause, all queued by the previous release; the pause was lifted a minute ago.
    const now = Date.now(), DAYS = [10, 9, 8, 7, 6, 2];
    const ids = [];
    for (const days of DAYS) ids.push(await queuedAt(new Date(now - days * DAY)));
    const pauseMail = (await f.db.select({ messageId: savIntakeRuns.messageId }).from(savIntakeRuns).where(eq(savIntakeRuns.id, ids.at(-1)!)))[0]!.messageId;
    await f.db.insert(savSyncState).values({ key: "sav-agent-pause-window.v1:intake", status: "active",
      cursor: encryptSavPayload({ startedAt: new Date(now - 3 * DAY).toISOString(), resumedAt: new Date(now - 60_000).toISOString() }) });
    const release = runtime("b".repeat(40));
    expect(await catchupSavIntake(release)).toBe(4);
    const queued = await f.db.select({ messageId: savIntakeRuns.messageId }).from(savIntakeRuns).where(eq(savIntakeRuns.configHash, release.configHash));
    expect(queued.map(r => r.messageId)).toContain(pauseMail);
    const due = await pendingSavIntakeRuns(release, new Date());
    const first = (await f.db.select({ messageId: savIntakeRuns.messageId }).from(savIntakeRuns).where(eq(savIntakeRuns.id, due[0]!.id)))[0]!.messageId;
    expect(first).toBe(pauseMail);
  });

  it("without a pause (Astra r2): 5 old mails + 1 recent mail, the catch-up queues the same 4 oldest as 74aa794f", async () => {
    const now = Date.now(), ids = [];
    for (const at of [10 * DAY, 9 * DAY, 8 * DAY, 7 * DAY, 6 * DAY, HOUR]) ids.push(await queuedAt(new Date(now - at)));
    const mails = await f.db.select({ id: savIntakeRuns.id, messageId: savIntakeRuns.messageId }).from(savIntakeRuns);
    const messageOf = (id: string) => mails.find(r => r.id === id)!.messageId;
    const release = runtime("b".repeat(40));
    expect(await catchupSavIntake(release)).toBe(4);
    // Exact order (Astra r3), no sort: queued oldest first, then due in that same order, as 74aa794f.
    const queued = await f.db.select({ id: savIntakeRuns.id, messageId: savIntakeRuns.messageId }).from(savIntakeRuns).where(eq(savIntakeRuns.configHash, release.configHash))
      .orderBy(savIntakeRuns.createdAt, savIntakeRuns.id);
    const oldestFour = ids.slice(0, 4).map(messageOf);
    expect(queued.map(r => r.messageId)).toEqual(oldestFour);
    const due = await pendingSavIntakeRuns(release, new Date(), undefined, 10);
    expect(due.map(r => queued.find(q => q.id === r.id)?.messageId)).toEqual(oldestFour);
  });

  it("an unreadable window row is ignored (plain window), never an error", async () => {
    const t = Date.now() - 3 * DAY, { november, during } = await weekend(t);
    await f.db.insert(savSyncState).values({ key: "sav-agent-pause-window.v1:intake", status: "active", cursor: encryptSavPayload({ startedAt: "pas une date" }) });
    expect(await order()).toEqual([...november, ...during].slice(0, 8));
  });
});
