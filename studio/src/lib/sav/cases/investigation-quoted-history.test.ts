/** 30/11 (Ugo: « faut absolument corriger les emails illisibles »): an Outlook reply (history after « De : / Envoyé : / À : / Objet : », lines not
 * prefixed with « > ») made the latest mail « unreadable » for the smart agent. `readQuotedHistory` gives it whole, history labelled. Fictional data. */
import { describe, expect, it } from "vitest";
import {
  buildCaseCustomerContext, caseCustomerCompleteGmailId, caseCustomerCurrentReply, caseCustomerEarlierWholeMails, caseCustomerLatestOwnPart, caseCustomerQuotedHistory, caseCustomerQuotedOverflow, SAV_CASE_QUOTED_HISTORY_LABEL, SAV_CASE_QUOTED_HISTORY_MAX_CHARS, maskCaseCustomerText, type CaseCustomerContextInput,
} from "./investigation-customer-context";
import { splitSavMessageText } from "../message-context";

const outlookReply = [
  "Voici le lien de la conversation qui ne génère pas la vidéo : https://exemple.invalid/conversation/1",
  "",
  "Prénom Fictif",
  "________________________________",
  "De : L'équipe Support <support@exemple.invalid>",
  "Envoyé : lundi 30 novembre 2026 14:41",
  "À : Prénom Fictif <client@exemple.invalid>",
  "Objet : Re: Outil de génération vidéo",
  "",
  "Bonjour, pouvez-vous nous envoyer le lien de la conversation ?",
  "Ma réponse écrite dans l'historique : c'est sur l'espace principal.",
].join("\n");
const build = (patch: Partial<CaseCustomerContextInput> = {}, text = outlookReply) => buildCaseCustomerContext({
  latestMessageId: "m-latest", crm: { status: "missing", reason: "crm_unavailable" },
  messages: [{ id: "m-latest", direction: "inbound", at: "2026-11-30T14:08:00.000Z", subject: "RE: Outil de génération vidéo", text, completeBody: true, gmailMessageId: "g-latest" }],
  strictLatestMessage: true, fullLatestMessage: true, ...patch,
});

describe("SAV_V2_SMART_READ_QUOTED_HISTORY: an Outlook reply is read whole", () => {
  it("off: today's unreadable mail (truncated, not proven complete)", () => {
    const context = build();
    expect(context.latestMessage?.truncated).toBe(true);
    expect(caseCustomerCompleteGmailId(context.latestMessage)).toBeUndefined();
    expect(caseCustomerCurrentReply(context.latestMessage)).toBeUndefined();
    expect(context.latestMessage?.text).not.toContain("espace principal");
  });

  it("on: complete, with the customer's own part, the label and every history line", () => {
    const context = build({ readQuotedHistory: true });
    expect(context.latestMessage?.truncated).toBe(false);
    expect(caseCustomerCompleteGmailId(context.latestMessage)).toBe("g-latest");
    const text = context.latestMessage!.text;
    expect(text.indexOf("Voici le lien")).toBeLessThan(text.indexOf(SAV_CASE_QUOTED_HISTORY_LABEL));
    expect(text.indexOf(SAV_CASE_QUOTED_HISTORY_LABEL)).toBeLessThan(text.indexOf("Ma réponse écrite dans l'historique : c'est sur l'espace principal."));
    expect(text).toContain("pouvez-vous nous envoyer le lien");
  });

  it("on without smart autonomy (no fullLatestMessage): today's reading", () => {
    expect(build({ readQuotedHistory: true, fullLatestMessage: false })).toEqual(build({ fullLatestMessage: false }));
  });

  it("on: a mail without unmarked history is read exactly as today", () => {
    const quoted = "Toujours bloqué sur la vidéo.\n\nLe 30 nov. 2026, Support a écrit :\n> Pouvez-vous nous envoyer le lien ?";
    expect(build({ readQuotedHistory: true }, quoted)).toEqual(build({}, quoted));
    expect(build({ readQuotedHistory: true }, quoted).latestMessage?.text).not.toContain(SAV_CASE_QUOTED_HISTORY_LABEL);
  });

  it.each([
    "De : Support <support@exemple.invalid>\r\n\r\nEnvoyé : lundi 30 novembre 2026",
    "From: Support <support@exemple.invalid> Sent: Monday, November 30, 2026",
    "Le 30 nov. 2026, Support a écrit :",
    "On Nov 30, 2026, Support wrote:",
    "________________",
  ])("on: keeps only the text before %s for the proof checks", attribution => {
    const reply = "C'est bon merci";
    const history = "Je souhaite résilier mon abonnement.";
    const context = build({ readQuotedHistory: true }, `${reply}\r\n\r\n${attribution}\r\n${history}`);
    expect(caseCustomerCurrentReply(context.latestMessage)).toBe(reply);
    expect(context.latestMessage?.text).toContain(history);
    expect(context.latestMessage).not.toHaveProperty("currentReply");
  });

  it("on: keeps the existing body when no reply attribution is recognized", () => {
    const body = "De : mon espace de travail\nMerci, c'est réglé.";
    const context = build({ readQuotedHistory: true }, body);
    expect(caseCustomerCurrentReply(context.latestMessage)).toBeUndefined();
    expect(context).toEqual(build({}, body));
  });

  it("on: still unreadable when the stored body is not whole, or the history is beyond the bound", () => {
    const partial = buildCaseCustomerContext({ latestMessageId: "m-latest", crm: { status: "missing", reason: "crm_unavailable" }, strictLatestMessage: true, fullLatestMessage: true,
      readQuotedHistory: true, messages: [{ id: "m-latest", direction: "inbound", at: "2026-11-30T14:08:00.000Z", subject: "RE", text: outlookReply, completeBody: false, gmailMessageId: "g-latest" }] });
    expect(partial.latestMessage?.truncated).toBe(true);
    const long = `${outlookReply}\n${"Ligne d'historique fictive.\n".repeat(Math.ceil(SAV_CASE_QUOTED_HISTORY_MAX_CHARS / 20))}`;
    const context = build({ readQuotedHistory: true }, long);
    expect(context.latestMessage?.truncated).toBe(true);
    expect(caseCustomerCompleteGmailId(context.latestMessage)).toBeUndefined();
  });
});

