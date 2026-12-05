/**
 * SAV-185 — parcours complet au profil de réglages de production (test/sav-prod-profile.json), chaque valeur possible des réglages masqués jouée.
 * Nothing is inserted by hand between the mail and the closure:
 *   mail HTML (Gmail MIME) → stored by the ingestion → the REAL triage wake (`processSavIntakeWake`: analysis runtime, admission, executor, relay to V2)
 *   → the V2 runtime (scripted brain behind its port) asks a question → the customer answers « je regarde » → the REAL J+2 trigger (`reconcileCaseJ2`)
 *   → silence after a return, or one reminder and closure if the customer never returned.
 * Only the providers are synthetic: Gemini and HubSpot answer from `network` (no socket), Gmail from the execution provider, the V2 brain is scripted.
 * Harness values that are not settings (runtime pins, authority id, owner and approver ids, admission record, spend policy) are added to the profile,
 * never in place of a profile value. Fictional data only (`@exemple.invalid`).
 */
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { prodProfileVariants, stubProdProfile } from "../../../../test/sav-prod-profile";
import { savCaseEffectExecutions, savCaseReplyValidations, savIntakeEffects, savIntakeExecutionPolicies, savIntakeExecutions, savMailboxes, savMessages, savSyncState, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
// The authority's approver is a fictional admin: the staff allow-list accepts it instead of a real address (same seam as smart-circuit).
vi.mock("../access", async importOriginal => ({ ...await importOriginal<typeof import("../access")>(),
  canAccessSav: (email: string, role: string) => email === "admin@exemple.invalid" && role === "admin" }));
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { parseGmailMessage } from "../gmail";
import { ingestInboundMessage } from "../service";
import { createIntakeExecutorAdapters } from "../intake/execution-adapters";
import { executionPolicySchema, type ExecutionPolicy } from "../intake/execution-policy";
import { processSavIntakeWake } from "../intake/event-pipeline";
import { readIntakeExecutionProgress } from "../intake/executor";
import { intakeRuntimeHash, savIntakeRuntimeConfig } from "../intake/runtime-contract";
import { enqueueSavIntakeMessage } from "../intake/runtime-store";
import { SAV_INTAKE_OPERATIONAL_PROFILE } from "../intake/budget-profile";
import type { SavRetrievalCandidate } from "../request-retrieval";
import { createCaseEffectRecoveryDriver } from "./case-effect-driver";
import { buildReplySendIntent } from "./case-effect-intents";
import type { CaseEffectPayload } from "./case-reply-store";
import { listCaseEvents, listCaseTimers, readCase, readCaseByTicket, recordCustomerReturn } from "./case-store";
import { smartSupportProvenance } from "./case-types";
import { caseCustomerContextReader } from "./investigation-customer-context-reader";
import { passCaseInvestigationToReplyPlan, type CaseReplyPassageDeps } from "./investigation-reply-passage";
import { caseCallLedgerOnStore, runCaseInvestigationRuntime, type CaseInvestigationRuntimeDeps } from "./investigation-runtime";
import { caseGeminiDecisionProvider } from "./investigation-v2-providers";
import { pilotProvenanceGate, type PilotProvenanceDeps } from "./pilot-passage-provenance";
import { smartReplyTransferHash } from "./case-smart-transfer-store";
import { smartCaseDecisionProvider } from "./smart/smart-case-provider";
import { SMART_CONFORME, smartGoodDecision, smartReading, smartScriptedModel, type SmartScript } from "./smart/smart-test-doubles";
import { reconcileCaseJ2 } from "./v2-j2-binding";

vi.setConfig({ testTimeout: 60_000 });
type Env = Record<string, string | undefined>;
const SENDER = "client@exemple.invalid", SUPPORT = "support@exemple.invalid", V2_OWNER = "90000185", APPROVER = "30000000-0000-4000-8000-000000000185";
const KEY = "synthetic-full-journey-key-32-characters!";
const TEXT = "Bonjour, mon agent ne remplit plus mon Google Sheet depuis hier. Merci de votre aide.";
const QUESTION = "Quel message d'erreur s'affiche dans Google Sheet ?";
const template = "Modèle fictif d'identification.";
const CARD: SavRetrievalCandidate = { id: "fiche-sheet", contentVersionId: "v2", title: "Fiche Google Sheet", source: "fixture", semanticScore: null,
  content: "Pour remplir le Google Sheet, ouvrez l'onglet Intégrations puis reconnectez Google Sheets.", verifiedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
  resolution: { steps: ["Étape fictive"] }, availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } };
