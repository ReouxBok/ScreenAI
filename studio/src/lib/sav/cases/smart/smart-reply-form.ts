import { createHash } from "node:crypto";
import { savReplyFooter } from "../../reply-format";

export type ReplyJudgment = { completeness?: "complete" | "incomplete"; reviewedTextHash?: string };

export const replyTextHash = (text: string) => createHash("sha256").update(text).digest("hex");

const autoFooter = `\n\n${savReplyFooter("fr", "automated")}`;
const marker = String.raw`(?:\d+[.)]|[-*•])(?=\s|$)`;
const adjacentMarkers = new RegExp(String.raw`(?:^|\s)${marker}\s+${marker}`);
const emptyStep = new RegExp(String.raw`(?:^|\n|:)[^\S\n]*${marker}\s*(?:${marker}|$)`);

// On a single-line list, a new marker after a finished sentence can be the last, empty step.
const emptyInlineTail = new RegExp(String.raw`(?:^|\n|:)\s*${marker}[^\n]*[.!?…]\s+${marker}$`);

// A marker alone on its line can introduce content on the next line.
// The automatic signature never supplies content for an unfinished step.
export function incompleteFinalReply(text: string) {
  const body = (text.endsWith(autoFooter) ? text.slice(0, -autoFooter.length) : text).trimEnd();
  return body.endsWith(":") || adjacentMarkers.test(body) || emptyStep.test(body) || emptyInlineTail.test(body);
}

export function replyJudgmentProblem(text: string, judgment?: ReplyJudgment) {
  if (!judgment?.completeness) return "jugement absent : completeness";
  if (judgment.completeness !== "complete") return "texte_incomplet";
  if (!judgment.reviewedTextHash || judgment.reviewedTextHash !== replyTextHash(text)) return "texte_modifie";
  return incompleteFinalReply(text) ? "texte_incomplet" : null;
}
