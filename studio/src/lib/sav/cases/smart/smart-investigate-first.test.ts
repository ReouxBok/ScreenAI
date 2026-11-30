import { describe, expect, it } from "vitest";
import type { SavRetrievalCandidate } from "../../request-retrieval";
import { emptyCaseBody, SAV_CASE_CONTRACT_REVISION, type CaseEvent, type CaseSnapshot } from "../case-types";
import {
  buildCaseCustomerAttachments, SAV_CASE_ATTACHMENT_LIMITS, withCaseCustomerAttachments,
  type CaseCustomerAttachmentMedia, type CaseCustomerRawAttachment,
} from "../investigation-customer-attachments";
import { readCaseCustomerAttachments } from "../investigation-customer-attachments-reader";
import { buildCaseCustomerContext, type CaseCustomerContext } from "../investigation-customer-context";
import type { CaseInvestigationModelRequest } from "../investigation-runner";
import { SAV_SMART_FIRST_CONTACT_INSTRUCTION, SAV_SMART_QUALITY_REFUSAL_CODES, SAV_SMART_SAFE_QUESTION_PROMPT, SAV_SMART_SAFETY_REFUSAL_CODES, smartSafeQuestionFallback, smartSafetyRefusal } from "./smart-agent";
import { grantSmartCaseAttachments, SAV_SMART_INVENTORY_INSTRUCTION, type SmartFilesBudget } from "./smart-attachments";
import { smartCaseDecisionProvider, smartCustomerReplied } from "./smart-case-provider";
import { smartServerChecks } from "./smart-checks";
import { SAV_SMART_CHECK_CODES, SAV_SMART_COMMERCIAL_VERIFY_CODES, SAV_SMART_NO_REPEAT_VERIFY_CODE, smartAutonomyDecisionSchema, smartAutonomyReadingSchema } from "./smart-contract";
import type { SmartModelPort } from "./smart-model";
import { SMART_CONFORME, smartReading, smartScriptedModel, type SmartScript } from "./smart-test-doubles";
import { smartInvestigateFirstOn } from "./smart-switch";
import { smartTurnPrompts } from "./smart-no-repeat";

/*
 * 30/11 (`SAV_V2_SMART_INVESTIGATE_FIRST=on`): investigate before handing over. FICTIONAL data only (public repository): synthetic names, fake bytes,
 * addresses under exemple.invalid, no database, no key, no network. The first case replays, in fiction, the shape of the real case of 30/11: the customer
 * announces a screenshot, the only file is the GIF logo of the signature, the draft asks which mail service, and today it went to the team at once.
 */

const ON = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on", SAV_V2_SMART_INVESTIGATE_FIRST: "on" } as const;
const OFF = { SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_AUTONOMY: "on" } as const;

const CARD = { id: "fiche-boite-mail", contentVersionId: "v1", title: "Connecter sa boîte mail", source: "fixture", verifiedAt: "2026-11-20T00:00:00Z", semanticScore: null,
  content: "Ouvrez Intégrations puis choisissez votre fournisseur de messagerie.", resolution: { steps: ["Ouvrir Intégrations"] },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } } as SavRetrievalCandidate;
const at = (minute: number) => `2026-11-30T08:${String(minute).padStart(2, "0")}:00Z`;
const snapshotAt = (version: number) => ({ contractRevision: SAV_CASE_CONTRACT_REVISION, caseId: "case-fictif", ticketId: "t-fictif", threadIds: ["th-fictif"], version, owner: "agent",
  phase: "queued", sensitivity: "none", createdAt: at(0), updatedAt: at(0), admissionInputVersion: 1, admission: { admission: "smart_support" },
  body: { ...emptyCaseBody(), openRequests: [{ id: "r1", family: "other", status: "open", openedAt: at(0) }] } }) as unknown as CaseSnapshot;
const inbound = (id: string, version: number, minute: number): CaseEvent => ({ id, caseId: "case-fictif", kind: "inbound_confirmed", dedupeKey: `inbound:${id}`, caseVersion: version,
  direction: "customer_inbound", occurredAt: at(minute), sourceRef: { type: "email", id }, detail: null, createdAt: at(minute) });
const outbound = (id: string, version: number, minute: number): CaseEvent => ({ id, caseId: "case-fictif", kind: "outbound_observed", dedupeKey: `outbound:${id}`, caseVersion: version,
  direction: "agent_outbound", occurredAt: at(minute), sourceRef: { type: "email", id }, detail: null, createdAt: at(minute) });