const spend = { revision: "synthetic", approvedBy: "20000000-0000-4000-8000-000000000004", approvedAt: "2026-11-01T00:00:00Z",
  transport: { model: "synthetic-model", embeddingModel: "synthetic-embedding", priceExpiresAt: "2027-12-01T00:00:00Z", maxInputTokens: 131072, maxOutputTokens: 1024, maxInputBytes: 100_000, embeddingMaxInputTokens: 2048, embeddingMaxTexts: 3, embeddingMaxTextBytes: 1024 },
  model: { dailyCapMicroUsd: 2_000_000, reserveMicroUsdPerCall: 200_000, microUsdPerMillionInputTokens: 1_000_000, microUsdPerMillionOutputTokens: 1_000_000 },
  embedding: { dailyCapMicroUsd: 2_000_000, reserveMicroUsdPerCall: 10_000, microUsdPerMillionInputTokens: 1_000_000 } };
const ADMISSION = { policy: { revision: "politique-fictive-r1", admittedFamilies: ["access"], qualifiedRules: [{ ruleId: "regle-fictive", revision: "r1", families: ["access"] }],
  approvedBy: "20000000-0000-4000-8000-000000000004", approvedAt: "2026-11-01T00:00:00Z" }, validFrom: "2025-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" };
const mutations: ExecutionPolicy["mutations"] = ["create_ticket", "create_ticket_v2_owner", "link_ticket", "set_ticket_new", "append_ticket_note", "associate_email",
  "send_identity_template", "send_case_reply", "append_case_note", "notify_case_handoff", "set_case_ticket_stage"];
const questionScript: SmartScript = {
  understand: { output: smartReading({ needs: [{ id: "n1", ask: "faire remplir son Google Sheet", alreadyDone: [], theme: "intégrations", search: "google sheet" }] }) },
  decide: { output: smartGoodDecision({ outcome: "ask", reply: QUESTION, facts: [], coverage: [{ needId: "n1", status: "asked" }], memory: { question: QUESTION } }) },
  verify: { output: SMART_CONFORME },
};
const waitScript: SmartScript = {
  understand: { output: smartReading({ needs: [], transferThanks: false, closure: { kind: "wait" } }) },
  decide: { output: smartGoodDecision({ reply: "Bonne journée !", facts: [], coverage: [] }) },
  verify: { output: SMART_CONFORME },
};

