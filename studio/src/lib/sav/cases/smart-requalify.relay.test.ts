import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { savIntakeEffects, savIntakeExecutionPolicies, savIntakeExecutions, savIntakeRuns, savMailboxes, savMessages, savThreads, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("../intake/executor", () => ({ readIntakeExecutionProgress: () => { throw Error("EXECUTOR_NOT_ALLOWED"); } }));
vi.mock("../intake/model-dispatch", () => { throw Error("DISPATCHER_IMPORTED"); });
import { encryptSavPayload } from "../crypto";
import { SAV_INTAKE_CONTRACT_REVISION, type SavIntakeDecision } from "../intake/contract";
import { savIntakeEvidenceContentHash } from "../intake/engine";
import { SAV_INTAKE_MODEL_REVISION } from "../intake/model-readers";
import { intakeRuntimeHash } from "../intake/runtime-contract";
import { intakeSemanticInputHash, SAV_INTAKE_SEMANTIC_RECORD_REVISION } from "../intake/semantic-records";
import { readConfirmedV1Context } from "./admission-context-reader";
import { caseRelayAdmissionDeps, type AdmissionInvestigationDeps } from "./admission-investigation-ports";
import type { AdmissionPolicyRecord, V1AdmissionAdapterPolicy } from "./admission-runtime";
import { readCase } from "./case-store";
import { recordCaseAfterConfirmedIntake, sweepCaseRelays, type CaseBoundaryDeps } from "./intake-boundary";
import { SAV_SMART_ENTRY_POLICY_REVISION } from "./smart-entry-switch";
import { rememberSmartRefusal, smartRefusalRemembered, SAV_SMART_REFUSAL_TTL_MS } from "./smart-refusal-memo";
import { v2EntryPolicySources } from "./v2-entry";

/*
 * SAV-169, SYNTHETIC only on PGlite (fictional ids and addresses): the smart entry through the REAL relay (V1's confirmed records, A's qualification with the
 * real rule port of `v2-entry.ts`, the store), with `SAV_V2_SMART_REQUALIFY` off then on. Proven: a support request next to an acknowledgement V1 never opens is
 * refused `qualification_unproven` today and admitted with the switch; a cancellation keeps the whole mail with the team either way; a waiting case refused
 * again on the same mail is read once, then remembered per mail and revision. No HubSpot, no Gmail, no model.
 */

let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId = "", policyId = "", seq = 9_169_000;
const AT = "2026-11-20T01:00:00.000Z", V2_OWNER = "90000169";
const SENDER = "client-169@exemple.invalid";
const SMART_ENV = { SAV_V2_HUBSPOT_OWNER_ID: V2_OWNER, SAV_CASE_RECORDING: "on", SAV_V2_ENTRY_SMART: "on" };
const SYN_ADAPTER: V1AdmissionAdapterPolicy = { revision: "syn-adapter-r1-pour-test", decidedBy: "synthetic-test-approval-not-production", identity: "sender_unique_crm_match" };

/** The real sources of the entry (rule port of `v2-entry.ts` under the switch), the adapter approved for the test, and a policy reader that cannot read, counted. */
function sources() {
  const policyReads = { count: 0 };
  const deps: AdmissionInvestigationDeps = {
    readConfirmedContext: readConfirmedV1Context, adapterPolicy: async () => SYN_ADAPTER, now: () => new Date(),
    readPolicyRecord: async (): Promise<AdmissionPolicyRecord | null> => { policyReads.count++; throw Error("SAV_V2_ENTRY_ADMISSION_POLICY_JSON_INVALID"); },
    approvedRules: v2EntryPolicySources(SMART_ENV).approvedRules,
  };
  return { deps, policyReads };
}

const evidence = (id: string, source: "current_message" | "crm_contact" | "crm_ticket", sourceId: string) => ({ id, source, sourceId, observedAt: "2026-11-20T00:30:00.000Z", contentHash: "a".repeat(43) });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `request-${i + 1}`);
function ticketDecision(messageId: string, threadId: string, ticketId: string, kinds: string[]): SavIntakeDecision {
  const requestIds = ids(kinds.length);
  return {
    revision: SAV_INTAKE_CONTRACT_REVISION, messageId, latestInboundMessageId: messageId, threadId, receivedAt: "2026-11-20T00:30:00.000Z",
    classification: kinds.includes("cancellation") ? "cancellation" : "support", requests: kinds.map((kind, i) => ({ id: requestIds[i]!, kind, evidenceIds: ["current"] })) as SavIntakeDecision["requests"],
    evidence: [evidence("current", "current_message", messageId), evidence("contact", "crm_contact", "101"), evidence("ticket", "crm_ticket", ticketId),
      { ...evidence("ticket-contact", "crm_ticket", `synthetic-association-${ticketId}-101`), source: "ticket_contact_association" as const, ticketId, contactId: "101", direction: "ticket_to_contact" as const }],
    disposition: {
      kind: "ticket", target: { operation: "link", contactId: "101", ticketId, alreadyNew: false, ticketEvidenceId: "ticket", contactAssociationEvidenceId: "ticket-contact" },
      requestIds,
      contactScope: { primaryContactId: "101", contacts: [{ origin: "email_lookup", addressOrigin: "sender", contactId: "101", evidenceIds: ["contact"] }], complete: true },
      search: "complete", history: "complete",
      identity: { kind: "unique_crm_match_for_intake", addressOrigin: "sender", scope: "intake_only", evidenceIds: ["current", "contact"] },
      sameIssueEvidenceIds: ["current", "ticket"], requiredPermissions: ["link_ticket", "associate_email", "append_ticket_note", "set_ticket_new"],
      multiTicketNote: { openTicketIdsOnTargetContact: [ticketId] },
      note: { kind: "existing_return_summary", version: 2, previousState: "open", warningPrefix: null, sourceMessageId: messageId, sourceEvidenceIds: ["current"], renderedContentHash: "a".repeat(43), deduplication: "source_message_and_final_ticket" },
      learning: kinds.includes("cancellation") ? "excluded" : "eligible_after_confirmed_effect", evidenceIds: ["current", "contact", "ticket", "ticket-contact"],
    },
  } as SavIntakeDecision;
}

