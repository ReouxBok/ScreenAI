import { describe, expect, it } from "vitest";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION, type CaseEvent, type CaseSnapshot } from "../case-types";
import { buildCaseCustomerAttachments, SAV_CASE_ATTACHMENT_LIMITS, withCaseCustomerAttachments } from "../investigation-customer-attachments";
import { buildCaseCustomerContext, type CaseCustomerContext } from "../investigation-customer-context";
import type { CaseInvestigationModelRequest } from "../investigation-runner";
import { caseDecisionProposalSchema } from "../decision-contract";
import { SAV_SMART_MAX_MODEL_CALLS, type SmartTurnResult } from "./smart-agent";
import { grantSmartCaseAttachments } from "./smart-attachments";
import { smartCaseDecisionProvider } from "./smart-case-provider";
import { smartJudgeFormatOnly, smartJudgeFormatRetryEnabled } from "./smart-judge-format";
import { SMART_CONFORME, smartReading, smartScriptedModel, type SmartScript } from "./smart-test-doubles";

/*
 * SAV-241 (prod 11-17/12, read only): an unreadable or missing judgement sent good drafts to the team as « refusés ». Three causes, one test family each:
 *   - the hand-over notice's judge was never told the values of `verdict` (« jugement invalide : verdict / problems »);
 *   - the reply's judge wrote only `verdict` and `problems` (« jugement absent : completeness / announcedTransfers / ... »), or an unreadable JSON;
 *   - the reading saw the files but wrote no `providedInformation` (« jugement absent : providedInformation » at EVERY counter-read).
 * `SAV_V2_JUDGE_FORMAT_RETRY=on`: asked once more with a format reminder, within the call budget, never counted as a refusal. Off: main exactly.
 * Entirely fictional data (public repository).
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
const withScreenshot = (context: CaseCustomerContext) => grantSmartCaseAttachments(withCaseCustomerAttachments(context, buildCaseCustomerAttachments([{ message: "latest",
  filename: "capture.png", mimeType: "image/png", size: 4096, reading: { status: "analyzed", text: "Erreur fictive E-123", uncertainties: [] },
  media: { ok: true, value: { mimeType: "image/png", bytes: Buffer.from("fausse-image"), hash: "h1", pages: null } } }])), true);
const FIT = { model: "gemini-3.6-flash", mediaTokens: 3 * SAV_CASE_ATTACHMENT_LIMITS.imageTokens,
  budget: { reserveMicroUsd: 10_000_000, maxOutputTokens: 1_024, cost: (usage: { inputTokens: number; outputTokens: number } | null) => usage ? usage.inputTokens + usage.outputTokens : 10_000_000 } };

const ON = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on", SAV_V2_JUDGE_FORMAT_RETRY: "on" } as const;
const OFF = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on" } as const;
type Options = Readonly<{ screenshot?: boolean; refusalsUsed?: number; text?: string }>;
const run = async (env: Readonly<Record<string, string>>, script: SmartScript, options: Options = {}) => {
  const scripted = smartScriptedModel(script);
  let turn: SmartTurnResult | null = null;
  const provider = smartCaseDecisionProvider({ model: scripted.model, env: () => env, now: () => new Date("2026-01-15T09:00:00Z"), maxInputBytes: () => 120_000,
    observe: result => { turn = result; }, ...(options.screenshot ? { attachmentFit: () => FIT } : {}) });
  const context = textContext(options.text ?? "Ma boîte mail ne se connecte plus à Limova.");
  const answer = await provider({
    purpose: "decision", caseId: "case-fictif", caseVersion: 2, inputKey: "in:m1", call: 1, subjectKey: "s", callKey: "s:call1", caseBudgetKey: "sav-case:case-fictif",
    snapshot: SNAPSHOT, events: [MAIL], knowledge: [CARD], feedback: [], closure: [],
    coverage: [{ requestId: "r1", family: "other", status: "covered", knowledge: [{ knowledgeId: CARD.id, contentVersionId: CARD.contentVersionId }], limitations: [] }],
    customerContext: options.screenshot ? withScreenshot(context) : context, ...(options.refusalsUsed !== undefined ? { refusalsUsed: options.refusalsUsed } : {}),
  } satisfies CaseInvestigationModelRequest);
  const result = turn as SmartTurnResult | null;
  if (!result) throw Error("no turn observed");
  if (answer.result.status !== "ok") throw Object.assign(Error("no proposal"), { result: answer.result, turn: result, calls: scripted.calls });
  return { proposal: caseDecisionProposalSchema.parse(answer.result.output), refusal: answer.result.handoffRefusal, turn: result, calls: scripted.calls };
};

const READING = smartReading({ needs: [{ id: "n1", ask: "connecter sa boîte mail", alreadyDone: [], theme: "boite mail", search: "connecter boîte mail", requestIds: ["r1"] }], transferThanks: false });
const REPLY = "Bonjour,\n\nOuvrez Intégrations puis choisissez votre fournisseur de messagerie.\n\nBelle journée.";
const ANSWER = { outcome: "reply", reply: REPLY, teamNote: null, handoffReason: null, coverage: [{ needId: "n1", status: "answered" }],
  facts: [{ sentence: "Ouvrez Intégrations.", needId: "n1", type: "fait_limova", sourceKind: "fiche", cardId: "fiche-boite-mail", version: "v1",
    excerpt: "Ouvrez Intégrations puis choisissez votre fournisseur de messagerie" }] };
/** What the production judge wrote in 10 to 46 tokens: only the two fields of the base prompt's format. */
const MINIMAL = { verdict: "conforme", problems: [] };
const NOTICE = { reply: "Bonjour,\n\nNotre équipe reprend votre demande." };
const NOTICE_OK = { verdict: "conforme", problems: [], completeness: "complete" };
/** A value outside the list (the notice judge was never told `conforme` / `non_conforme`). */
const NOTICE_INVALID = { verdict: "valide", problems: [], completeness: "complete" };
/** A turn that ends without a proposal (deadline: main replays it later): its result and turn, for the assertions. */
const noProposal = async (pending: Promise<unknown>) => {
  const error: unknown = await pending.then(() => null, (thrown: unknown) => thrown);
  if (!(error instanceof Error) || !("turn" in error) || !("calls" in error) || !("result" in error)) throw Error("a proposal was made");
  return { turn: error.turn as SmartTurnResult, calls: error.calls as ReadonlyArray<{ kind: string }>, result: error.result };
};
const kinds = (calls: ReadonlyArray<{ kind: string }>) => calls.map(call => call.kind);

