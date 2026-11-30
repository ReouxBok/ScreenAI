import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { savMailboxes, savMessages, savThreads } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
import { encryptSavPayload } from "../crypto";
import { decideCaseAdmission } from "./admission-policy";
import {
  emptyCaseBody, isSmartSupportProvenance, SAV_CASE_ADMISSION_REVISION, SAV_CASE_CONTRACT_REVISION, smartSupportProvenance,
  type CaseAdmissionQualification, type CaseAdmissionRecord, type CaseEvent, type CaseRequestFamily, type CaseSnapshot,
} from "./case-types";
import { caseReplyTriggerOf } from "./investigation-intent";
import { caseInvestigationReturnAwareQualify, type CaseReturnRulePort } from "./investigation-return-qualify";
import { latestInvestigationInput } from "./investigation-runner";
import { relayQualification } from "./intake-boundary";
import { caseSmartRequalifiable, savV2SmartRequalifyOn } from "./smart-requalify";
import { caseSmartSupportOpen } from "./smart-support-scope";

/*
 * SAV-169, SYNTHETIC only on PGlite (fictional addresses, no customer text): a case admitted BEFORE the smart relaunch (classic admission) never answered, whose
 * customer writes again after it. Production 30/11: no historical policy is configured under the smart entry, so its return was decided `policy_missing` and the
 * case went to the team. With `SAV_V2_SMART_REQUALIFY` it is requalified through the smart entry; off, byte-identical to before. The return qualification is the
 * real one (stored mails), its result fed to the real admission rule. Doubles only for the return rules.
 */

let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId = "";
const SENDER = "client-relance@exemple.invalid";
const NO_POLICY = async () => null;
const IDENTITY: CaseAdmissionQualification["identity"] = { status: "confirmed", source: { type: "hubspot_object", id: "contact-syn-169" } };
const ON = () => true, OFF = () => false;

beforeAll(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "requalify-return-fixture-key-32-chars!");
  f = await createSavTestDb(); state.db = f.db;
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: "support-169@exemple.invalid" }).returning();
  mailboxId = mailbox!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f.client.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "requalify-return-fixture-key-32-chars!");
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("NETWORK_FORBIDDEN"); }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

type PreRelaunch = { family?: CaseRequestFamily; answered?: boolean; sensitivity?: CaseSnapshot["sensitivity"] };
/** A pre-relaunch case (classic admission, `intake_hint` or Access rule) with its first mail relayed by V1, then a customer return V2 consumed (both stored). */
async function preRelaunchCase(options: PreRelaunch = {}) {
  const family = options.family ?? "other";
  const threadId = randomUUID(), firstId = randomUUID(), returnId = randomUUID(), firstAt = new Date(Date.now() - 86_400_000), returnAt = new Date(Date.now() - 60_000);
  await f.db.insert(savThreads).values({ id: threadId, mailboxId, gmailThreadId: `thread-${threadId}`, subject: "Synthétique", customerEmail: SENDER });
  await f.db.insert(savMessages).values([
    { id: firstId, threadId, mailboxId, direction: "inbound", fromEmail: SENDER, toEmails: ["support-169@exemple.invalid"], subject: "Synthétique",
      bodyCiphertext: encryptSavPayload({ text: "Bonjour, une question fictive." }), receivedAt: firstAt, gmailMessageId: `gm-${firstId}` },
    { id: returnId, threadId, mailboxId, direction: "inbound", fromEmail: SENDER, toEmails: ["support-169@exemple.invalid"], subject: "Re: Synthétique",
      bodyCiphertext: encryptSavPayload({ text: "Toujours le même souci fictif." }), receivedAt: returnAt, gmailMessageId: `gm-${returnId}` },
  ]);
  const provenance = family === "access" ? { kind: "qualified_rule" as const, ruleId: "rule-access", revision: "r1", at: firstAt.toISOString() }
    : { kind: "intake_hint" as const, source: { type: "email" as const, id: `gm-${firstId}` } };
  const admission: CaseAdmissionRecord = { revision: SAV_CASE_ADMISSION_REVISION, target: "agent", reasons: ["admitted"], nextStep: "none", families: [family], sensitivity: "none",
    policyRevision: "policy-before-relaunch", decidedAt: firstAt.toISOString(), version: 2, inputVersion: 1,
    qualification: { requests: [{ requestId: "r1", family, provenance }], identity: IDENTITY, crmContext: "complete", teamSignals: [] } };
  const snapshot: CaseSnapshot = { contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: randomUUID(), ticketId: "ticket-syn-169", threadIds: [threadId], version: 4, owner: "agent", phase: "queued",
    sensitivity: options.sensitivity ?? "none", createdAt: firstAt.toISOString(), updatedAt: returnAt.toISOString(), admissionInputVersion: 3, admission,
    body: { ...emptyCaseBody(), openRequests: [{ id: "r1", summary: "Demande fictive.", family, status: "open", openedAt: firstAt.toISOString() }] } as CaseSnapshot["body"] };
  const inbound = (version: number, messageId: string, at: Date, relay: Record<string, unknown>): CaseEvent => ({ id: randomUUID(), caseId: snapshot.caseId, kind: "inbound_confirmed",
    dedupeKey: `inbound:gm-${messageId}`, caseVersion: version, direction: "customer_inbound", occurredAt: at.toISOString(), sourceRef: { type: "email", id: `gm-${messageId}` },
    detail: { messageId, relay }, createdAt: at.toISOString() });
  const events: CaseEvent[] = [inbound(1, firstId, firstAt, { kind: "intake_effects_confirmed" })];
  if (options.answered) events.push({ id: randomUUID(), caseId: snapshot.caseId, kind: "outbound_observed", dedupeKey: `outbound:gm-reply-${firstId}`, caseVersion: 2,
    direction: "agent_outbound", occurredAt: new Date(firstAt.getTime() + 60_000).toISOString(), sourceRef: { type: "email", id: `gm-reply-${firstId}` }, detail: null, createdAt: firstAt.toISOString() });
  events.push(inbound(3, returnId, returnAt, { kind: "v2_customer_return", messageId: returnId }));
  return { snapshot, events, gmail: `gm-${returnId}` };
}

