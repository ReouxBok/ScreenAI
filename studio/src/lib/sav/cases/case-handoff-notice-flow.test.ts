import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { fakeSlack } from "../../../../test/sav-handoff-fakes";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
import { savCases, savCaseEffectExecutions, savIntakeEffectJournal, savIntakeEffects, savMailboxes, savMessages, savSyncState, savThreads, staffUsers } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { approveIntakeExecutionPolicy, type ExecutionPolicy } from "../intake/execution-policy";
import { executeIntakePass } from "../intake/executor";
import type { ExecutionOptions } from "../intake/execution-types";
import type { SavRetrievalBackend, SavRetrievalCandidate } from "../request-retrieval";
import { readSavAgentPause } from "../intake/agent-pause";
import type { CaseAdmissionInput } from "./admission-policy";
import { pendingCaseEffectExecutions } from "./case-effect-driver";
import { pendingCaseEffectRecoveries } from "./case-effect-recovery";
import {
  createHandoffNoticeDriver, enqueueHandoffNotice, enqueueHandoffNotices, HANDOFF_NOT_POSTED_RETRIES, type HandoffNoticePayload, pendingHandoffNoticeExecutions, runHandoffNoticePass,
} from "./case-handoff-notice-store";
import { HANDOFF_NOTICE_KEY_PREFIX, handoffNoticeKey, type HandoffCrmReading } from "./case-handoff-notice";
import { sweepCursorKey } from "./case-sweep-cursor";
import { enqueueHandoffStage } from "./case-handoff-stage";
import { listCaseEvents, openCaseEvent, readCase, transitionCaseOwner } from "./case-store";
import { SAV_CASE_TEAM_PART_WAIT_BOUNDS, settleCaseTeamPartWait } from "./case-team-part-wait";
import { caseDedupeKey, caseRequestId, type CaseAdmissionQualification, type CaseRequestSubject, type CaseSnapshot, type KnowledgeRef } from "./case-types";
import { selectCaseKnowledge } from "./investigation-knowledge";
import { runCaseInvestigation, SAV_CASE_INVESTIGATION_MAX_CALLS, type CaseInvestigationModelRequest, type CaseInvestigationModelResult } from "./investigation-runner";
import { caseInvestigationStorePorts } from "./investigation-store-ports";
import { SAV_SMART_HANDOFF_REASONS } from "./smart/smart-contract";
import * as smartTraceStore from "./smart/smart-trace-store";

/*
 * The Slack handoff notice on the REAL pieces, SYN data only: B's real investigation runner and validator, pole A's real case store, the real effect ledger and the
 * real executor (`executeIntakePass`) with the notice driver, on PGlite. Doubles: the knowledge search, the model, the rules, the owner read, the CRM reading and Slack
 * (an in-memory channel behind a function-shaped network). Nothing reaches a provider; the channel, owner and portal are synthetic placeholders.
 */

let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string, policyId: string, policyHash: string, policy: ExecutionPolicy, ticketSeq = 9_500_000;
let slack = fakeSlack(), environment: Record<string, string | undefined> = {}, crmReading: () => HandoffCrmReading | Error = () => ({ ticket: null, contacts: [] }), crmCalls = 0;
const STAFF = "20000000-0000-4000-8000-000000000002", AT = "2026-11-04T09:00:00.000Z", ACCESS = "https://new.limova.ai", CUSTOMER = "customer@example.invalid";
const CHANNEL = "CSYNCHANNEL1", TOKEN = "xoxb-" + "TEST".repeat(4), PORTAL = "1234567", OWNER = "424242";
const POLICY = { revision: "policy-r1", admittedFamilies: ["access"], qualifiedRules: [{ ruleId: "rule-access", revision: "r1", families: ["access"] }], approvedBy: STAFF, approvedAt: AT };
type Identity = CaseAdmissionQualification["identity"];
const CONFIRMED: Identity = { status: "confirmed", source: { type: "hubspot_object", id: "contact-syn" } };
const qualification = (requests: CaseAdmissionQualification["requests"], identity = CONFIRMED): CaseAdmissionQualification => ({ requests, identity, crmContext: "complete", teamSignals: [] });
const ruled = (requestId: string) => ({ requestId, family: "access" as const, provenance: { kind: "qualified_rule" as const, ruleId: "rule-access", revision: "r1", at: AT } });
const byRule = (...requestIds: string[]): CaseAdmissionInput => ({ policy: POLICY, qualification: qualification(requestIds.map(ruled)) });
const recent = () => new Date(Date.now() - 10 * 86_400_000).toISOString();
const card = (id: string, version: string): SavRetrievalCandidate => ({
  id, contentVersionId: version, title: `Fiche ${id}`, content: "Procédure synthétique.", source: "fixture", verifiedAt: recent(), semanticScore: null,
  resolution: { steps: ["Étape synthétique"] }, availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" },
});
const refOf = (row: SavRetrievalCandidate): KnowledgeRef => ({ knowledgeId: row.id, contentVersionId: row.contentVersionId });
const LOGIN = card("syn-login", "syn-login-v1");
const kb = { cards: [] as SavRetrievalCandidate[] };
const backend: SavRetrievalBackend = { readRevision: async () => "kb-r1", search: async queries => queries.map(() => kb.cards) };
const subject = (text: string): CaseRequestSubject => ({ status: "available", text, provenance: { source: "v1_accepted_analysis", field: "ticketSummary",
  runId: "30000000-0000-4000-8000-000000000001", runVersion: 1, resultHash: "result-hash", validatorRevision: "validator-r1", acceptedAt: AT } });

/** A mail relayed by V1 on a REAL thread row carrying the customer's address (what the CRM contact is matched against). */
async function mail(id: string, threadId: string, ticketId: string, admission: CaseAdmissionInput = byRule(caseRequestId(id, "r1"))) {
  await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER }).onConflictDoNothing();
  return (await openCaseEvent({ ticketId, threadId, admission, opens: [{ id: caseRequestId(id, "r1"), summary: `Demande « support » relevée par l'analyse V1 du mail ${id}.`, subject: subject("Connexion impossible à la plateforme.") }],
    kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(id), sourceRef: { type: "email", id }, occurredAt: new Date().toISOString() })).case;
}
async function newCase(gmail: string) {
  const ticketId = String(++ticketSeq), threadId = randomUUID();
  return { ticketId, threadId, c: await mail(gmail, threadId, ticketId) };
}
const secondMail = (id: string, threadId: string, ticketId: string) => mail(id, threadId, ticketId, byRule(caseRequestId(id, "r1")));

type Answer = (request: CaseInvestigationModelRequest) => CaseInvestigationModelResult;
const understood = (snapshot: CaseSnapshot) => ({ requests: snapshot.body.openRequests.filter(row => row.status === "open").map(row => ({ id: row.id, summary: "Connexion impossible.", family: "access", status: "open" })), newFacts: [] });
const handoff = (over: { reason?: string; need?: string; intervention?: string } = {}): Answer => request => {
  const u = understood(request.snapshot);
  return { status: "ok", output: { caseVersion: request.snapshot.version, understanding: u,
    nextAction: { kind: "handoff", reason: over.reason ?? "knowledge_missing", requestIds: [u.requests[0]!.id], report: { need: over.need ?? "Le client n'arrive plus à se connecter à la plateforme.", expected: null, observed: null,
      trialIds: [], hypotheses: [], missingInformation: [], expectedIntervention: over.intervention ?? "Vérifier le compte du client et le rappeler.", knowledge: [] } } } };
};
const answer: Answer = request => {
  const u = understood(request.snapshot), cited = refOf(LOGIN);
  return { status: "ok", output: { caseVersion: request.snapshot.version, understanding: u,
    nextAction: { kind: "answer", requestIds: [u.requests[0]!.id], steps: [{ text: "Suivre la fiche citée.", knowledge: cited }], expectedResult: "La connexion fonctionne." },
    reply: { text: `Bonjour, voici la marche à suivre depuis ${ACCESS} : suivre la fiche.`, citations: [cited], impossibilityClaims: [], accountAdvice: "none" } } };
};
const ask: Answer = request => {
  const u = understood(request.snapshot);
  return { status: "ok", output: { caseVersion: request.snapshot.version, understanding: u,
    nextAction: { kind: "ask", questions: [{ text: "Quel message s'affiche ?", requestId: u.requests[0]!.id, reducesUncertainty: "Précise le blocage.", seeks: [{ kind: "observed_result" }] }] },
    reply: { text: `Bonjour, depuis ${ACCESS}, quel message s'affiche ?`, citations: [], impossibilityClaims: [], accountAdvice: "none" } } };
};
const observeOnly: Answer = request => ({ status: "ok", output: { caseVersion: request.snapshot.version, understanding: understood(request.snapshot), nextAction: { kind: "observe_only" } } });

const enqueue = (caseId: string) => enqueueHandoffNotice({ caseId, policy: { id: policyId, hash: policyHash }, env: () => environment });
/** The hook the real runtime would wire: after the claim's decision is durable, admit the notice (an unwired hook is the sweep's case). */
let hookCalls = 0, testStart = new Date();
async function investigate(caseId: string, answers: Answer[], options: { identity?: Identity; hook?: boolean; keepAdmission?: boolean; callModel?: (request: CaseInvestigationModelRequest) => CaseInvestigationModelResult | Promise<CaseInvestigationModelResult> } = {}) {
  const now = () => new Date(Date.now() + 6 * 60_000);
  const ports = caseInvestigationStorePorts({
    readTicketOwner: async () => "v2", holder: "sav-v2-investigation", scope: { locale: "fr-FR", audience: "support" }, now,
    pauseState: async () => (await readSavAgentPause(f.db as never, "v2")).level,
    knowledge: snapshot => selectCaseKnowledge(snapshot, backend, { locale: "fr-FR", audience: "support", now: now() }),
    customerTexts: async (_caseId, refs) => Object.fromEntries(refs.map(row => [`${row.type}:${row.id}`, "Bonjour, je n'arrive plus à me connecter."])),
    revisions: async () => ({ rules: "rules-r1", playbookId: "playbook-1", model: "model-fixture", prompt: "prompt-r1" }),
    callModel: async request => options.callModel ? options.callModel(request) : (answers.shift()?.(request) ?? { status: "failed", uncertain: false }),
    admissionPolicyRevision: async () => "policy-r1",
    qualify: async (snapshot, events) => {
      const latest = events.filter(event => event.kind === "inbound_confirmed").at(-1);
      if (options.keepAdmission && latest && snapshot.admission) return { admission: { policy: POLICY, qualification: snapshot.admission.qualification }, sourceRef: latest.sourceRef };
      const requests = snapshot.body.openRequests.filter(row => row.status === "open").map(row => ruled(row.id));
      return latest ? { admission: { policy: POLICY, qualification: qualification(requests, options.identity ?? CONFIRMED) }, sourceRef: latest.sourceRef } : null;
    },
    ...(options.hook === false ? {} : { afterDecisionRecorded: async (id: string) => { hookCalls += 1; await enqueue(id); } }),
  });
  return runCaseInvestigation(caseId, "observe", ports);
}

