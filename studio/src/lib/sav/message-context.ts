import { z } from "zod";

export const SAV_MESSAGE_CONTEXT_REVISION = "sav-message-context-2026-10-06.v1";
export const SAV_MESSAGE_SPLIT_MAX_CHARS = 100_000;
const partKind = z.enum(["current", "quoted", "signature"]);
export const savInboundContextSchema = z.object({
  revision: z.literal(SAV_MESSAGE_CONTEXT_REVISION),
  currentText: z.string().max(12_000),
  quotedText: z.string().max(4_000),
  signatureText: z.string().max(2_000),
  parts: z.array(z.object({ kind: partKind, startLine: z.number().int(), endLine: z.number().int() })).max(100),
  language: z.enum(["fr", "en", "unknown"]),
  intents: z.array(z.enum(["account", "billing", "technical", "integration", "how_to", "callback", "commercial", "partnership"])),
  facts: z.array(z.object({ kind: z.enum(["registration_email", "access_count", "callback_availability", "organization"]), excerpt: z.string().max(500), line: z.number().int() })).max(20),
  subjectInherited: z.boolean(),
  truncated: z.boolean(),
});
export type SavInboundContext = z.infer<typeof savInboundContextSchema>;
type Part = { kind: z.infer<typeof partKind>; startLine: number; endLine: number };

const quoteHeader = /^\s*(?:On\s+.{1,500}\s+wrote\s*:|Le\s+.{1,500}\s+a\s+écrit\s*:|[- ]*(?:Original Message|Message d['’]origine|Forwarded message|Message transféré)[- :]*|Begin forwarded message:)\s*$/i;
const replyPrefix = /^\s*(?:re|rép|aw|sv)\s*:/i;
const closing = /^\s*(?:cordialement|bien cordialement|bien à vous|best regards|kind regards|regards)[,.! ]*$/i;

function outlookHistoryStarts(lines: string[], index: number) {
  if (!/^\s*(?:From|De)\s*:/i.test(lines[index])) return false;
  const following = lines.slice(index + 1, index + 9).join("\n");
  return /^\s*(?:Sent|Envoyé|Date)\s*:/im.test(following)
    && /^\s*(?:To|À|A|Subject|Objet)\s*:/im.test(following);
}

const messageLines = (raw: string) => String(raw || "").replace(/\0/g, "").replace(/\r\n?/g, "\n")
  .slice(0, SAV_MESSAGE_SPLIT_MAX_CHARS).split("\n");

/** Text before the first reply attribution, or undefined when no attribution is recognized. */
export function savMessageTextBeforeReplyAttribution(raw: string): string | undefined {
  const lines = messageLines(raw);
  const first = lines.findIndex((line, index) => {
    if (quoteHeader.test(line) || /^\s*_{16,}\s*$/.test(line)) return true;
    if (!/^\s*(?:From|De)\s*:\s*\S/i.test(line)) return false;
    // Outlook can put the sent date on the same line, or omit the recipient and subject fields.
    return /\s(?:Sent|Envoyé)\s*:/i.test(line) || outlookHistoryStarts(lines, index) ||
      /^\s*(?:Sent|Envoyé)\s*:/i.test(lines.slice(index + 1, index + 9).find(next => next.trim()) ?? "");
  });
  return first === -1 ? undefined : lines.slice(0, first).join("\n").trim();
}

/** Derivation only. The complete email remains untouched in encrypted storage. */
export function splitSavMessageText(raw: string, options: { preserveInterleaved?: boolean } = {}) {
  const lines = messageLines(raw);
  const parts: Part[] = [];
  const current: string[] = [], quoted: string[] = [], signature: string[] = [];
  const currentLines: Array<{ text: string; line: number }> = [];
  let section: "current" | "quoted" | "signature" = "current";
  let prefixedHistory = false, uncertainAttribution = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const historyStarts = (section !== "quoted" || options.preserveInterleaved)
      && (quoteHeader.test(line) || outlookHistoryStarts(lines, index));
    if (historyStarts) { section = "quoted"; prefixedHistory = false; }
    if (section === "current" && current.some(value => value.trim())) {
      const tail = lines.slice(index + 1, index + 13).filter(value => value.trim());
      const shortSignature = tail.length > 0 && tail.every(value => value.length <= 120
        && !/[?]|\b(?:comment|how|je (?:veux|souhaite)|i (?:want|need)|bug|erreur|impossible|résili|cancel)/i.test(value));
      if (/^\s*--\s*$/.test(line) || /^\s*(?:Envoyé de mon|Envoyé depuis|Sent from my)\b/i.test(line)
        || (closing.test(line) && shortSignature && lines.length - index <= 13)) section = "signature";
    }
    const prefixed = /^\s*>/.test(line);
    if (options.preserveInterleaved && section === "quoted" && prefixed) prefixedHistory = true;
    const unmarkedHistory = options.preserveInterleaved && section === "quoted" && !historyStarts && !prefixed;
    if (unmarkedHistory && line.trim()) uncertainAttribution = true;
    // Plain text after a prefixed quote can be an inline reply or unmarked history.
    const kind = prefixed ? "quoted" : unmarkedHistory && prefixedHistory ? "current" : section;
    const last = parts.at(-1);
    if (last?.kind === kind) last.endLine = index + 1;
    else parts.push({ kind, startLine: index + 1, endLine: index + 1 });
    if (kind === "current") { current.push(line); currentLines.push({ text: line, line: index + 1 }); }
    else if (kind === "quoted") quoted.push(line);
    else signature.push(line);
  }
  return { currentText: current.join("\n").trim(), quotedText: quoted.join("\n").trim(), signatureText: signature.join("\n").trim(), parts, currentLines, ...(options.preserveInterleaved ? { uncertainAttribution } : {}) };
}

/** A reply subject is historical context, not a new request in the latest body. */
export function savActiveSubject(input: { subject: string; body: string }) {
  return replyPrefix.test(input.subject) && splitSavMessageText(input.body).currentText ? "" : input.subject;
}

export function buildSavInboundContext(input: { subject: string; body: string }): SavInboundContext {
  const split = splitSavMessageText(input.body);
  const body = split.currentText;
  return savInboundContextSchema.parse({
    revision: SAV_MESSAGE_CONTEXT_REVISION,
    currentText: body.slice(0, 12_000), quotedText: split.quotedText.slice(0, 4_000), signatureText: split.signatureText.slice(0, 2_000),
    parts: split.parts.slice(0, 100), language: "unknown", intents: [], facts: [],
    subjectInherited: replyPrefix.test(input.subject),
    truncated: body.length > 12_000 || split.quotedText.length > 4_000 || split.signatureText.length > 2_000 || split.parts.length > 100 || input.body.length > 100_000,
  });
}
