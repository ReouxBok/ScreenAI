import { createHash } from "node:crypto";

export type ReplyJudgment = { completeness?: "complete" | "incomplete"; reviewedTextHash?: string };

export const replyTextHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function replyJudgmentProblem(text: string, judgment?: ReplyJudgment) {
  if (!judgment?.completeness) return "jugement absent : completeness";
  if (judgment.completeness !== "complete") return "texte_incomplet";
  if (!judgment.reviewedTextHash || judgment.reviewedTextHash !== replyTextHash(text)) return "texte_modifie";
  return null;
}
