import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { savCaseEffectExecutions, savCaseReplyValidations, savIntakeExecutionPolicies, savMailboxes, savMessages, savThreads, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
// Nothing here may reach HubSpot or Gmail: the owner is a simulated port, the stage is only QUEUED (its executor is not run), and `fetch` throws.
import { encryptSavPayload } from "../crypto";
import type { CaseAdmissionInput } from "./admission-policy";
import { enqueueHandoffStage } from "./case-handoff-stage";
import { listCaseEvents, openCaseEvent, readCase, reevaluateCaseAdmission, updateCaseRecord } from "./case-store";
import { caseDedupeKey, caseRequestId, smartSupportProvenance, type CaseAdmissionQualification, type CaseRequestFamily } from "./case-types";
import { routeCustomerReturn, type CustomerReturnDeps } from "./customer-return-store";
import { caseInvestigationReturnAwareQualify } from "./investigation-return-qualify";
import { caseAdmissionNamesLatestInput } from "./investigation-runner";
import { caseInvestigationStorePorts, type CaseInvestigationStoreDeps } from "./investigation-store-ports";
import { caseSmartSupportOpen } from "./smart-support-scope";
import type { SavRetrievalBackend } from "../request-retrieval";
import { selectCaseKnowledge } from "./investigation-knowledge";
import { runCaseInvestigation, type CaseInvestigationModelRequest } from "./investigation-runner";
import { smartHandoffProposal } from "./smart/smart-case-provider";

/*
 * SAV-224 (09/12, real cases « Modules » and « Brevo »): a customer answers on a Setup ticket « En attente de contact » and nothing happens. The real sequence,
 * replayed on the real case store (PGlite) with SYNTHETIC data only: smart admission → agent reply → J2 → closed_no_reply → customer mail (V1 confirms the same
 * ticket: reopen) → agent reply → second customer mail (continue) → the return is requalified (`caseInvestigationReturnAwareQualify`, the production path).
 *   bug 2  the second return withdrew the case `family_not_admitted`: after the reopen, the admission in force names the reopening mail's requests while the open
 *          ones are the first cycle's; the return check read no history. Fixed: it reads it, as the runner does under autonomy.
 *   bug 3  a hand-over decided there waited for the 10-min sweep's lap (> 1 h): it is now queued in the flow, same key as the sweep (one stage, never two).
 * Doubles: the HubSpot owner reading, V1's confirmed ticket and V1's admission of the reopening mail (ports of `routeCustomerReturn`).
 */

let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId = "", policyId = "", ticketSeq = 7_224_000;
const SENDER = "client-retour-224@exemple.invalid", V2_OWNER = "922401", POLICY_HASH = "e".repeat(64);
const STAFF = "20000000-0000-4000-8000-000000000224", AT = "2026-12-01T08:00:00.000Z";
const POLICY = { revision: "policy-224", admittedFamilies: ["access"], qualifiedRules: [{ ruleId: "rule-access", revision: "r1", families: ["access"] }], approvedBy: STAFF, approvedAt: AT };
const readPolicyRecord = async () => ({ policy: POLICY, validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T00:00:00.000Z" });
const IDENTITY: CaseAdmissionQualification["identity"] = { status: "confirmed", source: { type: "hubspot_object", id: "contact-syn-224" } };
const KEY = "sav224-reopen-fixture-key-32-characters!";
const T0 = new Date("2026-12-01T08:00:00.000Z"), T_REOPEN = new Date("2026-12-05T09:00:00.000Z"), T_SECOND = new Date("2026-12-09T09:30:00.000Z");

const smartAdmission = (requestId: string, at: Date, family: CaseRequestFamily = "other"): CaseAdmissionInput => ({ policy: POLICY,
  qualification: { requests: [{ requestId, family, provenance: family === "other" ? smartSupportProvenance(at.toISOString()) : { kind: "intake_hint", source: { type: "email", id: requestId.split("/")[0]! } } }],
    identity: IDENTITY, crmContext: "complete", teamSignals: [] } });
/** The env of production for this path (values fictional): smart entry + autonomy, ticket stages and hand-over stage on, execution policy configured. */
const ENV = {
  SAV_CASE_RECORDING: "on", SAV_V2_HUBSPOT_OWNER_ID: V2_OWNER, SAV_V2_SMART_AUTONOMY: "on", SAV_V2_ENTRY_SMART: "on",
  SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: "2", SAV_V2_STAGE_CLOSED: "4", SAV_V2_HANDOFF_STAGE: "on", SAV_V2_HANDOFF_STAGE_SINCE: "2026-11-25T00:00:00.000Z",
  SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_SHA256: POLICY_HASH, SAV_CODE_REVISION: "a".repeat(40),
};
const env = () => ({ ...ENV, SAV_INTAKE_EXECUTION_POLICY_ID: policyId });

beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  f = await createSavTestDb(); state.db = f.db;
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "synthetic-224-admin", email: "admin-224@exemple.invalid", role: "admin" }).returning();
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: "support-224@exemple.invalid" }).returning();
  const [policy] = await f.db.insert(savIntakeExecutionPolicies).values({ revision: "fixture-224", state: "approved", administratorId: admin!.id, policyHash: POLICY_HASH, payloadCiphertext: encryptSavPayload({}) }).returning();
  mailboxId = mailbox!.id; policyId = policy!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f.client.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  for (const [name, value] of Object.entries(env())) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("NETWORK_FORBIDDEN"); }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function storeMail(threadId: string, receivedAt: Date, text: string) {
  const id = randomUUID(), gmail = `gm-224-${id.slice(0, 12)}`;
  await f.db.insert(savMessages).values({ id, threadId, mailboxId, direction: "inbound", fromEmail: SENDER, toEmails: ["support-224@exemple.invalid"], subject: "Re: Module fictif",
    bodyCiphertext: encryptSavPayload({ text, attachments: [], headers: {} }), receivedAt, gmailMessageId: gmail });
  return { id, gmail };
}

