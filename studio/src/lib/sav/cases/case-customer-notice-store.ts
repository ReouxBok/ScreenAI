import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { savCaseEvents, savIntakeEffects } from "@/db/schema";
import type { ExecutionTx } from "../intake/execution-store";
import { caseReplyKey } from "./case-effects";
import { handoffNoticeKey } from "./case-handoff-notice";
import { smartTeamTaskKey } from "./case-smart-team-tasks";

const RESERVED_STATES = ["dispatched", "acked", "uncertain", "confirmed"] as const;

export function smartTaskNoticeKeys(caseId: string, eventId: string) {
  return [handoffNoticeKey(caseId, `task:${eventId}`), handoffNoticeKey(caseId, `ticket:${eventId}`)] as const;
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
  const [notice] = await db.select({ state: savIntakeEffects.state }).from(savIntakeEffects).where(and(
    inArray(savIntakeEffects.businessKey, smartTaskNoticeKeys(caseId, task.id)), eq(savIntakeEffects.kind, "handoff_notify"),
    inArray(savIntakeEffects.state, RESERVED_STATES),
  ));
  return notice?.state ?? null;
}
