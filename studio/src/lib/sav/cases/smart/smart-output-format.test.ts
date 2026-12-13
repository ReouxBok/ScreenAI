import { describe, expect, it } from "vitest";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION, type CaseEvent, type CaseSnapshot } from "../case-types";
import { buildCaseCustomerAttachments, SAV_CASE_ATTACHMENT_LIMITS, withCaseCustomerAttachments } from "../investigation-customer-attachments";
import { buildCaseCustomerContext, type CaseCustomerContext } from "../investigation-customer-context";
import type { CaseInvestigationModelRequest } from "../investigation-runner";
import { caseDecisionProposalSchema } from "../decision-contract";
import type { SmartModelPort } from "./smart-model";
import { grantSmartCaseAttachments } from "./smart-attachments";
import { smartCaseDecisionProvider } from "./smart-case-provider";
import { SMART_CONFORME, smartReading, smartScriptedModel, type SmartScript } from "./smart-test-doubles";

/*
 * 09/12 (prod 08-09/12, 19 cases `repeated_failure`, 6 of them for this reason alone): the counter-read answered `{"verdict":"conforme","problems":[]}`
 * (19 output tokens, finish STOP) twice, the server read « jugement absent : completeness / announcedTransfers » and refused a good reply. Cause: the
 * fixed prompts end with an explicit JSON output format, and the fields the server requires were asked only in a sentence after it.
 * The model below behaves like the production model did: it writes ONLY the fields named in a JSON output format of its system prompt
 * (`"field":`). Entirely fictional data (public repository).
 */

const CARD = { id: "fiche-boite-mail", contentVersionId: "v1", title: "Connecter sa boîte mail", source: "fixture", verifiedAt: "2026-01-10T00:00:00Z", semanticScore: null,
  content: "Ouvrez Intégrations puis choisissez votre fournisseur de messagerie.", resolution: { steps: ["Ouvrir Intégrations"] },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } } as SavRetrievalCandidate;
const at = (minute: number) => `2026-01-15T08:${String(minute).padStart(2, "0")}:00Z`;
const SNAPSHOT = { contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: "case-fictif", ticketId: "9001", threadIds: ["th-fictif"], version: 2, owner: "agent",
  phase: "queued", sensitivity: "none", createdAt: at(0), updatedAt: at(0), admissionInputVersion: 1, admission: { admission: "smart_support", qualification: { requests: [] } },
  body: { ...emptyCaseBody(), openRequests: [{ id: "r1", family: "other", status: "open", openedAt: at(0) }] } } as unknown as CaseSnapshot;
const MAIL: CaseEvent = { id: "m1", caseId: "case-fictif", kind: "inbound_confirmed", dedupeKey: "inbound:m1", caseVersion: 1, direction: "customer_inbound", occurredAt: at(1),
  sourceRef: { type: "email", id: "m1" }, detail: null, createdAt: at(1) };
const textContext = (text: string) => buildCaseCustomerContext({ latestMessageId: "m1", strictLatestMessage: true, crm: { status: "missing", reason: "crm_not_recorded" },
  messages: [{ id: "m1", gmailMessageId: "m1", at: at(1), direction: "inbound", subject: "Boîte mail", text, completeBody: true }] });
/** One admitted fictional screenshot, read by V1 and granted to the smart brain (as the reader does with the images switch on). */
const withScreenshot = (context: CaseCustomerContext) => grantSmartCaseAttachments(withCaseCustomerAttachments(context, buildCaseCustomerAttachments([{ message: "latest",
  filename: "capture.png", mimeType: "image/png", size: 4096, reading: { status: "analyzed", text: "Erreur fictive E-123", uncertainties: [] },
  media: { ok: true, value: { mimeType: "image/png", bytes: Buffer.from("fausse-image"), hash: "h1", pages: null } } }])), true);
const FIT = { model: "gemini-3.6-flash", mediaTokens: 3 * SAV_CASE_ATTACHMENT_LIMITS.imageTokens,
  budget: { reserveMicroUsd: 10_000_000, maxOutputTokens: 1_024, cost: (usage: { inputTokens: number; outputTokens: number } | null) => usage ? usage.inputTokens + usage.outputTokens : 10_000_000 } };
const request = (text: string, screenshot = false): CaseInvestigationModelRequest => ({
  purpose: "decision", caseId: "case-fictif", caseVersion: 2, inputKey: "in:m1", call: 1, subjectKey: "s", callKey: "s:call1", caseBudgetKey: "sav-case:case-fictif",
  snapshot: SNAPSHOT, events: [MAIL], knowledge: [CARD],
  coverage: [{ requestId: "r1", family: "other", status: "covered", knowledge: [{ knowledgeId: CARD.id, contentVersionId: CARD.contentVersionId }], limitations: [] }], feedback: [], closure: [],
  customerContext: screenshot ? withScreenshot(textContext(text)) : textContext(text),
});