const SUBJECT = "Boîte mail";
const ANNOUNCED = "Problème pour me connecter à ma boîte mail (voir copie écran en PJ)";
const contextOf = (latest: { id: string; minute: number; text: string }, earlier: Array<{ id: string; minute: number; text: string; direction: "inbound" | "outbound" }> = []) =>
  buildCaseCustomerContext({ latestMessageId: latest.id, strictLatestMessage: true, crm: { status: "missing", reason: "crm_not_recorded" },
    messages: [{ id: latest.id, gmailMessageId: latest.id, at: at(latest.minute), direction: "inbound", subject: SUBJECT, text: latest.text, completeBody: true },
      ...earlier.map(row => ({ id: row.id, gmailMessageId: row.id, at: at(row.minute), direction: row.direction, subject: SUBJECT, text: row.text, completeBody: true }))] });

const image = (hash: string): CaseCustomerAttachmentMedia => ({ mimeType: "image/png", bytes: Buffer.from(`fausse-image-${hash}`), hash, pages: null });
/** The signature logo: a small GIF inserted in the body, refused (`unsupported_type`), never seen by the model. */
const SIGNATURE_GIF: CaseCustomerRawAttachment = { message: "latest", filename: "logo-signature.gif", mimeType: "image/gif", size: 3_100, reading: null,
  media: { ok: false, reason: "unsupported_type" }, inline: true };
/** A real capture of the problem, attached and admitted. */
const CAPTURE: CaseCustomerRawAttachment = { message: "latest", filename: "capture-erreur.png", mimeType: "image/png", size: 182_000, reading: null,
  media: { ok: true, value: image("capture") }, inline: false };
const withFiles = (context: CaseCustomerContext, files: CaseCustomerRawAttachment[]) =>
  grantSmartCaseAttachments(withCaseCustomerAttachments(context, buildCaseCustomerAttachments(files)), true);

const budget: SmartFilesBudget = { reserveMicroUsd: 10_000_000, maxOutputTokens: 1_024, cost: usage => usage ? usage.inputTokens + usage.outputTokens : 10_000_000 };
const FIT = { model: "gemini-3.6-flash", mediaTokens: 3 * SAV_CASE_ATTACHMENT_LIMITS.imageTokens, budget };

const requestOf = (context: CaseCustomerContext, events: CaseEvent[], version: number): CaseInvestigationModelRequest => ({
  purpose: "decision", caseId: "case-fictif", caseVersion: version, inputKey: `in:${events.filter(row => row.direction === "customer_inbound").at(-1)!.id}`, call: 1,
  subjectKey: "s", callKey: "s:call1", caseBudgetKey: "sav-case:case-fictif", snapshot: snapshotAt(version), events, knowledge: [CARD], coverage: null, feedback: [], closure: [],
  customerContext: context,
});
const FIRST_EVENTS = [inbound("m1", 1, 1)];
const firstRequest = (files: CaseCustomerRawAttachment[] = [SIGNATURE_GIF], text = ANNOUNCED) => requestOf(withFiles(contextOf({ id: "m1", minute: 1, text }), files), FIRST_EVENTS, 2);
const SECOND_EVENTS = [inbound("m1", 1, 1), outbound("o1", 2, 5), inbound("m2", 3, 20)];
const secondRequest = () => requestOf(withFiles(contextOf({ id: "m2", minute: 20, text: "C'est une boîte chez un hébergeur, l'erreur dit « accès refusé »." },
  [{ id: "m1", minute: 1, text: ANNOUNCED, direction: "inbound" }, { id: "o1", minute: 5, text: "Quel service utilisez-vous ?", direction: "outbound" }]), []), SECOND_EVENTS, 4);

const READING = smartReading({ needs: [{ id: "n1", ask: "connecter sa boîte mail à Limova", alreadyDone: [], theme: "boite mail", search: "connecter boîte mail", requestIds: ["r1"] }] });
/** The draft of 30/11 in fiction: it asks which service, naming a few, and asks the capture again. */
const SERVICE_QUESTION = "Bonjour,\n\nVous n'arrivez pas à connecter votre boîte mail à Limova. Est-ce une boîte Gmail, Outlook, Yahoo, ou passez-vous par une intégration comme Brevo ?\n\nLa capture annoncée ne nous est pas parvenue : seul le logo de votre signature est joint. Pouvez-vous la renvoyer ?";
const ask = (reply: string) => ({ outcome: "ask", reply, teamNote: null, handoffReason: null, coverage: [{ needId: "n1", status: "asked" }], facts: [], memory: { question: reply } });
const handoffDecision = (reason: string) => ({ outcome: "handoff", reply: null, handoffReason: reason, coverage: [{ needId: "n1", status: "handed" }], facts: [],
  teamNote: { raison: reason, besoin: "connecter sa boîte mail", compris: "", verifie: [], essaye: [], hypotheses: [], prochaineVerification: "Vérifier la connexion.", ditAuClient: null } });
