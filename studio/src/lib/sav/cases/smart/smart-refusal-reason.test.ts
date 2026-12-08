import { describe, expect, it } from "vitest";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION, type CaseEvent, type CaseSnapshot } from "../case-types";
import { buildCaseCustomerContext } from "../investigation-customer-context";
import type { CaseInvestigationModelRequest } from "../investigation-runner";
import { caseDecisionProposalSchema, type CaseDecisionProposal } from "../decision-contract";
import { handoffNoteText, handoffNoticeTrigger } from "../case-handoff-notice";
import { refusalNoteReasons } from "../case-refusal-note";
import { caseDecisionDraft } from "../investigation-intent";
import { caseInvestigationObservationRecord, readCaseInvestigationProgress, SAV_CASE_INVESTIGATION_RECORD_KIND, type SmartHandoffRefusal } from "../investigation-record";
import { buildCasePilotView } from "@/app/studio/sav/v2/case-view";
import { SAV_SMART_REFUSAL_UNKNOWN, smartCaseDecisionProvider, smartRefusalReason } from "./smart-case-provider";
import { SMART_CONFORME, smartReading, smartScriptedModel, type SmartScript } from "./smart-test-doubles";

/*
 * SAV-217: the real reason of a refused draft is kept BESIDE the stored reason `repeated_failure`: given beside the provider's output (`handoffRefusal`),
 * recorded beside the validation, never in the proposal (`decision-contract.ts` is the base's, so any earlier code re-validates what this code stores).
 * The decision does not change: same reason, same `silentHandoff`, same moment. Entirely fictional data (public repository).
 */

const ENV = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on" } as const;
const CARD = { id: "fiche-boite-mail", contentVersionId: "v1", title: "Connecter sa boîte mail", source: "fixture", verifiedAt: "2026-01-10T00:00:00Z", semanticScore: null,
  content: "Ouvrez Intégrations puis choisissez votre fournisseur de messagerie.", resolution: { steps: ["Ouvrir Intégrations"] },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } } as SavRetrievalCandidate;
const at = (minute: number) => `2026-01-15T08:${String(minute).padStart(2, "0")}:00Z`;
const snapshot = (sensitivity = "none") => ({ contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: "case-fictif", ticketId: "9001", threadIds: ["th-fictif"], version: 2, owner: "agent",
  phase: "queued", sensitivity, createdAt: at(0), updatedAt: at(0), admissionInputVersion: 1, admission: { admission: "smart_support", qualification: { requests: [] } },
  body: { ...emptyCaseBody(), openRequests: [{ id: "r1", family: "other", status: "open", openedAt: at(0) }] } }) as unknown as CaseSnapshot;
const MAIL: CaseEvent = { id: "m1", caseId: "case-fictif", kind: "inbound_confirmed", dedupeKey: "inbound:m1", caseVersion: 1, direction: "customer_inbound", occurredAt: at(1),
  sourceRef: { type: "email", id: "m1" }, detail: null, createdAt: at(1) };