describe("SAV-241: the format of a judgement is never a refusal of the reply", () => {
  it("the switch is exactly « on »", () => {
    expect(smartJudgeFormatRetryEnabled({ SAV_V2_JUDGE_FORMAT_RETRY: "on" })).toBe(true);
    for (const value of [undefined, "", "ON", "true", "off", "shadow"]) expect(smartJudgeFormatRetryEnabled({ SAV_V2_JUDGE_FORMAT_RETRY: value })).toBe(false);
  });

  it("only the judge's own fields are format problems; a content code or the reading's field never is", () => {
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : verdict" }, { code: "jugement absent : completeness" }])).toBe(true);
    expect(smartJudgeFormatOnly([{ code: "jugement absent : announcedTransfers" }, { code: "jugement absent : asksForProvidedInformation" }, { code: "jugement invalide : problems" }])).toBe(true);
    expect(smartJudgeFormatOnly([])).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement absent : completeness" }, { code: "unlisted_claim" }])).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement absent : providedInformation" }])).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement absent : transferThanks" }])).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : problems" }], { verdict: "non_conforme", problems: [] })).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : verdict" }], { verdict: " NON-conforme " })).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : verdict" }], { verdict: "valide" })).toBe(true);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : verdict" }], { verdict: "valide", problems: [] })).toBe(true);
    expect(smartJudgeFormatOnly([{ code: "jugement absent : verdict" }], { problems: [{ code: "promise", sentence: "x" }] })).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : verdict" }, { code: "jugement invalide : problems" }], { verdict: "valide", problems: ["un conseil"] })).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : problems" }], { verdict: "conforme", problems: "un conseil" })).toBe(false);
    expect(smartJudgeFormatOnly([{ code: "jugement invalide : problems" }], { verdict: "conforme", problems: { code: "promise" } })).toBe(false);
  });
});

