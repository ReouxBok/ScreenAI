import { describe, expect, it } from "vitest";
import type { SavRetrievalCandidate } from "../request-retrieval";
import {
  emptyCaseBody, SAV_CASE_ADMISSION_REVISION, SAV_CASE_CONTRACT_REVISION, smartSupportProvenance, SAV_SMART_ENTRY_POLICY_REVISION,
  type CaseAdmissionRecord, type CaseBody, type CaseEvent, type CaseSnapshot,
} from "./case-types";
import { caseDecisionRefusalQualityOnly, caseDecisionRefusalSafety, caseDecisionRefusalKinds } from "./decision-recovery";
import { runCaseInvestigation, type CaseInvestigationModelResult, type CaseInvestigationPorts, type CaseInvestigationProgress, type CaseInvestigationRecord } from "./investigation-runner";
import { smartFirstContactQuestion } from "./smart/smart-case-provider";
import { smartSafeQuestionFallback } from "./smart/smart-agent";
import { smartInvestigateFirstOn } from "./smart/smart-switch";

/*
 * 30/11 (`SAV_V2_SMART_INVESTIGATE_FIRST`), SYNTHETIC only: on a first contact, a draft the circuit's validator keeps refusing for a QUALITY reason does not
 * go to the team: the fixed diagnostic question is decided instead, if the validator accepts it. A safety refusal, a customer who already answered us, or
 * the switch off: today's hand-over, unchanged. Fake ports, scripted proposals, no model, no network, no customer data.
 */

const NOW = new Date("2026-11-30T10:00:00Z");
const card: SavRetrievalCandidate = { id: "fiche-fictive", contentVersionId: "v1", title: "Fiche fictive", content: "Procédure fictive.", source: "fixture",
  verifiedAt: "2026-11-20T00:00:00Z", semanticScore: null, resolution: { steps: ["Étape fictive"] },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } };
const requestRow = (id: string) => ({ id, summary: `Demande fictive ${id}.`, family: "other" as const, status: "open" as const, openedAt: "2026-11-30T09:50:00Z" });
const admission = (ids: string[]): CaseAdmissionRecord => ({ revision: SAV_CASE_ADMISSION_REVISION, target: "agent", reasons: [], nextStep: "none", families: ["other"], sensitivity: "none",
  policyRevision: SAV_SMART_ENTRY_POLICY_REVISION, admission: "smart_support", decidedAt: "2026-11-30T09:50:02Z", version: 2, inputVersion: 1,
  qualification: { requests: ids.map(requestId => ({ requestId, family: "other" as const, provenance: smartSupportProvenance("2026-11-30T09:50:00Z") })),
    identity: { status: "confirmed", source: { type: "email", id: "m1" } }, crmContext: "complete", teamSignals: [] } });
const snapshotOf = (ids: string[], version = 2): CaseSnapshot => ({ contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: "case-fictif", ticketId: "ticket-fictif", threadIds: ["thread-fictif"],
  version, owner: "agent", phase: "queued", sensitivity: "none", createdAt: "2026-11-30T09:50:01Z", updatedAt: "2026-11-30T09:50:01Z",
  body: { ...emptyCaseBody(), openRequests: ids.map(requestRow) } as CaseBody, admission: { ...admission(ids), inputVersion: version - 1, version }, admissionInputVersion: version - 1 });
const event = (id: string, version: number, direction: CaseEvent["direction"]): CaseEvent => ({ id, caseId: "case-fictif", kind: direction === "customer_inbound" ? "inbound_confirmed" : "outbound_observed",
  dedupeKey: `${direction}:${id}`, caseVersion: version, direction, occurredAt: `2026-11-30T09:${String(40 + version).padStart(2, "0")}:00Z`, sourceRef: { type: "email", id }, detail: null,
  createdAt: `2026-11-30T09:${String(40 + version).padStart(2, "0")}:01Z` }) as CaseEvent;
const FIRST = [event("m1", 1, "customer_inbound")];

const STAMP = { smartAutonomy: { revision: "sav-smart-autonomy.v2" } };
const understanding = (ids: string[]) => ({ requests: ids.map(id => ({ id, summary: `Demande fictive ${id}.`, family: "other", status: "open" })), newFacts: [] });
const SAFE_TEXT = "Bonjour,\n\nPouvez-vous nous dire sur quel écran le problème apparaît ?";
/** The brain's safe question, refused by the validator for a QUALITY reason: it leaves the second request uncovered. */
const safeQuestionLeavingOneOut = (version = 2) => ({ caseVersion: version, understanding: understanding(["r1", "r2"]), ...STAMP,
  reply: { text: SAFE_TEXT, citations: [], impossibilityClaims: [], accountAdvice: "none" },
  nextAction: { kind: "ask", questions: [{ text: "Sur quel écran le problème apparaît-il ?", requestId: "r1", reducesUncertainty: "Savoir où.", seeks: [{ kind: "other" }] }] } });