/** The first mail relayed by V1 and smart-admitted, answered, then closed by the J2 without a customer answer (as `closeAfterConfirmedJ2` writes it). */
async function closedNoReplyCase() {
  const threadId = randomUUID(), ticketId = String(++ticketSeq);
  await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `thread-224-${threadId}`, subject: "Module fictif", customerEmail: SENDER });
  const first = await storeMail(threadId, T0, "Bonjour, le module fictif ne se synchronise pas.");
  const requestId = caseRequestId(first.gmail, "r1");
  const opened = (await openCaseEvent({ ticketId, threadId, admission: smartAdmission(requestId, T0), opens: [{ id: requestId, summary: "Synchronisation du module fictif." }],
    kind: "inbound_confirmed", dedupeKey: caseDedupeKey.inbound(first.gmail), sourceRef: { type: "email", id: first.gmail }, occurredAt: T0.toISOString(),
    detail: { messageId: first.id, relay: { kind: "intake_effects_confirmed", messageId: first.id } } })).case;
  expect(opened).toMatchObject({ owner: "agent", admission: { target: "agent", admission: "smart_support" } });
  const waiting = await updateCaseRecord({ caseId: opened.caseId, expectedVersion: opened.version, actor: { type: "agent" }, phase: "awaiting_customer" });
  const closed = await updateCaseRecord({ caseId: waiting.caseId, expectedVersion: waiting.version, actor: { type: "agent" }, phase: "closed_no_reply",
    body: { ...waiting.body, waiting: null, cycle: { ...waiting.body.cycle, endedBy: "closed_no_reply" } } });
  return { threadId, ticketId, caseId: closed.caseId, firstRequestId: requestId };
}

const ports = (overrides: Partial<CustomerReturnDeps> = {}): CustomerReturnDeps => ({ env: env(), readTicketOwner: async () => V2_OWNER,
  readAcknowledgement: async () => false, readAutomated: async () => false, readV1Target: async () => "none", readMailAdmission: async () => null, ...overrides });
/** The production return qualification (smart entry on), V1's path never expected here. */
const qualify = caseInvestigationReturnAwareQualify(async () => { throw Error("V1_QUALIFY_NOT_EXPECTED"); }, { readPolicyRecord, now: () => new Date(), smartSupport: () => true });
const stageRows = async (caseId: string) => f.db.select({ key: savCaseEffectExecutions.replyKey }).from(savCaseEffectExecutions)
  .where(and(eq(savCaseEffectExecutions.caseId, caseId), like(savCaseEffectExecutions.replyKey, `case-stage:${caseId}:handoff:%`)));