let f: Awaited<ReturnType<typeof createSavTestDb>>, adminId = "";
beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  f = await createSavTestDb(); state.db = f.db;
  adminId = (await f.db.insert(staffUsers).values({ clerkId: "admin-fictif-parcours", email: "admin@exemple.invalid", role: "admin", active: true }).returning())[0]!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f?.client.close(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await f.client.exec("TRUNCATE sav.cases, sav.case_events, sav.case_timers CASCADE; TRUNCATE sav.intake_identity_episodes,sav.intake_effect_journal,sav.intake_effects,sav.intake_occupations,sav.intake_executions,sav.intake_execution_policies,sav.intake_model_calls,sav.mailboxes CASCADE; UPDATE sav.intake_execution_budget SET admitted=0; DELETE FROM sav.sync_state WHERE key='sav-intake-execution-scan-v1'");
  await f.db.insert(savSyncState).values({ key: "sav-intake-execution-schema-v1", status: "installed" }).onConflictDoNothing();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Synthetic Gemini for V1's understanding (current and simple pipelines), in front of the synthetic HubSpot. */
function providers(sender: string) {
  const p = executionProvider(sender);
  let modelCalls = 0;
  const network: typeof fetch = async (url, init) => {
    if (!String(url).startsWith("https://generativelanguage.googleapis.com/")) return p.network(url, init);
    modelCalls += 1;
    const data = JSON.parse(JSON.parse(String(init?.body)).contents[0].parts[0].text);
    const messageId: string = data.messageId ?? data.message?.id ?? data.current?.id;
    const quote = (data.citationCatalogue as { id: string; sourceId: string }[] | undefined)?.find(row => row.sourceId === "current")?.id;
    const answer = { messageId, requests: [{ id: "r1", kind: "support", currentMessageId: messageId, ...(quote ? { quoteId: quote } : {}) }],
      ticketSummary: { title: "Google Sheet vide", description: "Le Google Sheet ne se remplit plus.", requestIds: ["r1"] },
      routing: { class: "support", confidence: "high", justification: "Demande d'aide sur un produit." } };
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 60, thoughtsTokenCount: 0, totalTokenCount: 360 } });
  };
  return { p, network, modelCalls: () => modelCalls };
}

/** The deployment around the profile: V1 runtime pins and one approved execution authority (the profile's values are never overwritten). */
async function deployment(profile: Env, network: typeof fetch) {
  const mailboxId = (await f.db.insert(savMailboxes).values({ email: SUPPORT }).returning())[0]!.id;
  const ref = { resourceId: "modele-fictif", revisionId: "v1", sha256: createHash("sha256").update(template).digest("hex") };
  const catalogue = [{ resource: ref, text: template, approvalId: "accord-fictif", approvedBy: "admin-fictif", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }];
  const enginePolicy = { relationRevision: "relations-fictives", admittedRelations: [{ category: "HUBSPOT_DEFINED", typeId: 449 }], resources: { identification: ref, registrationNotFound: ref } };
  const harness: Env = { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: "a".repeat(40), SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake", HUBSPOT_ACCESS_TOKEN: "fake",
    SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(enginePolicy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(catalogue),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, createdAfter: new Date(Date.now() - 10_000).toISOString(), receivedAfter: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString(), codeRevision: "a".repeat(40), policyHash: intakeRuntimeHash(enginePolicy), resourcesHash: intakeRuntimeHash(catalogue),
      budgetProfile: SAV_INTAKE_OPERATIONAL_PROFILE, maxCalls: 1500, maxNanoUsd: 5_000_000_000, maxRollingNanoUsd: 200_000_000_000 }),
    SAV_V2_HUBSPOT_OWNER_ID: V2_OWNER, SAV_V2_AUTO_APPROVER_ID: APPROVER, SAV_V2_MODEL: "synthetic-model", SAV_V2_EMBEDDING_MODEL: "synthetic-embedding",
    SAV_V2_SPEND_POLICY_JSON: JSON.stringify(spend), SAV_V2_GEMINI_API_KEY: "synthetic-v2-key", SAV_V2_ADMISSION_POLICY_JSON: JSON.stringify(ADMISSION), SAV_V2_ADAPTER_POLICY_JSON: JSON.stringify({ revision: "r1", decidedBy: ADMISSION.policy.approvedBy, identity: "sender_unique_crm_match" }),
    SAV_V2_STAGE_WAITING_CUSTOMER: "2", SAV_V2_STAGE_CLOSED: "4", SAV_V2_HANDOFF_STAGE_SINCE: "2026-01-01T00:00:00Z" };
  const known = Object.fromEntries(Object.entries(harness).filter(([name]) => !(name in profile)));
  const runtime = savIntakeRuntimeConfig({ ...profile, ...known })!;
  const policy: ExecutionPolicy = executionPolicySchema.parse({ revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: runtime.codeRevision, enginePolicyHash: runtime.policyHash,
    resourcesHash: runtime.resourcesHash, createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt, budgetProfile: SAV_INTAKE_OPERATIONAL_PROFILE, maxDossiers: 10, mutations, admission: { kind: "automatic" } });
  const hash = intakeRuntimeHash(policy);
  const [grant] = await f.db.insert(savIntakeExecutionPolicies).values({ revision: policy.revision, state: "approved", administratorId: adminId, policyHash: hash, payloadCiphertext: encryptSavPayload(policy) }).returning();
  const env: Env = { ...profile, ...known, SAV_INTAKE_EXECUTION_POLICY_ID: grant!.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: hash };
  return { env, mailboxId, grant: { id: grant!.id, hash } };
}