const request = (over: Partial<CaseInvestigationModelRequest> = {}): CaseInvestigationModelRequest => ({
  purpose: "decision", caseId: "case-fictif", caseVersion: 2, inputKey: "in:m1", call: 1, subjectKey: "s", callKey: "s:call1", caseBudgetKey: "sav-case:case-fictif",
  snapshot: snapshot(), events: [MAIL], knowledge: [CARD],
  coverage: [{ requestId: "r1", family: "other", status: "covered", knowledge: [{ knowledgeId: CARD.id, contentVersionId: CARD.contentVersionId }], limitations: [] }], feedback: [], closure: [],
  customerContext: buildCaseCustomerContext({ latestMessageId: "m1", strictLatestMessage: true, crm: { status: "missing", reason: "crm_not_recorded" },
    messages: [{ id: "m1", gmailMessageId: "m1", at: at(1), direction: "inbound", subject: "Boîte mail", text: "Ma boîte mail ne se connecte plus à Limova.", completeBody: true }] }),
  ...over,
});
const run = async (script: SmartScript, over: Partial<CaseInvestigationModelRequest> = {}, refused?: Parameters<typeof smartCaseDecisionProvider>[0]["refused"]) => {
  const scripted = smartScriptedModel(script);
  const provider = smartCaseDecisionProvider({ model: scripted.model, env: () => ENV, now: () => new Date("2026-01-15T09:00:00Z"), maxInputBytes: () => 120_000, ...(refused ? { refused } : {}) });
  const answer = await provider(request(over));
  if (answer.result.status !== "ok") throw Error(`no proposal: ${JSON.stringify(answer.result)}`);
  // Every proposal passes the strict decision contract, unchanged from the base: nothing was added to it.
  const proposal = caseDecisionProposalSchema.parse(answer.result.output);
  expect(proposal.smartAutonomy && "refusal" in proposal.smartAutonomy).toBeFalsy();
  return { proposal, refusal: answer.result.handoffRefusal, calls: scripted.calls.map(call => call.kind) };
};

const READING = smartReading({ needs: [{ id: "n1", ask: "connecter sa boîte mail", alreadyDone: [], theme: "boite mail", search: "connecter boîte mail", requestIds: ["r1"] }] });
const REPLY = "Bonjour,\n\nOuvrez Intégrations puis choisissez votre fournisseur de messagerie.\n\nBelle journée.";
const answer = (excerpt: string) => ({ outcome: "reply", reply: REPLY, teamNote: null, handoffReason: null, coverage: [{ needId: "n1", status: "answered" }],
  facts: [{ sentence: "Ouvrez Intégrations.", needId: "n1", type: "fait_limova", sourceKind: "fiche", cardId: "fiche-boite-mail", version: "v1", excerpt }] });
const NOTICE = { reply: "Bonjour,\n\nNotre équipe reprend votre demande." };
const handoffOf = (proposal: CaseDecisionProposal) => proposal.nextAction.kind === "handoff" ? proposal.nextAction.reason : null;

