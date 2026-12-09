/**
 * SAV-217 — le rattrapage ne bloque jamais sur un mail : une version close sous la même configuration (contrainte unique
 * (message_id, config_hash)) n'est pas réinsérée, et un mail en échec n'occupe plus la tête du lot : il est retenté après 15 min.
 * Données fictives uniquement.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { auditLogs, savMailboxes, savMessages, savThreads, savIntakeRuns } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig, type IntakeRuntimeConfig } from "./runtime-contract";
import { catchupSavIntake, enqueueSavIntakeMessage } from "./runtime-store";
import { reconcileSavIntakeRuntime } from "./runtime";
import { postgresErrorCause } from "../pg-error-cause";

const KEY = "synthetic-catchup-conflict-encryption-key-32-chars", DAY = 86_400_000;
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string;

function runtime(binding: boolean, relations = "relations-fictives", code = "c".repeat(40)): IntakeRuntimeConfig {
  return savIntakeRuntimeConfig(runtimeEnv(binding, relations, code))!;
}
/** The environment of `runtime`, for the passes that read process.env themselves (reconcileSavIntakeRuntime). */
function runtimeEnv(binding: boolean, relations = "relations-fictives", code = "c".repeat(40)): Record<string, string> {
  const policy = { relationRevision: relations, admittedRelations: [], resources: {} };
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: code, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model",
    HUBSPOT_ACCESS_TOKEN: "fake-crm", SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    ...(binding ? { SAV_INTAKE_RELEASE_BINDING: "on" } : {}),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, receivedAfter: "2020-01-01T00:00:00.000Z", createdAfter: "2020-01-01T00:00:00.000Z", expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
      codeRevision: code, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash([]), maxNanoUsd: 3_000_000_000, maxCalls: 300,
      budgetProfile: "operational_utc_v1", maxRollingNanoUsd: 90_000_000_000 }) };
}
async function mail(at: Date) {
  const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }).returning())[0].id;
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId, direction: "inbound", fromEmail: "client@exemple.invalid", toEmails: ["support@exemple.invalid"],
    subject: "Demande fictive", gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text: "Demande fictive.", attachments: [], headers: {} }),
    receivedAt: at, createdAt: at, analysisStatus: "pending" }).returning();
  return m;
}
/** What the V2 entry does when it takes a mail over (v2-entry.ts closeRun): the V1 version is closed, the mail keeps an intake_* status. */
async function closedByV2Entry(messageId: string, config: IntakeRuntimeConfig) {
  const runId = (await enqueueSavIntakeMessage(messageId, config))!;
  await f.db.update(savIntakeRuns).set({ isCurrent: false, state: "superseded" }).where(eq(savIntakeRuns.id, runId));
  await f.db.update(savMessages).set({ analysisStatus: "intake_v2_return" }).where(eq(savMessages.id, messageId));
  return runId;
}
const runsOf = async (messageId: string) => f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.messageId, messageId));

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  await f.client.exec("TRUNCATE sav.cases, sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs; DELETE FROM sav.sync_state WHERE key LIKE 'sav-agent-pause%' OR key LIKE 'sav-recovery-%' OR key LIKE 'sav-intake-routing-key%'");
  mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@exemple.invalid" }).returning())[0].id;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("rattrapage et version non courante sous la même configuration (SAV-217)", () => {
  it("liaison active : remettre en file un mail fermé sous la même configuration ne lève pas et n'insère rien", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - DAY));
    const closed = await closedByV2Entry(m.id, config);
    await expect(enqueueSavIntakeMessage(m.id, config)).resolves.toBeNull();
    expect((await runsOf(m.id)).map(r => [r.id, r.isCurrent, r.state])).toEqual([[closed, false, "superseded"]]);
  });

  it("liaison active : le rattrapage passe ce mail et met en file les autres du lot", async () => {
    const config = runtime(true), base = Date.now() - 2 * DAY;
    // Four closed mails, older than the others: they are never selected, so they never take the lot's four places.
    const closed = [];
    for (let i = 0; i < 4; i++) closed.push(await mail(new Date(base - (i + 1) * 60_000)));
    for (const m of closed) await closedByV2Entry(m.id, config);
    const blocked = closed[0];
    const others = [await mail(new Date(base + 60_000)), await mail(new Date(base + 120_000)), await mail(new Date(base + 180_000))];
    await expect(catchupSavIntake(config)).resolves.toBe(3);
    for (const other of others) expect((await runsOf(other.id)).filter(r => r.isCurrent)).toHaveLength(1);
    expect((await runsOf(blocked.id)).filter(r => r.isCurrent)).toHaveLength(0);
    // Pass after pass: nothing left, no error (the same mail no longer comes back first).
    await expect(catchupSavIntake(config)).resolves.toBe(0);
  });

  /** A trigger that refuses the insert of these mails only: an unknown, persistent failure for each of them. */
  async function refuseRuns(ids: string[]) {
    await f.client.exec(`CREATE OR REPLACE FUNCTION sav.test_refuse_run() RETURNS trigger AS $$ BEGIN
      IF NEW.message_id IN (${ids.map(id => `'${id}'::uuid`).join(",")}) THEN RAISE EXCEPTION 'refus fictif' USING ERRCODE = '23514', CONSTRAINT = 'contrainte_fictive'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_refuse_run BEFORE INSERT ON sav.intake_runs FOR EACH ROW EXECUTE FUNCTION sav.test_refuse_run();`);
  }
  const dropRefusal = () => f.client.exec("DROP TRIGGER IF EXISTS test_refuse_run ON sav.intake_runs; DROP FUNCTION IF EXISTS sav.test_refuse_run();");
  const failures = async (messageId: string) => f.db.select().from(auditLogs).where(and(eq(auditLogs.action, "sav_intake_catchup_failed"), eq(auditLogs.entityId, messageId)));

  it("une erreur sur un mail du lot n'empêche pas les autres, compte les seuls mails mis en file et garde la cause Postgres", async () => {
    const config = runtime(true), base = Date.now() - 2 * DAY;
    const first = await mail(new Date(base)), second = await mail(new Date(base + 60_000));
    await refuseRuns([first.id]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(catchupSavIntake(config)).resolves.toBe(1);
      expect((await runsOf(second.id)).filter(r => r.isCurrent)).toHaveLength(1);
      expect((await runsOf(first.id))).toHaveLength(0);
      const entry = log.mock.calls.find(c => c[0] === "sav_intake_catchup_mail_failed");
      expect(entry?.[1]).toMatchObject({ messageId: first.id, sqlState: "23514", constraint: "contrainte_fictive" });
      expect(JSON.stringify(entry)).not.toContain("client@exemple.invalid");
      expect((await failures(first.id)).map(r => r.technicalMetadata)).toEqual([{ messageId: first.id, sqlState: "23514", constraint: "contrainte_fictive", errorCode: "QUERY_FAILED" }]);
    } finally { log.mockRestore(); await dropRefusal(); }
  });

  it("quatre échecs persistants n'empêchent pas le cinquième mail d'avancer à la passe suivante, et restent suivis", async () => {
    const config = runtime(true), base = Date.now() - 2 * DAY;
    const failing = [];
    for (let i = 0; i < 4; i++) failing.push(await mail(new Date(base + i * 60_000)));
    const fifth = await mail(new Date(base + 10 * 60_000));
    await refuseRuns(failing.map(m => m.id));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      await expect(catchupSavIntake(config)).resolves.toBe(1);
      expect((await runsOf(fifth.id)).filter(r => r.isCurrent)).toHaveLength(1);
      for (const m of failing) expect(await failures(m.id)).toHaveLength(1);
      // Once the wait is over, the failing mails are tried (and recorded) again: never forgotten.
      await f.db.update(auditLogs).set({ createdAt: sql`now() - interval '16 minutes'` }).where(eq(auditLogs.action, "sav_intake_catchup_failed"));
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      for (const m of failing) expect(await failures(m.id)).toHaveLength(2);
    } finally { log.mockRestore(); await dropRefusal(); }
  });

  it("retour au hash A exact avec un dossier encore ouvert sous B : aucun marqueur, retenté toutes les 15 min avec un log d'erreur, comme un autre échec", async () => {
    const a = runtime(true), b = runtime(true, "relations-fictives-b"), m = await mail(new Date(Date.now() - DAY));
    expect(a.releaseBinding!.routingKey).not.toBe(b.releaseBinding!.routingKey);
    await enqueueSavIntakeMessage(m.id, a);
    const open = (await enqueueSavIntakeMessage(m.id, b))!;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(catchupSavIntake(a)).resolves.toBe(0);
      expect((await failures(m.id)).map(r => r.technicalMetadata)).toEqual([expect.objectContaining({ sqlState: "23505", constraint: "sav_intake_runs_message_config" })]);
      expect(log).toHaveBeenCalledWith("sav_intake_catchup_mail_failed", expect.objectContaining({ messageId: m.id, sqlState: "23505" }));
      expect((await runsOf(m.id)).filter(r => r.isCurrent).map(r => r.id)).toEqual([open]);
      await expect(catchupSavIntake(a)).resolves.toBe(0);
      expect(await failures(m.id)).toHaveLength(1);
      await f.db.update(auditLogs).set({ createdAt: sql`now() - interval '16 minutes'` }).where(eq(auditLogs.action, "sav_intake_catchup_failed"));
      await expect(catchupSavIntake(a)).resolves.toBe(0);
      expect(await failures(m.id)).toHaveLength(2);
    } finally { log.mockRestore(); }
  });
  it("un dossier déjà repris par V2 reste clos au retour au hash A : rien n'est remis en file, aucune erreur", async () => {
    const a = runtime(true), b = runtime(true, "relations-fictives-b"), m = await mail(new Date(Date.now() - DAY));
    await enqueueSavIntakeMessage(m.id, a);
    await closedByV2Entry(m.id, b);
    await expect(catchupSavIntake(a)).resolves.toBe(0);
    await expect(enqueueSavIntakeMessage(m.id, a)).resolves.toBeNull();
    expect(await failures(m.id)).toHaveLength(0);
    expect((await runsOf(m.id)).filter(r => r.isCurrent)).toHaveLength(0);
  });
  it("si l'audit de l'échec échoue aussi, le mail attend quand même avant un nouvel essai", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - 2 * DAY));
    await refuseRuns([m.id]);
    await f.client.exec(`CREATE OR REPLACE FUNCTION public.test_refuse_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit fictif'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_refuse_audit BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.test_refuse_audit();`);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tried = () => log.mock.calls.filter(c => c[0] === "sav_intake_catchup_mail_failed" && (c[1] as { messageId?: string; errorCode?: string }).messageId === m.id && (c[1] as { errorCode?: string }).errorCode !== "SAV_INTAKE_CATCHUP_FAILURE_NOT_RECORDED").length;
    try {
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      expect(tried()).toBe(1);
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      expect(tried()).toBe(1);
      // After the delay, it is tried again.
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 16 * 60_000);
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      expect(tried()).toBe(2);
    } finally { vi.useRealTimers(); log.mockRestore(); await dropRefusal(); await f.client.exec("DROP TRIGGER IF EXISTS test_refuse_audit ON public.audit_logs; DROP FUNCTION IF EXISTS public.test_refuse_audit();"); }
  });

  it("deux passes concurrentes sur le même mail en échec n'écrivent qu'une ligne d'audit (oracle Astra)", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - DAY));
    await refuseRuns([m.id]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await Promise.all([catchupSavIntake(config), catchupSavIntake(config)])).toEqual([0, 0]);
      expect(await failures(m.id)).toHaveLength(1);
      // After the delay, one new row again, even with overlapping passes.
      await f.db.update(auditLogs).set({ createdAt: sql`now() - interval '16 minutes'` }).where(eq(auditLogs.action, "sav_intake_catchup_failed"));
      expect(await Promise.all([catchupSavIntake(config), catchupSavIntake(config)])).toEqual([0, 0]);
      expect(await failures(m.id)).toHaveLength(2);
    } finally { log.mockRestore(); await dropRefusal(); }
  });

  it("le compteur ne compte que les versions créées : deux passes concurrentes sur un mail sain donnent 1 création au total (oracle Astra)", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - DAY));
    const counts = await Promise.all([catchupSavIntake(config), catchupSavIntake(config)]);
    expect(await runsOf(m.id)).toHaveLength(1);
    expect(counts[0] + counts[1]).toBe(1);
  });

  it("le compteur ne compte que les versions créées : deux passes successives sur un mail sain donnent 1 puis 0", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - DAY));
    await expect(catchupSavIntake(config)).resolves.toBe(1);
    await expect(catchupSavIntake(config)).resolves.toBe(0);
    expect(await runsOf(m.id)).toHaveLength(1);
  });

  it("liaison coupée : comportement inchangé (la version existante répond « déjà en file »)", async () => {
    const config = runtime(false), m = await mail(new Date(Date.now() - DAY));
    const closed = await closedByV2Entry(m.id, config);
    await expect(enqueueSavIntakeMessage(m.id, config)).resolves.toBe(closed);
    await expect(catchupSavIntake(config)).resolves.toBe(0);
  });

  it("la vraie PostgresError du pilote postgres (constraint_name) donne sa contrainte, validée comme l'autre forme", () => {
    // The driver builds it from the server's fields (errors.js: Object.assign(this, x)); its typed constructor only shows the message.
    const pgError = (fields: Record<string, unknown>): Error => Reflect.construct(postgres.PostgresError, [fields]);
    const driver = (fields: Record<string, unknown>) => Object.assign(new Error("Failed query: insert … params: client@exemple.invalid"), { cause: pgError({ message: "duplicate key", ...fields }) });
    expect(pgError({ message: "x" })).toBeInstanceOf(postgres.PostgresError);
    expect(postgresErrorCause(driver({ code: "23505", constraint_name: "sav_intake_runs_message_config", detail: "Key (message_id)=(x) already exists." })))
      .toEqual({ sqlState: "23505", constraint: "sav_intake_runs_message_config" });
    expect(postgresErrorCause(driver({ code: "23505", constraint_name: "nom invalide; drop" }))).toEqual({ sqlState: "23505" });
    expect(postgresErrorCause(pgError({ message: "x", code: "23514", constraint: "contrainte_fictive" }))).toEqual({ sqlState: "23514", constraint: "contrainte_fictive" });
  });
  it("la cause Postgres d'une erreur Drizzle est lue dans error.cause (SQLSTATE et contrainte seulement)", () => {
    const wrapped = Object.assign(new Error("Failed query: insert into sav.intake_runs … params: client@exemple.invalid"), { cause: Object.assign(new Error("duplicate key"), { code: "23505", constraint: "sav_intake_runs_message_config", detail: "Key (message_id)=(x)" }) });
    expect(postgresErrorCause(wrapped)).toEqual({ sqlState: "23505", constraint: "sav_intake_runs_message_config" });
    expect(postgresErrorCause(new Error("SAV_X"))).toEqual({});
    expect(postgresErrorCause(Object.assign(new Error("x"), { cause: { code: "not a sqlstate; drop", constraint: "a b" } }))).toEqual({});
  });
});