const noticeRows = () => f.db.select().from(savCaseEffectExecutions).where(like(savCaseEffectExecutions.replyKey, `${HANDOFF_NOTICE_KEY_PREFIX}%`));
const effectsOf = (executionId: string) => f.db.select().from(savIntakeEffects).where(eq(savIntakeEffects.executionId, executionId));
const posts = () => slack.state.calls.filter(call => call.url.pathname === "/api/chat.postMessage");
const setPause = async (agent: "intake" | "v2", level: "actions_paused" | "fully_paused" | null) => {
  await f.db.delete(savSyncState).where(eq(savSyncState.key, `sav-agent-pause.v1:${agent}`));
  if (level) await f.db.insert(savSyncState).values({ key: `sav-agent-pause.v1:${agent}`, status: "installed",
    cursor: encryptSavPayload({ revision: "sav-agent-pause.v1", agent, level, setBy: "fixture@example.invalid", setAt: AT, reason: "pause fictive" }) });
};
const letReconcile = () => f.client.exec("UPDATE sav.intake_effects SET next_reconcile_at = NULL");
let options: ExecutionOptions;
const crm = async () => { crmCalls += 1; const reading = crmReading(); if (reading instanceof Error) throw reading; return reading; };
const pass = (over: Partial<Parameters<typeof runHandoffNoticePass>[0]> = {}) =>
  runHandoffNoticePass({ env: () => environment, network: slack.network, deadlineMs: Date.now() + 60_000, context: { runtime: options.runtime, policy: options.policy }, crm, ...over });
const goodCrm = (ticketId: string): HandoffCrmReading => ({ ticket: { id: ticketId, archived: false }, contacts: [{ id: "777", firstname: "Camille", lastname: "Synthétique", emails: [CUSTOMER], archived: false }] });
/** A case whose real investigation decided to hand over, with its notice queued by the real hook. */
async function handedOver(gmail: string, answers: Answer[] = [handoff()]) {
  const made = await newCase(gmail);
  crmReading = () => goodCrm(made.ticketId);
  const report = await investigate(made.c.caseId, answers);
  expect(report).toMatchObject({ status: "recorded", outcome: "accepted" });
  const [row] = await noticeRows().then(rows => rows.filter(r => r.caseId === made.c.caseId));
  return { ...made, report, execution: row };
}
const messageOf = () => slack.state.messages.at(-1)!.text;

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 60_000);
afterAll(async () => { state.db = null; await f.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-handoff-encryption-key-32-characters"); vi.stubEnv("SAV_CASE_RECORDING", "on");
  vi.spyOn(console, "info").mockImplementation(() => { });
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  if (!policyId) {
    const [admin] = await f.db.insert(staffUsers).values({ clerkId: "synthetic-admin", email: "contact@limova.ai", name: "Synthetic Admin", role: "admin", active: true }).returning();
    state.user = { id: admin!.clerkId, primaryEmailAddress: { emailAddress: admin!.email, verification: { status: "verified" } } };
    mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@example.invalid" }).returning())[0]!.id;
    policy = {
      revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: "a".repeat(40), enginePolicyHash: "b".repeat(64), resourcesHash: "c".repeat(64),
      createdAfter: new Date(Date.now() - 10_000).toISOString(), receivedAfter: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      maxDossiers: 10, mutations: ["notify_case_handoff"], admission: { kind: "automatic" },
    };
    const grant = await approveIntakeExecutionPolicy(policy);
    policyId = grant.id; policyHash = grant.policyHash;
  }
  options = { runtime: {} as never, policy, config: { policyId, policyHash, codeRevision: "a".repeat(40) }, env: () => environment, signal: AbortSignal.timeout(60_000), adapters: undefined as never };
  environment = { SAV_HANDOFF_NOTICE: "on", SAV_HANDOFF_SLACK_BOT_TOKEN: TOKEN, SAV_HANDOFF_SLACK_CHANNEL_ID: CHANNEL, SAV_HANDOFF_TEAM_OWNER_ID: OWNER, HUBSPOT_PORTAL_ID: PORTAL,
    SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: policyId, SAV_INTAKE_EXECUTION_POLICY_SHA256: policyHash, SAV_CODE_REVISION: "a".repeat(40) };
  slack = fakeSlack(); testStart = new Date(); crmCalls = 0; hookCalls = 0; kb.cards = []; crmReading = () => ({ ticket: null, contacts: [] });
  // Every test starts without a notice left by the previous one.
  await f.client.exec("UPDATE sav.case_effect_executions SET state = 'refused' WHERE reply_key LIKE 'handoff-notice:%'");
});
afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await setPause("v2", null); await setPause("intake", null); });

describe("the trigger: the real investigation's final handoff decision, once", () => {
  it("real raccord: handoff decision recorded -> hook -> one execution -> one Slack message with the template, then confirmed; nothing more on a second pass", async () => {
    const made = await handedOver("gm-ho-ok");
    expect(hookCalls).toBe(1);
    expect(made.execution).toMatchObject({ state: "pending", replyKey: handoffNoticeKey(made.c.caseId, made.report.status === "recorded" ? (await latestInputKey(made.c.caseId)) : "") });
    expect(slack.state.calls).toHaveLength(0);

    const first = await pass();
    expect(first).toMatchObject({ skipped: null, processed: [{ executionId: made.execution!.id, state: "confirmed" }] });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.body).toMatchObject({ channel: CHANNEL, unfurl_links: false });
    const text = messageOf();
    expect(text.split("\n")[0]).toBe("*Nouveau ticket à transmettre à l'équipe*");
    expect(text).toContain(`Camille Synthétique — <https://app.hubspot.com/contacts/${PORTAL}/record/0-1/777|fiche contact HubSpot>`);
    expect(text).toContain("*Demande :* Le client n'arrive plus à se connecter à la plateforme.");
    expect(text).toContain("*Pourquoi l'équipe :* aucune fiche de connaissance ne couvre la demande");
    expect(text).toContain(`<https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${made.ticketId}|ticket ${made.ticketId}>`);
    expect(text).toContain("*À faire :* Vérifier le compte du client et le rappeler.");
    expect(text).toMatch(/_Réf\. HO-[0-9a-f]{12}_$/);
    const [done] = await noticeRows().then(rows => rows.filter(r => r.id === made.execution!.id));
    expect(done).toMatchObject({ state: "confirmed" });
    const [effect] = await effectsOf(made.execution!.id);
    expect(effect).toMatchObject({ kind: "handoff_notify", permission: "notify_case_handoff", state: "confirmed", businessKey: made.execution!.replyKey });

    expect(await pass()).toEqual({ skipped: "nothing_due" });
    expect(await enqueue(made.c.caseId)).toMatchObject({ ok: true, created: false });
    expect(await pass()).toEqual({ skipped: "nothing_due" });
    expect(posts()).toHaveLength(1);
  });

  it("every reason of the decision reaches the template with its own label; the case keeps its owner and nothing else is written to it", async () => {
    const made = await handedOver("gm-ho-reason", [handoff({ reason: "explicit_human_request" })]);
    const before = (await readCase(made.c.caseId))!;
    await pass();
    expect(messageOf()).toContain("*Pourquoi l'équipe :* le client demande à parler à une personne");
    const after = (await readCase(made.c.caseId))!;
    expect({ owner: after.owner, phase: after.phase, version: after.version }).toEqual({ owner: before.owner, phase: before.phase, version: before.version });
  });

  it("dedupe: repeated and concurrent admissions give one execution; concurrent passes give one message", async () => {
    const made = await handedOver("gm-ho-dedupe");
    const again = await Promise.all([enqueue(made.c.caseId), enqueue(made.c.caseId), enqueue(made.c.caseId)]);
    expect(again.every(result => result.ok && result.executionId === made.execution!.id && !result.created)).toBe(true);
    expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(1);
    await Promise.all([pass(), pass(), pass()]);
    expect(posts()).toHaveLength(1);
    expect(slack.state.messages).toHaveLength(1);
    expect((await effectsOf(made.execution!.id)).filter(effect => effect.kind === "handoff_notify")).toHaveLength(1);
  });

  it("SAV-163 review 4: advances past an unreadable case with notices disabled", async () => {
    environment.SAV_HANDOFF_NOTICE = "off";
    environment.SAV_V2_SMART_CLOSE = "off";
    environment.SAV_V2_SMART_AUTONOMY = "off";
    const cases = await Promise.all([newCase("gm-disabled-1"), newCase("gm-disabled-2")]);
    const [invalid, valid] = cases.map(row => row.c.caseId).sort();
    const since = new Date(Date.now() + 1_000);
    for (const id of [invalid!, valid!]) await f.db.update(savCases).set({ updatedAt: since }).where(eq(savCases.id, id));
    await f.db.update(savCases).set({ payloadCiphertext: "unreadable-fixture" }).where(eq(savCases.id, invalid!));
    const sweep = () => enqueueHandoffNotices({ policy: { id: policyId, hash: policyHash }, env: () => environment, since, limit: 1 });
    try {
      for (const id of [invalid, valid]) {
        const result = await sweep().catch(() => "exception");
        expect.soft(result).toMatchObject({ examined: 1, refused: { disabled: 1 }, created: 0 });
        const [state] = await f.db.select().from(savSyncState).where(eq(savSyncState.key, sweepCursorKey("handoff")));
        expect.soft(state?.cursor).toBe(`${since.toISOString()}|${id}`);
      }
      expect((await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, valid!)))).toEqual([]);
    } finally {
      for (const id of [invalid!, valid!]) await f.db.update(savCases).set({ updatedAt: new Date(0) }).where(eq(savCases.id, id));
    }
  });

  it("the sweep admits what the hook missed, once, and counts what is not a handoff", async () => {
    const hooked = await handedOver("gm-ho-sweep-hooked");
    const missed = await newCase("gm-ho-sweep-missed");
    expect(await investigate(missed.c.caseId, [handoff()], { hook: false })).toMatchObject({ status: "recorded", outcome: "accepted" });
    const nothing = await newCase("gm-ho-sweep-answer");
    kb.cards = [LOGIN];
    expect(await investigate(nothing.c.caseId, [answer], { hook: false })).toMatchObject({ status: "recorded", outcome: "accepted" });
    kb.cards = [];
    const since = testStart;
    const swept = await enqueueHandoffNotices({ policy: { id: policyId, hash: policyHash }, env: () => environment, since });
    expect(swept.created).toBe(1);
    expect(swept.existing).toBeGreaterThanOrEqual(1);
    expect(swept.refused).toMatchObject({ not_handoff: expect.any(Number) });
    expect((await noticeRows()).filter(row => row.caseId === missed.c.caseId)).toHaveLength(1);
    expect((await noticeRows()).filter(row => row.caseId === nothing.c.caseId)).toHaveLength(0);
    const second = await enqueueHandoffNotices({ policy: { id: policyId, hash: policyHash }, env: () => environment, since });
    expect(second.created).toBe(0);
    expect(hooked.execution).toBeDefined();
  });
});

