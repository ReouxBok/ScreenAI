import { describe, expect, it } from "vitest";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION, type CaseEvent, type CaseSnapshot } from "../case-types";
import { buildCaseCustomerContext } from "../investigation-customer-context";
import type { CaseInvestigationModelRequest } from "../investigation-runner";
import { smartCaseDecisionProvider } from "./smart-case-provider";
import { smartServerChecks, type SmartCheckInput } from "./smart-checks";
import { smartAutonomyDecisionSchema, smartAutonomyReadingSchema } from "./smart-contract";
import { SMART_CONFORME, smartReading, smartScriptedModel, type SmartScript } from "./smart-test-doubles";

/*
 * 14/12 (prod): the customer sent exactly what the agent had asked for, and the agent's « merci, je transmets à l'équipe » was refused.
 *   1. URL + captures asked and sent: refused twice `excerpt_not_found` on the brain's own summary declared as a customer fact (« le client a fourni l'URL
 *      et des captures »), a sentence that is in no reply. Handed over `repeated_failure`, no acknowledgement sent.
 *   2. a phone number asked and sent: refused `diagnostic_evidence_missing` (no conversation link, no file); the correction then asked a new question.
 * FICTIONAL data only (public repository): invented names and numbers, addresses under exemple.invalid, no database, no network.
 */

const READING = smartAutonomyReadingSchema.parse(smartReading({ needs: [{ id: "n1", ask: "débloquer la création d'événements d'agenda", alreadyDone: [], theme: "agenda",
  search: "agenda événement bloqué", requestIds: ["r1"] }] }));
const LINK = "https://new.limova.ai/organizations/org-fictive/conversations/conv-fictive-7";
const CUSTOMER_1 = `Re: Agenda bloqué\nBonjour, voici l'URL de la conversation : ${LINK}\nJe joins deux captures de l'échange.`;
const CUSTOMER_2 = "Re: Erreur Facebook\n0600000000";
const handoff = (reply: string, facts: unknown[] = []) => smartAutonomyDecisionSchema.parse({
  outcome: "handoff", reply, handoffReason: "real_bug", coverage: [{ needId: "n1", status: "handed" }], facts,
  teamNote: { raison: "real_bug", besoin: "agenda bloqué", compris: "blocage à la création", verifie: [], essaye: [], hypotheses: [], prochaineVerification: "Lire la conversation.", ditAuClient: null },
  memory: { newFacts: [], hypotheses: [], trials: [], trialResults: [], question: null },
});
const clientFact = (excerpt: string) => ({ needId: "n1", type: "dit_par_le_client", sourceKind: "client", cardId: null, version: null, toolCallId: null, excerpt, sentence: excerpt });
const SUMMARY = "La cliente a fourni l'URL de la conversation et deux captures montrant le blocage.";
const ACK_1 = "Bonjour,\n\nMerci pour l'URL de la conversation et les captures.\n\nJ'ai transmis ces éléments à notre équipe technique.";
const ACK_2 = "Merci pour votre numéro. Je transmets votre dossier à notre équipe technique.";
const base = (decision: SmartCheckInput["decision"], customerText: string, extra: Partial<SmartCheckInput> = {}): SmartCheckInput =>
  ({ decision, reading: READING, customerText, sources: [], autonomy: true, investigateFirst: true, ...extra });
const FILES = [{ id: "pj1", reading: null }, { id: "pj2", reading: null }];