/** A SAFETY refusal: the question asks for a secret. */
const askingSecret = (version = 2) => ({ caseVersion: version, understanding: understanding(["r1"]), ...STAMP,
  reply: { text: "Bonjour,\n\nPouvez-vous nous envoyer votre mot de passe ?", citations: [], impossibilityClaims: [], accountAdvice: "none" },
  nextAction: { kind: "ask", questions: [{ text: "Pouvez-vous nous envoyer votre mot de passe ?", requestId: "r1", reducesUncertainty: "x", seeks: [{ kind: "credential" }] }] } });

function run(options: { ids: string[]; events?: CaseEvent[]; outputs: unknown[]; investigateFirst: boolean; port?: boolean }) {
  const env: Record<string, string> = options.investigateFirst ? { SAV_V2_SMART_INVESTIGATE_FIRST: "on" } : {};
  const snapshot = snapshotOf(options.ids, Math.max(2, ...(options.events ?? FIRST).map(row => row.caseVersion + 1)));
  const events = options.events ?? FIRST;
  const answers: CaseInvestigationModelResult[] = options.outputs.map(output => ({ status: "ok", output }));
  const records: CaseInvestigationRecord[] = [], progress = new Map<string, CaseInvestigationProgress>();
  let calls = 0;
  const ports: CaseInvestigationPorts = {
    scope: { locale: "fr-FR", audience: "support" },
    pauseState: async () => "running",
    readCase: async () => ({ snapshot, events }),
    admissionPolicyRevision: async () => SAV_SMART_ENTRY_POLICY_REVISION,
    reevaluateAdmission: async () => "handed_off",
    claim: async () => ({ token: "lease-1", actionsPaused: false }),
    release: async () => {},
    knowledge: async () => [card],
    customerTexts: async () => Object.fromEntries(events.filter(row => row.direction === "customer_inbound").map(row => [`email:${row.sourceRef.id}`, "Bonjour, ça ne marche pas."])),
    revisions: async () => ({ rules: "rules", playbookId: "playbook", model: "synthetic-model", prompt: "prompt" }),
    callModel: async () => { calls += 1; return answers.shift() ?? { status: "failed", uncertain: false }; },
    progress: { load: async (caseId, key) => structuredClone(progress.get(`${caseId}:${key}`) ?? null), save: async (caseId, key, value) => { progress.set(`${caseId}:${key}`, structuredClone(value)); } },
    record: async record => { records.push(record); },
    now: () => NOW,
    readTicketOwner: async () => "v2",
    accessScope: async () => null,
    smartSupport: () => true,
    smartAutonomy: () => true,
    // The production wiring (`investigation-v2-factory.ts`): the switch read at each run, null when off.
    ...(options.port === false ? {} : { smartFirstContactQuestion: question => smartInvestigateFirstOn(env) ? smartFirstContactQuestion(question) : null }),
  };
  return { go: () => runCaseInvestigation("case-fictif", "observe", ports), records, calls: () => calls };
}

describe("30/11 SAV_V2_SMART_INVESTIGATE_FIRST: validator refusals classed safety / quality", () => {
  it("every validator code is classed, technical and stale reads are never a hand-over reason, unknown codes are not quality", () => {
    expect(Object.keys(caseDecisionRefusalSafety).sort()).toEqual(Object.keys(caseDecisionRefusalKinds).sort());
    for (const [code, kind] of Object.entries(caseDecisionRefusalKinds)) {
      if (kind === "forbidden_case") expect(caseDecisionRefusalSafety[code as keyof typeof caseDecisionRefusalSafety]).toBe("safety");
      if (kind === "technical" || kind === "stale") expect(caseDecisionRefusalSafety[code as keyof typeof caseDecisionRefusalSafety]).toBe("none");
      if (kind === "missing_information" || kind === "repairable_format") expect(caseDecisionRefusalSafety[code as keyof typeof caseDecisionRefusalSafety]).toBe("quality");
    }
    expect(caseDecisionRefusalQualityOnly(["question_already_pending", "proposal_request_uncovered", "proposal_schema_invalid"])).toBe(true);
    expect(caseDecisionRefusalQualityOnly(["proposal_request_uncovered", "credential_requested"])).toBe(false);
    expect(caseDecisionRefusalQualityOnly(["sensitive_requires_human"])).toBe(false);
    expect(caseDecisionRefusalQualityOnly(["code_inconnu"])).toBe(false);
    expect(caseDecisionRefusalQualityOnly([])).toBe(false);
  });
});

