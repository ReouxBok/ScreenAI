/**
 * SAV-185 — « ancien stock → nouveau code », au profil de réglages de production (test/sav-prod-profile.json).
 * An execution observed and started by the previous release (cut between two effects by the deployment) must be resumed by the new release,
 * never refused. Regression of 02/12: with V1 routing live (23/11) the runtime carried `routing`, the strict pins parse threw and every
 * continuity was refused. Synthetic data only (`@exemple.invalid`).
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { prodProfileVariants } from "../../../../test/sav-prod-profile";
import { savIntakeExecutionPolicies, savMailboxes, savThreads, savMessages, savSyncState, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
// The authority's approver is a fictional admin: the staff allow-list accepts it instead of a real address.
vi.mock("../access", async importOriginal => ({ ...await importOriginal<typeof import("../access")>(),
  canAccessSav: (email: string, role: string) => email === "admin@exemple.invalid" && role === "admin" }));
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { planSavIntake } from "./engine";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";
import { savIntakeRuntimeConfig, intakeRuntimeHash, SAV_INTAKE_RUNTIME_REVISION } from "./runtime-contract";
import { intakeExecutionConfig, approveIntakeExecutionPolicy, type ExecutionPolicy } from "./execution-policy";
import { enqueueSavIntakeMessage, claimSavIntakeRun, saveSavIntakeResult } from "./runtime-store";
import { createIntakeExecutorAdapters } from "./execution-adapters";
import { admitIntakeExecution, getExecutionEffects } from "./execution-store";
import { executeIntakePass } from "./executor";
import { savIntakeToValidatePolicy, savIntakeThreadAlwaysLinkEnabled, savIntakeZeroToValidateEnabled } from "./to-validate-rules";
import { previewIntakeExecutionContinuity, approveIntakeExecutionContinuity } from "./execution-continuity";
import type { ExecutionOptions } from "./execution-types";

const OLD = "b".repeat(40), NEW = "c".repeat(40);
const ADMIN_EMAIL = "admin@exemple.invalid";
const CUSTOMER = "client@exemple.invalid", SUPPORT = "support@exemple.invalid";
const template = "Modèle fictif d'identification.";
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template"];
let f: Awaited<ReturnType<typeof createSavTestDb>>;

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function reset() {
  await f.client.exec("TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; DELETE FROM public.staff_users; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key='sav-intake-execution-scan-v1'");
  await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
  // The authority approval is an admin act; the console reads the approver from the session.
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "admin-fictif", email: ADMIN_EMAIL, name: "Admin fictif", role: "admin", active: true }).returning();
  state.user = { id: admin.clerkId, primaryEmailAddress: { emailAddress: admin.email, verification: { status: "verified" } } };
}

/** The « À valider » switches the production runtime passes to the planner (runtime.ts), for a first mail on a thread without ticket nor V2 case. */
function toValidateLikeProduction(environment: Record<string, string | undefined>) {
  const toValidate = savIntakeToValidatePolicy(environment) && savIntakeToValidatePolicy(environment, { threadTicketId: null, threadV2Case: false });
  return toValidate ? { toValidate } : {};
}