describe("the real reason of each refusal is kept beside repeated_failure", () => {
  it("citation introuvable: a reply whose excerpt is in no card, refused twice", async () => {
    const { proposal, refusal } = await run({ understand: { output: READING }, decide: { output: answer("une phrase absente de toute fiche") },
      verify: { output: SMART_CONFORME }, correct: { output: answer("encore une phrase absente") }, reverify: { output: SMART_CONFORME } });
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(proposal.smartAutonomy).toMatchObject({ silentHandoff: true });
    expect(refusal).toMatchObject({ stage: "reponse" });
    expect(refusal?.codes).toContain("excerpt_not_found");
  });

  it("affirmation sans source: the counter-read refuses twice on unsourced_claim", async () => {
    const refusedRead = { verdict: "non_conforme", problems: [{ code: "unsourced_claim", sentence: "Ouvrez Intégrations." }], completeness: "complete", asksForProvidedInformation: false, announcedTransfers: [] };
    const { proposal, refusal } = await run({ understand: { output: READING }, decide: { output: answer("Ouvrez Intégrations puis choisissez votre fournisseur de messagerie") },
      verify: { output: refusedRead }, correct: { output: answer("Ouvrez Intégrations puis choisissez votre fournisseur de messagerie") }, reverify: { output: refusedRead } });
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(refusal).toEqual({ codes: ["unsourced_claim"], stage: "reponse" });
  });

  it("jugement absent: a fictional mail without need whose reading omits transferThanks (no draft at all)", async () => {
    const { proposal, refusal, calls } = await run({ understand: { output: smartReading({ needs: [] }) } });
    expect(calls).toEqual(["understand"]);
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(refusal).toEqual({ codes: ["jugement absent : transferThanks"], stage: "lecture" });
  });

  it("avis de transfert: the fictional customer asks for a person, the notice is refused twice on the verdict field", async () => {
    const invalid = { verdict: "valide", problems: [], completeness: "complete" };
    const { proposal, refusal } = await run({ understand: { output: smartReading({ wantsHuman: true }) }, correct: { output: NOTICE }, verify: { output: invalid }, reverify: { output: invalid } });
    // The decision is today's: repeated_failure, silent, no reply.
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement invalide : verdict"], stage: "avis_transfert" });
  });

  it("sans code: the notice loop is not entered (both refusals already used) → « inconnu », explicitly", async () => {
    const { proposal, refusal, calls } = await run({ understand: { output: smartReading({ wantsHuman: true }) } }, { refusalsUsed: 2 });
    expect(calls).toEqual(["understand"]);
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(refusal).toEqual({ codes: [SAV_SMART_REFUSAL_UNKNOWN], stage: "avis_transfert" });
    expect(smartRefusalReason(undefined)).toEqual({ codes: ["inconnu"], stage: "inconnue" });
    expect(smartRefusalReason({ codes: ["", "  "], stage: "reponse" })).toEqual({ codes: ["inconnu"], stage: "reponse" });
  });

  it("refus non enregistré: the refusal store fails before the rewrite → the refused codes, stage enregistrement", async () => {
    const refusedRead = { verdict: "non_conforme", problems: [{ code: "promise", sentence: "Ouvrez Intégrations." }], completeness: "complete", asksForProvidedInformation: false, announcedTransfers: [] };
    const { proposal, refusal } = await run({ understand: { output: READING }, decide: { output: answer("Ouvrez Intégrations puis choisissez votre fournisseur de messagerie") }, verify: { output: refusedRead } },
      {}, async () => { throw Error("WRITE_FAILED"); });
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(proposal.smartAutonomy).toEqual({ revision: "sav-smart-autonomy.v2", silentHandoff: true, refusalsUsed: 1 });
    expect(refusal).toEqual({ codes: ["promise"], stage: "enregistrement" });
  });

  it("bounded: at most 6 codes of 120 characters, without duplicates", () => {
    const codes = [...Array.from({ length: 8 }, (_, n) => `code_${n}`), "code_0", "x".repeat(300)];
    const reason = smartRefusalReason({ codes, stage: "reponse" });
    expect(reason.codes).toEqual(["code_0", "code_1", "code_2", "code_3", "code_4", "code_5"]);
    expect(smartRefusalReason({ codes: ["x".repeat(300)], stage: "reponse" }).codes[0]).toHaveLength(120);
  });
});

describe("invariants touching the hand-over", () => {
  it("a sensitive mail still goes to the team as sensitive_request, with no refusal reason and no model reply", async () => {
    const { proposal, refusal, calls } = await run({ understand: { output: smartReading({ sensitive: "yes", sensitiveFamilies: ["cancellation"], sensible: { famille: "resiliation", preuve: "résilier" } }) } });
    expect(calls).toEqual(["understand"]);
    expect(handoffOf(proposal)).toBe("sensitive_request");
    expect(refusal).toBeUndefined();
    expect(proposal.reply).toBeUndefined();
  });

  it("an accepted reply carries no refusal reason (the field exists only on a refused hand-over)", async () => {
    const { proposal, refusal } = await run({ understand: { output: READING }, decide: { output: answer("Ouvrez Intégrations puis choisissez votre fournisseur de messagerie") },
      verify: { output: SMART_CONFORME } });
    expect(proposal.nextAction.kind).toBe("answer");
    expect(refusal).toBeUndefined();
  });
});