describe("hand-over notice (« l'équipe reprend »): verdict outside the list", () => {
  const script = (verify: SmartScript["verify"], reverify: SmartScript["reverify"] = verify): SmartScript => ({
    understand: { output: smartReading({ wantsHuman: true }) }, correct: { output: NOTICE }, verify, reverify });

  it("on: the prompt gives the exact format, and an unreadable verdict is asked once more: the notice goes out, no refusal", async () => {
    const { proposal, refusal, turn, calls } = await run(ON, script([{ output: NOTICE_INVALID }, { output: NOTICE_OK }]));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "verify"]);
    expect(calls[2]!.system).toContain('"verdict":"conforme|non_conforme"');
    expect(calls[3]!.system).toContain("RAPPEL DE FORMAT");
    expect(calls[3]!.payload).toEqual(calls[2]!.payload);
    expect(refusal).toBeUndefined();
    expect(proposal.nextAction.kind).toBe("handoff");
    expect(proposal.reply?.text).toContain("Notre équipe reprend votre demande.");
    expect(turn.reasons).toContain("avis:format_retry");
    expect(turn.refusalsUsed).toBe(0);
  });

  it("off: main exactly (no format line, refused twice on the verdict field, no notice)", async () => {
    const { proposal, refusal, calls } = await run(OFF, script({ output: NOTICE_INVALID }));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "correct", "reverify"]);
    for (const call of calls) expect(call.system).not.toMatch(/RAPPEL DE FORMAT|"verdict":"conforme\|non_conforme"/);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement invalide : verdict"], stage: "avis_transfert" });
  });

  it("on, a readable « non_conforme » with `problems` written as words is a judgement: never re-asked, refused as main (Astra P1)", async () => {
    const words = { verdict: "non_conforme", problems: ["un conseil"], completeness: "complete" };
    const on = await run(ON, script([{ output: words }, { output: NOTICE_OK }], { output: words }));
    const off = await run(OFF, script({ output: words }));
    expect(kinds(on.calls)).toEqual(["understand", "correct", "verify", "correct", "reverify"]);
    expect(on.proposal.reply).toBeUndefined();
    expect(on.refusal).toEqual(off.refusal);
    expect(on.refusal).toEqual({ codes: ["jugement invalide : problems"], stage: "avis_transfert" });
    expect(on.turn.reasons.some(reason => reason.includes("format_retry"))).toBe(false);
  });

  for (const [name, listed] of [
    ["no verdict, a problem listed", { problems: [{ code: "promise", sentence: "Notre équipe reprend votre demande." }], completeness: "complete" }],
    ["a verdict outside the list with a problem written as a word", { verdict: "valide", problems: ["un conseil"], completeness: "complete" }],
  ] as const) {
    it(`on, ${name}: a judgement, never re-asked, refused as main`, async () => {
      const on = await run(ON, script([{ output: listed }, { output: NOTICE_OK }], { output: listed }));
      const off = await run(OFF, script({ output: listed }));
      expect(kinds(on.calls)).toEqual(kinds(off.calls));
      expect(on.proposal.reply).toBeUndefined();
      expect(on.refusal).toEqual(off.refusal);
      expect(on.turn.reasons.some(reason => reason.includes("format_retry"))).toBe(false);
    });
  }

  it("on, « Non conforme » written with a space and an empty list: still a judgement, never re-asked", async () => {
    const spaced = { verdict: "Non conforme", problems: [], completeness: "complete" };
    const { proposal, calls } = await run(ON, script([{ output: spaced }, { output: NOTICE_OK }], { output: spaced }));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
  });

  it("on, the re-ask runs out of time: the turn ends on the deadline as main does, not on a refusal code (Astra P2)", async () => {
    const { turn, calls } = await noProposal(run(ON, script([{ output: NOTICE_INVALID }, { deadline: true }])));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "verify"]);
    expect(turn.outcome).toBe("failed");
    expect(turn.reasons).toContain("verify:deadline");
  });

  it("on, still unreadable after the re-ask: refused as today (same codes), the reason says it, the call budget holds", async () => {
    const { proposal, refusal, turn, calls } = await run(ON, script({ output: NOTICE_INVALID }));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "verify", "correct", "reverify", "reverify"]);
    expect(calls.length).toBeLessThanOrEqual(SAV_SMART_MAX_MODEL_CALLS);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement invalide : verdict"], stage: "avis_transfert" });
    expect(turn.reasons).toContain("avis:format_retry_failed");
  });

  it("on, a real content problem is never re-asked: refused as today", async () => {
    const refused = { verdict: "non_conforme", problems: [{ code: "promise", sentence: "Notre équipe reprend votre demande." }], completeness: "complete" };
    const { proposal, refusal, calls } = await run(ON, script({ output: refused }));
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["promise"], stage: "avis_transfert" });
  });

  it("old stock: a case whose first notice was refused by main (refusalsUsed 1) is taken by the new code, the re-ask fits, the notice goes out", async () => {
    const { proposal, refusal, calls, turn } = await run(ON, script([{ output: NOTICE_INVALID }, { output: NOTICE_OK }]), { refusalsUsed: 1 });
    expect(kinds(calls)).toEqual(["understand", "correct", "verify", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.reply?.text).toContain("Notre équipe reprend votre demande.");
    expect(turn.refusalsUsed).toBe(1);
  });
});