/** One V1 mail as V1 leaves it (confirmed execution, accepted analysis, optionally V1's confirmed V2 owner effect), then the relay on the entry's sources. */
async function v1Mail(deps: AdmissionInvestigationDeps, kinds: string[], options: { ownerEffect?: boolean; env?: Record<string, string> } = {}) {
  const ticketId = String(++seq), threadId = randomUUID(), messageId = randomUUID();
  await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `thread-${threadId}`, subject: "Synthétique", customerEmail: SENDER });
  await f.db.insert(savMessages).values({ id: messageId, threadId, mailboxId, direction: "inbound", fromEmail: SENDER, toEmails: ["support@exemple.invalid"], subject: "Google Sheet",
    bodyCiphertext: encryptSavPayload({ text: "Bonjour, mon Google Sheet est mal rempli et j'ai d'autres questions fictives." }), receivedAt: new Date(), gmailMessageId: `gm-${messageId}` });
  const input = { message: { id: messageId }, attempt: 0 };
  const result = { messageId, requests: kinds.map((kind, i) => ({ id: ids(kinds.length)[i], kind, currentMessageId: messageId })),
    ticketSummary: { title: "Demande fictive", description: "Description fictive.", requestIds: ids(kinds.length) } };
  const [run] = await f.db.insert(savIntakeRuns).values({ threadId, messageId, version: 1, isCurrent: false, state: "observed", configHash: `smart-${messageId}`, policyHash: "fixture",
    payloadCiphertext: encryptSavPayload({ revision: "sav-intake-runtime-2026-10-21.v1", effects: "not_connected", semantics: { revision: SAV_INTAKE_SEMANTIC_RECORD_REVISION, validatorRevision: SAV_INTAKE_MODEL_REVISION,
      records: [{ method: "analyseMessage", input, result, inputHash: intakeSemanticInputHash(input), resultHash: savIntakeEvidenceContentHash(result), acceptedAt: AT }] } }) }).returning();
  const [execution] = await f.db.insert(savIntakeExecutions).values({ messageId, threadId, runId: run!.id, runVersion: 1, policyId, policyHash: "fixture", state: "confirmed", ticketId,
    payloadCiphertext: encryptSavPayload({ plan: { decision: ticketDecision(messageId, threadId, ticketId, kinds) } }) }).returning();
  if (options.ownerEffect) {
    const intent = { kind: "owner_assign", permission: "assign_v2_owner", key: `owner-v2:${messageId}:${ticketId}`, ticketId, sourceMessageId: messageId, expectedOwnerId: null, properties: { hubspot_owner_id: V2_OWNER } };
    await f.db.insert(savIntakeEffects).values({ businessKey: intent.key, executionId: execution!.id, kind: "owner_assign", permission: "assign_v2_owner", state: "confirmed",
      intentHash: intakeRuntimeHash(intent), intentCiphertext: encryptSavPayload(intent), confirmedAt: new Date(), dispatchedAt: new Date() });
  }
  const relayed = await recordCaseAfterConfirmedIntake(messageId, { readProgress: async () => ({ state: "confirmed", ticketId, confirmed: true }), ...caseRelayAdmissionDeps(deps), env: options.env ?? SMART_ENV }) as
    { caseId: string; owner: string; admission: { target: string; reasons: string[] } | null };
  return { ticketId, messageId, threadId, gmail: `gm-${messageId}`, ...relayed };
}

beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "requalify-relay-fixture-key-32-chars!!");
  f = await createSavTestDb(); state.db = f.db;
  const [admin] = await f.db.insert(staffUsers).values({ clerkId: "synthetic-requalify-admin", email: "requalify-admin@exemple.invalid", role: "admin" }).returning();
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: "support-requalify@exemple.invalid" }).returning();
  const [policy] = await f.db.insert(savIntakeExecutionPolicies).values({ revision: "fixture", state: "approved", administratorId: admin!.id, policyHash: "fixture", payloadCiphertext: encryptSavPayload({}) }).returning();
  mailboxId = mailbox!.id; policyId = policy!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f.client.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "requalify-relay-fixture-key-32-chars!!");
  vi.stubEnv("SAV_CASE_RECORDING", "on");
  vi.stubEnv("SAV_V2_ENTRY_SMART", "on");
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const REQUALIFY_ENV = { ...SMART_ENV, SAV_V2_SMART_REQUALIFY: "on" };
/** The switch as the process reads it (the pure composition reads `process.env`, like the autonomy switch) and as the relay's `env` carries it. */
const requalify = (on: boolean) => { vi.stubEnv("SAV_V2_SMART_REQUALIFY", on ? "on" : ""); return on ? REQUALIFY_ENV : SMART_ENV; };

describe("SAV-169 (a): a support request next to an acknowledgement V1 never opens", () => {
  it("off: refused `qualification_unproven` by the leftover hint, exactly as in production on 30/11", async () => {
    const { deps } = sources();
    const mail = await v1Mail(deps, ["support", "acknowledgement"], { env: requalify(false) });
    const recorded = (await readCase(mail.caseId))!.admission!;
    expect(recorded).toMatchObject({ target: "qualification", reasons: ["qualification_unproven"], admission: "smart_support" });
    expect(recorded.qualification.requests.map(row => row.provenance.kind)).toEqual(["qualified_rule", "intake_hint"]);
  });

  it("on: the smart reading alone decides, the case is admitted smart_support (waiting for its V2 owner, no attribution here)", async () => {
    const { deps, policyReads } = sources();
    const mail = await v1Mail(deps, ["support", "acknowledgement"], { env: requalify(true) });
    const snapshot = (await readCase(mail.caseId))!;
    expect(snapshot.admission).toMatchObject({ target: "agent", reasons: ["admitted"], admission: "smart_support", policyRevision: SAV_SMART_ENTRY_POLICY_REVISION });
    expect(snapshot.admission!.qualification.requests.map(row => row.requestId)).toEqual([`${mail.gmail}/request-1`]);
    expect([snapshot.owner, snapshot.body.openRequests.length, policyReads.count]).toEqual(["human", 1, 0]);
  });

  it("on: a cancellation keeps the whole mail with the team (the sensitive hint is never dropped)", async () => {
    const { deps } = sources();
    const mail = await v1Mail(deps, ["support", "cancellation", "acknowledgement"], { env: requalify(true) });
    expect((await readCase(mail.caseId))!.admission).toMatchObject({ target: "team", sensitivity: "cancellation" });
  });

  it("parity: a mail of support requests only is decided identically off and on", async () => {
    const { deps } = sources();
    const off = (await readCase((await v1Mail(deps, ["support", "support"], { env: requalify(false) })).caseId))!.admission!;
    const on = (await readCase((await v1Mail(deps, ["support", "support"], { env: requalify(true) })).caseId))!.admission!;
    const shape = (admission: typeof on) => ({ target: admission.target, reasons: admission.reasons, kinds: admission.qualification.requests.map(row => row.provenance.kind) });
    expect(shape(on)).toEqual(shape(off));
  });
});