// The stored journal of a hand-over, as the store writes it: the record of the decision (the real reason beside the validation), then the transfer it committed.
const decisionOf = (proposal: CaseDecisionProposal, refusal?: SmartHandoffRefusal) => ({ caseId: "case-fictif", caseVersion: 4, inputKey: "in:m1", leaseToken: "lease-fictif", mode: "observe",
  validation: { outcome: "accepted", contractRevision: "fixture", decision: proposal, unverified: [], signals: [] }, refusal: null, closure: null,
  flags: { sensitiveFoundByModel: false, learningExcluded: false, sameRefusalRepeated: false }, attempts: [], modelCalls: 1,
  revisions: { rules: "r", playbookId: "p", model: "m", prompt: "p" }, knowledge: [], knowledgeRevision: null, coverage: null, actionsPaused: false, callSignal: null,
  ...(refusal ? { handoffRefusal: refusal } : {}) });
const progressOf = (proposal: CaseDecisionProposal) => ({ modelCalls: 1, attempts: [], waiting: null, proposal: { output: proposal, proposedOn: 4 }, last: null, closure: null, recordedOn: 5 });
const journal = (proposal: CaseDecisionProposal, refusal?: SmartHandoffRefusal) => [
  { id: "obs5", caseId: "case-fictif", kind: "observation_recorded", caseVersion: 5, dedupeKey: "obs:5", direction: null, occurredAt: at(5), sourceRef: null, createdAt: at(5),
    detail: { applied: true, record: { kind: SAV_CASE_INVESTIGATION_RECORD_KIND, inputKey: "in:m1", progress: progressOf(proposal), decision: decisionOf(proposal, refusal) } } },
  { id: "own6", caseId: "case-fictif", kind: "owner_changed", caseVersion: 6, dedupeKey: "cmd:investigation-handoff-v5", direction: null, occurredAt: at(6), sourceRef: null, createdAt: at(6),
    detail: { transition: "handoff", reason: "repeated_failure" } },
] as unknown as CaseEvent[];
const handedSnapshot = { ...snapshot(), version: 6, owner: "human", phase: "handoff_pending", body: { ...emptyCaseBody(), openRequests: [{ id: "r1", family: "other", status: "open", openedAt: at(0) }],
  handoff: { reason: "repeated_failure" } } } as unknown as CaseSnapshot;
const brainRefusal = (): CaseDecisionProposal => ({
  caseVersion: 4, understanding: { requests: [{ id: "r1", summary: "connecter sa boîte mail", family: "other", status: "open" }], newFacts: [] },
  nextAction: { kind: "handoff", reason: "repeated_failure", requestIds: ["r1"], report: { need: "connecter sa boîte mail", expected: null, observed: null, trialIds: [], hypotheses: [],
    missingInformation: [], expectedIntervention: "Vérifier la réponse refusée : excerpt not found.", knowledge: [] } },
  smartAutonomy: { revision: "sav-smart-autonomy.v2", silentHandoff: true },
});
const REAL: SmartHandoffRefusal = { codes: ["excerpt_not_found", "jugement invalide : verdict"], stage: "reponse" };

