/**
 * SAV-195 (PR 195-1) — fonction de liaison, clé de routage, interrupteur SAV_INTAKE_RELEASE_BINDING.
 * Aucun lecteur n'est branché dans cette PR : on prouve ici que l'interrupteur absent ne change rien, et ce que la liaison
 * répond pour chaque changement (code, autorité, clé d'accès, routage). Données fictives uniquement.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, sql } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { savMailboxes, savMessages, savThreads, savIntakeRuns } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload } from "../crypto";
import { intakeRuntimeConfigurationHash, intakeRuntimeHash, intakeRuntimeRoutingKey, savIntakeRuntimeConfig, savIntakeRuntimePins, SAV_INTAKE_NON_ROUTING_SETTINGS, SAV_INTAKE_ROUTING_SETTINGS, type IntakeRuntimeConfig } from "./runtime-contract";
import { intakeRunBound, intakeRunBoundSql, readIntakeRoutingKey, recordIntakeRoutingKey } from "./run-binding";
import { readSavFlags } from "@/lib/mcp/sav-flags";
import { continuitySourceRuntime } from "./execution-continuity";
import { savIntakeToValidatePolicy } from "./to-validate-rules";

const KEY = "synthetic-run-binding-encryption-key-32-chars";
const MAILBOX = "11111111-1111-4111-8111-111111111111", T = Date.parse("2026-11-30T18:00:00.000Z");
const text = "Modèle fictif d'identification.";
const identification = { resourceId: "identification-fictive", revisionId: "v1", sha256: createHash("sha256").update(text).digest("hex") };
type Change = { code?: string; expiresAt?: string; accessKey?: string; policy?: string; resource?: string; mailbox?: string; env?: Record<string, string> };
/** A production-shaped environment; each field of `change` is one kind of change between two deployments. */
function environment(change: Change = {}): Record<string, string | undefined> {
  const resources = [{ resource: { ...identification, revisionId: change.resource ?? "v1" }, text, approvalId: "accord-fictif", approvedBy: "relecteur-fictif",
    approvedAt: new Date(T - 600_000).toISOString(), status: "approved" }];
  const policy = { relationRevision: change.policy ?? "relations-fictives", admittedRelations: [], resources: { identification: resources[0]!.resource } };
  const code = change.code ?? "a".repeat(40);
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: code, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: change.accessKey ?? "cle-modele-fictive",
    HUBSPOT_ACCESS_TOKEN: "cle-crm-fictive", SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(resources),
    SAV_INTAKE_ROUTING_MODE: "live", SAV_INTAKE_SAFE_ARCHIVE: "on", SAV_INTAKE_ZERO_TO_VALIDATE: "on",
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId: change.mailbox ?? MAILBOX, receivedAfter: new Date(T - 3_600_000).toISOString(), createdAfter: new Date(T - 600_000).toISOString(),
      expiresAt: change.expiresAt ?? new Date(T + 3 * 86_400_000).toISOString(), codeRevision: code, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash(resources),
      maxNanoUsd: 3_000_000_000, maxCalls: 300, budgetProfile: "operational_utc_v1", maxRollingNanoUsd: 100_000_000_000 }), ...change.env };
}
const pins = (e: Record<string, string | undefined>) => savIntakeRuntimePins.parse(JSON.parse(e.SAV_INTAKE_RUNTIME_CONFIG!));
const key = (change: Change = {}) => { const e = environment(change); return intakeRuntimeRoutingKey(pins(e), e); };
const config = (change: Change = {}, now = new Date(T)) => savIntakeRuntimeConfig(environment(change), now)! as IntakeRuntimeConfig;