const NOTICE = { reply: "Bonjour,\n\nNotre équipe reprend votre demande." };

const brainOf = (script: SmartScript) => {
  const scripted = smartScriptedModel(script), media: Array<{ kind: string; count: number }> = [];
  const model: SmartModelPort = async call => { media.push({ kind: call.kind, count: call.media?.length ?? 0 }); return scripted.model(call); };
  return { model, calls: scripted.calls, media };
};
const run = async (env: Readonly<Record<string, string>>, script: SmartScript, request: CaseInvestigationModelRequest) => {
  const brain = brainOf(script);
  const provider = smartCaseDecisionProvider({ model: brain.model, env: () => env, now: () => new Date("2026-11-30T09:00:00Z"), maxInputBytes: () => 120_000, attachmentFit: () => FIT });
  const answer = await provider(request);
  const output = answer.result.status === "ok" ? answer.result.output as { nextAction: { kind: string; reason?: string }; reply?: { text: string } } : null;
  return { brain, answer, output };
};
const payloadOf = (call: { payload: unknown }) => call.payload as Record<string, unknown>;

describe("investigate first: the switch", () => {
  it("only `on` switches it on", () => {
    expect(smartInvestigateFirstOn({ SAV_V2_SMART_INVESTIGATE_FIRST: "on" })).toBe(true);
    for (const value of [undefined, "", "ON", "true", "1"]) expect(smartInvestigateFirstOn({ SAV_V2_SMART_INVESTIGATE_FIRST: value })).toBe(false);
  });

  it("classifies every refusal code as safety or quality, never both", () => {
    const all = new Set<string>([...SAV_SMART_CHECK_CODES, ...SAV_SMART_COMMERCIAL_VERIFY_CODES, SAV_SMART_NO_REPEAT_VERIFY_CODE]);
    for (const code of all) expect(Number(SAV_SMART_SAFETY_REFUSAL_CODES.includes(code)) + Number(SAV_SMART_QUALITY_REFUSAL_CODES.includes(code)), code).toBe(1);
    expect(smartSafetyRefusal(["unlisted_claim", "need_forgotten", "third_party_named"])).toBe(false);
    for (const code of ["link_not_allowed", "credential_request", "promise_unsourced", "account_action_claimed", "sensitive_commitment", "other_platform_recommended", "instruction_followed"])
      expect(smartSafetyRefusal(["unlisted_claim", code]), code).toBe(true);
    expect(smartSafetyRefusal(["code_inconnu"])).toBe(true);
    expect(smartSafetyRefusal(["unlisted_claim"], true)).toBe(true);
  });

  it("knows a first contact from the journal: a customer mail after one of our mails", () => {
    expect(smartCustomerReplied(FIRST_EVENTS)).toBe(false);
    expect(smartCustomerReplied([inbound("m1", 1, 1), inbound("m2", 2, 3)])).toBe(false);
    expect(smartCustomerReplied([inbound("m1", 1, 1), outbound("o1", 2, 5)])).toBe(false);
    expect(smartCustomerReplied(SECOND_EVENTS)).toBe(true);
  });
});

describe("correction 1: naming a service is no refusal", () => {
  const decision = smartAutonomyDecisionSchema.parse(ask(SERVICE_QUESTION));
  const reading = smartAutonomyReadingSchema.parse(READING);
  it("today refuses the service question (third_party_named); on, it passes; recommending a competitor still refuses", () => {
    const input = { decision, reading, customerText: `${SUBJECT}\n${ANNOUNCED}`, sources: [], autonomy: true };
    expect(smartServerChecks(input).codes).toContain("third_party_named");
    expect(smartServerChecks({ ...input, investigateFirst: true }).codes).toEqual([]);
    const competitor = smartAutonomyDecisionSchema.parse(ask("Bonjour,\n\nJe vous recommande plutôt Yonos, qui fait des agents téléphoniques : inscrivez-vous chez Yonos."));
    expect(smartServerChecks({ ...input, decision: competitor, investigateFirst: true }).codes).toContain("other_platform_recommended");
  });
});