describe("Slack notice and HubSpot note read the real reason; an old stored case reads as before", () => {
  it("new record: « Motifs des refus » lists the codes, the HubSpot note says them in fixed words", () => {
    const trigger = handoffNoticeTrigger(handedSnapshot, journal(brainRefusal(), REAL));
    expect(trigger).toMatchObject({ ok: true, reason: "decision_refused", report: { missingInformation: ["excerpt not found", "jugement invalide : verdict"] } });
    if (!trigger.ok) throw Error("no trigger");
    const note = handoffNoteText({ reason: trigger.reason, need: trigger.report.need, expectedIntervention: trigger.report.expectedIntervention,
      missingInformation: trigger.report.missingInformation, summary: { problem: { text: "", source: "none" }, exchanges: [], exchangesOmitted: 0, tried: [], triedOmitted: 0, transmitted: { attachments: 0 } } as never });
    expect(note).toContain("une citation de fiche est introuvable");
    expect(note).toContain("La vérification est illisible pour déterminer si la réponse peut être envoyée");
    expect(note).not.toContain("excerpt");
  });

  it("ancien dossier stocké avec repeated_failure (no real reason recorded) → read without error, the report as on the base", () => {
    expect(handoffNoticeTrigger(handedSnapshot, journal(brainRefusal()))).toMatchObject({ ok: true, reason: "decision_refused", report: { missingInformation: [] } });
  });

  it("a malformed stored reason is ignored, never shown", () => {
    const events = journal(brainRefusal(), { codes: [], stage: "reponse" } as never);
    expect(handoffNoticeTrigger(handedSnapshot, events)).toMatchObject({ ok: true, report: { missingInformation: [] } });
  });

  it("one send only: a refused hand-over gives no customer reply, with or without the real reason", () => {
    for (const events of [journal(brainRefusal()), journal(brainRefusal(), REAL)]) {
      const stored = events[0]!.detail!.record as never;
      const draft = caseDecisionDraft("case-fictif", stored, [MAIL], undefined, ENV);
      expect(draft).toMatchObject({ reply: null, replyLimit: "no_reply" });
    }
  });

  it("fixed labels: the brain's codes, the notice codes and « inconnu » have a sentence; an unknown code is never written", () => {
    expect(refusalNoteReasons(["promise unsourced", "fact source invalid", "avis non valide", "inconnu", "un code libre"])).toEqual([
      "la réponse contient une promesse non vérifiée", "une information n’a pas de source valable", "l’avis de transfert au client n’a pas pu être validé", "le motif du refus n’a pas été enregistré"]);
  });
});

describe("release both ways: what one SHA stores, the other reads", () => {
  it("new → base: the record with the real reason passes the journal envelope and is read back (the envelope is the base's: decision is an open record)", () => {
    const record = caseInvestigationObservationRecord("in:m1", progressOf(brainRefusal()) as never, decisionOf(brainRefusal(), REAL) as never);
    expect(record).toMatchObject({ decision: { handoffRefusal: REAL } });
    const read = readCaseInvestigationProgress(journal(brainRefusal(), REAL), "in:m1");
    expect(read.state === "found" && read.record.decision).toMatchObject({ handoffRefusal: REAL });
    // The stored proposal is the base format: the strict contract re-validates it on any SHA.
    expect(caseDecisionProposalSchema.safeParse(read.state === "found" ? read.record.progress.proposal!.output : null).success).toBe(true);
  });

  it("base → new: an old record (no real reason) passes the same envelope and is read", () => {
    expect(() => caseInvestigationObservationRecord("in:m1", progressOf(brainRefusal()) as never, decisionOf(brainRefusal()) as never)).not.toThrow();
    expect(readCaseInvestigationProgress(journal(brainRefusal()), "in:m1").state).toBe("found");
  });
});

describe("console: the real reason stays visible after the owner change", () => {
  const PAUSE = { level: "running", setting: null, invalid: false } as const;
  // After the transfer, a new fictional customer mail: the latest input is no longer the one of the decision that handed over.
  const LATER: CaseEvent = { ...MAIL, id: "m2", dedupeKey: "inbound:m2", caseVersion: 7, occurredAt: at(7), sourceRef: { type: "email", id: "m2" }, createdAt: at(7) };
  const detailOf = (events: CaseEvent[]) => buildCasePilotView({ snapshot: { ...handedSnapshot, version: 7, admission: null } as unknown as CaseSnapshot, events, timers: [], pause: PAUSE as never, now: new Date(at(8)) })
    .waits.find(wait => /Équipe requise|Transféré/.test(wait.label))?.detail;

  it("right after the transfer, and after a later mail, the detail names the real reason read on the transfer's own record", () => {
    expect(detailOf(journal(brainRefusal(), REAL))).toBe("Motif repeated_failure (motif réel : excerpt_not_found, jugement invalide : verdict, étape reponse)");
    expect(detailOf([MAIL, ...journal(brainRefusal(), REAL), LATER])).toBe("Motif repeated_failure (motif réel : excerpt_not_found, jugement invalide : verdict, étape reponse)");
  });

  it("an old record: the detail as on the base", () => {
    expect(detailOf([MAIL, ...journal(brainRefusal()), LATER])).toBe("Motif repeated_failure");
  });
});