/** The sweep's deps: V1's progress read from the stored executions, an owner reader that counts its reads, the entry's rule port counted per mail. */
function sweepDeps(env: Record<string, string>) {
  const { deps } = sources();
  const reads = new Map<string, number>(), owners = { count: 0 };
  const counted: AdmissionInvestigationDeps = { ...deps, approvedRules: async input => {
    reads.set(input.context.source.messageId, (reads.get(input.context.source.messageId) ?? 0) + 1);
    return deps.approvedRules!(input);
  } };
  const boundary: CaseBoundaryDeps = { env, ...caseRelayAdmissionDeps(counted),
    readProgress: async messageId => {
      const [row] = await f.db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.messageId, messageId));
      return row ? { state: row.state, ticketId: row.ticketId, confirmed: row.state === "confirmed" } : null;
    },
    readCreatedTicketOwner: async () => { owners.count++; return null; } };
  return { boundary, reads, owners };
}
/** A waiting case (admitted smart, no V2 owner yet) whose stored mail can no longer be read: the entry refuses it again at every pass. */
async function waitingThenUnreadable(env: Record<string, string>) {
  const { deps } = sources();
  const mail = await v1Mail(deps, ["support"], { env });
  expect((await readCase(mail.caseId))!.admission).toMatchObject({ target: "agent" });
  await f.db.update(savMessages).set({ bodyCiphertext: encryptSavPayload({}) }).where(eq(savMessages.id, mail.messageId));
  return mail;
}

describe("SAV-169 (b): a refused evaluation of a waiting case is remembered per mail and revision", () => {
  it("off: the same mail is read by the entry at every pass (today's loop)", async () => {
    const env = requalify(false), mail = await waitingThenUnreadable(env), sweep = sweepDeps(env);
    await sweepCaseRelays({ deps: sweep.boundary });
    await sweepCaseRelays({ deps: sweep.boundary });
    expect(sweep.reads.get(mail.messageId)).toBe(2);
  });

  it("on: read once, refused, remembered; the next pass skips it with no entry read; the case is unchanged", async () => {
    const env = requalify(true), mail = await waitingThenUnreadable(env), sweep = sweepDeps(env);
    const before = (await readCase(mail.caseId))!;
    await sweepCaseRelays({ deps: sweep.boundary });
    const second = await sweepCaseRelays({ deps: sweep.boundary });
    expect(sweep.reads.get(mail.messageId)).toBe(1);
    expect(second).toMatchObject({ skipped: expect.objectContaining({ smart_refusal_remembered: expect.any(Number) }) });
    const after = (await readCase(mail.caseId))!;
    expect([after.version, after.owner, after.phase]).toEqual([before.version, before.owner, before.phase]);
    expect(await smartRefusalRemembered({ messageId: mail.messageId, caseId: mail.caseId, caseVersion: before.version }, env)).toBe(true);
  });

  it("the memo is bound to the revision: another case version, another setting or the expiry reads the mail again", async () => {
    const env = requalify(true), subject = { messageId: randomUUID(), caseId: randomUUID(), caseVersion: 3 };
    const now = new Date();
    await rememberSmartRefusal(subject, env, "policy_missing", now);
    expect(await smartRefusalRemembered(subject, env, now)).toBe(true);
    expect(await smartRefusalRemembered({ ...subject, caseVersion: 4 }, env, now)).toBe(false);
    expect(await smartRefusalRemembered(subject, { ...env, SAV_V2_SMART_AUTONOMY: "on" }, now)).toBe(false);
    expect(await smartRefusalRemembered(subject, env, new Date(now.getTime() + SAV_SMART_REFUSAL_TTL_MS))).toBe(false);
  });
});