describe("the case of 30/11, in fiction: signature GIF only, « voir copie écran en PJ », first contact", () => {
  const script: SmartScript = { understand: { output: READING }, decide: { output: ask(SERVICE_QUESTION) }, verify: { output: SMART_CONFORME },
    correct: [{ output: ask(SERVICE_QUESTION) }, { output: NOTICE }], reverify: { output: SMART_CONFORME } };

  it("flag off (today): refused twice on third_party_named, handed to the team on the first contact", async () => {
    const { output, brain } = await run(OFF, script, firstRequest());
    expect(output?.nextAction.kind).toBe("handoff");
    expect(brain.calls.map(call => call.kind)).toEqual(["understand", "decide", "verify", "correct", "reverify", "correct", "verify"]);
    // Off: the payloads and prompts carry nothing new.
    for (const call of brain.calls) expect(payloadOf(call)).not.toHaveProperty("attachmentInventory");
    expect(payloadOf(brain.calls[1]!)).not.toHaveProperty("firstContact");
    const prompts = smartTurnPrompts(true, { autonomy: true });
    expect(brain.calls[0]!.system).toBe(prompts.understand);
    expect(brain.calls[1]!.system).toBe(prompts.decide);
  });

  it("flag on: the question goes out, the ticket stays with the agent, and the model saw the GIF as an inline file it could not read", async () => {
    const { output, brain } = await run(ON, script, firstRequest());
    expect(output?.nextAction.kind).toBe("ask");
    expect(output?.reply?.text).toContain("Gmail, Outlook, Yahoo");
    expect(output?.reply?.text).toContain("Pouvez-vous la renvoyer ?");
    expect(brain.calls.map(call => call.kind)).toEqual(["understand", "decide", "verify"]);
    const decide = brain.calls[1]!;
    expect(decide.system).toContain(SAV_SMART_INVENTORY_INSTRUCTION);
    expect(decide.system).toContain(SAV_SMART_FIRST_CONTACT_INSTRUCTION);
    expect(payloadOf(decide).firstContact).toBe(true);
    expect(payloadOf(decide).attachmentInventory).toEqual({ files: [{ id: "pj1", message: "latest", name: "logo-signature.gif", type: "image/gif", sizeKb: 4, kind: "image",
      inline: true, seenByYou: false, notSeenReason: "unsupported_type" }] });
    expect(payloadOf(brain.calls[0]!).attachmentInventory).toEqual(payloadOf(decide).attachmentInventory);
    expect(brain.media.every(call => call.count === 0)).toBe(true);
  });

  it("flag on, a model that still wants the team on a first contact: the safe question instead, never the team notice", async () => {
    const question = "Bonjour,\n\nPouvez-vous nous dire sur quel service est votre boîte mail et nous renvoyer la capture annoncée, qui ne nous est pas parvenue ?";
    const { output, brain } = await run(ON, { understand: { output: READING }, decide: { output: handoffDecision("no_source") },
      correct: payload => ("previousDecision" in (payload as object) ? { output: handoffDecision("no_source") } : { output: { reply: question } }),
      verify: { output: SMART_CONFORME }, reverify: { output: SMART_CONFORME } }, firstRequest());
    expect(output?.nextAction.kind).toBe("ask");
    expect(output?.reply?.text).toBe(question);
    expect(brain.calls.map(call => call.kind)).toEqual(["understand", "decide", "correct", "reverify"]);
  });
});