/** A customer mail as Gmail delivers it (HTML only), through the ingestion, then the real triage wake. */
async function triage(env: Env, net: ReturnType<typeof providers>) {
  const gmailId = `gm-${randomUUID()}`, gmailThread = `thread-${randomUUID()}`;
  const html = `<div dir="ltr"><p>${TEXT}</p></div>`;
  const parsed = parseGmailMessage(SUPPORT, { id: gmailId, threadId: gmailThread, internalDate: String(Date.now()),
    payload: { headers: [{ name: "From", value: SENDER }, { name: "To", value: SUPPORT }, { name: "Subject", value: "Google Sheet vide" }, { name: "Message-ID", value: `<${gmailId}@exemple.invalid>` }],
      mimeType: "text/html", body: { size: Buffer.byteLength(html), data: Buffer.from(html).toString("base64url") } } });
  const { message } = await ingestInboundMessage(parsed, "gmail_full");
  net.p.setGmail(gmailId, gmailThread);
  const runtime = savIntakeRuntimeConfig(env)!;
  const runId = (await enqueueSavIntakeMessage(message.id, runtime))!;
  const adapters = createIntakeExecutorAdapters({ network: net.network, gmailRequest: net.p.gmail, gmailPermissions: async () => {}, env: () => env });
  const wake = await processSavIntakeWake(runId, { env: () => env, network: net.network, adapters, readExternalCompletion: async () => null });
  return { wake, messageId: message.id, threadId: message.threadId, gmailId };
}