describe("cas 1 : le résumé de l'agent n'est pas une citation", () => {
  it("passage à l'équipe : un fait client introuvable mais absent de la réponse n'est plus refusé", () => {
    expect(smartServerChecks(base(handoff(ACK_1, [clientFact(SUMMARY)]), CUSTOMER_1, { files: FILES })).codes).toEqual([]);
  });
  it("une vraie citation inventée reprise dans la réponse reste refusée", () => {
    const invented = "j'ai déjà tout réinstallé hier soir";
    const reply = `${ACK_1}\n\nVous nous indiquez : « ${invented} ».`;
    expect(smartServerChecks(base(handoff(reply, [clientFact(invented)]), CUSTOMER_1, { files: FILES })).codes).toContain("excerpt_not_found");
  });
  it("une réponse ou une question avec un extrait client inventé reste refusée, comme avant", () => {
    for (const outcome of ["reply", "ask"] as const) {
      const decision = smartAutonomyDecisionSchema.parse({ ...handoff(ACK_1, [clientFact(SUMMARY)]), outcome, handoffReason: null, teamNote: null,
        coverage: [{ needId: "n1", status: outcome === "ask" ? "asked" : "answered" }], memory: { newFacts: [], hypotheses: [], trials: [], trialResults: [], question: outcome === "ask" ? "Laquelle ?" : null } });
      expect(smartServerChecks(base(decision, CUSTOMER_1, { files: FILES })).codes, outcome).toContain("excerpt_not_found");
    }
  });
  it("un délai non sourcé dans l'accusé de réception reste refusé", () => {
    for (const promise of ["L'équipe corrigera cela d'ici demain.", "Ce sera corrigé sous 24 h."]) {
      expect(smartServerChecks(base(handoff(`${ACK_1} ${promise}`, [clientFact(SUMMARY)]), CUSTOMER_1, { files: FILES })).codes, promise).toContain("promise_unsourced");
    }
  });
});

describe("cas 2 : le client a donné ce qu'on demandait", () => {
  it("après une réponse du client, un vrai bug sans URL ni capture peut être transmis", () => {
    expect(smartServerChecks(base(handoff(ACK_2), CUSTOMER_2, { customerAnswered: true })).codes).toEqual([]);
  });
  it("au premier contact (ou sans l'information), la règle est inchangée : URL et capture exigées", () => {
    expect(smartServerChecks(base(handoff(ACK_2), CUSTOMER_2)).codes).toContain("diagnostic_evidence_missing");
    expect(smartServerChecks(base(handoff(ACK_2), CUSTOMER_2, { customerAnswered: false })).codes).toContain("diagnostic_evidence_missing");
  });
  it("le reste des contrôles s'applique toujours après une réponse du client", () => {
    expect(smartServerChecks(base(handoff(`${ACK_2} Ce sera réglé d'ici demain.`), CUSTOMER_2, { customerAnswered: true })).codes).toContain("promise_unsourced");
    expect(smartServerChecks(base(handoff(`${ACK_2} J'ai réinitialisé votre accès.`), CUSTOMER_2, { customerAnswered: true })).codes).toContain("account_action_claimed");
  });
});

// The whole turn, through the provider, on a fictional case whose journal was written by the previous code (old stock: no new field, no new event).
const ON = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on", SAV_V2_SMART_INVESTIGATE_FIRST: "on" } as const;
const at = (minute: number) => `2026-12-14T08:${String(minute).padStart(2, "0")}:00Z`;
const snapshotAt = (version: number, questions: unknown[] = []) => ({ contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: "case-fictif", ticketId: "t-fictif", threadIds: ["th-fictif"], version,
  owner: "agent", phase: "queued", sensitivity: "none", createdAt: at(0), updatedAt: at(0), admissionInputVersion: 1, admission: { admission: "smart_support", qualification: { requests: [] } },
  body: { ...emptyCaseBody(), questions, openRequests: [{ id: "r1", family: "other", status: "open", openedAt: at(0) }] } }) as unknown as CaseSnapshot;
const event = (id: string, version: number, minute: number, direction: "customer_inbound" | "agent_outbound"): CaseEvent => ({ id, caseId: "case-fictif",
  kind: direction === "customer_inbound" ? "inbound_confirmed" : "outbound_observed", dedupeKey: `${direction}:${id}`, caseVersion: version, direction, occurredAt: at(minute),
  sourceRef: { type: "email", id }, detail: null, createdAt: at(minute) });