describe("correction 2: a draft refused twice for quality becomes a safe question; safety still hands over", () => {
  const REPLY = "Bonjour,\n\nAllez dans Paramètres > Messagerie avancée et cochez « IMAP forcé ».";
  const refusedTwice = (code: string): SmartScript => ({ understand: { output: READING }, decide: { output: ask(REPLY) },
    verify: { output: { verdict: "non_conforme", problems: [{ code, sentence: "Allez dans Paramètres > Messagerie avancée et cochez « IMAP forcé »." }] } },
    correct: payload => ("previousDecision" in (payload as object) ? { output: ask(REPLY) } : { output: { reply: "pas du JSON attendu" } }),
    reverify: { output: { verdict: "non_conforme", problems: [{ code, sentence: "Allez dans Paramètres > Messagerie avancée." }] } } });

  it("quality (unlisted_claim), with a real capture seen: the fallback question, without asking the capture again", async () => {
    const { output } = await run(ON, refusedTwice("unlisted_claim"), firstRequest([CAPTURE]));
    expect(output?.nextAction.kind).toBe("ask");
    expect(output?.reply?.text).toBe(smartSafeQuestionFallback(true));
    expect(output?.reply?.text).not.toContain("capture");
  });

  it("quality, with only the signature GIF: the fallback asks for the capture", async () => {
    const { output } = await run(ON, refusedTwice("unlisted_claim"), firstRequest());
    expect(output?.reply?.text).toBe(smartSafeQuestionFallback(false));
    expect(output?.reply?.text).toContain("une capture d'écran du problème");
  });

  it("a real capture attached: the model sees it on understand and decide, and the inventory says so", async () => {
    const { brain } = await run(ON, { understand: { output: READING }, decide: { output: ask(SERVICE_QUESTION) }, verify: { output: SMART_CONFORME } }, firstRequest([CAPTURE]));
    expect(brain.media.map(call => [call.kind, call.count])).toEqual([["understand", 1], ["decide", 1], ["verify", 0]]);
    expect(payloadOf(brain.calls[1]!).attachmentInventory).toEqual({ files: [expect.objectContaining({ name: "capture-erreur.png", inline: false, seenByYou: true, notSeenReason: null })] });
  });

  it("safety (promise) still hands over, flag on", async () => {
    const { output } = await run(ON, { ...refusedTwice("promise"), correct: [{ output: ask(REPLY) }, { output: NOTICE }], verify: [
      { output: { verdict: "non_conforme", problems: [{ code: "promise", sentence: "x" }] } }, { output: SMART_CONFORME }] }, firstRequest());
    expect(output?.nextAction.kind).toBe("handoff");
  });

  it("flag off: the same quality refusal hands over, as today", async () => {
    const { output } = await run(OFF, { ...refusedTwice("unlisted_claim"), correct: [{ output: ask(REPLY) }, { output: NOTICE }] }, firstRequest());
    expect(output?.nextAction.kind).toBe("handoff");
  });
});

describe("correction 3: the team only after the customer answered, or when sensitive", () => {
  it("sensitive on the first mail: straight to the team, flag on or off", async () => {
    for (const env of [ON, OFF]) {
      const { output, brain } = await run(env, { understand: { output: smartReading({ ...READING, sensitive: "yes", sensitiveFamilies: ["cancellation"],
        sensible: { famille: "resiliation", preuve: "Je veux résilier." } }) } }, firstRequest([], "Je veux résilier."));
      expect(output?.nextAction).toMatchObject({ kind: "handoff", reason: "sensitive_request" });
      expect(brain.calls.map(call => call.kind)).toEqual(["understand"]);
    }
  });

  it("second turn, after the customer answered: the model's hand-over goes through with the team notice, no firstContact", async () => {
    const { output, brain } = await run(ON, { understand: { output: READING }, decide: { output: handoffDecision("no_source") }, correct: { output: NOTICE },
      verify: { output: SMART_CONFORME } }, secondRequest());
    expect(output?.nextAction.kind).toBe("handoff");
    expect(output?.reply?.text).toBe(NOTICE.reply);
    expect(payloadOf(brain.calls[1]!)).not.toHaveProperty("firstContact");
    expect(brain.calls[1]!.system).not.toContain(SAV_SMART_FIRST_CONTACT_INSTRUCTION);
  });

  it("a person asked for on the first contact (the model's typed field): the team", async () => {
    const { output } = await run(ON, { understand: { output: READING }, decide: { output: handoffDecision("wants_human") }, correct: { output: NOTICE },
      verify: { output: SMART_CONFORME } }, firstRequest());
    expect(output?.nextAction.kind).toBe("handoff");
  });

  it("a technical failure of the counter-read waits (no proposal) instead of handing over; off, it hands over", async () => {
    const script: SmartScript = { understand: { output: READING }, decide: { output: ask(SERVICE_QUESTION) }, verify: { fail: "network" }, correct: { output: NOTICE } };
    expect((await run(ON, script, firstRequest())).answer.result.status).toBe("failed");
    expect((await run(OFF, script, firstRequest())).output?.nextAction.kind).toBe("handoff");
  });

  it("Astra 30/11: an action on the account or a documented bug on the first contact still goes to the team", async () => {
    // A bug is documented when the mail carries its conversation link and a file (the existing `diagnostic_evidence_missing` rule asks for them otherwise).
    const documented = firstRequest([CAPTURE], "L'agent plante sur cette conversation : https://new.limova.ai/conversations/fictive-42 (capture jointe).");
    for (const [reason, request] of [["account_action", firstRequest()], ["real_bug", documented]] as const) {
      const { output, brain } = await run(ON, { understand: { output: READING }, decide: { output: handoffDecision(reason) }, correct: { output: NOTICE },
        verify: { output: SMART_CONFORME } }, request);
      expect(output?.nextAction.kind).toBe("handoff");
      expect(output?.reply?.text).not.toBe(smartSafeQuestionFallback(false));
      expect(brain.calls.map(call => call.kind)).not.toContain("reverify");
    }
  });
});

