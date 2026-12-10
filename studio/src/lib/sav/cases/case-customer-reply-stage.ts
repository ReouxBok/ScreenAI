// SAV-224 (Ugo 09/12): a customer reply on an existing ticket sets it back to « Nouveau » and keeps its owner, then the Agent SAV takes it. When the V2 takes the
// reply on its own open case (the `continue` route: V1 stops before writing its « Nouveau »), it queues that stage itself, through the EXISTING ticket-stage queue,
// executor and ledger (key `case-stage:<case>:customer_reply:inbound:<Gmail id>`: one write per customer mail, a replay queues nothing twice). The executor re-reads
// the ticket before writing: Support pipeline, still the V2 owner's, not closed; a person's ticket is never written. An agent reply observed since the mail cancels
// it (its « attente de contact » is the latest intent). `SAV_V2_CUSTOMER_REPLY_STAGE_NEW`: off (default) nothing, observe logs only, on queues.
import "server-only";
import { and, eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEvents } from "@/db/schema";
import { intakeExecutionConfig } from "../intake/execution-policy";
import { lockCaseForWrite, readCase } from "./case-store";
import { enqueueCaseTicketStage, planCaseTicketStageNow, type EnqueueTicketStageResult } from "./case-ticket-stage-queue";
import { caseDedupeKey } from "./case-types";
import { customerReplyStageMode } from "./customer-return";

type Env = () => Record<string, string | undefined>;

/** Never throws: the customer mail is already recorded; a stage not queued here leaves the ticket where it is (as on main). */
export async function enqueueCustomerReplyStage(input: Readonly<{ caseId: string; gmailMessageId: string; threadId: string; env: Env }>): Promise<EnqueueTicketStageResult | null> {
  const mode = customerReplyStageMode(input.env());
  if (mode === "off") return null;
  try {
    const config = intakeExecutionConfig(input.env());
    if (!config) return null;
    const inboundKey = caseDedupeKey.inbound(input.gmailMessageId);
    return await requireDb().transaction(async (tx): Promise<EnqueueTicketStageResult> => {
      // Observe only logs: the case is read without its row lock; `on` locks it, as every stage queued under the case lock.
      const snapshot = mode === "observe" ? await readCase(input.caseId, tx) : await lockCaseForWrite(tx, input.caseId);
      if (!snapshot) return { ok: false, reason: "case_unknown" };
      const [event] = await tx.select({ version: savCaseEvents.caseVersion }).from(savCaseEvents)
        .where(and(eq(savCaseEvents.caseId, input.caseId), eq(savCaseEvents.dedupeKey, inboundKey))).limit(1);
      if (!event) return { ok: false, reason: "customer_mail_not_recorded" };
      const trigger = { kind: "customer_reply_recorded" as const, inboundKey, caseVersion: event.version };
      if (mode === "observe") {
        const planned = await planCaseTicketStageNow(tx, { snapshot, trigger, env: () => ({ ...input.env(), SAV_V2_CUSTOMER_REPLY_STAGE_NEW: "on" }) });
        console.info("sav_v2_customer_reply_stage", { status: "observe", wouldQueue: planned?.plan === true, reason: planned && !planned.plan ? planned.reason : null });
        return { ok: false, reason: "observe" };
      }
      return enqueueCaseTicketStage(tx, { snapshot, trigger, policy: { id: config.policyId, hash: config.policyHash }, env: input.env, threadId: input.threadId });
    });
  } catch (error: unknown) {
    console.warn("sav_v2_customer_reply_stage", { status: "failed", error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
    return null;
  }
}