/** SAV-217 — la passe complète du battement (rattrapage puis analyse), telle qu'elle tourne en production. Données fictives. */
describe("passe d'intake complète avec un mail repris par V2 en tête de lot (SAV-217)", () => {
  /** A model that answers « other » for the mail it is sent: the analysis ends observed, without any CRM read. */
  function fakeModel(messageId: string) {
    return vi.fn<typeof fetch>(async (url, init) => {
      if (!String(url).startsWith("https://generativelanguage.googleapis.com/")) throw Error("NETWORK_FORBIDDEN");
      const data = JSON.parse(JSON.parse(String(init?.body)).contents[0].parts[0].text);
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ messageId, nature: "information",
        requests: [{ id: "r1", kind: "other", currentMessageId: messageId, quoteId: data.citationCatalogue[0].id }] }) }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0, totalTokenCount: 20 } });
    });
  }
  const catchupFailureLogs = (log: { mock: { calls: unknown[][] } }) => log.mock.calls.filter(c => c[0] === "sav_intake_catchup_mail_failed");
  const allFailures = () => f.db.select().from(auditLogs).where(eq(auditLogs.action, "sav_intake_catchup_failed"));
  function passEnvironment(environment: Record<string, string>) {
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
  }

  it("liaison active : aucune exception, le mail normal est mis en file ET analysé dans la même passe, aucune nouvelle version pour le mail repris par V2", async () => {
    const environment = runtimeEnv(true), config = savIntakeRuntimeConfig(environment)!, base = Date.now() - 2 * DAY;
    passEnvironment(environment);
    const takenByV2 = await mail(new Date(base)), normal = await mail(new Date(base + 60_000));
    const closed = await closedByV2Entry(takenByV2.id, config);
    const model = fakeModel(normal.id); vi.stubGlobal("fetch", model);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const pass = await reconcileSavIntakeRuntime({ deadlineMs: Date.now() + 270_000 });
      expect(pass).toMatchObject({ mode: "observe", queued: 1 });
      const [run, ...more] = await runsOf(normal.id);
      expect(more).toHaveLength(0);
      expect([run.isCurrent, run.attempts, run.state]).toEqual([true, 1, "observed"]);
      expect(model).toHaveBeenCalled();
      // The mail taken over by V2: its closed version only, nothing new, no failure recorded or logged.
      expect((await runsOf(takenByV2.id)).map(r => [r.id, r.isCurrent, r.state])).toEqual([[closed, false, "superseded"]]);
      expect(await allFailures()).toHaveLength(0);
      expect(catchupFailureLogs(log)).toHaveLength(0);
      // The next pass: still nothing for it, no error.
      await expect(reconcileSavIntakeRuntime({ deadlineMs: Date.now() + 270_000 })).resolves.toMatchObject({ queued: 0 });
      expect(await runsOf(takenByV2.id)).toHaveLength(1);
    } finally { log.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("liaison coupée : la même passe se comporte comme avant (le mail repris par V2 répond « déjà en file », le mail normal est analysé)", async () => {
    const environment = runtimeEnv(false), config = savIntakeRuntimeConfig(environment)!, base = Date.now() - 2 * DAY;
    passEnvironment(environment);
    const takenByV2 = await mail(new Date(base)), normal = await mail(new Date(base + 60_000));
    const closed = await closedByV2Entry(takenByV2.id, config);
    vi.stubGlobal("fetch", fakeModel(normal.id));
    try {
      await expect(reconcileSavIntakeRuntime({ deadlineMs: Date.now() + 270_000 })).resolves.toMatchObject({ queued: 1 });
      expect((await runsOf(normal.id)).map(r => [r.isCurrent, r.attempts, r.state])).toEqual([[true, 1, "observed"]]);
      expect((await runsOf(takenByV2.id)).map(r => r.id)).toEqual([closed]);
      expect(await allFailures()).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("ancien stock → nouveau code, même configuration : des mails intake_v2_return sans version courante ne sont pas remis en file, sans erreur, passe après passe", async () => {
    const environment = runtimeEnv(true), config = savIntakeRuntimeConfig(environment)!, base = Date.now() - 3 * DAY;
    passEnvironment(environment);
    const stock = [];
    for (let i = 0; i < 6; i++) stock.push(await mail(new Date(base + i * 60_000)));
    for (const m of stock) await closedByV2Entry(m.id, config);
    const network = vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }); vi.stubGlobal("fetch", network);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (let pass = 0; pass < 3; pass++) await expect(reconcileSavIntakeRuntime({ deadlineMs: Date.now() + 270_000 })).resolves.toMatchObject({ queued: 0, result: null });
      for (const m of stock) expect((await runsOf(m.id)).map(r => [r.isCurrent, r.state])).toEqual([[false, "superseded"]]);
      expect(await allFailures()).toHaveLength(0);
      expect(catchupFailureLogs(log)).toHaveLength(0);
      expect(network).not.toHaveBeenCalled();
    } finally { log.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("ancien stock → nouveau code après un déploiement (autre révision, donc autre config_hash) : au plus une nouvelle version par mail, jamais d'erreur", async () => {
    const before = runtime(true), afterEnvironment = runtimeEnv(true, "relations-fictives", "d".repeat(40)), after = savIntakeRuntimeConfig(afterEnvironment)!;
    expect(after.configHash).not.toBe(before.configHash);
    expect(after.releaseBinding!.routingKey).toBe(before.releaseBinding!.routingKey);
    const stock = [];
    for (let i = 0; i < 3; i++) stock.push(await mail(new Date(Date.now() - 3 * DAY + i * 60_000)));
    for (const m of stock) await closedByV2Entry(m.id, before);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // The new configuration has never closed these mails: catch-up gives each one version (the V2 gate closes it before any model call).
      await expect(catchupSavIntake(after)).resolves.toBe(3);
      await expect(catchupSavIntake(after)).resolves.toBe(0);
      for (const m of stock) expect((await runsOf(m.id)).filter(r => r.isCurrent)).toHaveLength(1);
      // What the V2 gate does to that version (stopConsumedRun -> closeRun): closed under the new configuration, never queued again.
      await f.db.update(savIntakeRuns).set({ isCurrent: false, state: "superseded" }).where(eq(savIntakeRuns.configHash, after.configHash));
      await expect(catchupSavIntake(after)).resolves.toBe(0);
      for (const m of stock) expect(await runsOf(m.id)).toHaveLength(2);
      expect(await allFailures()).toHaveLength(0);
      expect(catchupFailureLogs(log)).toHaveLength(0);
    } finally { log.mockRestore(); }
  });

  it("un mail en échec n'est pas oublié : retenu 15 min, puis retenté et mis en file une fois la cause levée", async () => {
    const config = runtime(true), m = await mail(new Date(Date.now() - 2 * DAY));
    await f.client.exec(`CREATE OR REPLACE FUNCTION sav.test_refuse_run() RETURNS trigger AS $$ BEGIN
      IF NEW.message_id = '${m.id}'::uuid THEN RAISE EXCEPTION 'refus fictif' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_refuse_run BEFORE INSERT ON sav.intake_runs FOR EACH ROW EXECUTE FUNCTION sav.test_refuse_run();`);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      expect(await allFailures()).toHaveLength(1);
      await f.client.exec("DROP TRIGGER IF EXISTS test_refuse_run ON sav.intake_runs; DROP FUNCTION IF EXISTS sav.test_refuse_run();");
      // Within the 15 minutes: held back, even though it would now succeed.
      await expect(catchupSavIntake(config)).resolves.toBe(0);
      expect(await runsOf(m.id)).toHaveLength(0);
      await f.db.update(auditLogs).set({ createdAt: sql`now() - interval '16 minutes'` }).where(eq(auditLogs.action, "sav_intake_catchup_failed"));
      await expect(catchupSavIntake(config)).resolves.toBe(1);
      expect((await runsOf(m.id)).filter(r => r.isCurrent)).toHaveLength(1);
      expect(catchupFailureLogs(log)).toHaveLength(1);
    } finally { log.mockRestore(); await f.client.exec("DROP TRIGGER IF EXISTS test_refuse_run ON sav.intake_runs; DROP FUNCTION IF EXISTS sav.test_refuse_run();"); }
  });
});