const QUESTION = "Pourriez-vous nous transmettre le numéro de téléphone avec lequel vous écrivez à l'assistant ?";
const requestOf = (events: CaseEvent[], questions: unknown[] = []): CaseInvestigationModelRequest => ({
  purpose: "decision", caseId: "case-fictif", caseVersion: 4, inputKey: `in:${events.filter(row => row.direction === "customer_inbound").at(-1)!.id}`, call: 1,
  subjectKey: "s", callKey: "s:call1", caseBudgetKey: "sav-case:case-fictif", snapshot: snapshotAt(4, questions), events, knowledge: [], coverage: null, feedback: [], closure: [],
  customerContext: buildCaseCustomerContext({ latestMessageId: "m2", strictLatestMessage: true, crm: { status: "missing", reason: "crm_not_recorded" }, messages: [
    { id: "m2", gmailMessageId: "m2", at: at(20), direction: "inbound", subject: "Erreur Facebook", text: "0600000000", completeBody: true },
    { id: "m1", gmailMessageId: "m1", at: at(1), direction: "inbound", subject: "Erreur Facebook", text: "L'assistant renvoie une erreur d'autorisation sur Facebook.", completeBody: true },
    { id: "o1", gmailMessageId: "o1", at: at(5), direction: "outbound", subject: "Erreur Facebook", text: QUESTION, completeBody: true }] }),
});
const run = async (script: SmartScript, request: CaseInvestigationModelRequest, env: Readonly<Record<string, string>> = ON) => {
  const scripted = smartScriptedModel(script);
  const provider = smartCaseDecisionProvider({ model: scripted.model, env: () => env, now: () => new Date("2026-12-14T09:00:00Z"), maxInputBytes: () => 120_000 });
  const answer = await provider(request);
  const output = answer.result.status === "ok" ? answer.result.output as { nextAction: { kind: string }; reply?: { text: string } } : null;
  return { kinds: scripted.calls.map(call => call.kind), output };
};
const TURN_READING = smartReading({ needs: [{ id: "n1", ask: "corriger l'erreur d'autorisation Facebook", alreadyDone: [], theme: "facebook", search: "erreur autorisation facebook", requestIds: ["r1"] }] });
const DECISION = { outcome: "handoff", reply: ACK_2, handoffReason: "real_bug", coverage: [{ needId: "n1", status: "handed" }], facts: [],
  teamNote: { raison: "real_bug", besoin: "erreur Facebook", compris: "le client a donné son numéro", verifie: [], essaye: [], hypotheses: [], prochaineVerification: "Vérifier le numéro.", ditAuClient: null } };
const NEW_QUESTION = { outcome: "ask", reply: "Pouvez-vous nous envoyer l'URL de la conversation ?", teamNote: null, handoffReason: null, coverage: [{ needId: "n1", status: "asked" }], facts: [],
  memory: { question: "URL de la conversation ?" } };
const SCRIPT: SmartScript = { understand: { output: TURN_READING }, decide: { output: DECISION }, verify: { output: SMART_CONFORME }, reverify: { output: SMART_CONFORME },
  correct: { output: NEW_QUESTION } };

describe("tour complet, ancien stock → nouveau code", () => {
  it("le client a répondu à notre question : l'accusé de réception part, sans correction ni nouvelle question", async () => {
    const { kinds, output } = await run(SCRIPT, requestOf([event("m1", 1, 1, "customer_inbound"), event("o1", 2, 5, "agent_outbound"), event("m2", 3, 20, "customer_inbound")]));
    expect(kinds).not.toContain("correct");
    expect(output?.nextAction.kind).toBe("handoff");
    expect(output?.reply?.text).toContain("Merci pour votre numéro");
  });
  it("sans l'enquête d'abord, une question déjà posée sur le dossier suffit (mémoire tirée du dossier)", async () => {
    const env = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on" };
    const events = [event("m1", 1, 1, "customer_inbound"), event("o1", 2, 5, "agent_outbound"), event("m2", 3, 20, "customer_inbound")];
    const asked = await run(SCRIPT, requestOf(events, [{ id: "q1", text: QUESTION, askedAt: at(5), answeredBy: null }]), env);
    expect(asked.kinds).not.toContain("correct");
  });
  it("premier contact sans URL ni capture : toujours refusé et corrigé, comme avant", async () => {
    const first = { ...requestOf([event("m1", 1, 1, "customer_inbound")]), caseVersion: 2, inputKey: "in:m1", snapshot: snapshotAt(2),
      customerContext: buildCaseCustomerContext({ latestMessageId: "m1", strictLatestMessage: true, crm: { status: "missing", reason: "crm_not_recorded" }, messages: [
        { id: "m1", gmailMessageId: "m1", at: at(1), direction: "inbound", subject: "Erreur Facebook", text: "L'assistant renvoie une erreur d'autorisation sur Facebook.", completeBody: true }] }) };
    const { kinds } = await run(SCRIPT, first);
    expect(kinds).toContain("correct");
  });
});