const latestInputKey = async (caseId: string) => ((await listCaseEvents(caseId)).filter(event => event.kind === "observation_recorded").at(-1)!.detail!.record as { inputKey: string }).inputKey;

describe("no notice for anything that is not a final handoff decision", () => {
  async function expectNoNotice(caseId: string, extra: () => void = () => { }) {
    expect(await enqueue(caseId)).toMatchObject({ ok: false, code: expect.stringMatching(/no_trigger|case_unknown/) });
    const swept = await enqueueHandoffNotices({ policy: { id: policyId, hash: policyHash }, env: () => environment, since: testStart });
    expect((await noticeRows()).filter(row => row.caseId === caseId)).toHaveLength(0);
    expect(swept.examined).toBeGreaterThan(0);
    expect(await pass()).toEqual({ skipped: "nothing_due" });
    expect(slack.state.calls).toHaveLength(0);
    extra();
  }
  const withKb = () => { kb.cards = [LOGIN]; };

  it("a draft to validate (accepted answer): no notice", async () => {
    withKb(); const made = await newCase("gm-no-answer");
    expect(await investigate(made.c.caseId, [answer])).toMatchObject({ status: "recorded", outcome: "accepted" });
    await expectNoNotice(made.c.caseId);
    expect(hookCalls).toBe(1);
  });

  it("a question to the customer (waiting for the customer): no notice", async () => {
    const made = await newCase("gm-no-ask");
    expect(await investigate(made.c.caseId, [ask])).toMatchObject({ status: "recorded", outcome: "accepted" });
    await expectNoNotice(made.c.caseId);
  });

  it("an observation-only decision: no notice", async () => {
    const made = await newCase("gm-no-observe");
    expect(await investigate(made.c.caseId, [observeOnly])).toMatchObject({ status: "recorded", outcome: "accepted" });
    await expectNoNotice(made.c.caseId);
  });

  it("Ugo 14/11: a decision the validator refused twice goes to the team (owner transfer + one notice with the refusal reasons), never a silent wait", async () => {
    const made = await newCase("gm-review-handoff");
    crmReading = () => goodCrm(made.ticketId);
    const report = await investigate(made.c.caseId, Array.from({ length: SAV_CASE_INVESTIGATION_MAX_CALLS }, () => answer));
    expect(report).toMatchObject({ status: "recorded", outcome: "needs_review" });
    const after = (await readCase(made.c.caseId))!;
    expect({ owner: after.owner, phase: after.phase, handoff: after.body.handoff }).toEqual({ owner: "human", phase: "handoff_pending", handoff: { reason: "decision_refused" } });
    const transfer = (await listCaseEvents(made.c.caseId, { limit: 500 })).filter(event => event.kind === "owner_changed" && event.detail?.reason === "decision_refused");
    expect(transfer).toHaveLength(1);
    const [row] = (await noticeRows()).filter(r => r.caseId === made.c.caseId);
    expect(row).toMatchObject({ state: "pending" });
    await pass();
    const text = messageOf();
    expect(text).toContain("*Pourquoi l'équipe :* le validateur a refusé deux fois la décision de l'agent pour ce message");
    expect(text).toContain("*Demande :* Connexion impossible à la plateforme.");
    expect(text).toMatch(/Motifs des refus : /);
    expect(text).toContain("Aucune réponse n'a été envoyée par l'agent.");
    // Ugo (25/11): one short layout, no repeated synthesis block.
    expect(text).not.toContain("Synthèse du dossier");
    // A notice to the team only: no customer reply was planned for this case.
    expect((await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, made.c.caseId))).map(r => r.replyKey.split(":")[0])).toEqual(["handoff-notice"]);
  });

  it("a retry in progress (technical failure, no decision): no notice", async () => {
    const made = await newCase("gm-no-retry");
    expect(await investigate(made.c.caseId, [], { callModel: () => ({ status: "failed", uncertain: false }) })).toMatchObject({ status: expect.stringMatching(/technical_wait|technical_exhausted|usage_uncertain/) });
    await expectNoNotice(made.c.caseId);
  });

  it("a case V2 did not admit (ambiguous identity): no investigation, no notice", async () => {
    const ticketId = String(++ticketSeq), threadId = randomUUID(), id = "gm-no-admit", ambiguous = { status: "ambiguous" } as Identity;
    const c = await mail(id, threadId, ticketId, { policy: POLICY, qualification: qualification([ruled(caseRequestId(id, "r1"))], ambiguous) });
    expect(await investigate(c.caseId, [handoff()], { identity: ambiguous })).toMatchObject({ status: "skipped", modelCalls: 0 });
    await expectNoNotice(c.caseId);
  });

  it("a case a person owns from the start (never taken by V2): no notice", async () => {
    const ticketId = String(++ticketSeq), threadId = randomUUID(), id = "gm-no-human";
    await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER });
    const opened = (await openCaseEvent({ ticketId, threadId, admission: byRule(caseRequestId(id, "r1")), opens: [], kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(id), sourceRef: { type: "email", id }, occurredAt: new Date().toISOString() })).case;
    await expectNoNotice(opened.caseId);
  });

  it("an unknown case and a disabled notice: nothing", async () => {
    expect(await enqueue(randomUUID())).toEqual({ ok: false, code: "case_unknown" });
    const made = await handedOver("gm-no-off");
    await f.client.exec("UPDATE sav.case_effect_executions SET state = 'refused' WHERE reply_key LIKE 'handoff-notice:%'");
    environment = { ...environment, SAV_HANDOFF_NOTICE: undefined };
    expect(await enqueue(made.c.caseId)).toEqual({ ok: false, code: "notice_off", why: "disabled" });
    expect(await pass()).toEqual({ skipped: "notice_off" });
  });
});

describe("a decision that stops being the final word is not announced", () => {
  it("a customer follow-up after durable transfer keeps the one team notification and never restarts the agent", async () => {
    const made = await handedOver("gm-stale");
    await secondMail("gm-stale-2", made.threadId, made.ticketId);
    expect(await readCase(made.c.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending" });
    expect(await investigate(made.c.caseId, [handoff()])).toMatchObject({ status: "skipped", modelCalls: 0 });
    expect(await enqueue(made.c.caseId)).toMatchObject({ ok: true, executionId: made.execution!.id, created: false });
    expect(await pass()).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "confirmed" }] });
    await pass();
    expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });

  it("a person who takes the case before the message leaves cancels it; no message", async () => {
    const made = await handedOver("gm-taken");
    await secondMail("gm-taken-2", made.threadId, made.ticketId);
    await transitionCaseOwner({ caseId: made.c.caseId, expectedVersion: (await readCase(made.c.caseId))!.version, transition: "human_takeover",
      actor: { type: "human", staffUserId: "20000000-0000-4000-8000-000000000003" }, commandKey: `cmd-${randomUUID()}`, reason: "fixture" });
    const result = await pass();
    expect(result).toMatchObject({ processed: [{ state: "refused", reason: expect.stringMatching(/^SAV_HANDOFF_NOTICE_CANCELLED_(TAKEN_BY_PERSON|STALE_INPUT)$/) }] });
    expect(slack.state.calls).toHaveLength(0);
    expect(await enqueue(made.c.caseId)).toMatchObject({ ok: false, code: "no_trigger" });
  });
});