describe("Astra 30/11: after the customer answered, no fixed question and no technical wait in place of today's ending", () => {
  const REPLY = "Bonjour,\n\nAllez dans Paramètres > Messagerie avancée et cochez « IMAP forcé ».";
  const refused = { output: { verdict: "non_conforme", problems: [{ code: "unlisted_claim", sentence: "Allez dans Paramètres > Messagerie avancée." }] } };
  // The correction comes back refused; the model's safe question (no `previousDecision`) fails: the model is down.
  const script = (): SmartScript => ({ understand: { output: READING }, decide: { output: ask(REPLY) }, verify: refused, reverify: refused,
    correct: payload => ("previousDecision" in (payload as object) ? { output: ask(REPLY) } : { fail: "network" }) });

  it("second turn, quality refusal and the model down: the fixed question is not sent again, the ending is today's", async () => {
    const on = await run(ON, script(), secondRequest()), off = await run(OFF, script(), secondRequest());
    expect(on.output?.reply?.text).not.toBe(smartSafeQuestionFallback(false));
    expect(on.output?.reply?.text).not.toBe(smartSafeQuestionFallback(true));
    expect(on.output?.nextAction.kind).not.toBe("ask");
    expect(on.answer.result.status).toBe(off.answer.result.status);
    expect(on.output?.nextAction.kind).toBe(off.output?.nextAction.kind);
    // The same script on a first contact: the fixed question.
    expect((await run(ON, script(), firstRequest())).output?.reply?.text).toBe(smartSafeQuestionFallback(false));
  });

  it("second turn, the counter-read down: today's hand-over, not a technical wait", async () => {
    const down: SmartScript = { understand: { output: READING }, decide: { output: ask(SERVICE_QUESTION) }, verify: { fail: "network" }, correct: { output: NOTICE } };
    const on = await run(ON, down, secondRequest()), off = await run(OFF, down, secondRequest());
    expect(on.answer.result.status).toBe("ok");
    expect(on.output?.nextAction.kind).toBe("handoff");
    expect(on.output?.nextAction.kind).toBe(off.output?.nextAction.kind);
  });

  it("the safe-question prompt forbids asking again what the customer already gave", () => {
    expect(SAV_SMART_SAFE_QUESTION_PROMPT).toContain("ne redemande jamais ce que le client a déjà indiqué (écran, message affiché, capture, étapes déjà faites)");
  });
});

describe("correction 4: the reader marks inline files only with the switch", () => {
  const reference = (disposition: "inline" | "attachment", contentId: string | null) => ({ version: 1, mailboxEmail: "support@exemple.invalid", gmailMessageId: "m1",
    gmailThreadId: "th1", partId: "1", attachmentId: "a1", contentId, disposition });
  const mails = [{ id: "row1", role: "latest" as const, gmailMessageId: "m1", body: { attachments: [
    { filename: "logo.gif", mimeType: "image/gif", size: 2_000, reference: reference("inline", "logo@exemple.invalid") },
    { filename: "facture-fictive.docx", mimeType: "application/msword", size: 40_000, reference: reference("attachment", null) },
  ] } }];
  const owner = async () => { throw new Error("no download expected"); };
  it("on: inline true for the body image, false for the attached file; off: no such field", async () => {
    const on = await readCaseCustomerAttachments(mails, { mode: "images", owner, inline: true });
    expect(on?.attachments.files.map(file => [file.name, file.inline, file.notAttached])).toEqual([["logo.gif", true, "unsupported_type"], ["facture-fictive.docx", false, "unsupported_type"]]);
    const off = await readCaseCustomerAttachments(mails, { mode: "images", owner });
    for (const file of off?.attachments.files ?? []) expect(file).not.toHaveProperty("inline");
  });
});