const skillFamily = (family: CaseRequestFamily): CaseReturnRulePort => async ({ requests }) =>
  requests.map(row => ({ requestId: row.requestId, family, provenance: { kind: "qualified_rule" as const, ruleId: "rule-access", revision: "r1", at: new Date(Date.now() + 1_000).toISOString() } }));
const qualifier = (options: { requalify?: () => boolean; returnRules?: CaseReturnRulePort } = {}) =>
  caseInvestigationReturnAwareQualify(async () => { throw Error("V1_QUALIFY_NOT_EXPECTED"); },
    { readPolicyRecord: NO_POLICY, now: () => new Date(), smartSupport: ON, ...(options.requalify ? { smartRequalify: options.requalify } : {}), ...(options.returnRules ? { returnRules: options.returnRules } : {}) });
const decide = (qualified: NonNullable<Awaited<ReturnType<ReturnType<typeof qualifier>>>>, sensitivity: CaseSnapshot["sensitivity"] = "none") =>
  decideCaseAdmission({ ...qualified.admission, caseSensitivity: sensitivity });
const readmitted = (snapshot: CaseSnapshot, qualified: NonNullable<Awaited<ReturnType<ReturnType<typeof qualifier>>>>): CaseSnapshot => ({ ...snapshot,
  admission: { ...decide(qualified), decidedAt: new Date().toISOString(), version: snapshot.version + 1, inputVersion: snapshot.admissionInputVersion, qualification: qualified.admission.qualification } });

describe("the switch", () => {
  it("is on only with SAV_V2_SMART_REQUALIFY=on AND SAV_V2_ENTRY_SMART=on", () => {
    expect(savV2SmartRequalifyOn({ SAV_V2_SMART_REQUALIFY: "on", SAV_V2_ENTRY_SMART: "on" })).toBe(true);
    for (const env of [{}, { SAV_V2_SMART_REQUALIFY: "on" }, { SAV_V2_SMART_REQUALIFY: "ON", SAV_V2_ENTRY_SMART: "on" }, { SAV_V2_SMART_REQUALIFY: "true", SAV_V2_ENTRY_SMART: "on" }])
      expect(savV2SmartRequalifyOn(env)).toBe(false);
  });
});