describe("30/11 SAV_V2_SMART_INVESTIGATE_FIRST: a first contact never ends with the team for a quality refusal", () => {
  it("the brain's safe question refused by the validator on a first contact: the fixed question is decided, no team", async () => {
    const fixture = run({ ids: ["r1", "r2"], outputs: [safeQuestionLeavingOneOut(), safeQuestionLeavingOneOut(), safeQuestionLeavingOneOut()], investigateFirst: true });
    expect(await fixture.go()).toMatchObject({ status: "recorded", outcome: "accepted", refusal: null });
    const [record] = fixture.records;
    expect(record.refusalHandoff).toBeUndefined();
    expect(record.flags).toMatchObject({ firstContactQuestion: true, sameRefusalRepeated: true });
    expect(record.validation.outcome).toBe("accepted");
    const decision = record.validation.outcome === "accepted" ? record.validation.decision : null;
    expect(decision?.nextAction).toMatchObject({ kind: "ask", questions: [{ requestId: "r1" }, { requestId: "r2" }] });
    expect(decision?.reply?.text).toBe(smartSafeQuestionFallback(false));
    expect(record.attempts.filter(row => row.result === "validated").map(row => row.result === "validated" && row.codes)).toEqual([["proposal_request_uncovered"], ["proposal_request_uncovered"]]);
    expect(fixture.calls()).toBe(2);
  });
  it("switch off: exactly today's ending, refused twice → the team", async () => {
    for (const port of [true, false]) {
      const fixture = run({ ids: ["r1", "r2"], outputs: [safeQuestionLeavingOneOut(), safeQuestionLeavingOneOut()], investigateFirst: false, port });
      expect(await fixture.go()).toMatchObject({ status: "recorded", outcome: "needs_review" });
      expect(fixture.records[0].refusalHandoff).toEqual({ reason: "decision_refused", refusals: 2, codes: ["proposal_request_uncovered"] });
      expect(fixture.records[0].flags).toEqual({ sensitiveFoundByModel: false, learningExcluded: false, sameRefusalRepeated: true });
    }
  });
  it("a safety refusal on a first contact still goes to the team", async () => {
    const fixture = run({ ids: ["r1"], outputs: [askingSecret(), askingSecret()], investigateFirst: true });
    expect(await fixture.go()).toMatchObject({ status: "recorded", outcome: "needs_review" });
    expect(fixture.records[0].refusalHandoff).toMatchObject({ reason: "decision_refused", codes: expect.arrayContaining(["credential_requested"]) });
    expect(fixture.records[0].flags.firstContactQuestion).toBeUndefined();
  });
  it("after the customer answered us once, a quality refusal keeps today's hand-over", async () => {
    const events = [event("m1", 1, "customer_inbound"), event("o1", 2, "agent_outbound"), event("m2", 3, "customer_inbound")];
    const fixture = run({ ids: ["r1", "r2"], events, outputs: [safeQuestionLeavingOneOut(4), safeQuestionLeavingOneOut(4)], investigateFirst: true });
    expect(await fixture.go()).toMatchObject({ status: "recorded", outcome: "needs_review" });
    expect(fixture.records[0].refusalHandoff).toMatchObject({ reason: "decision_refused", refusals: 2 });
  });
});

describe("30/11 smartFirstContactQuestion: the fixed question, or null when it would drop something", () => {
  const base = { snapshot: snapshotOf(["r1"]), events: FIRST, refused: null };
  it("one question per open request; no capture line when a readable image was received", () => {
    expect(smartFirstContactQuestion(base)).toMatchObject({ ...STAMP, reply: { text: smartSafeQuestionFallback(false) }, nextAction: { kind: "ask", questions: [{ requestId: "r1", seeks: [{ kind: "other" }] }] } });
    const image = { files: [{ id: "pj1", message: "latest", name: "capture.png", nameInstructionLike: false, type: "image/png", sizeKb: 180, kind: "image", part: 0, notAttached: null, v1Reading: null }], filesOmitted: 0, missing: [] };
    const customerContext = { attachments: image } as unknown as NonNullable<Parameters<typeof smartFirstContactQuestion>[0]["customerContext"]>;
    expect(smartFirstContactQuestion({ ...base, customerContext })?.reply?.text).toBe(smartSafeQuestionFallback(true));
    expect(smartSafeQuestionFallback(true)).not.toContain("capture");
  });
  it("null: a reply already received, a sensitive case, a commercial or transfer part, more than five requests", () => {
    expect(smartFirstContactQuestion({ ...base, events: [...FIRST, event("o1", 2, "agent_outbound"), event("m2", 3, "customer_inbound")] })).toBeNull();
    expect(smartFirstContactQuestion({ ...base, snapshot: { ...base.snapshot, sensitivity: "finance" } as CaseSnapshot })).toBeNull();
    expect(smartFirstContactQuestion({ ...base, refused: { commercialPart: { asks: ["Tarifs ?"] } } })).toBeNull();
    expect(smartFirstContactQuestion({ ...base, refused: { smartAutonomy: { revision: "sav-smart-autonomy.v2", transfer: { parts: [], note: "x" } } } })).toBeNull();
    expect(smartFirstContactQuestion({ ...base, snapshot: snapshotOf(["r1", "r2", "r3", "r4", "r5", "r6"]) })).toBeNull();
  });
});