describe("holds: nothing leaves, nothing is lost", () => {
  it("a policy that does not grant notify_case_handoff plans and sends nothing, and keeps the execution open", async () => {
    const made = await handedOver("gm-hold-policy");
    // The authority is the approved policy the configuration points at: a grant without the notice permission.
    const narrow = await approveIntakeExecutionPolicy({ ...policy, mutations: ["append_case_note"], maxDossiers: 9 });
    const wide = environment;
    environment = { ...environment, SAV_INTAKE_EXECUTION_POLICY_ID: narrow.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: narrow.policyHash };
    const result = await pass();
    environment = wide;
    // Ugo (01/12): the note does not depend on the Slack grant: it is attempted first; the Slack post is neither planned nor sent.
    expect(result).toMatchObject({ processed: [{ executionId: made.execution!.id }] });
    expect((await effectsOf(made.execution!.id)).filter(effect => effect.kind === "handoff_notify")).toHaveLength(0);
    expect(slack.state.calls.filter(call => call.url.pathname.startsWith("/api/"))).toHaveLength(0);
    // The note's read is scheduled; at that pass the Slack post goes first, whatever the note's outcome.
    await letReconcile();
    await pass();
    expect(posts()).toHaveLength(1);
  });

  it("pauses (V2 actions paused, then fully paused, then intake paused): nothing is claimed or sent; resumed, the one message goes", async () => {
    const made = await handedOver("gm-hold-pause");
    for (const [agent, level] of [["v2", "actions_paused"], ["v2", "fully_paused"], ["intake", "actions_paused"]] as const) {
      await setPause(agent, level);
      expect(await pass()).toMatchObject({ skipped: expect.stringMatching(/^SAV_INTAKE_AGENT_/) });
      await setPause(agent, null);
    }
    expect(slack.state.calls).toHaveLength(0);
    expect((await noticeRows()).find(row => row.id === made.execution!.id)).toMatchObject({ state: "pending" });
    await pass();
    expect(posts()).toHaveLength(1);
  });

  it("a pause that arrives AFTER the marker and before Slack takes the marker back: no message, then the message goes once", async () => {
    const made = await handedOver("gm-hold-late-pause");
    const driver = createHandoffNoticeDriver({ env: () => environment, crm });
    const real = (await import("./case-handoff-slack")).createHandoffSlackAdapters({ network: slack.network, env: () => environment });
    const withAdapters: ExecutionOptions = { ...options, adapters: { ...real, readCrm: async () => { throw Error("FORBIDDEN"); }, gmailCurrent: async () => { throw Error("FORBIDDEN"); }, gmailPermissions: async () => { throw Error("FORBIDDEN"); }, scope: () => { throw Error("FORBIDDEN"); } } };
    const result = await executeIntakePass(made.execution!.id, withAdapters, { afterMarker: () => setPause("v2", "actions_paused") }, driver);
    expect(result).toMatchObject({ state: "waiting" });
    expect(slack.state.calls).toHaveLength(0);
    expect((await effectsOf(made.execution!.id))[0]).toMatchObject({ state: "planned" });
    await setPause("v2", null);
    await pass();
    expect(posts()).toHaveLength(1);
  });

  it("the notice mode off stops the pass before any claim", async () => {
    const made = await handedOver("gm-hold-off");
    environment = { ...environment, SAV_HANDOFF_NOTICE: "off" };
    expect(await pass()).toEqual({ skipped: "notice_off" });
    expect((await noticeRows()).find(row => row.id === made.execution!.id)).toMatchObject({ state: "pending", leaseToken: null });
    expect(slack.state.calls).toHaveLength(0);
  });

  it("SAV-123 (N8): SAV_V2_ENTRY_SMART=on no longer holds the notice pass (the brain is wired): the one message goes, exactly as with the switch off", async () => {
    await handedOver("gm-hold-smart-entry");
    environment = { ...environment, SAV_V2_ENTRY_SMART: "on" };
    await pass();
    expect(posts()).toHaveLength(1);
  });

  it("the execution policy mode off (no V1 execution configuration) stops the pass", async () => {
    await handedOver("gm-hold-exec-off");
    environment = { ...environment, SAV_INTAKE_EXECUTION_MODE: undefined };
    expect(await pass()).toEqual({ skipped: "execution_off" });
  });
});

describe("the CRM links are verified before the plan, and a failed reading waits", () => {
  it("a contact that does not carry the customer's address, or several, or none: the notice goes with no contact link and says so", async () => {
    const made = await handedOver("gm-crm-mismatch");
    crmReading = () => ({ ticket: { id: made.ticketId, archived: false }, contacts: [{ id: "778", firstname: "Autre", lastname: "Personne", emails: ["other@example.invalid"], archived: false }] });
    await pass();
    const text = messageOf();
    expect(text).toContain("contact non vérifié (aucun contact du ticket ne porte l'adresse du client), aucun lien proposé");
    expect(text).not.toContain("/record/0-1/");
    expect(text).toContain(`/record/0-5/${made.ticketId}`);
    expect(text).not.toContain("Autre Personne");
  });

  it("a ticket the CRM does not find gets no ticket link", async () => {
    await handedOver("gm-crm-noticket");
    crmReading = () => ({ ticket: null, contacts: [] });
    await pass();
    expect(messageOf()).toContain("ticket non vérifié (ticket introuvable dans le CRM), aucun lien proposé");
    expect(messageOf()).not.toContain("app.hubspot.com");
  });

  it("a CRM reading that fails plans nothing and sends nothing; the next pass reads again and sends once", async () => {
    const made = await handedOver("gm-crm-down");
    crmReading = () => new Error("SAV_HANDOFF_CRM_UNREADABLE");
    const down = await pass();
    expect(down).toMatchObject({ processed: [{ state: "waiting", reason: "SAV_HANDOFF_CRM_UNREADABLE" }] });
    expect(await effectsOf(made.execution!.id)).toHaveLength(0);
    expect(slack.state.calls).toHaveLength(0);
    crmReading = () => goodCrm(made.ticketId);
    await pass();
    expect(posts()).toHaveLength(1);
    expect(crmCalls).toBe(2);
  });

  it("the CRM is read once per notice: a verification pass never reads it again", async () => {
    await handedOver("gm-crm-once");
    slack.state.mode = "lose";
    await pass();
    expect(crmCalls).toBe(1);
    slack.state.mode = "ok"; await letReconcile();
    await pass();
    expect(crmCalls).toBe(1);
  });
});

describe("an uncertain Slack result is only verified, never posted again", () => {
  it("the answer is lost after Slack stored the message: the next pass finds it by its marker and confirms; exactly one message", async () => {
    const made = await handedOver("gm-uncertain-found");
    slack.state.mode = "lose";
    const first = await pass();
    expect(first).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "uncertain" }] });
    expect(slack.state.messages).toHaveLength(1);
    expect((await effectsOf(made.execution!.id))[0]).toMatchObject({ state: expect.stringMatching(/^(dispatched|acked|uncertain)$/) });
    // Not due yet: the verification is scheduled, not immediate.
    expect(await pass()).toEqual({ skipped: "nothing_due" });
    slack.state.mode = "ok"; await letReconcile();
    const second = await pass();
    expect(second).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "confirmed" }] });
    expect(posts()).toHaveLength(1);
    expect(slack.state.messages).toHaveLength(1);
    expect(slack.state.calls.filter(call => call.url.pathname === "/api/conversations.history")).not.toHaveLength(0);
  });

  it("the answer is lost and Slack never stored it: only reads follow (five at most), nothing is posted again, a person is left to look", async () => {
    const made = await handedOver("gm-uncertain-absent");
    slack.state.mode = "lose_before";
    await pass();
    expect(posts()).toHaveLength(1);
    slack.state.mode = "ok";
    for (let read = 0; read < 7; read++) { await letReconcile(); await pass(); }
    expect(posts()).toHaveLength(1);
    expect(slack.state.messages).toHaveLength(0);
    const [effect] = await effectsOf(made.execution!.id);
    expect(effect!.reconcileAttempts).toBeLessThanOrEqual(5);
    expect(effect!.state).not.toBe("planned");
    await letReconcile();
    expect(await pendingHandoffNoticeExecutions()).toEqual([]);
    expect((await noticeRows()).find(row => row.id === made.execution!.id)).toMatchObject({ state: "uncertain" });
  });

  it("a Slack that cannot be read for the verification leaves it uncertain without posting", async () => {
    const made = await handedOver("gm-uncertain-unreadable");
    slack.state.mode = "lose";
    await pass();
    slack.state.mode = "ok"; slack.state.historyBroken = true; await letReconcile();
    expect(await pass()).toMatchObject({ processed: [{ state: "uncertain" }] });
    expect(posts()).toHaveLength(1);
    expect((await effectsOf(made.execution!.id))[0]).not.toMatchObject({ state: "confirmed" });
  });
});

describe("a refusal by Slack itself (nothing posted) goes back to planned, a bounded number of times", () => {
  it("channel not found: the marker is taken back, no message, execution open; fixed, the message goes once", async () => {
    const made = await handedOver("gm-refused");
    slack.state.mode = "refuse"; slack.state.refusal = "channel_not_found";
    const first = await pass();
    expect(first).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "waiting" }] });
    expect((await effectsOf(made.execution!.id))[0]).toMatchObject({ state: "planned" });
    expect(slack.state.messages).toHaveLength(0);
    slack.state.mode = "ok";
    await pass();
    expect(slack.state.messages).toHaveLength(1);
    expect((await noticeRows()).find(row => row.id === made.execution!.id)).toMatchObject({ state: "confirmed" });
  });

  it(`after ${HANDOFF_NOT_POSTED_RETRIES} refusals the effect is no longer taken back: it is verified and left to a person`, async () => {
    const made = await handedOver("gm-refused-many");
    slack.state.mode = "refuse"; slack.state.refusal = "not_in_channel";
    for (let attempt = 0; attempt <= HANDOFF_NOT_POSTED_RETRIES; attempt++) await pass();
    const [effect] = await effectsOf(made.execution!.id);
    expect(effect!.state).not.toBe("planned");
    expect(slack.state.messages).toHaveLength(0);
    const withdrawn = await f.db.select().from(savIntakeEffectJournal).where(and(eq(savIntakeEffectJournal.executionId, made.execution!.id), eq(savIntakeEffectJournal.kind, "dispatch_withdrawn")));
    expect(withdrawn).toHaveLength(HANDOFF_NOT_POSTED_RETRIES);
  });
});