describe("SAV-189: the quoted history and the earlier mails are read whole (autonomy)", () => {
  const reply = "Le tableau fictif reste vide.";
  const gmailQuote = (history: string) => `${reply}\n\nLe lun. 30 nov. 2026 à 10:00, Support <support@exemple.invalid> a écrit :\n${history.split("\n").map(line => `> ${line}`).join("\n")}`;

  it("a marked history stays out of the customer's text and rides beside it, whole; over 12 000 characters it is never cut, its length is given", () => {
    const context = build({ readQuotedHistory: true }, gmailQuote("Je souhaite résilier mon abonnement fictif."));
    expect(context.latestMessage).toMatchObject({ text: reply, truncated: false });
    expect(caseCustomerQuotedHistory(context.latestMessage)).toContain("résilier mon abonnement fictif");
    expect(caseCustomerQuotedOverflow(context.latestMessage)).toBeUndefined();
    // Astra STOP (03/12): a refund request past the bound must never vanish in a cut history.
    const long = build({ readQuotedHistory: true }, gmailQuote(`${"ligne d'historique fictive\n".repeat(470)}Merci de me rembourser la facture fictive.`));
    expect(long.latestMessage).toMatchObject({ text: reply, truncated: false });
    expect(caseCustomerQuotedHistory(long.latestMessage)).toBeUndefined();
    expect(caseCustomerQuotedOverflow(long.latestMessage)).toBeGreaterThan(SAV_CASE_QUOTED_HISTORY_MAX_CHARS);
  });

  it("Outlook: 3 000 characters of text and 9 039 of history are each under their bound, so the mail is read; the own part is given apart", () => {
    const own = `${"Texte fictif du client. ".repeat(125)}`.trim();
    const header = "________________________________\nDe : L'équipe Support <support@exemple.invalid>\nEnvoyé : lundi 30 novembre 2026 14:41\nÀ : Prénom Fictif <client@exemple.invalid>\nObjet : Re: Outil fictif\n\n";
    const history = `${header}${"Historique fictif. ".repeat(600)}`.slice(0, 9_039);
    const context = build({ readQuotedHistory: true }, `${own}\n\n${history}`);
    expect(own.length + history.length).toBeGreaterThan(SAV_CASE_QUOTED_HISTORY_MAX_CHARS);
    expect(context.latestMessage?.truncated).toBe(false);
    expect(caseCustomerCompleteGmailId(context.latestMessage)).toBe("g-latest");
    expect(caseCustomerLatestOwnPart(context.latestMessage)?.startsWith(own)).toBe(true);
    expect(caseCustomerLatestOwnPart(context.latestMessage)).not.toContain("Historique fictif");
    expect(caseCustomerQuotedOverflow(context.latestMessage)).toBeUndefined();
    const over = build({ readQuotedHistory: true }, `${own}\n\n${history}${"Suite fictive. ".repeat(300)}`);
    expect(over.latestMessage?.truncated).toBe(true);
    expect(caseCustomerQuotedOverflow(over.latestMessage)).toBeGreaterThan(SAV_CASE_QUOTED_HISTORY_MAX_CHARS);
  });

  it("without readQuotedHistory or autonomy, nothing rides beside the view (today's context)", () => {
    expect(caseCustomerQuotedHistory(build({}, gmailQuote("Historique fictif.")).latestMessage)).toBeUndefined();
    expect(caseCustomerEarlierWholeMails(build({ fullLatestMessage: false }, gmailQuote("Historique fictif.")).latestMessage)).toBeUndefined();
  });

  it("earlier customer mails are kept whole (not the 400-character thread view); a cut or missing body is never listed", () => {
    const earlier = `Première demande fictive.\n${"détail fictif du problème\n".repeat(60)}Fin.`;
    expect(earlier.length).toBeGreaterThan(1_500);
    const context = buildCaseCustomerContext({
      latestMessageId: "m-latest", crm: { status: "missing", reason: "crm_unavailable" }, strictLatestMessage: true, fullLatestMessage: true, readQuotedHistory: true,
      messages: [
        { id: "m-1", direction: "inbound", at: "2026-11-30T10:00:00.000Z", subject: "Tableau", text: earlier, completeBody: true, gmailMessageId: "g-1" },
        { id: "m-2", direction: "inbound", at: "2026-11-30T11:00:00.000Z", subject: "Tableau", text: "Relance fictive coupée", completeBody: false, gmailMessageId: "g-2" },
        { id: "m-3", direction: "inbound", at: "2026-11-30T12:00:00.000Z", subject: "Tableau", text: null, completeBody: true, gmailMessageId: "g-3" },
        { id: "m-latest", direction: "inbound", at: "2026-11-30T13:00:00.000Z", subject: "Tableau", text: reply, completeBody: true, gmailMessageId: "g-latest" },
      ] });
    expect(context.thread.find(view => view.text.startsWith("Première"))?.text).toHaveLength(400);
    const whole = caseCustomerEarlierWholeMails(context.latestMessage)!;
    expect([...whole.keys()]).toEqual(["g-1"]);
    expect(whole.get("g-1")).toEqual({ text: earlier, ownChars: earlier.length, quotedChars: 0 });
  });

  it("an earlier mail keeps the history it quotes, labelled, with own and quoted lengths apart; a history over its bound is never cut", () => {
    const refund = "Merci de me rembourser la facture fictive.";
    const mail = (id: string, text: string, at: string) => ({ id, direction: "inbound" as const, at, subject: "Tableau", text, completeBody: true, gmailMessageId: `g-${id}` });
    const context = buildCaseCustomerContext({
      latestMessageId: "latest", crm: { status: "missing", reason: "crm_unavailable" }, strictLatestMessage: true, fullLatestMessage: true, readQuotedHistory: true,
      messages: [mail("a", gmailQuote(refund), "2026-11-30T10:00:00.000Z"), mail("b", gmailQuote("ligne fictive\n".repeat(1_000)), "2026-11-30T11:00:00.000Z"),
        mail("latest", reply, "2026-11-30T13:00:00.000Z")] });
    const whole = caseCustomerEarlierWholeMails(context.latestMessage)!;
    expect(whole.get("g-a")?.text).toContain(SAV_CASE_QUOTED_HISTORY_LABEL);
    expect(whole.get("g-a")?.text).toContain(refund);
    expect(whole.get("g-a")).toMatchObject({ ownChars: reply.length });
    expect(whole.get("g-a")!.quotedChars).toBeGreaterThan(refund.length);
    expect(whole.get("g-b")).toMatchObject({ text: reply, ownChars: reply.length });
    expect(whole.get("g-b")!.quotedChars).toBeGreaterThan(SAV_CASE_QUOTED_HISTORY_MAX_CHARS);
  });

  it("an earlier Outlook mail (attribution uncertain) counts its history alone: never the label nor the separators the reader adds", () => {
    const split = splitSavMessageText(outlookReply, { preserveInterleaved: true });
    expect(split.uncertainAttribution).toBe(true);
    const context = buildCaseCustomerContext({
      latestMessageId: "latest", crm: { status: "missing", reason: "crm_unavailable" }, strictLatestMessage: true, fullLatestMessage: true, readQuotedHistory: true,
      messages: [{ id: "a", direction: "inbound", at: "2026-11-30T10:00:00.000Z", subject: "Vidéo", text: outlookReply, completeBody: true, gmailMessageId: "g-a" },
        { id: "latest", direction: "inbound", at: "2026-11-30T13:00:00.000Z", subject: "Vidéo", text: reply, completeBody: true, gmailMessageId: "g-latest" }] });
    const entry = caseCustomerEarlierWholeMails(context.latestMessage)!.get("g-a")!;
    expect(entry.text).toContain(SAV_CASE_QUOTED_HISTORY_LABEL);
    expect(entry.quotedChars).toBe(maskCaseCustomerText(split.quotedText).length);
    expect(entry.ownChars + entry.quotedChars).toBeLessThan(entry.text.length);
  });
});
