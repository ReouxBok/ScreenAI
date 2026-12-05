/**
 * SAV-195 (195-4) — « ancien stock → nouveau code » côté exécution. Une exécution admise et coupée entre deux effets par la release N
 * reprend sous N+1 sans renouvellement d'autorité ni continuité, interrupteur SAV_INTAKE_RELEASE_BINDING allumé (décision 2 d'Ugo :
 * l'accord ne porte plus sur la version du code). Interrupteur absent : comportement d'aujourd'hui, à l'identique. Données fictives.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { prodProfileVariants } from "../../../../test/sav-prod-profile";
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
import { intakeExecutionConfig, approveIntakeExecutionPolicy, readIntakeExecutionAuthorityState, type ExecutionPolicy } from "./execution-policy";
import { enqueueSavIntakeMessage, claimSavIntakeRun, saveSavIntakeResult } from "./runtime-store";
import { createIntakeExecutorAdapters } from "./execution-adapters";
import { admitIntakeExecution, getExecutionEffects } from "./execution-store";
import { executeIntakePass } from "./executor";
import { previewIntakeExecutionContinuity, approveIntakeExecutionContinuity } from "./execution-continuity";
import { savIntakeToValidatePolicy } from "./to-validate-rules";
import type { ExecutionOptions } from "./execution-types";

const OLD = "b".repeat(40), NEW = "c".repeat(40);
const CUSTOMER = "client@exemple.invalid", SUPPORT = "support@exemple.invalid";
const template = "Modèle fictif d'identification.";
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email", "send_identity_template"];
const PROFILE = prodProfileVariants()[0]!.env;
let f: Awaited<ReturnType<typeof createSavTestDb>>;

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Env = Record<string, string | undefined>;
const optionsFor = (environment: Env, policy: ExecutionPolicy, p: ReturnType<typeof executionProvider>): ExecutionOptions => ({
  runtime: savIntakeRuntimeConfig(environment)!, policy, config: intakeExecutionConfig(environment)!, env: () => environment, signal: AbortSignal.timeout(30_000),
  adapters: createIntakeExecutorAdapters({ network: p.network, gmailRequest: p.gmail, gmailPermissions: async () => {}, env: () => environment }) });

/** Release N (interrupteur `binding` pour N) : une exécution admise, coupée par le déploiement avant la création de l'email. */
async function stock(binding: "on" | undefined, cut = "email_create") {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-execution-encryption-key-32-characters");
  await f.client.exec("TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; DELETE FROM public.staff_users; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key LIKE 'sav-intake-routing-key%' OR key='sav-intake-execution-scan-v1'");
  await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "admin-fictif", email: "admin@exemple.invalid", name: "Admin fictif", role: "admin", active: true }).returning();
  state.user = { id: admin.clerkId, primaryEmailAddress: { emailAddress: admin.email, verification: { status: "verified" } } };
  const mailboxId = (await f.db.insert(savMailboxes).values({ email: SUPPORT }).returning())[0].id;
  const threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: "gmail-thread", customerEmail: CUSTOMER }).returning())[0].id;
  const [message] = await f.db.insert(savMessages).values({ threadId, mailboxId, direction: "inbound", gmailMessageId: randomUUID(), fromEmail: CUSTOMER,
    toEmails: [SUPPORT], subject: "Connexion impossible (fictif)", receivedAt: new Date(),
    bodyCiphertext: encryptSavPayload({ text: "La connexion fictive échoue.", headers: { "message-id": "<entrant@exemple.invalid>" }, attachments: [] }) }).returning();
  const ref = { resourceId: "modele-fictif", revisionId: "v1", sha256: createHash("sha256").update(template).digest("hex") };
  const catalogue = [{ resource: ref, text: template, approvalId: "accord-fictif", approvedBy: "admin-fictif", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }];
  const enginePolicy = { relationRevision: "relations-fictives", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: { identification: ref, registrationNotFound: ref } };
  let environment: Env = { ...PROFILE, SAV_INTAKE_RELEASE_BINDING: binding,
    SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: OLD, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake",
    SAV_ENCRYPTION_KEY_V1: process.env.SAV_ENCRYPTION_KEY_V1, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(catalogue),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10_000).toISOString(), receivedAfter: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), codeRevision: OLD, policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash(catalogue), maxCalls: 30, maxNanoUsd: 3_000_000_000 }) };
  const runtime = savIntakeRuntimeConfig(environment)!;
  const policy: ExecutionPolicy = { revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: OLD, enginePolicyHash: runtime.policyHash, resourcesHash: runtime.resourcesHash,
    createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, maxDossiers: 10, mutations, admission: { kind: "automatic" } };
  const grant = await approveIntakeExecutionPolicy(policy);
  environment = { ...environment, SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
  const p = executionProvider(CUSTOMER);
  p.setGmail(message.gmailMessageId!, "gmail-thread");
  const options = optionsFor(environment, policy, p);
  const runId = (await enqueueSavIntakeMessage(message.id, runtime))!, lease = (await claimSavIntakeRun(runId, runtime))!;
  const toValidate = savIntakeToValidatePolicy(environment) && savIntakeToValidatePolicy(environment, { threadTicketId: null, threadV2Case: false });
  const plan = await planSavIntake(lease.input, { ...createSavIntakeHubspotReaders({ network: p.network, includeContactCreatedAt: true }),
    analyseMessage: async () => ({ messageId: message.id, requests: [{ id: "r1", kind: "support", currentMessageId: message.id }],
      ticketSummary: { title: "Connexion impossible (fictif)", description: "La connexion fictive échoue.", requestIds: ["r1"] } }),
    assessIssues: async ({ tickets, requests }) => ({ investigationComplete: true, tickets: tickets.map(({ ticket: t }) => ({
      ticketId: t.id, relation: "same" as const, requestIds: requests.map(r => r.id), evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`] })) }),
  }, { ...runtime.policy, ...(toValidate ? { toValidate } : {}) }, {}, () => new Date());
  await saveSavIntakeResult(lease, runtime, { revision: SAV_INTAKE_RUNTIME_REVISION, effects: "not_connected", plan, input: lease.input }, "observed");
  const row = (await admitIntakeExecution(runId, options))!;
  await executeIntakePass(row.id, options, { beforeMarker: async e => { if (e.kind === cut) throw Error("SYNTHETIC_DEPLOY_CUT"); } });
  return { row, environment, policy, p, options };
}

/** Release N+1 : nouveau code. `pins` : le script de release met à jour la révision des épingles ; sans lui (déploiement automatique, SAV-205),
 * seules les variables de révision changent. L'autorisation n'est jamais renouvelée ici. */
function release(environment: Env, binding: "on" | undefined, pins: boolean): Env {
  const cfg = JSON.parse(environment.SAV_INTAKE_RUNTIME_CONFIG!);
  return { ...environment, SAV_INTAKE_RELEASE_BINDING: binding, SAV_CODE_REVISION: NEW,
    ...(pins ? { SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ ...cfg, codeRevision: NEW }) } : {}) };
}
const effects = async (id: string) => (await getExecutionEffects(id)).map(e => `${e.kind}:${e.state}`).sort();
const ticketPosts = (p: ReturnType<typeof executionProvider>) => p.calls.filter(c => c.method === "POST" && c.path.endsWith("/tickets")).length;

describe("195-4 : l'exécution coupée par la release reprend sans renouvellement d'autorité", () => {
  it.each([["release par le script (épingles à jour)", true], ["déploiement automatique (SAV-205, épingles inchangées)", false]] as const)(
    "interrupteur allumé, %s : même autorité, l'exécution finit, rien n'est refait", async (_, pins) => {
      const s = await stock("on");
      const before = (await getExecutionEffects(s.row.id)).map(e => ({ id: e.id, intent: e.intentHash }));
      const posts = ticketPosts(s.p);
      const next = release(s.environment, "on", pins);
      expect(await readIntakeExecutionAuthorityState(next)).toBe("valid");
      const result = await executeIntakePass(s.row.id, optionsFor(next, s.policy, s.p));
      expect(result).toMatchObject({ state: "confirmed" });
      expect((await getExecutionEffects(s.row.id)).map(e => ({ id: e.id, intent: e.intentHash }))).toEqual(expect.arrayContaining(before));
      expect(ticketPosts(s.p)).toBe(posts);
      expect(await effects(s.row.id)).toContain("email_associate:confirmed");
      expect((await effects(s.row.id)).every(e => e.endsWith(":confirmed"))).toBe(true);
    });

  it("exécution admise, coupée avant son premier effet : sous N+1 allumé, mêmes effets et mêmes appels qu'un passage sans release", async () => {
    const play = async (next: (env: Env) => Env) => {
      const s = await stock("on", "ticket_create");
      const intents = (await getExecutionEffects(s.row.id)).map(e => e.intentHash).sort();
      const result = await executeIntakePass(s.row.id, optionsFor(next(s.environment), s.policy, s.p));
      const after = await getExecutionEffects(s.row.id);
      return { state: "state" in result ? result.state : result, intentsKept: intents.every(i => after.some(e => e.intentHash === i)), after: after.map(e => `${e.kind}:${e.state}`).sort(),
        calls: s.p.calls.map(c => `${c.method} ${c.path.replace(/[0-9a-f-]{36}/g, "#")}`) };
    };
    const control = await play(env => env), candidate = await play(env => release(env, "on", true));
    expect(control.state).toBe("confirmed");
    expect(control.intentsKept).toBe(true);
    expect(candidate).toEqual(control);
  });

  it("interrupteur absent (témoin) : comportement d'aujourd'hui, l'autorité de N est refusée par N+1 et rien ne part", async () => {
    const s = await stock(undefined);
    const next = release(s.environment, undefined, true);
    const before = await effects(s.row.id), calls = s.p.calls.length;
    expect(await readIntakeExecutionAuthorityState(next)).toBe("code_revision_changed");
    expect(() => savIntakeRuntimeConfig(release(s.environment, undefined, false))).toThrow("SAV_INTAKE_RUNTIME_CONFIGURATION_REQUIRED");
    const result = await executeIntakePass(s.row.id, optionsFor(next, s.policy, s.p));
    expect(result).toMatchObject({ state: "waiting", reason: "SAV_INTAKE_EXECUTION_DISABLED" });
    expect(await effects(s.row.id)).toEqual(before);
    expect(s.p.calls.length).toBe(calls);
  });

  it("stock écrit sans clé (interrupteur éteint sous N) puis N+1 allumé : la continuité d'aujourd'hui reprend toujours (repli b), sans double ticket", async () => {
    const s = await stock(undefined);
    const posts = ticketPosts(s.p);
    let next = release(s.environment, "on", true);
    const policy = { ...s.policy, codeRevision: NEW }, grant = await approveIntakeExecutionPolicy(policy);
    next = { ...next, SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash };
    const options = optionsFor(next, policy, s.p);
    const preview = await previewIntakeExecutionContinuity(s.options.config.policyId, options);
    await approveIntakeExecutionContinuity(s.options.config.policyId, preview.hash, options);
    await executeIntakePass(s.row.id, options);
    expect(ticketPosts(s.p)).toBe(posts);
    expect(await effects(s.row.id)).toContain("email_associate:confirmed");
  });
});