/** Reopen by the customer's mail V1 confirmed on the same ticket, then the agent's answer (awaiting the customer again). */
async function reopened(reopenFamily: CaseRequestFamily = "other", flowEnv: Record<string, string | undefined> = env()) {
  const c = await closedNoReplyCase();
  const mail = await storeMail(c.threadId, T_REOPEN, "Toujours le même souci de synchronisation.");
  const outcome = await routeCustomerReturn(mail.id, ports({ env: flowEnv, readV1Target: async () => "same_ticket",
    readMailAdmission: async () => smartAdmission(caseRequestId(mail.gmail, "r1"), T_REOPEN, reopenFamily) }));
  return { ...c, mail, outcome };
}

describe("SAV-224 bug 2: a customer return after a reopen stays with the agent", () => {
  it("reply → J2 → closed_no_reply → customer mail (reopen) → reply → second customer mail: still admitted, smart path open, on the current input", async () => {
    const r = await reopened();
    expect(r.outcome).toMatchObject({ route: { route: "reopen" }, written: true, record: { admission: "readmitted" } });
    const afterReopen = (await readCase(r.caseId))!;
    // The reopened cycle keeps the first cycle's request; the admission in force names the reopening mail's request.
    expect(afterReopen.body.openRequests.map(row => [row.id, row.status])).toEqual([[r.firstRequestId, "open"]]);
    expect(afterReopen.admission!.qualification.requests.map(row => row.requestId)).toEqual([caseRequestId(r.mail.gmail, "r1")]);
    expect(caseSmartSupportOpen(afterReopen, await listCaseEvents(r.caseId))).toBe(true);
    const answered = await updateCaseRecord({ caseId: r.caseId, expectedVersion: afterReopen.version, actor: { type: "agent" }, phase: "awaiting_customer" });

    const second = await storeMail(r.threadId, T_SECOND, "Merci, mais l'import fictif est encore vide ce matin.");
    expect(await routeCustomerReturn(second.id, ports())).toMatchObject({ route: { route: "continue" }, written: true, record: { admission: "stale_requalification_required" } });
    const before = (await readCase(r.caseId))!, events = await listCaseEvents(r.caseId);
    expect(before.version).toBeGreaterThan(answered.version);
    const qualified = (await qualify(before, events))!;
    const after = await reevaluateCaseAdmission({ caseId: r.caseId, expectedVersion: before.version, ...qualified });
    // main 03c4be08: owner « human », phase « handoff_pending », reasons ["family_not_admitted"].
    expect(after).toMatchObject({ owner: "agent", admission: { target: "agent", reasons: ["admitted"], admission: "smart_support" } });
    expect(after.admission!.qualification.requests).toEqual([{ requestId: r.firstRequestId, family: "other", provenance: smartSupportProvenance(T_SECOND.toISOString()) }]);
    const now = await listCaseEvents(r.caseId);
    expect(caseSmartSupportOpen(after, now)).toBe(true);
    expect(caseAdmissionNamesLatestInput(after, now)).toBe(true);
    expect(await stageRows(r.caseId)).toEqual([]);
  });

  it("a third return reads the second one's own admission: still admitted (no drift once the open request is named again)", async () => {
    const r = await reopened();
    const afterReopen = (await readCase(r.caseId))!;
    await updateCaseRecord({ caseId: r.caseId, expectedVersion: afterReopen.version, actor: { type: "agent" }, phase: "awaiting_customer" });
    for (const at of [T_SECOND, new Date(T_SECOND.getTime() + 3_600_000)]) {
      const mail = await storeMail(r.threadId, at, "Toujours vide, rien de changé.");
      await routeCustomerReturn(mail.id, ports());
      const snapshot = (await readCase(r.caseId))!;
      const decided = await reevaluateCaseAdmission({ caseId: r.caseId, expectedVersion: snapshot.version, ...(await qualify(snapshot, await listCaseEvents(r.caseId)))! });
      expect(decided).toMatchObject({ owner: "agent", admission: { target: "agent", admission: "smart_support" } });
      await updateCaseRecord({ caseId: r.caseId, expectedVersion: decided.version, actor: { type: "agent" }, phase: "awaiting_customer" });
    }
  });

  it("autonomy off: the return check reads no history, exactly as before (parity of the switch)", async () => {
    const r = await reopened();
    const afterReopen = (await readCase(r.caseId))!;
    await updateCaseRecord({ caseId: r.caseId, expectedVersion: afterReopen.version, actor: { type: "agent" }, phase: "awaiting_customer" });
    const second = await storeMail(r.threadId, T_SECOND, "Toujours vide.");
    await routeCustomerReturn(second.id, ports());
    vi.stubEnv("SAV_V2_SMART_AUTONOMY", "");
    const before = (await readCase(r.caseId))!;
    const qualified = (await qualify(before, await listCaseEvents(r.caseId)))!;
    expect(qualified.admission.qualification.requests.map(row => row.provenance.kind)).toEqual(["intake_hint"]);
  });
});