describe("the reply's counter-read: missing fields or unreadable JSON", () => {
  const script = (verify: SmartScript["verify"], reverify: SmartScript["reverify"] = { output: SMART_CONFORME }): SmartScript => ({
    understand: { output: READING }, decide: { output: ANSWER }, verify, correct: { output: ANSWER }, reverify });

  it("on: a judge that wrote only verdict and problems is asked once more and the good reply goes out, not counted as a refusal", async () => {
    const { proposal, refusal, turn, calls } = await run(ON, script([{ output: MINIMAL }, { output: SMART_CONFORME }]));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify"]);
    expect(calls[3]!.system.startsWith(calls[2]!.system)).toBe(true);
    expect(calls[3]!.system).toContain('"announcedTransfers":["…"]');
    expect(refusal).toBeUndefined();
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
    expect(turn.reasons).toContain("verify:format_retry");
    expect(turn.refusalsUsed).toBe(0);
  });

  it("off: main exactly (refused, rewritten, refused again: the team without a mail)", async () => {
    const { proposal, refusal, calls } = await run(OFF, script({ output: MINIMAL }, { output: MINIMAL }));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement absent : completeness", "jugement absent : announcedTransfers"], stage: "reponse" });
  });

  it("on: an unreadable JSON answer of the judge is asked once more too", async () => {
    const { proposal, refusal, calls } = await run(ON, script([{ fail: "output_json_invalid:unbalanced" }, { output: SMART_CONFORME }]));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
  });

  it("on: the re-ask never turns a refusal into an acceptance (format then content problem: refused, rewritten as today)", async () => {
    const content = { ...SMART_CONFORME, verdict: "non_conforme", problems: [{ code: "unlisted_claim", sentence: "Ouvrez Intégrations." }] };
    const { calls, turn } = await run(ON, script([{ output: MINIMAL }, { output: content }]));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify", "correct", "reverify"]);
    expect(turn.verdicts.first?.problems.map(row => row.code)).toEqual(["unlisted_claim"]);
    expect(turn.corrected).toBe(true);
  });

  it("on: a readable « non_conforme » with an empty problem list is never re-asked: refused and rewritten as main (Astra P1)", async () => {
    const empty = { ...SMART_CONFORME, verdict: "non_conforme", problems: [] };
    const on = await run(ON, script([{ output: empty }, { output: SMART_CONFORME }], { output: empty }));
    const off = await run(OFF, script({ output: empty }, { output: empty }));
    expect(kinds(on.calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
    expect(on.calls).toEqual(off.calls);
    expect(on.proposal.reply).toBeUndefined();
    expect(on.refusal).toEqual(off.refusal);
    expect(on.refusal).toEqual({ codes: ["jugement invalide : problems"], stage: "reponse" });
  });

  for (const [name, listed] of [
    ["no verdict, a problem listed", { completeness: "complete", announcedTransfers: [], asksForProvidedInformation: false, problems: [{ code: "promise", sentence: "Ouvrez Intégrations." }] }],
    ["a verdict outside the list with a problem written as a word", { ...SMART_CONFORME, verdict: "valide", problems: ["un conseil"] }],
  ] as const) {
    it(`on, reply counter-read, ${name}: a judgement, never re-asked (verify and reverify), refused as main`, async () => {
      const on = await run(ON, script([{ output: listed }, { output: SMART_CONFORME }], [{ output: listed }, { output: SMART_CONFORME }]));
      const off = await run(OFF, script({ output: listed }, { output: listed }));
      expect(kinds(on.calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
      expect(on.calls).toEqual(off.calls);
      expect(on.proposal.reply).toBeUndefined();
      expect(on.refusal).toEqual(off.refusal);
    });
  }

  it("on: the same at the second counter-read (reverify): a readable « non_conforme » is never re-asked", async () => {
    const words = { ...SMART_CONFORME, verdict: "non_conforme", problems: ["phrase sans source"] };
    const content = { ...SMART_CONFORME, verdict: "non_conforme", problems: [{ code: "unlisted_claim", sentence: "Ouvrez Intégrations." }] };
    const { calls, proposal, refusal } = await run(ON, script({ output: content }, [{ output: words }, { output: SMART_CONFORME }]));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement invalide : problems"], stage: "reponse" });
  });

  it("on: the re-ask of the reply's judge runs out of time: interrupted on verify:deadline as main, never a refusal (Astra P2)", async () => {
    const { turn, calls, result } = await noProposal(run(ON, script([{ output: MINIMAL }, { deadline: true }])));
    expect(result).toMatchObject({ status: "failed" });
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify"]);
    expect(turn.outcome).toBe("interrupted");
    expect(turn.reasons).toContain("verify:deadline");
    expect(turn.refusalsUsed).toBe(0);
  });

  it("on: a content problem mixed with missing fields is not re-asked (it is a refusal)", async () => {
    const mixed = { verdict: "non_conforme", problems: [{ code: "unlisted_claim", sentence: "Ouvrez Intégrations." }] };
    const { calls, turn } = await run(ON, script({ output: mixed }, { output: mixed }));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
    expect(turn.reasons.some(reason => reason.includes("format_retry"))).toBe(false);
  });

  it("on: an unknown verdict value is never read as « conforme »: still unreadable after the re-ask, refused as today", async () => {
    const odd = { ...SMART_CONFORME, verdict: "ok" };
    const { proposal, refusal, turn, calls } = await run(ON, script({ output: odd }, { output: odd }));
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify", "correct", "reverify", "reverify"]);
    expect(calls.length).toBeLessThanOrEqual(SAV_SMART_MAX_MODEL_CALLS);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement invalide : verdict"], stage: "reponse" });
    expect(turn.reasons).toEqual(expect.arrayContaining(["verify:format_retry_failed", "reverify:format_retry_failed"]));
  });

  it("on: the budget holds: after three decide passes, no re-ask that would leave no room for the correction", async () => {
    const tools = { output: { thinking: "", action: "tools", calls: [{ id: "t1", tool: "chercher_fiches", needId: "n1", args: { query: "boîte mail" } }] } };
    const { calls, turn } = await run(ON, { understand: { output: READING }, decide: [tools, tools, { output: ANSWER }], verify: { output: MINIMAL },
      correct: { output: ANSWER }, reverify: { output: MINIMAL } });
    expect(kinds(calls).filter(kind => kind === "decide")).toHaveLength(3);
    expect(kinds(calls).slice(-3)).toEqual(["verify", "correct", "reverify"]);
    expect(calls.length).toBeLessThanOrEqual(SAV_SMART_MAX_MODEL_CALLS);
    expect(turn.reasons).toEqual(expect.arrayContaining(["verify:format_retry_skipped", "reverify:format_retry_skipped"]));
  });

  it("old stock: a case whose first draft was refused by main (refusalsUsed 1) is taken by the new code and its reply goes out", async () => {
    const { proposal, refusal, calls } = await run(ON, script([{ output: MINIMAL }, { output: SMART_CONFORME }]), { refusalsUsed: 1 });
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "verify"]);
    expect(refusal).toBeUndefined();
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
  });
});

describe("the reading saw the files but wrote no providedInformation", () => {
  const VERIFY_FILES = { ...SMART_CONFORME, asksForProvidedInformation: false };
  const script = (retry: SmartScript["understand"]): SmartScript => ({ understand: retry, decide: { output: ANSWER }, verify: { output: VERIFY_FILES },
    correct: { output: ANSWER }, reverify: { output: VERIFY_FILES } });
  const PROVIDED = { providedInformation: [{ id: "pj1", information: "Erreur fictive E-123" }] };

  it("on: asked once (files again) before the first counter-read; the judge then gets it and the reply goes out", async () => {
    const { proposal, refusal, turn, calls } = await run(ON, script([{ output: READING }, { output: PROVIDED }]), { screenshot: true, text: "Voici la capture de l'erreur." });
    expect(kinds(calls)).toEqual(["understand", "decide", "understand", "verify"]);
    expect(calls[2]!.system).toContain('{"providedInformation":[{"id":"…","information":"…"}]}');
    expect(calls[3]!.payload).toMatchObject(PROVIDED);
    expect(refusal).toBeUndefined();
    expect(proposal.reply?.text).toContain("Ouvrez Intégrations");
    expect(turn.reasons).toContain("understand:provided_information_retry");
  });

  it("off: main exactly (both drafts refused on « jugement absent : providedInformation »)", async () => {
    const { proposal, refusal, calls } = await run(OFF, script({ output: READING }), { screenshot: true, text: "Voici la capture de l'erreur." });
    expect(kinds(calls)).toEqual(["understand", "decide", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement absent : providedInformation"], stage: "reponse" });
  });

  it("on, still absent after its re-ask: refused as today, and the judge is not re-asked for a field it cannot give", async () => {
    const { proposal, refusal, turn, calls } = await run(ON, script({ output: READING }), { screenshot: true, text: "Voici la capture de l'erreur." });
    expect(kinds(calls)).toEqual(["understand", "decide", "understand", "verify", "correct", "reverify"]);
    expect(proposal.reply).toBeUndefined();
    expect(refusal).toEqual({ codes: ["jugement absent : providedInformation"], stage: "reponse" });
    expect(turn.reasons).toContain("understand:provided_information_retry_failed");
  });
});

describe("unchanged with the switch on", () => {
  it("a readable judgement: the same calls, prompts and payloads as off", async () => {
    const script: SmartScript = { understand: { output: READING }, decide: { output: ANSWER }, verify: { output: SMART_CONFORME } };
    const on = await run(ON, script), off = await run(OFF, script);
    expect(on.calls).toEqual(off.calls);
    expect(on.proposal).toEqual(off.proposal);
    expect(on.turn.reasons).toEqual(off.turn.reasons);
  });

  it("a cancellation request still goes to the team at the reading, no re-ask, no other call", async () => {
    const sensitive = smartReading({ sensitive: "yes", sensitiveFamilies: ["cancellation"], sensible: { famille: "resiliation", preuve: "résilier" } });
    const on = await run(ON, { understand: { output: sensitive } }), off = await run(OFF, { understand: { output: sensitive } });
    expect(kinds(on.calls)).toEqual(["understand"]);
    expect(on.calls).toEqual(off.calls);
    expect(on.proposal).toEqual(off.proposal);
    expect(on.proposal.nextAction.kind).toBe("handoff");
  });

  it("without autonomy the switch is not read: the turn is main's", async () => {
    const script: SmartScript = { understand: { output: READING }, decide: { output: ANSWER }, verify: { output: MINIMAL }, correct: { output: ANSWER }, reverify: { output: MINIMAL } };
    const on = await run({ SAV_V2_ENTRY_SMART: "on", SAV_V2_JUDGE_FORMAT_RETRY: "on" }, script), off = await run({ SAV_V2_ENTRY_SMART: "on" }, script);
    expect(on.calls).toEqual(off.calls);
    expect(on.proposal).toEqual(off.proposal);
  });
});