/** Fields the production model left out when no JSON output format of the prompt named them. */
const FORMAT_ONLY = ["completeness", "announcedTransfers", "asksForProvidedInformation", "transferThanks", "providedInformation"];
const formatFollowing = (script: SmartScript) => {
  const scripted = smartScriptedModel(script);
  const model: SmartModelPort = async call => {
    const result = await scripted.model(call);
    if (result.status !== "ok" || !result.output || typeof result.output !== "object") return result;
    const kept = Object.entries(result.output).filter(([key]) => !FORMAT_ONLY.includes(key) || call.system.includes(`"${key}":`));
    return { ...result, output: Object.fromEntries(kept) };
  };
  return { model, calls: scripted.calls };
};
const run = async (env: Record<string, string>, script: SmartScript, text = "Ma boîte mail ne se connecte plus à Limova.", screenshot = false) => {
  const scripted = formatFollowing(script);
  const provider = smartCaseDecisionProvider({ model: scripted.model, env: () => env, now: () => new Date("2026-01-15T09:00:00Z"), maxInputBytes: () => 120_000,
    ...(screenshot ? { attachmentFit: () => FIT } : {}) });
  const answer = await provider(request(text, screenshot));
  if (answer.result.status !== "ok") throw Error(`no proposal: ${JSON.stringify(answer.result)}`);
  return { proposal: caseDecisionProposalSchema.parse(answer.result.output), refusal: answer.result.handoffRefusal, calls: scripted.calls };
};

const AUTONOMY = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on" } as const;
const READING = smartReading({ needs: [{ id: "n1", ask: "connecter sa boîte mail", alreadyDone: [], theme: "boite mail", search: "connecter boîte mail", requestIds: ["r1"] }], transferThanks: false });
const REPLY = "Bonjour,\n\nOuvrez Intégrations puis choisissez votre fournisseur de messagerie.\n\nBelle journée.";
const ANSWER = { outcome: "reply", reply: REPLY, teamNote: null, handoffReason: null, coverage: [{ needId: "n1", status: "answered" }],
  facts: [{ sentence: "Ouvrez Intégrations.", needId: "n1", type: "fait_limova", sourceKind: "fiche", cardId: "fiche-boite-mail", version: "v1",
    excerpt: "Ouvrez Intégrations puis choisissez votre fournisseur de messagerie" }] };

describe("every field the server requires is named in the call's output format", () => {
  it("a good sourced reply is not refused when the counter-read writes only what its format names", async () => {
    const { proposal, refusal, calls } = await run(AUTONOMY, { understand: { output: READING }, decide: { output: ANSWER },
      verify: { output: SMART_CONFORME }, correct: { output: ANSWER }, reverify: { output: SMART_CONFORME } });
    expect(calls.map(call => call.kind)).toEqual(["understand", "decide", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.nextAction.kind).not.toBe("handoff");
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
    const verify = calls.find(call => call.kind === "verify")!.system;
    expect(verify).toContain('"completeness":"complete|incomplete"');
    expect(verify).toContain('"announcedTransfers":');
  });

  it("with a screenshot read: providedInformation and asksForProvidedInformation are named in their formats too", async () => {
    const reading = { ...READING, providedInformation: [{ id: "pj1", information: "Erreur fictive E-123" }] };
    const { proposal, refusal, calls } = await run(AUTONOMY, { understand: { output: reading }, decide: { output: ANSWER },
      verify: { output: SMART_CONFORME }, correct: { output: ANSWER }, reverify: { output: SMART_CONFORME } }, "Voici la capture de l'erreur.", true);
    expect(calls.map(call => call.kind)).toEqual(["understand", "decide", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.nextAction.kind).not.toBe("handoff");
    expect(calls[0]!.system).toContain('"providedInformation":[');
    expect(calls.find(call => call.kind === "verify")!.system).toContain('"asksForProvidedInformation":true|false');
  });

  it("a mail without need: the reading's transferThanks is named in its format, so the turn waits instead of refusing", async () => {
    const { proposal, refusal, calls } = await run(AUTONOMY, { understand: { output: smartReading({ needs: [], transferThanks: false }) } }, "Merci beaucoup.");
    expect(calls.map(call => call.kind)).toEqual(["understand"]);
    expect(refusal).toBeUndefined();
    expect(proposal.nextAction.kind).not.toBe("handoff");
    expect(calls[0]!.system).toContain('"transferThanks":true|false');
  });

  it("transferThanks written null on a mail with needs is read as absent: the good reply is not refused", async () => {
    const { proposal, refusal, calls } = await run(AUTONOMY, { understand: { output: { ...READING, transferThanks: null } }, decide: { output: ANSWER },
      verify: { output: SMART_CONFORME }, correct: { output: ANSWER }, reverify: { output: SMART_CONFORME } });
    expect(calls.map(call => call.kind)).toEqual(["understand", "decide", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.nextAction.kind).not.toBe("handoff");
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
  });

  it("transferThanks written null on a mail without need is still refused at the reading (no draft)", async () => {
    const { proposal, refusal, calls } = await run(AUTONOMY, { understand: { output: smartReading({ needs: [], transferThanks: null }) } }, "Merci beaucoup.");
    expect(calls.map(call => call.kind)).toEqual(["understand"]);
    expect(proposal.nextAction.kind).toBe("handoff");
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement absent : transferThanks"], stage: "lecture" });
  });

  it("without autonomy, no prompt gets the closing format line (prompts unchanged)", async () => {
    const { calls } = await run({ SAV_V2_ENTRY_SMART: "on" }, { understand: { output: READING }, decide: { output: ANSWER }, verify: { output: SMART_CONFORME } });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.system).not.toContain("FORMAT DE SORTIE COMPLET");
  });
});