describe("final HubSpot note after two unreadable drafts (output_json_invalid)", () => {
  const SUMMARY = { problem: { text: "", source: "none" }, exchanges: [], exchangesOmitted: 0, tried: [], triedOmitted: 0, transmitted: { attachments: 0 } } as never;

  it("the provider's real reason reaches the note in fixed words, never the raw code", async () => {
    const { proposal, refusal } = await run({ understand: { output: READING }, decide: { fail: "output_json_invalid:unbalanced" } });
    expect(handoffOf(proposal)).toBe("repeated_failure");
    expect(refusal).toEqual({ codes: ["output_json_invalid:unbalanced"], stage: "redaction" });
    const trigger = handoffNoticeTrigger(handedSnapshot, journal(proposal, refusal));
    if (!trigger.ok) throw Error("no trigger");
    const note = handoffNoteText({ reason: trigger.reason, need: trigger.report.need, expectedIntervention: trigger.report.expectedIntervention,
      missingInformation: trigger.report.missingInformation, summary: SUMMARY });
    expect(note.split("\n")).toContain("la réponse rédigée est illisible.");
    expect(note).not.toContain("Je préfère laisser l'équipe reprendre ce message.");
    expect(note).not.toMatch(/output|json|unbalanced/i);
  });

  it("every closed code of the brain has a fixed sentence: the output family and the codes that had none", () => {
    expect(refusalNoteReasons(["output json invalid", "output json invalid:empty", "output json invalid:unbalanced"])).toEqual(["la réponse rédigée est illisible"]);
    expect(refusalNoteReasons(["fact sentence missing", "third party named", "kernel in reply", "verdict invalide", "non conforme"])).toEqual([
      "la formulation du fait cité n’a pas été retrouvée dans la réponse", "la réponse cite un autre service sans source", "la réponse mentionne un sujet sensible",
      "la vérification de la réponse est illisible", "la relecture a jugé la réponse non conforme"]);
    expect(refusalNoteReasons(["output json invalidé"])).toEqual([]);
  });

  // Review probe: two historical codes whose old detection fired on a mere mention (a refund passed on to the team) or on a reworded fact.
  // The final note says what was detected, never more.
  it.each([
    ["a mere mention of a refund (kernel_in_reply)", "kernel_in_reply", "la réponse mentionne un sujet sensible.", /annonce|action sensible sur le compte/u],
    ["a reworded fact (fact_sentence_missing)", "fact_sentence_missing", "la formulation du fait cité n’a pas été retrouvée dans la réponse.", /n’apparaît pas/u],
  ])("final note on a stored refusal for %s: the cautious sentence, never a stronger claim", (_name, code, sentence, stronger) => {
    const plain = brainRefusal(), action = plain.nextAction.kind === "handoff" ? plain.nextAction : null;
    const proposal = { ...plain, nextAction: { ...action!, report: { ...action!.report, expectedIntervention: "À définir par l'équipe." } } };
    const trigger = handoffNoticeTrigger(handedSnapshot, journal(proposal, { codes: [code], stage: "reponse" }));
    if (!trigger.ok) throw Error("no trigger");
    const note = handoffNoteText({ reason: trigger.reason, need: trigger.report.need, expectedIntervention: trigger.report.expectedIntervention,
      missingInformation: trigger.report.missingInformation, summary: SUMMARY });
    expect(note.split("\n")).toContain(sentence);
    expect(note).not.toMatch(stronger);
    expect(note).not.toContain("Je préfère laisser l'équipe reprendre ce message.");
  });
});
