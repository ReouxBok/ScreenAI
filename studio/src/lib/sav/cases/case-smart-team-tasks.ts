import { createHash } from "node:crypto";
import { z } from "zod";
import { SAV_CASE_SENSITIVE_FAMILIES } from "./case-types";

const taskSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sensitive_request"), requestId: z.string(), family: z.enum(SAV_CASE_SENSITIVE_FAMILIES), need: z.string() }),
  z.object({ kind: z.literal("customer_notice"), inputKey: z.string(), need: z.string(), waitForModelReply: z.literal(true).optional() }),
  z.object({ kind: z.literal("transferred_request"), inputKey: z.string(), need: z.string() }),
]);
export type SmartTeamTask = z.infer<typeof taskSchema>;
export const SMART_TEAM_TASK_KEY_PREFIX = "observation:smart-team-task.";

type SmartTeamTaskIdentity = { kind: "sensitive_request"; requestId: string } | { kind: "customer_notice" | "transferred_request"; inputKey: string };

export function smartTeamTaskKey(task: SmartTeamTaskIdentity) {
  const identity = task.kind === "sensitive_request" ? task.requestId : task.inputKey;
  return `${SMART_TEAM_TASK_KEY_PREFIX}${task.kind}.${createHash("sha256").update(identity).digest("hex")}`;
}

export function readSmartTeamTask(event: Readonly<{ kind: string; detail: Record<string, unknown> | null; dedupeKey?: string }>): SmartTeamTask | null {
  if (event.kind !== "observation_recorded" || !event.dedupeKey?.startsWith(SMART_TEAM_TASK_KEY_PREFIX)) return null;
  const parsed = taskSchema.safeParse(event.detail?.smartTeamTask);
  return parsed.success && event.dedupeKey === smartTeamTaskKey(parsed.data) ? parsed.data : null;
}