describe("clé de routage", () => {
  it("leaves the configuration hash formula unchanged (value computed on 74aa794f)", () => {
    const e = environment();
    expect(intakeRuntimeConfigurationHash(pins(e), e)).toBe("53cea7bad876a41313467d3e07bcbdb8d6dc7c9cf9e19c5b9be812651e0fa7ef");
  });
  it("SAV-222: SAV_INTAKE_NOISE_ARCHIVE_ZERO off or observe keeps main's configuration hash and routing key; on moves both (wording v2: re-analysis)", () => {
    for (const value of ["off", "observe", "ON", "yes"]) {
      const e = environment({ env: { SAV_INTAKE_NOISE_ARCHIVE_ZERO: value } });
      expect([value, intakeRuntimeConfigurationHash(pins(e), e)]).toEqual([value, "53cea7bad876a41313467d3e07bcbdb8d6dc7c9cf9e19c5b9be812651e0fa7ef"]);
      expect([value, key({ env: { SAV_INTAKE_NOISE_ARCHIVE_ZERO: value } })]).toEqual([value, key()]);
    }
    const on = environment({ env: { SAV_INTAKE_NOISE_ARCHIVE_ZERO: "on" } });
    expect(intakeRuntimeConfigurationHash(pins(on), on)).toBe("f34565a88fb4675b66f7f83e7606b3382be7874dbc5e5fe76bfb18a4a8bde6ff");
    expect(key({ env: { SAV_INTAKE_NOISE_ARCHIVE_ZERO: "on" } })).not.toBe(key());
  });
  it.each<[string, Change]>([
    ["le code seul (nouvelle release)", { code: "b".repeat(40) }],
    ["l'autorisation renouvelée (nouvelle échéance)", { expiresAt: new Date(T + 5 * 86_400_000).toISOString() }],
    ["une clé d'accès changée", { accessKey: "nouvelle-cle-modele-fictive" }],
  ])("is unchanged by %s, while the configuration hash changes", (_, change) => {
    expect(key(change)).toBe(key());
    const a = environment(), b = environment(change);
    expect(intakeRuntimeConfigurationHash(pins(b), b)).not.toBe(intakeRuntimeConfigurationHash(pins(a), a));
  });
  it.each<[string, Change]>([
    ["les règles de routage", { policy: "relations-fictives-v2" }],
    ["une ressource approuvée", { resource: "v2" }],
    ["la boîte mail", { mailbox: "22222222-2222-4222-8222-222222222222" }],
    ["le routage coupé (off → live)", { env: { SAV_INTAKE_ROUTING_MODE: "off" } }],
    ["l'archivage sûr", { env: { SAV_INTAKE_SAFE_ARCHIVE: "off" } }],
    ["le filtre de bruit", { env: { SAV_INTAKE_NOISE_FILTER: "on" } }],
    ["la lecture des PDF", { env: { SAV_INTAKE_PDF_READING: "on" } }],
    ["la clôture des accusés", { env: { SAV_ACK_CLOSE: "on" } }],
    ["les règles « Autre »", { env: { SAV_INTAKE_OTHER_RULES_JSON: "[]" } }],
    // Astra r1 : réglages qui changent la destination sans changer l'empreinte historique.
    ["l'identification et le routage par le modèle (ticket → mail d'identification)", { env: { SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" } }],
    ["les réponses automatiques strictes", { env: { SAV_INTAKE_AUTO_REPLY_STRICT: "on" } }],
    ["le ticket de la demande d'origine", { env: { SAV_INTAKE_ORIGINAL_REQUEST_TICKET: "on" } }],
  ])("changes with %s", (_, change) => { expect(key(change)).not.toBe(key()); });
  it("identify-and-route does not change the historical configuration hash: only the routing key sees it", () => {
    const a = environment(), b = environment({ env: { SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" } });
    expect(savIntakeToValidatePolicy(b)?.identifyAndRoute).toBe(true);
    expect(intakeRuntimeConfigurationHash(pins(b), b)).toBe(intakeRuntimeConfigurationHash(pins(a), a));
    expect(key({ env: { SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" } })).not.toBe(key());
  });
  it("every « Agent de tri » setting of get_sav_flags is classified routing or not (a new setting must be classified)", () => {
    const sorting = readSavFlags({}, "production").filter(f => f.lot === "Agent de tri").map(f => f.name);
    expect(sorting.length).toBeGreaterThan(20);
    expect(sorting.filter(name => !SAV_INTAKE_ROUTING_SETTINGS.includes(name) && !SAV_INTAKE_NON_ROUTING_SETTINGS.includes(name))).toEqual([]);
    expect(SAV_INTAKE_ROUTING_SETTINGS.filter(name => SAV_INTAKE_NON_ROUTING_SETTINGS.includes(name))).toEqual([]);
  });
  it("a setting that only carries work (event dispatch, safety net, the switch itself) keeps the key", () => {
    expect(key({ env: { SAV_INTAKE_EVENT_DISPATCH: "on", SAV_INTAKE_TICKET_SAFETY_NET: "observe" } })).toBe(key());
  });
});

describe("continuité des exécutions, interrupteur allumé (Astra r1)", () => {
  it("rebuilds the previous runtime without the binding field: same old hash, strict pins accepted", () => {
    const before = config(), today = config({ code: "b".repeat(40), env: { SAV_INTAKE_RELEASE_BINDING: "on" } });
    expect(today.releaseBinding).toBeDefined();
    const rebuilt = continuitySourceRuntime(today, before.codeRevision, before.configHash, environment({ code: "b".repeat(40), env: { SAV_INTAKE_RELEASE_BINDING: "on" } }));
    expect(rebuilt).toMatchObject({ configHash: before.configHash, codeRevision: before.codeRevision });
    expect(rebuilt).not.toHaveProperty("releaseBinding");
  });
});

describe("interrupteur SAV_INTAKE_RELEASE_BINDING", () => {
  it("absent, off or any other value: no binding field, same configuration hash, and the catalogue reports it", () => {
    const absent = config();
    expect(absent.releaseBinding).toBeUndefined();
    for (const value of ["off", "stable", "ON", ""]) {
      const c = config({ env: { SAV_INTAKE_RELEASE_BINDING: value } });
      expect(c).toEqual(absent);
    }
    expect(readSavFlags({}, "production").find(f => f.name === "SAV_INTAKE_RELEASE_BINDING")).toMatchObject({ value: "off", lot: "Agent de tri" });
    expect(readSavFlags({ SAV_INTAKE_RELEASE_BINDING: "stable" }, "production").find(f => f.name === "SAV_INTAKE_RELEASE_BINDING")?.value).toBe("autre valeur");
  });
  it("on: carries today's routing key, outside the configuration hash", () => {
    const on = config({ env: { SAV_INTAKE_RELEASE_BINDING: "on" } });
    expect(on.releaseBinding).toEqual({ routingKey: key() });
    expect(on.configHash).toBe(config().configHash);
  });
});

describe("liaison d'un dossier à la configuration du jour", () => {
  let f: Awaited<ReturnType<typeof createSavTestDb>>;
  beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
  afterAll(async () => { await f?.client.close(); });
  beforeEach(async () => { vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY); await f.client.exec("TRUNCATE sav.mailboxes CASCADE; DELETE FROM sav.sync_state WHERE key LIKE 'sav-intake-routing-key.v1:%'"); });
  afterEach(() => vi.unstubAllEnvs());

  /** One run per configuration, each on its own mail, so the SQL twin can be compared to the function on real rows. */
  async function runsUnder(configs: IntakeRuntimeConfig[]) {
    const mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@exemple.invalid" }).returning())[0].id;
    return Promise.all(configs.map(async c => {
      const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }).returning())[0].id;
      const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId, direction: "inbound", fromEmail: "client@exemple.invalid", toEmails: ["support@exemple.invalid"],
        subject: "Demande fictive", gmailMessageId: randomUUID(), receivedAt: new Date(), bodyCiphertext: encryptSavPayload({ text: "Demande fictive.", attachments: [], headers: {} }) }).returning();
      return (await f.db.insert(savIntakeRuns).values({ threadId, messageId: m.id, version: 1, configHash: c.configHash, policyHash: c.policyHash,
        payloadCiphertext: encryptSavPayload({ revision: "sav-intake-runtime-2026-10-21.v1", effects: "not_connected" }) }).returning())[0];
    }));
  }
  async function boundBySql(today: IntakeRuntimeConfig) {
    return (await f.db.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(sql`true`, intakeRunBoundSql(sql`${savIntakeRuns.configHash}`, today)))).map(r => r.id).sort();
  }

  it("switch absent: only the same configuration hash is bound, whatever the registry says (today's behaviour)", async () => {
    const before = config(), release = config({ code: "b".repeat(40) });
    const runs = await runsUnder([before, release]);
    await recordIntakeRoutingKey(f.db, before.configHash, key());
    expect(await Promise.all(runs.map(r => intakeRunBound(f.db, r, release)))).toEqual([false, true]);
    expect(await boundBySql(release)).toEqual([runs[1]!.id]);
  });

  it("switch on: a run of the previous release, a renewed authority or a rotated key is bound; a routing change or an unregistered configuration is not", async () => {
    const on = { SAV_INTAKE_RELEASE_BINDING: "on" };
    const changes: Change[] = [{}, { code: "b".repeat(40) }, { expiresAt: new Date(T + 5 * 86_400_000).toISOString() }, { accessKey: "nouvelle-cle-modele-fictive" },
      { policy: "relations-fictives-v2" }, { env: { SAV_INTAKE_NOISE_FILTER: "on" } }, { code: "c".repeat(40) }];
    const configs = changes.map(c => config(c));
    const runs = await runsUnder(configs);
    // Every configuration registered with its own key, except the last one (created by a binary that never registered it).
    for (const [i, c] of changes.entries()) if (i < changes.length - 1) await recordIntakeRoutingKey(f.db, configs[i]!.configHash, key(c));
    const today = config({ code: "d".repeat(40), env: on });
    const expected = [true, true, true, true, false, false, false];
    expect(await Promise.all(runs.map(r => intakeRunBound(f.db, r, today)))).toEqual(expected);
    expect(await boundBySql(today)).toEqual(runs.filter((_, i) => expected[i]).map(r => r.id).sort());
    expect(await readIntakeRoutingKey(f.db, configs[6]!.configHash)).toBeNull();
  });

  it("the registry keeps the first key of a configuration hash and refuses malformed values", async () => {
    const c = config();
    await recordIntakeRoutingKey(f.db, c.configHash, key());
    await recordIntakeRoutingKey(f.db, c.configHash, key({ policy: "autre" }));
    expect(await readIntakeRoutingKey(f.db, c.configHash)).toBe(key());
    await expect(recordIntakeRoutingKey(f.db, "pas-une-empreinte", key())).rejects.toThrow("SAV_INTAKE_ROUTING_KEY_INVALID");
  });
});