/** The V2 runtime as the factory wires it, with only the brain scripted and the transports doubled. */
function v2(env: Env, script: SmartScript, text: string) {
  const brain = smartScriptedModel(script), calls: string[] = [];
  const smart = smartCaseDecisionProvider({ model: async call => { calls.push(call.kind); return brain.model(call); }, env: () => env, now: () => new Date(), maxInputBytes: () => 100_000 });
  const transport = caseGeminiDecisionProvider({ env: () => env, network: (async () => { throw Error("GEMINI_FORBIDDEN"); }) as typeof fetch, smart });
  const deps: CaseInvestigationRuntimeDeps = {
    mode: "observe", holder: "sav-v2-investigation", scope: { locale: "fr-FR", audience: "support" }, now: () => new Date(Date.now() + 6 * 60_000), leaseSeconds: 60,
    pauseState: async () => "running", readTicketOwner: async () => "v2", accessScope: async () => null, admissionPolicyRevision: async () => null,
    smartSupport: () => env.SAV_V2_ENTRY_SMART === "on", smartAutonomy: () => env.SAV_V2_SMART_AUTONOMY === "on",
    qualify: async () => { throw Error("REEVALUATION_NOT_EXPECTED"); },
    customerTexts: async (_caseId, refs) => Object.fromEntries(refs.map(row => [`${row.type}:${row.id}`, text])),
    customerContext: caseCustomerContextReader({ env: () => env }),
    revisions: async () => ({ rules: "rules-r1", playbookId: "playbook-1", model: "synthetic-model", prompt: "prompt-r1" }),
    ledger: caseCallLedgerOnStore,
    knowledge: {
      vectors: { dimension: 8, readRevision: async () => "kb-syn-r1", available: async () => true, search: async queries => queries.map(() => [CARD]) },
      embed: async ({ texts }) => ({ vectors: texts.map((_, i) => Array.from({ length: 8 }, (__, j) => (i + 1) / (j + 3))), usage: null }),
      spend: { reserve: async () => ({ status: "allowed", reservationId: randomUUID() }), settle: async () => undefined, release: async () => undefined },
    },
    model: { money: async () => ({ status: "allowed" }), provider: async request => (await transport(request)).result },
  };
  return { deps, calls };
}
function passage(env: Env, grant: { id: string; hash: string }): CaseReplyPassageDeps {
  const provenance: PilotProvenanceDeps = { accessScope: async () => null, currentPolicyRevision: async () => null, now: () => new Date(), env: () => env,
    readActiveSource: async () => ({ active: true, title: CARD.title, content: CARD.content, verifiedAt: CARD.verifiedAt! }) };
  return { store: { env: () => env, currentPolicyRevision: async () => null, readTicketOwner: async () => "v2", pilotProvenance: pilotProvenanceGate(provenance) },
    provenance, policy: grant };
}
/** The Gmail receipt of a queued reply, recorded at the provider boundary, then the real receipt transaction. */
async function receipt(execution: typeof savCaseEffectExecutions.$inferSelect, env: Env) {
  const { proposal, validationId, context, smartReply } = decryptSavPayload<CaseEffectPayload>(execution.payloadCiphertext);
  const [approval] = await f.db.select().from(savCaseReplyValidations).where(eq(savCaseReplyValidations.id, validationId));
  const intent = buildReplySendIntent(proposal, { payloadHash: approval!.payloadHash, basis: approval!.authorizationBasis ?? undefined,
    approvedBy: approval!.decidedBy!, approvedAt: approval!.decidedAt!.toISOString(), caseVersion: proposal.caseVersion, recipient: proposal.recipient }, context, smartReplyTransferHash(smartReply));
  const at = new Date();
  const [effect] = await f.db.insert(savIntakeEffects).values({ executionId: execution.id, businessKey: intent.key, kind: intent.kind, permission: intent.permission, state: "confirmed",
    intentHash: intakeRuntimeHash(intent), intentCiphertext: encryptSavPayload(intent), dispatchedAt: at, confirmedAt: at,
    ackCiphertext: encryptSavPayload({ id: `sent-${randomUUID()}`, threadId: context.gmailThreadId, sentAt: at.toISOString() }) }).returning();
  const driver = createCaseEffectRecoveryDriver({ env: () => env, currentPolicyRevision: async () => null });
  const claim = await driver.claim(execution.id);
  if ("blocked" in claim) throw Error("RECEIPT_CLAIM_BLOCKED");
  await driver.finish(claim.lease, [effect!]);
}
const caseEffects = async (caseId: string) => await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, caseId));