describe("what is stored: no secret, no copy of a mail, no address", () => {
  it("the sealed payload, the ledger intent and the journal hold no token, no customer address and no owner id beyond the injected placeholder", async () => {
    const made = await handedOver("gm-privacy");
    await pass();
    const [row] = (await noticeRows()).filter(r => r.id === made.execution!.id);
    const payload = decryptSavPayload<Record<string, unknown>>(row!.payloadCiphertext);
    const sealed = JSON.stringify(payload);
    for (const forbidden of [TOKEN, CUSTOMER, "example.invalid", CHANNEL, "Bonjour, je n'arrive plus"]) expect(sealed).not.toContain(forbidden);
    expect(payload).toMatchObject({ contract: "sav-v2-handoff-notice.v1", teamOwnerId: OWNER });
    const [effect] = await effectsOf(made.execution!.id);
    const intent = JSON.stringify(decryptSavPayload(effect!.intentCiphertext));
    for (const forbidden of [TOKEN, CUSTOMER, "example.invalid", "Bonjour, je n'arrive plus"]) expect(intent).not.toContain(forbidden);
    const journal = await f.db.select().from(savIntakeEffectJournal).where(eq(savIntakeEffectJournal.executionId, made.execution!.id));
    expect(journal.map(entry => entry.kind)).toEqual(expect.arrayContaining(["handoff_notice_admitted", "effect_planned"]));
    const journalText = journal.map(entry => JSON.stringify(decryptSavPayload(entry.payloadCiphertext))).join("\n");
    for (const forbidden of [TOKEN, CUSTOMER, "Bonjour, je n'arrive plus"]) expect(journalText).not.toContain(forbidden);
    expect(JSON.stringify(slack.state.calls.map(call => call.body))).not.toContain(CUSTOMER);
    expect(messageOf()).not.toContain(OWNER);
  });

  it("the hostile model text is cleaned before it is sealed: no address, no link, no code reaches the channel", async () => {
    const made = await newCase("gm-hostile");
    crmReading = () => goodCrm(made.ticketId);
    await investigate(made.c.caseId, [handoff({ need: "Écrire à voleur@example.invalid via https://evil.example.invalid/x ou le code ABCD1234EFGH5678IJKL9", intervention: "Appeler le 06 12 34 56 78 <!channel>" })]);
    await pass();
    expect(messageOf()).not.toMatch(/voleur|evil\.example|ABCD1234|06 12 34|<!channel>/);
    expect(messageOf()).toContain("[adresse masquée]");
  });
});

describe("the other drivers never touch a notice", () => {
  it("the reply and recovery listings skip the notice executions", async () => {
    const made = await handedOver("gm-isolation");
    await f.client.exec(`UPDATE sav.case_effect_executions SET lease_until = NULL WHERE id = '${made.execution!.id}'`);
    expect((await pendingCaseEffectExecutions(20)).map(row => (row as { id: string }).id)).not.toContain(made.execution!.id);
    expect((await pendingCaseEffectRecoveries(20, new Date(Date.now() + 86_400_000))).map(row => JSON.stringify(row))).not.toContain(made.execution!.id);
    expect((await pendingHandoffNoticeExecutions(20)).map(row => row.id)).toContain(made.execution!.id);
  });
});

describe("review A10: the hostile model text through the real driver", () => {
  it("a one-time code, an address, a link, a phone number and a mention in the decision never reach the POST; the internal links and the reference stay", async () => {
    const made = await newCase("gm-a10");
    crmReading = () => goodCrm(made.ticketId);
    await investigate(made.c.caseId, [handoff({ need: `Écrire à voleur@example.invalid via https://evil.example.invalid/x ou le code de connexion 718236, mot de passe : Azerty123, jeton xoxb-${"1234".repeat(3)}-${"TEST".repeat(4)}`,
      intervention: "Appeler le 06 12 34 56 78 <!channel> avec le code 4455" })]);
    await pass();
    expect(posts()).toHaveLength(1);
    const posted = String(posts()[0]!.body?.text);
    expect(posted).not.toMatch(/voleur|evil\.example|718236|Azerty123|xoxb-1234|06 12 34|<!channel>|4455/);
    expect(posted).toContain("[adresse masquée]");
    expect(posted).toContain(`<https://app.hubspot.com/contacts/${PORTAL}/record/0-1/777|fiche contact HubSpot>`);
    expect(posted).toContain(`<https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${made.ticketId}|ticket ${made.ticketId}>`);
    expect(posted).toMatch(/_Réf\. HO-[0-9a-f]{12}_$/);
  });
});