describe("SAV-169 (a): a pre-relaunch case, never answered, whose customer writes again", () => {
  it("off: the return is decided `policy_missing` on the classic path, exactly as in production on 30/11", async () => {
    const { snapshot, events } = await preRelaunchCase();
    const off = (await qualifier({ requalify: OFF })(snapshot, events))!, legacy = (await qualifier()(snapshot, events))!;
    expect(off).toEqual(legacy);
    expect(decide(off)).toMatchObject({ target: "qualification", reasons: expect.arrayContaining(["policy_missing"]) });
    expect(off.admission.qualification.requests.some(row => isSmartSupportProvenance(row.provenance))).toBe(false);
  });

  it("on: every open request is requalified through the smart entry, dated from the return; the case is smart-admitted and the smart path opens", async () => {
    const { snapshot, events } = await preRelaunchCase();
    const on = (await qualifier({ requalify: ON })(snapshot, events))!;
    expect(on.admission.qualification.requests).toEqual([{ requestId: "r1", family: "other", provenance: smartSupportProvenance(events.at(-1)!.occurredAt) }]);
    expect(on.admission.qualification.identity).toEqual(IDENTITY);
    expect(decide(on)).toMatchObject({ target: "agent", reasons: ["admitted"], admission: "smart_support" });
    expect(caseSmartSupportOpen(readmitted(snapshot, on))).toBe(true);
  });

  it("on, but the case already got a confirmed reply: unchanged (team), never requalified", async () => {
    const { snapshot, events } = await preRelaunchCase({ answered: true });
    expect(caseSmartRequalifiable(snapshot, events)).toBe(false);
    const on = (await qualifier({ requalify: ON })(snapshot, events))!, legacy = (await qualifier()(snapshot, events))!;
    expect(on).toEqual(legacy);
  });

  it("on, an Access request keeps its block: unchanged (never requalified here)", async () => {
    const { snapshot, events } = await preRelaunchCase({ family: "access" });
    expect(caseSmartRequalifiable(snapshot, events)).toBe(false);
    expect(await qualifier({ requalify: ON })(snapshot, events)).toEqual(await qualifier()(snapshot, events));
  });

  it("on, a sensitive case or a sensitive return keeps its guard: team, never smart", async () => {
    const sensitiveCase = await preRelaunchCase({ sensitivity: "finance" });
    expect(caseSmartRequalifiable(sensitiveCase.snapshot, sensitiveCase.events)).toBe(false);
    for (const family of ["finance", "cancellation"] as const) {
      const { snapshot, events } = await preRelaunchCase();
      vi.stubEnv("SAV_V2_SMART_AUTONOMY", "");
      const on = (await qualifier({ requalify: ON, returnRules: skillFamily(family) })(snapshot, events))!;
      expect(on.admission.qualification.requests.some(row => isSmartSupportProvenance(row.provenance))).toBe(false);
      expect(decide(on)).toMatchObject({ target: "team", reasons: expect.arrayContaining(["sensitive_family"]) });
    }
  });

  it("no double send: the reply trigger stays the return's own key `inbound:<Gmail id>` after the requalification", async () => {
    const { snapshot, events, gmail } = await preRelaunchCase();
    const before = caseReplyTriggerOf(events, latestInvestigationInput(events)!);
    const on = (await qualifier({ requalify: ON })(snapshot, events))!;
    expect(before).toBe(`inbound:${gmail}`);
    expect(on.sourceRef).toEqual({ type: "email", id: gmail });
    expect(caseReplyTriggerOf(events, latestInvestigationInput(events)!)).toBe(before);
  });
});

describe("relayQualification: parity off, the sensitive hint always kept", () => {
  const smart = smartSupportProvenance("2026-11-30T07:30:00.000Z"), hint = { kind: "intake_hint" as const, source: { type: "email" as const, id: "gm-syn" } };
  const base = { identity: IDENTITY, crmContext: "complete" as const, teamSignals: [] };
  const hints: CaseAdmissionQualification = { ...base, requests: [{ requestId: "gm-syn/request-1", family: "unknown", provenance: hint }, { requestId: "gm-syn/request-2", family: "unknown", provenance: hint },
    { requestId: "gm-syn/classification", family: "finance", provenance: hint }] };
  const proven: CaseAdmissionQualification = { ...base, requests: [{ requestId: "gm-syn/request-1", family: "other", provenance: smart }] };
  const opened = [{ requestId: "gm-syn/request-1", kind: "support" }];

  it("off: the uncovered acknowledgement hint is kept (today); on: dropped, the sensitive classification hint kept", () => {
    vi.stubEnv("SAV_V2_ENTRY_SMART", "on");
    vi.stubEnv("SAV_V2_SMART_REQUALIFY", "");
    expect(relayQualification(hints, proven, opened).requests.map(row => row.requestId)).toEqual(["gm-syn/request-1", "gm-syn/request-2", "gm-syn/classification"]);
    vi.stubEnv("SAV_V2_SMART_REQUALIFY", "on");
    expect(relayQualification(hints, proven, opened).requests.map(row => row.requestId)).toEqual(["gm-syn/request-1", "gm-syn/classification"]);
  });

  it("on, a reading that is not the smart entry's keeps every hint (the block entry is unchanged)", () => {
    vi.stubEnv("SAV_V2_ENTRY_SMART", "on");
    vi.stubEnv("SAV_V2_SMART_REQUALIFY", "on");
    const access = { ...proven, requests: [{ requestId: "gm-syn/request-1", family: "access" as const, provenance: { kind: "qualified_rule" as const, ruleId: "rule-access", revision: "r1", at: "2026-11-30T07:30:00.000Z" } }] };
    expect(relayQualification(hints, access, opened).requests).toHaveLength(3);
  });
});