describe("SAV-224: finance and cancellation are unchanged", () => {
  it("a reopening mail V1 qualified as cancellation withdraws the case to the team, and its « Nouveau, no owner » stage is queued in the same flow", async () => {
    const r = await reopened("cancellation");
    expect(r.outcome).toMatchObject({ route: { route: "reopen" }, written: true, record: { admission: "withdrawn" } });
    const after = (await readCase(r.caseId))!;
    expect(after).toMatchObject({ owner: "human", phase: "handoff_pending", sensitivity: "cancellation" });
    expect(after.admission!.reasons).toEqual(expect.arrayContaining(["sensitive_family"]));
    expect((await stageRows(r.caseId)).map(row => row.key)).toEqual([expect.stringMatching(new RegExp(`^case-stage:${r.caseId}:handoff:handoff-v\\d+$`))]);
  });
});

describe("SAV-224 bug 3: a hand-over decided in the flow queues its stage at once, once", () => {
  it("a withdrawn re-evaluation (investigation port) queues the stage; the sweep afterwards finds the same row; a replay adds nothing", async () => {
    const c = await closedNoReplyCase();
    const mail = await storeMail(c.threadId, T_REOPEN, "Une autre question fictive.");
    await routeCustomerReturn(mail.id, ports({ readV1Target: async () => "same_ticket", readMailAdmission: async () => smartAdmission(caseRequestId(mail.gmail, "r1"), T_REOPEN) }));
    const snapshot = (await readCase(c.caseId))!;
    // The admission the investigation would apply: a hint only (no smart reading), refused by the classic policy, as on main's second return.
    const withdrawing = { admission: { policy: POLICY, qualification: { requests: [{ requestId: c.firstRequestId, family: "other" as const, provenance: { kind: "intake_hint" as const, source: { type: "email" as const, id: mail.gmail } } }],
      identity: IDENTITY, crmContext: "complete" as const, teamSignals: [] } }, sourceRef: { type: "email" as const, id: mail.gmail } };
    const storePorts = caseInvestigationStorePorts({ qualify: async () => withdrawing } as unknown as CaseInvestigationStoreDeps);
    expect(await storePorts.reevaluateAdmission!(snapshot)).toBe("reevaluated");
    expect(await readCase(c.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending" });
    const rows = await stageRows(c.caseId);
    expect(rows).toHaveLength(1);
    expect(await enqueueHandoffStage({ caseId: c.caseId, policy: { id: policyId, hash: POLICY_HASH }, env })).toMatchObject({ ok: true, created: false, key: rows[0]!.key });
    expect(await stageRows(c.caseId)).toHaveLength(1);
  });

  it("hand-over stage switch off: nothing is queued in the flow (as before)", async () => {
    vi.stubEnv("SAV_V2_HANDOFF_STAGE", "");
    const r = await reopened("cancellation", { ...env(), SAV_V2_HANDOFF_STAGE: "" });
    expect(r.outcome).toMatchObject({ record: { admission: "withdrawn" } });
    expect(await stageRows(r.caseId)).toEqual([]);
  });

  it("old stock: a case main already withdrawn `family_not_admitted` (no stage queued) is handed over cleanly by the sweep's admission, unchanged", async () => {
    const c = await closedNoReplyCase();
    const mail = await storeMail(c.threadId, T_REOPEN, "Question fictive.");
    await routeCustomerReturn(mail.id, ports({ readV1Target: async () => "same_ticket", readMailAdmission: async () => smartAdmission(caseRequestId(mail.gmail, "r1"), T_REOPEN) }));
    const snapshot = (await readCase(c.caseId))!;
    // Written as main wrote it: the store's own re-evaluation, without the new in-flow hook.
    const legacy = await reevaluateCaseAdmission({ caseId: c.caseId, expectedVersion: snapshot.version, sourceRef: { type: "email", id: mail.gmail }, admission: { policy: POLICY,
      qualification: { requests: [{ requestId: c.firstRequestId, family: "other", provenance: { kind: "intake_hint", source: { type: "email", id: mail.gmail } } }], identity: IDENTITY, crmContext: "complete", teamSignals: [] } } });
    expect(legacy).toMatchObject({ owner: "human", phase: "handoff_pending", admission: { reasons: ["family_not_admitted"] } });
    expect(await stageRows(c.caseId)).toEqual([]);
    expect(await enqueueHandoffStage({ caseId: c.caseId, policy: { id: policyId, hash: POLICY_HASH }, env })).toMatchObject({ ok: true, created: true });
    // A later customer mail on it is the team's (left to the owner): no double handling.
    const later = await storeMail(c.threadId, T_SECOND, "Une relance fictive.");
    expect(await routeCustomerReturn(later.id, ports())).toMatchObject({ route: { route: "leave_to_owner", reason: "case_with_team" }, written: false });
    expect(await stageRows(c.caseId)).toHaveLength(1);
  });
});

describe("SAV-224 (review Astra P2-2): a 2nd return after a reopen that asks for a cancellation or a refund, autonomy on", () => {
  const backend: SavRetrievalBackend = { readRevision: async () => "kb-224", search: async queries => queries.map(() => []) };
  /** The runner on pole A's stores with the production return qualification; the model double answers what the smart brain answers on a sensitive mail. */
  async function investigate(caseId: string, text: string, models: string[]) {
    // Past the inbound settling window (5 min), as `case-handoff-entry.flow.test.ts` does.
    const now = () => new Date(Date.now() + 6 * 60_000);
    const storePorts = caseInvestigationStorePorts({
      readTicketOwner: async () => "v2", holder: "sav-v2-investigation", scope: { locale: "fr-FR", audience: "support" }, now, pauseState: async () => "running",
      knowledge: snapshot => selectCaseKnowledge(snapshot, backend, { locale: "fr-FR", audience: "support", now: now() }),
      customerTexts: async (_caseId, refs) => Object.fromEntries(refs.map(row => [`${row.type}:${row.id}`, text])),
      revisions: async () => ({ rules: "rules-224", playbookId: "playbook-224", model: "model-fixture", prompt: "prompt-224" }),
      callModel: async (request: CaseInvestigationModelRequest) => {
        models.push(request.snapshot.caseId);
        return { status: "ok", output: smartHandoffProposal(request, { reason: "sensitive_request", noteText: null, note: { raison: "sensitive", besoin: "Le client demande une résiliation et un remboursement.",
          compris: "Demande sensible : à l'équipe.", verifie: [], essaye: [], hypotheses: [], prochaineVerification: "Traiter la demande de résiliation.", ditAuClient: null } }) };
      },
      admissionPolicyRevision: async () => POLICY.revision, qualify,
    });
    return runCaseInvestigation(caseId, "observe", { ...storePorts, smartSupport: () => true });
  }

  it.each([
    ["cancellation", "Bonjour, je veux résilier mon abonnement fictif."],
    ["refund", "Bonjour, je demande le remboursement de ma dernière facture fictive."],
  ])("%s: the case goes to the team, no reply is proposed or queued", async (_name, text) => {
    const r = await reopened();
    const afterReopen = (await readCase(r.caseId))!;
    await updateCaseRecord({ caseId: r.caseId, expectedVersion: afterReopen.version, actor: { type: "agent" }, phase: "awaiting_customer" });
    const second = await storeMail(r.threadId, T_SECOND, text);
    expect(await routeCustomerReturn(second.id, ports())).toMatchObject({ route: { route: "continue" }, written: true });
    const models: string[] = [];
    // First run: the return is requalified (smart path, history read), second run: the runner, the brain's hand-over and the validator.
    const reports: Array<{ status: string }> = [];
    for (let run = 0; run < 3 && (await readCase(r.caseId))!.owner === "agent"; run++) reports.push(await investigate(r.caseId, text, models));
    expect(models.length).toBeGreaterThan(0);
    expect(reports.map(report => report.status)).not.toContain("claim_refused");
    expect(await readCase(r.caseId)).toMatchObject({ owner: "human", phase: "handoff_pending" });
    expect(await f.db.select().from(savCaseReplyValidations).where(eq(savCaseReplyValidations.caseId, r.caseId))).toEqual([]);
    expect(await f.db.select().from(savCaseEffectExecutions).where(and(eq(savCaseEffectExecutions.caseId, r.caseId), like(savCaseEffectExecutions.replyKey, "reply:%")))).toEqual([]);
    // Its ticket goes back to the team in the same flow (bug 3).
    expect(await stageRows(r.caseId)).toHaveLength(1);
  });
});