describe("SAV-92 (Ugo 14/11): the HubSpot handoff note, on the existing case note effect", () => {
  type Hub = { calls: Array<{ op: "dispatch" | "verify"; kind: string; intent: Record<string, unknown> }>; failCreate: boolean };
  const fakeHub = (hub: Hub) => ({
    dispatch: async (intent: { kind: string }) => {
      hub.calls.push({ op: "dispatch", kind: intent.kind, intent: intent as never });
      if (intent.kind === "note_create" && hub.failCreate) throw Error("HUBSPOT_TIMEOUT");
      return intent.kind === "note_create" ? { id: "5550001" } : { id: "5550001" };
    },
    verify: async (intent: { kind: string }) => {
      hub.calls.push({ op: "verify", kind: intent.kind, intent: intent as never });
      return { confirmed: true, attributed: true, ack: { id: "5550001" } };
    },
  });
  async function granting<T>(run: () => Promise<T>) {
    const both = await approveIntakeExecutionPolicy({ ...policy, mutations: ["notify_case_handoff", "append_case_note"], maxDossiers: 8 });
    const before = environment;
    environment = { ...environment, SAV_INTAKE_EXECUTION_POLICY_ID: both.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: both.policyHash };
    try { return await run(); } finally { environment = before; }
  }
  const noteEffects = async (executionId: string) => (await effectsOf(executionId)).filter(effect => effect.kind === "note_create" || effect.kind === "note_associate");

  describe("SAV-132 étape 6.5 : réaction après le transfert confirmé", () => {
    async function prepare(reason: typeof SAV_SMART_HANDOFF_REASONS[number], conversationId: string | null, staleTrace = false) {
      const made = await newCase(randomUUID());
      crmReading = () => goodCrm(made.ticketId);
      if (conversationId) {
        const url = `https://new.limova.ai/organizations/${randomUUID()}/workspaces/${randomUUID()}/conversations/${conversationId}`;
        await f.db.insert(savMessages).values({ mailboxId, threadId: made.threadId, direction: "inbound", fromEmail: CUSTOMER, toEmails: ["support@example.invalid"],
          subject: "Signal synthétique", gmailMessageId: randomUUID(), receivedAt: new Date(), analysisStatus: "intake_execution_confirmed",
          bodyCiphertext: encryptSavPayload({ attachments: [], headers: {}, text: `Voici le lien : ${url}` }) });
      }
      const result = await investigate(made.c.caseId, [], { callModel: async request => {
        // The Smart provider already persists this reason in its encrypted trace before the runner validates and records the proposal.
        const trace = { v: 1, caseId: request.caseId, inputKey: request.inputKey, call: request.call,
          caseVersion: request.caseVersion - Number(staleTrace), kind: "turn", decision: { kind: "handoff", noteReason: reason } };
        await f.db.insert(savSyncState).values({ key: smartTraceStore.smartTraceKey(trace), status: "done", cursor: encryptSavPayload(trace) });
        return handoff()(request);
      } });
      expect(result).toMatchObject({ status: "recorded", outcome: "accepted" });
      const [execution] = (await noticeRows()).filter(row => row.caseId === made.c.caseId);
      return { ...made, execution: execution!, facts: decryptSavPayload<HandoffNoticePayload>(execution!.payloadCiphertext).facts };
    }

    const journalOf = (executionId: string, kind: string) =>
      f.db.select().from(savIntakeEffectJournal).where(and(eq(savIntakeEffectJournal.executionId, executionId), eq(savIntakeEffectJournal.kind, kind)));
    const reactionNetwork = (react: (init: RequestInit) => Response | Promise<Response>) => vi.fn<typeof fetch>(async (url, init) =>
      new URL(String(url)).pathname === "/api/reactions.add" ? react(init!) : slack.network(url, init));
    const reactionCalls = (network: ReturnType<typeof reactionNetwork>) =>
      network.mock.calls.filter(([url]) => new URL(String(url)).pathname.includes("/reactions."));
    function afterResponse() {
      const tasks: Array<() => Promise<void>> = [];
      return { scheduleAfterResponse: (task: () => Promise<void>) => { tasks.push(task); },
        finish: async () => { for (const task of tasks.splice(0)) await task(); } };
    }

    it("confirme les deux avis avant une réaction lente et refusée", async () => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      const first = await prepare("real_bug", randomUUID());
      const second = await prepare("no_source", randomUUID());
      crmReading = () => ({ ticket: null, contacts: [] });
      const network = reactionNetwork(async () => {
        await new Promise(resolve => setTimeout(resolve, 1_600));
        return Response.json({ ok: false, error: "missing_scope" });
      });
      const background = afterResponse();
      expect(await pass({ network, deadlineMs: Date.now() + 1_400, scheduleAfterResponse: background.scheduleAfterResponse })).toMatchObject({ processed: [
        { executionId: first.execution.id, state: "confirmed" },
        { executionId: second.execution.id, state: "confirmed" },
      ] });
      expect(reactionCalls(network)).toHaveLength(0);
      await background.finish();
      expect(reactionCalls(network)).toHaveLength(1);
      const failures = await journalOf(first.execution.id, "analysis_signal_failed");
      expect(failures.map(entry => decryptSavPayload(entry.payloadCiphertext))).toEqual([{ code: "missing_scope" }]);
    });

    it.each(["sans UUID", "lecture lente", "lecture rejetée"])("admet sans motif avec %s", async scenario => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let readSettled = false;
      const read = vi.spyOn(smartTraceStore, "readSmartHandoffTraceReason").mockImplementation(async () => {
        if (scenario === "lecture rejetée") throw Error("SYNTHETIC_TRACE_ERROR");
        await new Promise(resolve => setTimeout(resolve, 900));
        readSettled = true;
        return "real_bug";
      });
      const { execution, facts } = await prepare("real_bug", scenario === "sans UUID" ? null : randomUUID());
      expect(execution.state).toBe("pending");
      expect(read).toHaveBeenCalledTimes(scenario === "sans UUID" ? 0 : 1);
      expect(readSettled).toBe(false);
      expect(facts).not.toHaveProperty("modelReason");
      if (scenario !== "sans UUID") {
        expect(warn).toHaveBeenCalledWith("sav_handoff_trace_read_failed", expect.objectContaining({
          code: scenario === "lecture lente" ? "timeout" : "read_failed",
        }));
      }
    });

    it("ne réagit pas si le texte scellé ne contient pas la ligne UUID", async () => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      const { execution } = await prepare("real_bug", randomUUID());
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "off";
      const background = afterResponse();
      const network = reactionNetwork(() => Response.json({ ok: true }));
      expect(await pass({ network, scheduleAfterResponse: background.scheduleAfterResponse })).toMatchObject({
        processed: [{ executionId: execution.id, state: "confirmed" }],
      });
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      await background.finish();
      expect(messageOf()).not.toContain("*Conversation Limova :*");
      expect(reactionCalls(network)).toHaveLength(0);
    });

    it.each(SAV_SMART_HANDOFF_REASONS)("évalue la raison %s avec un identifiant", async reason => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      const id = randomUUID();
      const { execution, facts } = await prepare(reason, id);
      const network = reactionNetwork(() => Response.json({ ok: true }));
      const background = afterResponse();
      expect(await pass({ network, scheduleAfterResponse: background.scheduleAfterResponse })).toMatchObject({ processed: [{ executionId: execution.id, state: "confirmed" }] });
      await background.finish();
      const reactions = reactionCalls(network);
      if (reason === "real_bug") {
        expect(reactions.map(([url, init]) => [new URL(String(url)).pathname, init?.method, JSON.parse(String(init?.body))]))
          .toEqual([["/api/reactions.add", "POST", { channel: CHANNEL, timestamp: slack.state.messages[0]!.ts, name: "mag" }]]);
      } else {
        expect(reactions).toEqual([]);
      }
      expect(facts).toMatchObject({ modelReason: reason, conversationId: id });
      expect(messageOf()).toContain(`*Conversation Limova :* \`${id}\``);
      expect(await pass({ network })).toEqual({ skipped: "nothing_due" });
      expect(reactionCalls(network)).toHaveLength(reactions.length);
    });

    it.each(["sans identifiant", "flag coupé", "faits anciens", "trace d'une version différente"])("%s", async scenario => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = scenario === "faits anciens" ? "off" : "on";
      const id = scenario === "sans identifiant" ? null : randomUUID();
      const staleTrace = scenario === "trace d'une version différente";
      const { execution, facts } = await prepare("real_bug", id, staleTrace);
      if (scenario === "flag coupé") expect(facts).toMatchObject({ modelReason: "real_bug", conversationId: id });
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = scenario === "flag coupé" ? "off" : "on";
      const network = reactionNetwork(() => Response.json({ ok: true }));
      const background = afterResponse();
      const scheduleAfterResponse = vi.spyOn(background, "scheduleAfterResponse");
      if (scenario === "faits anciens") {
        expect(facts).not.toHaveProperty("modelReason");
        expect(facts).not.toHaveProperty("conversationId");
      }
      if (staleTrace) expect(facts).not.toHaveProperty("modelReason");
      const result = await pass({ network, scheduleAfterResponse: background.scheduleAfterResponse });
      await background.finish();
      expect(result).toMatchObject({ processed: [{ executionId: execution.id, state: "confirmed" }] });
      expect(messageOf().includes("*Conversation Limova :*")).toBe(staleTrace);
      expect(network.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/api/chat.postMessage"]);
      expect(fetch).not.toHaveBeenCalled();
      expect(scheduleAfterResponse).not.toHaveBeenCalled();
    });

    it.each(["already_reacted", "missing_scope", "network_error", "timeout"])("%s après la confirmation complète", async outcome => {
      environment.SAV_HANDOFF_ANALYSIS_SIGNAL = "on";
      environment.SAV_HANDOFF_ANALYSIS_EMOJI = "synthetic_mag";
      const { execution, c } = await prepare("real_bug", randomUUID());
      const hub: Hub = { calls: [], failCreate: false };
      const readExecution = async () => (await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, execution.id)))[0];
      let atReaction: { execution: Awaited<ReturnType<typeof readExecution>>; effects: Awaited<ReturnType<typeof effectsOf>>; case: Awaited<ReturnType<typeof readCase>> } | undefined;
      let confirmedJournal: unknown;
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 5_000 ? 10 : ms));
      const network = reactionNetwork(async init => {
        atReaction = { execution: await readExecution(), effects: await effectsOf(execution.id), case: await readCase(c.caseId) };
        const confirmed = await journalOf(execution.id, "execution_confirmed");
        confirmedJournal = confirmed.map(entry => decryptSavPayload(entry.payloadCiphertext));
        if (outcome === "network_error") throw Error("SYNTHETIC_NETWORK");
        if (outcome === "timeout") {
          const signal = init.signal!;
          if (signal.aborted) throw signal.reason;
          return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return Response.json({ ok: false, error: outcome });
      });
      await granting(async () => {
        const background = afterResponse();
        expect(await pass({ network, hubspot: fakeHub(hub) as never, scheduleAfterResponse: background.scheduleAfterResponse })).toMatchObject({ processed: [{ executionId: execution.id, state: "confirmed", reason: null }] });
        await background.finish();
        expect(reactionCalls(network).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
          { channel: CHANNEL, timestamp: slack.state.messages[0]!.ts, name: "synthetic_mag" },
        ]);
        expect(timer).toHaveBeenCalledWith(5_000);
        expect(confirmedJournal).toEqual([expect.objectContaining({ note: "confirmed" })]);
        expect(atReaction?.execution?.state).toBe("confirmed");
        expect(atReaction?.effects.map(effect => [effect.kind, effect.state]).sort()).toEqual(
          [["handoff_notify", "confirmed"], ["note_associate", "confirmed"], ["note_create", "confirmed"]],
        );
        expect(atReaction?.case?.owner).toBe("human");
        expect(await readExecution()).toEqual(atReaction?.execution);
        expect(await effectsOf(execution.id)).toEqual(atReaction?.effects);
        expect(await readCase(c.caseId)).toEqual(atReaction?.case);
        const failures = await journalOf(execution.id, "analysis_signal_failed");
        expect(failures.map(entry => decryptSavPayload(entry.payloadCiphertext))).toEqual(outcome === "already_reacted" ? [] : [{ code: outcome }]);
        expect(await pass({ network, hubspot: fakeHub(hub) as never })).toEqual({ skipped: "nothing_due" });
        expect(reactionCalls(network)).toHaveLength(1);
      });
    });
  });

  it("granted: after the confirmed post, one note on the case's ticket with the synthesis (create then associate), confirmed; nothing more on later passes", async () => {
    const hub: Hub = { calls: [], failCreate: false };
    const made = await handedOver("gm-note-ok");
    // The execution was admitted under the notice-only policy: the grant read at planning time is the one that counts.
    await granting(async () => {
      const result = await pass({ hubspot: fakeHub(hub) as never });
      expect(result).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "confirmed" }] });
      expect(posts()).toHaveLength(1);
      const dispatched = hub.calls.filter(call => call.op === "dispatch");
      expect(dispatched.map(call => call.kind)).toEqual(["note_create", "note_associate"]);
      const create = dispatched[0]!.intent as { ticketId: string; key: string; permission: string; text: string; properties: { hs_note_body: string } };
      expect(create).toMatchObject({ ticketId: made.ticketId, permission: "append_case_note", key: expect.stringMatching(new RegExp(`^note:${made.c.caseId}:handoff:[0-9a-f]{32}$`)) });
      // SAV-92 (Ugo 16/11): a short narrative, no identifier, no internal term.
      expect(create.text.split("\n")[0]).toMatch(/^Le client (écrit|signale) : /);
      expect(create.text.split("\n").slice(-2)).toEqual(["Je n'ai pas de solution adaptée à cette demande.", "Je passe le dossier à l'équipe."]);
      for (const leak of [made.c.caseId, made.ticketId, "V2", "fiche", "agent", "Transfert à l'équipe SAV"]) expect(create.text).not.toContain(leak);
      // Rendered by the existing note renderer (escaped HTML + marker), so the existing HubSpot verification applies unchanged.
      expect(create.properties.hs_note_body).toMatch(/^<p>Le client [^]*Je passe le dossier à l&#39;équipe\.<\/p><p>\[Studio intake: [0-9a-f]{64}\]<\/p>$/);
      expect(dispatched[1]!.intent).toMatchObject({ objectId: "5550001", ticketId: made.ticketId });
      expect((await noteEffects(made.execution!.id)).map(effect => effect.state)).toEqual(["confirmed", "confirmed"]);
      const journal = await f.db.select().from(savIntakeEffectJournal).where(and(eq(savIntakeEffectJournal.executionId, made.execution!.id), eq(savIntakeEffectJournal.kind, "execution_confirmed")));
      expect(journal).toHaveLength(1);
      expect(await pass({ hubspot: fakeHub(hub) as never })).toEqual({ skipped: "nothing_due" });
      expect(hub.calls.filter(call => call.op === "dispatch")).toHaveLength(2);
    });
  });

  it("Ugo (01/12): a Slack post that is lost and never found does not hold the HubSpot note: the note is created and associated", async () => {
    const hub: Hub = { calls: [], failCreate: false };
    const made = await handedOver("gm-note-slack-lost");
    await granting(async () => {
      slack.state.mode = "lose_before";
      await pass({ hubspot: fakeHub(hub) as never });
      expect(hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_create")).toHaveLength(1);
      expect(hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_associate")).toHaveLength(1);
      expect((await noteEffects(made.execution!.id)).map(effect => effect.state)).toEqual(["confirmed", "confirmed"]);
      expect(slack.state.messages).toHaveLength(0);
      // Slack is only verified from then on (never posted again); the note is never written again.
      slack.state.mode = "ok";
      for (let read = 0; read < 7; read++) { await letReconcile(); await pass({ hubspot: fakeHub(hub) as never }); }
      expect(posts()).toHaveLength(1);
      expect(hub.calls.filter(call => call.op === "dispatch")).toHaveLength(2);
    });
  });

  it("an uncertain HubSpot answer is only verified, never written again; then the association follows", async () => {
    const hub: Hub = { calls: [], failCreate: true };
    const made = await handedOver("gm-note-uncertain");
    await granting(async () => {
      await pass({ hubspot: fakeHub(hub) as never });
      // Ugo (01/12): the note goes first; its uncertain answer ends this pass, and the Slack post follows on the next one without waiting for the note.
      expect(posts()).toHaveLength(0);
      expect(hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_create")).toHaveLength(1);
      expect((await noteEffects(made.execution!.id)).map(effect => effect.state)).toEqual(["uncertain"]);
      expect((await noticeRows()).find(row => row.id === made.execution!.id)?.state).not.toBe("confirmed");
      hub.failCreate = false;
      await letReconcile();
      await pass({ hubspot: fakeHub(hub) as never });
      await pass({ hubspot: fakeHub(hub) as never });
      // The creation was read back (verify), never dispatched a second time.
      expect(hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_create")).toHaveLength(1);
      expect(hub.calls.some(call => call.op === "verify" && call.kind === "note_create")).toBe(true);
      expect(hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_associate")).toHaveLength(1);
      expect((await noticeRows()).find(row => row.id === made.execution!.id)).toMatchObject({ state: "confirmed" });
      expect(posts()).toHaveLength(1);
    });
  });

  it("SAV-92 (16/11): the customer's link in the stored mail reaches the one note in full, cleaned; http and authentication links are masked; quoted history is not read", async () => {
    const hub: Hub = { calls: [], failCreate: false };
    const made = await newCase("gm-note-link");
    crmReading = () => goodCrm(made.ticketId);
    await f.db.insert(savMessages).values({ mailboxId, threadId: made.threadId, direction: "inbound", fromEmail: CUSTOMER, toEmails: ["support@example.invalid"], subject: "Connexion",
      gmailMessageId: randomUUID(), receivedAt: new Date(), createdAt: new Date(), analysisStatus: "intake_execution_confirmed",
      bodyCiphertext: encryptSavPayload({ attachments: [], headers: {}, text: "Bonjour, voici la conversation : https://app.limova.ai/conversation/c-9?utm_source=abc&lang=fr et http://plain.example.invalid/x et https://app.limova.ai/login?magic=R7mQ2vX9pL4nW8zK\n\nLe lun. 16 nov. 2026, Support <support@example.invalid> a écrit :\n> https://help.example.invalid/article/1" }) });
    expect(await investigate(made.c.caseId, [handoff()])).toMatchObject({ status: "recorded", outcome: "accepted" });
    const [execution] = (await noticeRows()).filter(row => row.caseId === made.c.caseId);
    await granting(async () => {
      await pass({ hubspot: fakeHub(hub) as never });
      const creates = hub.calls.filter(call => call.op === "dispatch" && call.kind === "note_create");
      expect(creates).toHaveLength(1);
      const text = (creates[0]!.intent as unknown as { text: string }).text;
      expect(text).toContain("Il nous a envoyé ce lien : https://app.limova.ai/conversation/c-9?lang=fr");
      // The http link and the authentication link are masked, said once; the quoted history is not read.
      expect(text).toContain("Il nous a aussi envoyé 2 liens (masqués par sécurité, voir le mail).");
      expect(text).not.toMatch(/utm_source|abc|plain\.example|help\.example|login|magic|R7mQ2/);
      expect((await noteEffects(execution!.id)).map(effect => effect.state)).toEqual(["confirmed", "confirmed"]);
    });
  });

  it("not granted (the default policy): no HubSpot call, the notice is confirmed as before and the journal says the note was not granted", async () => {
    const hub: Hub = { calls: [], failCreate: false };
    const made = await handedOver("gm-note-off");
    expect(await pass({ hubspot: fakeHub(hub) as never })).toMatchObject({ processed: [{ executionId: made.execution!.id, state: "confirmed" }] });
    expect(hub.calls).toHaveLength(0);
    expect(await noteEffects(made.execution!.id)).toHaveLength(0);
    const [done] = await f.db.select().from(savIntakeEffectJournal).where(and(eq(savIntakeEffectJournal.executionId, made.execution!.id), eq(savIntakeEffectJournal.kind, "execution_confirmed")));
    expect(done).toBeDefined();
  });
});

describe("SAV-92 counter-review of 66e648a: the bound of the team-part wait, on the real send fence", () => {
  /** One mail of the case: an Access request for the agent, one the team keeps (`team_part`). */
  const twoPartMail = async (ticketId: string, threadId: string, gmail: string) => {
    const r1 = caseRequestId(gmail, "r1"), r2 = caseRequestId(gmail, "r2");
    const admission: CaseAdmissionInput = { policy: POLICY, qualification: qualification([ruled(r1), { requestId: r2, family: "unknown", provenance: { kind: "team_part", reason: "no_block_match", at: AT } }]) };
    return (await openCaseEvent({ ticketId, threadId, admission, opens: [
      { id: r1, summary: "Demande de connexion.", subject: subject("Connexion impossible à la plateforme.") },
      { id: r2, summary: "Demande hors blocs.", subject: subject(`Question hors blocs du mail ${gmail}.`) },
    ], kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(gmail), sourceRef: { type: "email", id: gmail }, occurredAt: new Date().toISOString() })).case;
  };
  /** Answers EVERY open request (the coverage rule), the team parts aside. */
  const answerAll: Answer = request => {
    const u = understood(request.snapshot), cited = refOf(LOGIN);
    return { status: "ok", output: { caseVersion: request.snapshot.version, understanding: u,
      nextAction: { kind: "answer", requestIds: u.requests.map(row => row.id), steps: [{ text: "Suivre la fiche citée.", knowledge: cited }], expectedResult: "La connexion fonctionne." },
      reply: { text: `Bonjour, voici la marche à suivre depuis ${ACCESS} : suivre la fiche. Notre service technique prend en charge votre deuxième demande et vous recontactera.`, transferVerdict: "matches", citations: [cited], impossibilityClaims: [], accountAdvice: "none" } } };
  };

  it("compte deux refus différents pour le même mail", async () => {
    const ticketId = String(++ticketSeq), threadId = randomUUID();
    await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER });
    crmReading = () => goodCrm(ticketId);
    kb.cards = [LOGIN];
    const c = await twoPartMail(ticketId, threadId, "syn-distinct");
    const mismatch: Answer = request => {
      const row = answerAll(request);
      if (row.status !== "ok") throw Error("Décision de fixture manquante");
      const draft = row.output as import("./decision-contract").CaseDecisionProposal;
      draft.reply!.transferVerdict = "mismatch";
      if (request.call === 2) draft.caseVersion++;
      return row;
    };
    const report = await investigate(c.caseId, [mismatch, mismatch, answerAll], { keepAdmission: true });
    expect(report).toMatchObject({ status: "recorded", modelCalls: 2, refusal: { codes: ["case_version_stale"] } });
    expect(await readCase(c.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending" });
    await pass();
    expect(posts()).toHaveLength(1);
    expect(JSON.stringify(posts())).not.toContain("team_part_transfer_mismatch");
  });

  it.each(["verdict absent", "correction indisponible"])("transfère le mail après une seule correction : %s", async variant => {
    const ticketId = String(++ticketSeq), threadId = randomUUID();
    await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER });
    crmReading = () => goodCrm(ticketId);
    kb.cards = [LOGIN];
    const c = await twoPartMail(ticketId, threadId, "syn-verdict");
    const noVerdict: Answer = request => {
      const result = answerAll(request);
      if (result.status !== "ok") throw Error("Réponse de fixture manquante");
      const proposal = result.output as import("./decision-contract").CaseDecisionProposal;
      delete proposal.reply!.transferVerdict;
      return result;
    };
    const report = await investigate(c.caseId, variant === "verdict absent" ? [noVerdict, noVerdict] : [noVerdict], { keepAdmission: true });
    if (variant === "correction indisponible") {
      expect(report).toMatchObject({ status: "technical_wait", modelCalls: 2 });
      expect((await readCase(c.caseId))?.owner).toBe("agent");
      await pass(); await pass();
      expect(posts()).toHaveLength(0);
      expect(await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, c.caseId))).toHaveLength(0);
      return;
    }
    expect(report).toMatchObject({ status: "recorded", modelCalls: 2 });
    expect(await readCase(c.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending" });
    await pass(); await pass();
    expect(posts()).toHaveLength(1);
    expect(messageOf()).toContain("la concordance entre les transferts annoncés et les transferts prévus");
    expect((await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, c.caseId)))
      .map(row => row.replyKey.split(":")[0])).toEqual(["handoff-notice"]);
  });

  it("counter-review n°2: mail 1 answered with its partial notice queued, then mail 2 reaches the bound: mail 1's partial notice leaves as is, ONE whole-mail notice for mail 2", async () => {
    const ticketId = String(++ticketSeq), threadId = randomUUID();
    await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER }).onConflictDoNothing();
    crmReading = () => goodCrm(ticketId); kb.cards = [LOGIN];
    const c = await twoPartMail(ticketId, threadId, "syn-bound-m1");
    // Mail 1: answered, its partial notice queued by the hook (not delivered yet).
    expect(await investigate(c.caseId, [answerAll], { keepAdmission: true })).toMatchObject({ status: "recorded", outcome: "accepted" });
    const [first] = (await noticeRows()).filter(row => row.caseId === c.caseId);
    expect(first).toBeDefined();
    // Mail 2 of the same case: answered too, but its team part cannot be noticed (no hook) until the bound: the whole mail 2 goes to the team.
    await twoPartMail(ticketId, threadId, "syn-bound-m2");
    expect(await investigate(c.caseId, [answerAll], { keepAdmission: true, hook: false })).toMatchObject({ status: "recorded", outcome: "accepted" });
    for (let n = 0; n < SAV_CASE_TEAM_PART_WAIT_BOUNDS.maxPasses; n++) await settleCaseTeamPartWait(c.caseId, { detail: "disabled" });
    expect(await readCase(c.caseId)).toMatchObject({ owner: "human", body: { handoff: { reason: "team_part_handoff_unavailable" } } });
    // Mail 1's partial notice is still true (its reply did leave): the fence lets it go, with its partial text.
    await pass(); await pass();
    const [sent] = await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, first!.id));
    expect(sent!.state).toBe("confirmed");
    expect(posts()).toHaveLength(1);
    expect(messageOf()).toMatch(/Partie du message à reprendre par l'équipe/);
    expect(messageOf()).not.toMatch(/Mail entier/);
    // The notice back: ONE whole-mail notice, for mail 2 only.
    await enqueue(c.caseId); await enqueue(c.caseId);
    await pass(); await pass();
    const rows = (await noticeRows()).filter(row => row.caseId === c.caseId);
    const whole = rows.filter(row => row.replyKey.endsWith("+whole-mail"));
    expect(whole).toHaveLength(1);
    expect(whole[0]!.replyKey).not.toBe(`${first!.replyKey}+whole-mail`);
    expect(whole[0]!.state).toBe("confirmed");
    expect(posts()).toHaveLength(2);
    expect(messageOf()).toMatch(/Mail entier à reprendre/);
    expect(messageOf()).toMatch(/aucune réponse envoyée/);
  });

  it("bound reached, then the notice back on: the queued partial notice never leaves, ONE notice says « mail entier, aucune réponse envoyée »", async () => {
    const ticketId = String(++ticketSeq), threadId = randomUUID(), gmail = "syn-whole-mail";
    await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `gmail-${threadId}`, customerEmail: CUSTOMER }).onConflictDoNothing();
    const r1 = caseRequestId(gmail, "r1"), r2 = caseRequestId(gmail, "r2");
    const admission: CaseAdmissionInput = { policy: POLICY, qualification: qualification([ruled(r1), { requestId: r2, family: "unknown", provenance: { kind: "team_part", reason: "no_block_match", at: AT } }]) };
    const c = (await openCaseEvent({ ticketId, threadId, admission, opens: [
      { id: r1, summary: "Demande de connexion.", subject: subject("Connexion impossible à la plateforme.") },
      { id: r2, summary: "Demande hors blocs.", subject: subject("Question sur un sujet que l'agent ne couvre pas.") },
    ], kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(gmail), sourceRef: { type: "email", id: gmail }, occurredAt: new Date().toISOString() })).case;
    expect(c.body.openRequests.map(row => row.status)).toEqual(["open", "handed_off"]);
    crmReading = () => goodCrm(ticketId); kb.cards = [LOGIN];
    // The agent answers its part; the hook queues the partial "team part" notice.
    expect(await investigate(c.caseId, [answerAll], { keepAdmission: true })).toMatchObject({ status: "recorded", outcome: "accepted" });
    const queued = (await noticeRows()).filter(row => row.caseId === c.caseId);
    expect(queued).toHaveLength(1);
    // The team part could not be noticed until the bound: the whole mail goes to the team.
    for (let n = 0; n < SAV_CASE_TEAM_PART_WAIT_BOUNDS.maxPasses; n++) await settleCaseTeamPartWait(c.caseId, { detail: "disabled" });
    expect(await readCase(c.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending", body: { handoff: { reason: "team_part_handoff_unavailable" } } });
    // The send fence re-reads the bound: the old partial notice is refused, nothing posted.
    await pass();
    const [partial] = await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, queued[0]!.id));
    expect(partial).toMatchObject({ state: "refused", reason: expect.stringContaining("CANCELLED_WHOLE_MAIL_HANDED_OFF") });
    expect(posts()).toHaveLength(0);
    // The notice comes back: one whole-mail notice, posted once.
    expect(await enqueue(c.caseId)).toMatchObject({ ok: true, created: true });
    expect(await enqueue(c.caseId)).toMatchObject({ ok: true, created: false });
    await pass(); await pass();
    expect(posts()).toHaveLength(1);
    const text = messageOf();
    expect(text).toMatch(/Mail entier à reprendre/);
    expect(text).toMatch(/aucune réponse envoyée/);
    expect(text).not.toMatch(/a répondu/);
    const rows = (await noticeRows()).filter(row => row.caseId === c.caseId);
    expect(rows.map(row => row.state).sort()).toEqual(["confirmed", "refused"]);
  });
});