/** The previous release, at the production profile: a runtime, an approved authority and an execution cut by the deployment. */
async function oldReleaseStock(profile: Record<string, string | undefined>) {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-execution-encryption-key-32-characters");
  await reset();
  const mailboxId = (await f.db.insert(savMailboxes).values({ email: SUPPORT }).returning())[0].id;
  const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread", customerEmail: CUSTOMER }).returning())[0].id;
  const [message] = await f.db.insert(savMessages).values({ threadId, mailboxId, direction: "inbound", gmailMessageId: randomUUID(), fromEmail: CUSTOMER,
    toEmails: [SUPPORT], subject: "Connexion impossible (fictif)", receivedAt: new Date(),
    bodyCiphertext: encryptSavPayload({ text: "La connexion fictive échoue.", headers: { "message-id": "<entrant@exemple.invalid>" }, attachments: [] }) }).returning();
  const ref = { resourceId: "modele-fictif", revisionId: "v1", sha256: createHash("sha256").update(template).digest("hex") };
  const catalogue = [{ resource: ref, text: template, approvalId: "accord-fictif", approvedBy: "admin-fictif", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }];
  const enginePolicy = { relationRevision: "relations-fictives", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: { identification: ref, registrationNotFound: ref } };
  let environment: Record<string, string | undefined> = { ...profile,
    SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: OLD, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake",
    SAV_ENCRYPTION_KEY_V1: process.env.SAV_ENCRYPTION_KEY_V1, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(catalogue),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10_000).toISOString(), receivedAfter: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), codeRevision: OLD, policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash(catalogue), maxCalls: 30, maxNanoUsd: 3_000_000_000 }) };
  const runtime = savIntakeRuntimeConfig(environment)!;
  const policy: ExecutionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: OLD, enginePolicyHash: runtime.policyHash, resourcesHash: runtime.resourcesHash,
    createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, maxDossiers: 10, mutations, admission: { kind: "automatic" } };
  const grant = await approveIntakeExecutionPolicy(policy);
  // Continuity only concerns executions: whatever its production value, the old release executed this stock.
  environment = { ...environment, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
  const p = executionProvider(CUSTOMER);
  p.setGmail(message.gmailMessageId!, "gmail-thread");
  const options: ExecutionOptions = { runtime, policy, config: intakeExecutionConfig(environment)!, env: () => environment, signal: AbortSignal.timeout(30_000),
    adapters: createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => environment }) };
  const runId = (await enqueueSavIntakeMessage(message.id, runtime))!, lease = (await claimSavIntakeRun(runId, runtime))!;
  // Planner readers as runtime.ts builds them for this profile (the executor re-reads the CRM with the same options).
  const includeContactCreatedAt = savIntakeZeroToValidateEnabled(environment) || savIntakeThreadAlwaysLinkEnabled(environment);
  const plan = await planSavIntake(lease.input, { ...createSavIntakeHubspotReaders({ network: p.network, includeContactCreatedAt }),
    analyseMessage: async () => ({ messageId: message.id, requests: [{ id: "r1", kind: "support", currentMessageId: message.id }],
      ticketSummary: { title: "Connexion impossible (fictif)", description: "La connexion fictive échoue.", requestIds: ["r1"] } }),
    assessIssues: async ({ tickets, requests }) => ({ investigationComplete: true, tickets: tickets.map(({ ticket: t }) => ({
      ticketId: t.id, relation: "same" as const, requestIds: requests.map(r => r.id), evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`] })) }),
  }, { ...runtime.policy, ...toValidateLikeProduction(environment) }, {}, () => new Date());
  await saveSavIntakeResult(lease, runtime, { revision: SAV_INTAKE_RUNTIME_REVISION, effects: "not_connected", plan, input: lease.input }, "observed");
  const row = (await admitIntakeExecution(runId, options))!;
  await executeIntakePass(row.id, options, { beforeMarker: async e => { if (e.kind === "email_create") throw Error("SYNTHETIC_DEPLOY_CUT"); } });
  return { row, options, runtime, p, newRelease: () => newRelease(environment, policy, options, p), threadId, environment: () => environment };
}

/** The deployment of the new release: new code revision, the same pins, a renewed authority approved by the admin. */
async function newRelease(environment: Record<string, string | undefined>, policy: ExecutionPolicy, options: ExecutionOptions, p: ReturnType<typeof executionProvider>): Promise<ExecutionOptions> {
  const cfg = JSON.parse(environment.SAV_INTAKE_RUNTIME_CONFIG!);
  let next: Record<string, string | undefined> = { ...environment, SAV_CODE_REVISION: NEW, SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ ...cfg, codeRevision: NEW }) };
  const nextRuntime = savIntakeRuntimeConfig(next)!, nextPolicy = { ...policy, codeRevision: NEW };
  const nextGrant = await approveIntakeExecutionPolicy(nextPolicy);
  next = { ...next, SAV_INTAKE_EXECUTION_POLICY_ID: nextGrant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: nextGrant.policyHash };
  return { ...options, runtime: nextRuntime, policy: nextPolicy, config: intakeExecutionConfig(next)!, env: () => next,
    adapters: createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => next }) };
}

describe.each(prodProfileVariants())("ancien stock → nouveau code ($label)", ({ env: profile }) => {
  it("the old release's runtime carries the production routing, and the new release resumes its execution without refusal", async () => {
    const { row, options, runtime, p, newRelease, threadId } = await oldReleaseStock(profile);
    expect(runtime.routing).toBe("live");
    expect(await f.db.select().from(savThreads).where(eq(savThreads.id, threadId))).toHaveLength(1);
    const before = (await getExecutionEffects(row.id)).map(e => ({ id: e.id, intent: e.intentHash }));
    expect(before.length).toBeGreaterThan(0);
    const next = await newRelease();
    const preview = await previewIntakeExecutionContinuity(options.config.policyId, next);
    await approveIntakeExecutionContinuity(options.config.policyId, preview.hash, next);
    // Same effects, same intents: nothing redone, nothing lost.
    expect((await getExecutionEffects(row.id)).map(e => ({ id: e.id, intent: e.intentHash }))).toEqual(before);
    await executeIntakePass(row.id, next);
    const ticketPosts = p.calls.filter(c => c.method === "POST" && c.path.endsWith("/tickets")).length;
    expect(ticketPosts).toBe(1);
    expect((await getExecutionEffects(row.id)).map(e => `${e.kind}:${e.state}`)).toContain("email_associate:confirmed");
  });
});

/*
 * Frozen old stock: the rows the production release (d251d758) wrote for this execution cut by a deployment, stored byte for byte (ciphertexts under the
 * synthetic key included) in test/fixtures/sav-old-stock-d251d758.json, with the synthetic HubSpot it had written to. The current code must read and
 * resume it: a change of both the written and the read format cannot pass here, since this stock is never rewritten by the current writer.
 * Regenerate only on purpose, with the release that is in production: SAV185_FREEZE_OLD_STOCK=1 (the clock is then frozen at `writtenAt` on replay).
 */
type FrozenStock = { release: string; writtenAt: string; environment: Record<string, string | undefined>; executionId: string; threadId: string;
  tables: Record<string, Record<string, unknown>[]>; hubspot: { objects: ReturnType<typeof executionProvider>["objects"]; links: [string, string[]][] }; gmail: { id: string; thread: string } };
const FROZEN_FILE = new URL("../../../../test/fixtures/sav-old-stock-d251d758.json", import.meta.url);
const FROZEN_TABLES = ["public.staff_users", "sav.mailboxes", "sav.threads", "sav.messages", "sav.sync_state", "sav.intake_runs", "sav.intake_execution_policies",
  "sav.intake_executions", "sav.intake_effects", "sav.intake_effect_journal", "sav.intake_occupations", "sav.intake_identity_episodes", "sav.intake_execution_budget"];

async function restoreFrozenStock(stock: FrozenStock) {
  await reset();
  await f.client.exec("SET session_replication_role = replica");
  try {
    for (const table of FROZEN_TABLES) {
      await f.client.exec(`DELETE FROM ${table}`);
      const rows = stock.tables[table] ?? [];
      if (rows.length) await f.client.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(null::${table}, $1::json)`, [JSON.stringify(rows)]);
    }
  } finally { await f.client.exec("SET session_replication_role = DEFAULT"); }
  const [admin] = await f.db.select().from(staffUsers);
  state.user = { id: admin!.clerkId, primaryEmailAddress: { emailAddress: admin!.email, verification: { status: "verified" } } };
}

describe("ancien stock figé, écrit par la release en production (d251d758), lu par le code courant", () => {
  it.runIf(process.env.SAV185_FREEZE_OLD_STOCK === "1")("regenerates the frozen fixture (on purpose only)", async () => {
    const { writeFileSync } = await import("node:fs");
    const base = prodProfileVariants()[0]!.env;
    const { row, p, threadId, environment } = await oldReleaseStock(base);
    const tables = Object.fromEntries(await Promise.all(FROZEN_TABLES.map(async table =>
      [table, (await f.client.query<{ row: Record<string, unknown> }>(`SELECT row_to_json(t) AS row FROM ${table} t`)).rows.map(r => r.row)] as const)));
    const [message] = await f.db.select().from(savMessages);
    const stock: FrozenStock = { release: "d251d758", writtenAt: new Date().toISOString(), environment: environment(), executionId: row.id, threadId, tables,
      hubspot: { objects: p.objects, links: [...p.links.entries()] }, gmail: { id: message!.gmailMessageId!, thread: "gmail-thread" } };
    writeFileSync(FROZEN_FILE, `${JSON.stringify(stock, null, 1)}\n`);
  });

  it("resumes the frozen execution without refusal, without redoing an effect, with no new ticket", async () => {
    const { readFileSync } = await import("node:fs");
    const stock: FrozenStock = JSON.parse(readFileSync(FROZEN_FILE, "utf8"));
    expect(stock.release).toBe("d251d758");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.parse(stock.writtenAt) + 60_000));
    try {
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
      vi.stubEnv("SAV_ENCRYPTION_KEY_V1", stock.environment.SAV_ENCRYPTION_KEY_V1!);
      await restoreFrozenStock(stock);
      const p = executionProvider(CUSTOMER);
      Object.assign(p.objects, structuredClone(stock.hubspot.objects));
      for (const [key, values] of stock.hubspot.links) p.links.set(key, values);
      p.setGmail(stock.gmail.id, stock.gmail.thread);
      const environment = stock.environment;
      const runtime = savIntakeRuntimeConfig(environment)!;
      expect(runtime.routing).toBe("live");
      const [grant] = await f.db.select().from(savIntakeExecutionPolicies).where(eq(savIntakeExecutionPolicies.id, environment.SAV_INTAKE_EXECUTION_POLICY_ID!));
      const policy = decryptSavPayload<ExecutionPolicy>(grant!.payloadCiphertext);
      const options: ExecutionOptions = { runtime, policy, config: intakeExecutionConfig(environment)!, env: () => environment, signal: AbortSignal.timeout(30_000),
        adapters: createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => environment }) };
      const before = (await getExecutionEffects(stock.executionId)).map(e => ({ id: e.id, intent: e.intentHash, state: e.state }));
      expect(before.map(e => e.state)).toContain("confirmed");
      const next = await newRelease(environment, policy, options, p);
      const preview = await previewIntakeExecutionContinuity(options.config.policyId, next);
      await approveIntakeExecutionContinuity(options.config.policyId, preview.hash, next);
      expect((await getExecutionEffects(stock.executionId)).map(e => ({ id: e.id, intent: e.intentHash, state: e.state }))).toEqual(before);
      await executeIntakePass(stock.executionId, next);
      expect(p.calls.filter(c => c.method === "POST" && c.path.endsWith("/tickets"))).toHaveLength(0);
      expect((await getExecutionEffects(stock.executionId)).map(e => `${e.kind}:${e.state}`)).toContain("email_associate:confirmed");
    } finally { vi.useRealTimers(); }
  });
});