describe.each(prodProfileVariants())("parcours complet, vrai tri et vrai déclencheur J+2 ($label)", ({ env: profile }) => {
  it.each(["sans demande", "absent", "diagnostic"])("mail HTML → question → J+2 réel (retour client = %s)", async returnedBeforeReminder => {
    const net = providers(SENDER);
    const { env, grant } = await deployment(profile, net.network);
    // The production readers that use the global fetch (V2 relay, owner reads) reach the same synthetic HubSpot; any other host still throws.
    vi.stubGlobal("fetch", vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => String(url).startsWith("https://api.hubapi.com/") ? net.p.network(url, init) : Promise.reject(Error("NETWORK_FORBIDDEN"))));
    stubProdProfile(env);
    const mail = await triage(env, net);
    expect(mail.wake.analysis).toMatchObject({ state: "observed" });
    expect(net.modelCalls()).toBeGreaterThan(0);
    if (env.SAV_INTAKE_EXECUTION_MODE !== "execute") {
      // Variant shown, not hidden: without the execution switch the triage stops after its analysis; no ticket, no case, nothing sent.
      expect(mail.wake.execution).toMatchObject({ state: "skipped", reason: "execution_off" });
      expect(await f.db.select().from(savIntakeExecutions)).toEqual([]);
      return;
    }
    expect(mail.wake.execution).toMatchObject({ state: "confirmed" });
    const progress = await readIntakeExecutionProgress(mail.messageId);
    expect(progress).toMatchObject({ state: "confirmed", confirmed: true });
    const ticket = net.p.objects.tickets[progress!.ticketId!]!;
    expect(ticket.properties.hubspot_owner_id).toBe(V2_OWNER);
    const relayed = (await readCaseByTicket(progress!.ticketId!))!;
    expect(relayed).toMatchObject({ owner: "agent" });
    const caseId = relayed.caseId;

    const first = v2(env, questionScript, TEXT);
    expect(await runCaseInvestigationRuntime(caseId, first.deps)).toMatchObject({ outcome: "accepted" });
    expect(first.calls).toContain("decide");
    expect((await readCase(caseId))!.body.handoff?.reason).not.toBe("evidence_inaccessible");
    const plan = passage(env, grant);
    expect(await passCaseInvestigationToReplyPlan(caseId, plan)).toMatchObject({ status: "queued" });
    const [question] = await caseEffects(caseId);
    expect(decryptSavPayload<CaseEffectPayload>(question!.payloadCiphertext).proposal).toMatchObject({ purpose: "question", recipient: SENDER, text: expect.stringContaining(QUESTION) });
    await receipt(question!, env);
    const [timer] = await listCaseTimers(caseId);
    expect(timer?.state).toBe("scheduled");
    expect(await readCase(caseId)).toMatchObject({ owner: "agent", phase: "awaiting_customer" });

    const due = new Date(timer!.dueAt);
    vi.useFakeTimers({ toFake: ["Date"] });
    if (returnedBeforeReminder !== "absent") {
      vi.setSystemTime(new Date(due.getTime() - 5 * 60_000));
      const diagnostic = returnedBeforeReminder === "diagnostic";
      const reply = diagnostic ? "Le message affiché est « connexion expirée ». Comment reconnecter la feuille ?" : "Merci, je regarde et je reviens vers vous.";
      const before = (await readCase(caseId))!, returnId = randomUUID();
      await f.db.insert(savMessages).values({ id: returnId, threadId: mail.threadId, mailboxId: (await f.db.select().from(savMailboxes))[0]!.id, direction: "inbound", fromEmail: SENDER,
        toEmails: [SUPPORT], subject: "Re: Google Sheet vide", bodyCiphertext: encryptSavPayload({ text: reply, headers: { "message-id": "<retour@exemple.invalid>" } }),
        receivedAt: new Date(), gmailMessageId: `gm-${returnId}` });
      const returned = await recordCustomerReturn({ route: "continue", reason: "open_case_v2_owner", caseId, expectedVersion: before.version, ticketId: progress!.ticketId!,
        threadId: mail.threadId, messageId: returnId, gmailMessageId: `gm-${returnId}`, receivedAt: new Date().toISOString(),
        admission: { policy: null, qualification: { ...before.admission!.qualification, requests: before.admission!.qualification.requests.map(row => ({ ...row, provenance: smartSupportProvenance(new Date().toISOString()) })) } } });
      expect(returned.admission).toBe("readmitted");
      if (diagnostic) {
        const answer = "Ouvrez l'onglet Intégrations puis reconnectez Google Sheets.";
        const script: SmartScript = { ...questionScript, understand: payload => ({ output: smartReading({ needs: [{ id: "n1", ask: "reconnecter la feuille",
          alreadyDone: [], theme: "intégrations", search: "Google Sheets", requestIds: (payload as { caseRequests: { id: string }[] }).caseRequests.map(row => row.id) }] }) }),
          decide: { output: smartGoodDecision({ reply: answer, facts: [{ sentence: answer, needId: "n1",
            type: "fait_limova", sourceKind: "fiche", cardId: CARD.id, version: "v2", excerpt: answer }] }) } };
        expect(await runCaseInvestigationRuntime(caseId, v2(env, script, reply).deps)).toMatchObject({ outcome: "accepted" });
        expect(await passCaseInvestigationToReplyPlan(caseId, plan)).toMatchObject({ status: "queued" });
        const answers = (await caseEffects(caseId)).filter(effect => effect.replyKey.startsWith("reply:") && effect.id !== question!.id);
        expect(answers).toHaveLength(1);
        expect(decryptSavPayload<CaseEffectPayload>(answers[0]!.payloadCiphertext).proposal.text).toContain(answer);
        await receipt(answers[0]!, env);
        expect(await readCase(caseId)).toMatchObject({ owner: "agent" });
        return;
      }
      const second = v2(env, waitScript, reply);
      expect(await runCaseInvestigationRuntime(caseId, second.deps)).toMatchObject({ outcome: "accepted", closure: null });
      const calls = second.calls.length;
      expect(calls).toBeGreaterThan(0);
      await runCaseInvestigationRuntime(caseId, second.deps);
      expect(second.calls).toHaveLength(calls);
      expect(await readCase(caseId)).toMatchObject({ owner: "agent", phase: "queued", body: { waiting: null } });
      vi.setSystemTime(due);
      for (let tick = 0; tick < 2; tick++)
        await reconcileCaseJ2({ env, deadlineMs: Date.now() + 60_000, network: net.network, sendNow: null });
      expect((await caseEffects(caseId)).filter(effect => effect.replyKey.startsWith("reply:")).map(effect => effect.id)).toEqual([question!.id]);
      expect((await listCaseEvents(caseId)).filter(event => event.direction === "agent_outbound")).toHaveLength(1);
      expect(await readCase(caseId)).toMatchObject({ owner: "agent", phase: "queued" });
      return;
    }
    vi.setSystemTime(due);
    const j2 = await reconcileCaseJ2({ env, deadlineMs: Date.now() + 60_000, network: net.network, sendNow: null });
    if (env.SAV_V2_J2_BATCH === undefined) {
      // Variant shown, not hidden: without SAV_V2_J2_BATCH the production J+2 entry does nothing; the case keeps waiting with no reminder.
      expect(j2).toEqual({ skipped: "j2_batch_unconfigured" });
      expect(await readCase(caseId)).toMatchObject({ phase: "awaiting_customer" });
      expect((await caseEffects(caseId)).filter(effect => effect.replyKey === `reply:${caseId}:timer:${timer!.id}`)).toHaveLength(0);
      return;
    }
    expect(j2).toMatchObject({ outcomes: [{ timerId: timer!.id, status: "queued" }] });
    const reminders = (await caseEffects(caseId)).filter(effect => effect.replyKey === `reply:${caseId}:timer:${timer!.id}`);
    expect(reminders).toHaveLength(1);
    await receipt(reminders[0]!, env);
    expect(await readCase(caseId)).toMatchObject({ phase: "closed_no_reply" });
    expect((await caseEffects(caseId)).filter(effect => effect.replyKey.includes(":closed:"))).toHaveLength(1);
    expect((await listCaseEvents(caseId)).filter(event => event.direction === "agent_outbound")).toHaveLength(2);
    // The real trigger is idempotent: a second tick queues nothing more.
    await reconcileCaseJ2({ env, deadlineMs: Date.now() + 60_000, network: net.network, sendNow: null });
    expect((await caseEffects(caseId)).filter(effect => effect.replyKey === `reply:${caseId}:timer:${timer!.id}`)).toHaveLength(1);
  });
});