describe("Ugo 25/11: a technical dead end goes to the team through the existing hand-over, never abandoned", () => {
  const failed: Answer = () => ({ status: "failed", uncertain: false, diagnostic: { stage: "http", code: "http_rejected", networkAttempted: true, httpStatus: 503 } });
  const transfersOf = async (caseId: string) => (await listCaseEvents(caseId, { limit: 500 })).filter(event => event.kind === "owner_changed" && event.detail?.transition === "handoff");

  it("technical_exhausted: every allowed call failed -> owner transfer, one notice with the fixed note and the code, no customer mail; a second pass changes nothing", async () => {
    const made = await newCase("gm-tech-exhausted");
    crmReading = () => goodCrm(made.ticketId);
    // technical_wait keeps retrying, unchanged: the case stays with the agent and nothing is noticed until the last allowed call.
    for (let call = 1; call < SAV_CASE_INVESTIGATION_MAX_CALLS; call++) {
      expect(await investigate(made.c.caseId, [failed])).toMatchObject({ status: "technical_wait", modelCalls: call });
      expect((await readCase(made.c.caseId))!.owner).toBe("agent");
      expect(await transfersOf(made.c.caseId)).toHaveLength(0);
      expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(0);
    }
    expect(await investigate(made.c.caseId, [failed])).toMatchObject({ status: "technical_exhausted", modelCalls: SAV_CASE_INVESTIGATION_MAX_CALLS });
    const after = (await readCase(made.c.caseId))!;
    expect({ owner: after.owner, phase: after.phase, handoff: after.body.handoff }).toEqual({ owner: "human", phase: "handoff_pending", handoff: { reason: "technical_exhausted" } });
    expect(await transfersOf(made.c.caseId)).toHaveLength(1);
    const rows = (await noticeRows()).filter(row => row.caseId === made.c.caseId);
    expect(rows).toHaveLength(1);
    // Only the team notice: no reply execution, so no customer mail.
    expect((await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, made.c.caseId))).map(r => r.replyKey.split(":")[0])).toEqual(["handoff-notice"]);
    const payload = decryptSavPayload<HandoffNoticePayload>(rows[0]!.payloadCiphertext);
    expect(payload.facts.reason).toBe("technical_exhausted");
    expect(payload.note?.text).toContain("Panne technique : l'agent n'a pas pu traiter ce message (appels permis épuisés). Rien n'a été envoyé au client. Code : technical_exhausted.");
    // Never a raw error or diagnostic.
    expect(JSON.stringify(payload)).not.toMatch(/http_rejected|httpStatus/);
    await pass();
    const text = messageOf();
    expect(text).toContain("*Pourquoi l'équipe :* panne technique, les appels permis de l'agent sont épuisés (code technical_exhausted)");
    expect(text).toContain("rien ne lui a été envoyé par l'agent");
    expect(posts()).toHaveLength(1);
    // The existing hand-over stage gives the HubSpot ticket back (« Nouveau », no owner): one execution keyed on the transfer's version, queued once.
    const transfer = (await transfersOf(made.c.caseId))[0]!;
    const stageEnv = () => ({ ...environment, SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: "2", SAV_V2_STAGE_CLOSED: "4", SAV_V2_HANDOFF_STAGE: "on",
      SAV_V2_HANDOFF_STAGE_SINCE: new Date(Date.parse(transfer.occurredAt) - 60_000).toISOString() });
    const stageKey = `case-stage:${made.c.caseId.toLowerCase()}:handoff:handoff-v${transfer.caseVersion}`;
    expect(await enqueueHandoffStage({ caseId: made.c.caseId, policy: { id: policyId, hash: policyHash }, env: stageEnv })).toMatchObject({ ok: true, created: true, key: stageKey });
    expect(await enqueueHandoffStage({ caseId: made.c.caseId, policy: { id: policyId, hash: policyHash }, env: stageEnv })).toMatchObject({ ok: true, created: false, key: stageKey });
    expect((await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, made.c.caseId))).map(r => r.replyKey).filter(key => key.startsWith("case-stage:"))).toEqual([stageKey]);

    // A second pass (or a concurrent one after it): the case is the team's, nothing is called, transferred or noticed again.
    expect(await investigate(made.c.caseId, [failed])).toMatchObject({ status: "skipped", modelCalls: 0 });
    expect(await enqueue(made.c.caseId)).toMatchObject({ ok: true, created: false });
    await enqueueHandoffNotices({ policy: { id: policyId, hash: policyHash }, env: () => environment, since: testStart });
    expect(await transfersOf(made.c.caseId)).toHaveLength(1);
    expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(1);
    await pass();
    expect(posts()).toHaveLength(1);
  });

  it("the ledger already holds every call (a crash lost them): technical_exhausted in one pass, handed over once", async () => {
    const made = await newCase("gm-tech-subject");
    expect(await investigate(made.c.caseId, [], { callModel: () => ({ status: "subject_exhausted" }) })).toMatchObject({ status: "technical_exhausted" });
    expect((await readCase(made.c.caseId))!.body.handoff).toEqual({ reason: "technical_exhausted" });
    expect(await transfersOf(made.c.caseId)).toHaveLength(1);
    expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(1);
  });

  it("usage_uncertain still waits for the ledger and case_budget still waits: no transfer, no notice", async () => {
    const uncertain = await newCase("gm-tech-uncertain");
    expect(await investigate(uncertain.c.caseId, [() => ({ status: "failed", uncertain: true })])).toMatchObject({ status: "usage_uncertain" });
    const budget = await newCase("gm-tech-budget");
    expect(await investigate(budget.c.caseId, [() => ({ status: "case_budget_exhausted", retryAt: new Date(Date.now() + 3_600_000).toISOString() })])).toMatchObject({ status: "case_budget_exhausted" });
    for (const made of [uncertain, budget]) {
      expect((await readCase(made.c.caseId))!.owner).toBe("agent");
      expect(await transfersOf(made.c.caseId)).toHaveLength(0);
      expect((await noticeRows()).filter(row => row.caseId === made.c.caseId)).toHaveLength(0);
    }
  });
});
