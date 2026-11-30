import "server-only";
import { and, eq, inArray, like } from "drizzle-orm";
import { savCaseEffectExecutions, savCaseEvents, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import type { ExecutionTx } from "../intake/execution-store";
import { caseReplyKey } from "./case-effects";
import { HANDOFF_NOTICE_KEY_PREFIX, handoffNoticeKey } from "./case-handoff-notice";
import { smartTeamTaskKey } from "./case-smart-team-tasks";

const RESERVED_STATES = ["dispatched", "acked", "uncertain", "confirmed"] as const;

export function smartTaskNoticeKeys(caseId: string, eventId: string) {
  return [handoffNoticeKey(caseId, `task:${eventId}`), handoffNoticeKey(caseId, `ticket:${eventId}`)] as const;
}

type FoldedPayload = { facts?: { customerNotice?: { taskId?: unknown } } };
/**
 * 30/11: the hand-off notices of a case (their key, which is also their Slack effect's business key) and the customer-notice task each one carries, if any.
 * An unreadable payload carries none.
 */
export async function caseHandoffNoticeRows(db: Pick<ExecutionTx, "select">, caseId: string) {
  const rows = await db.select({ key: savCaseEffectExecutions.replyKey, payload: savCaseEffectExecutions.payloadCiphertext }).from(savCaseEffectExecutions)
    .where(and(eq(savCaseEffectExecutions.caseId, caseId), like(savCaseEffectExecutions.replyKey, `${HANDOFF_NOTICE_KEY_PREFIX}%`)));
  return rows.map(row => {
    let foldedTaskId: string | null = null;
    try {
      const taskId = decryptSavPayload<FoldedPayload>(row.payload).facts?.customerNotice?.taskId;
      foldedTaskId = typeof taskId === "string" ? taskId : null;
    } catch { foldedTaskId = null; }
    return { key: row.key, foldedTaskId };
  });
}

export async function customerNoticeReplyState(db: Pick<ExecutionTx, "select">, caseId: string, trigger: string) {
  const [send] = await db.select({ state: savIntakeEffects.state }).from(savIntakeEffects).where(and(
    eq(savIntakeEffects.businessKey, caseReplyKey(caseId, trigger)), inArray(savIntakeEffects.kind, ["reply_send", "new_thread_send"]),
    inArray(savIntakeEffects.state, RESERVED_STATES),
  ));
  return send?.state ?? null;
}

/** Both writers take the case lock before their marker. An agreed Slack post gives this trigger to the team. */
export async function customerNoticeWithTeamState(db: Pick<ExecutionTx, "select">, caseId: string, trigger: string) {
  const [task] = await db.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(
    eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.dedupeKey, smartTeamTaskKey({ kind: "customer_notice", inputKey: trigger })),
  ));
  if (!task) return null;
  // 30/11: the task may have been folded into the case's main hand-off notice: that post counts as the task's own.
  const folded = (await caseHandoffNoticeRows(db, caseId)).filter(row => row.foldedTaskId === task.id).map(row => row.key);
  const [notice] = await db.select({ state: savIntakeEffects.state }).from(savIntakeEffects).where(and(
    inArray(savIntakeEffects.businessKey, [...smartTaskNoticeKeys(caseId, task.id), ...folded]), eq(savIntakeEffects.kind, "handoff_notify"),
    inArray(savIntakeEffects.state, RESERVED_STATES),
  ));
  return notice?.state ?? null;
}
