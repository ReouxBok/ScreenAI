import "server-only";
import { beforeSavRecoveryCutoff } from "./recovery-cutoff";
import { intakeMessageHistorical } from "./intake/launch-boundary";
import { guardLegacyIntakeOccupation } from "./intake/legacy-occupation";
import { and, desc, eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savActions, savMessages, savThreads } from "@/db/schema";
import { savAutomationMode, savReleaseStage } from "./config";
import { savWriteDenial } from "./action-policy";
import { assertSavOutboundRecipientAllowed } from "./policy";
import { isSavMessageEligible } from "./cutover";
import { assertSavCurrentTicketReview } from "./manual-tickets";
import { assertSavCurrentManualReply } from "./manual-replies";
import { assertSavCurrentPartnershipForward, isSavPartnershipForward } from "./partnership-forward";
import { savEffectiveReceivedAt } from "@/lib/sav/message-order";

/** Load current state as close as possible to the external mutation. */
async function loadSavWriteAuthority(actionId: string) {
  const db = requireDb();
  const [action] = await db.select().from(savActions).where(eq(savActions.id, actionId)).limit(1);
  if (!action) throw new Error("SAV_ACTION_NOT_FOUND");
  const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, action.threadId)).limit(1);
  if (!thread) throw new Error("SAV_THREAD_NOT_FOUND");
  const [latest] = await db.select().from(savMessages).where(and(
    eq(savMessages.threadId, thread.id), eq(savMessages.direction, "inbound"),
  )).orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1);
  const source = !action.messageId || action.messageId === latest?.id ? latest
    : (await db.select({ receivedAt: savMessages.receivedAt }).from(savMessages).where(eq(savMessages.id, action.messageId)))[0];
  if (await beforeSavRecoveryCutoff(new Date(Math.min(action.createdAt.getTime(), source?.receivedAt.getTime() ?? Infinity)), db))
    throw new Error("SAV_ACTION_BEFORE_RECOVERY_PAUSE");
  const denial = savWriteDenial({
    releaseStage: savReleaseStage(),
    mode: savAutomationMode(), writesDisabled: process.env.SAV_WRITES_DISABLED === "true",
    kind: action.kind, actorType: action.actorType, pilotBatchId: action.pilotBatchId,
    status: action.status, aiPaused: thread.aiPaused, messageId: action.messageId,
    latestInboundId: latest?.id ?? null, latestInboundCreatedAt: latest?.createdAt ?? null,
    followup: Boolean(action.payload.followupSequence), threadStatus: thread.status,
    actionCreatedAt: action.createdAt,
    statusTarget: String(action.payload.target ?? ""),
    manualReplyConfirmed: action.payload.manualReplyConfirmed === true,
  });
  if (denial) throw new Error(denial);
  if (action.messageId && await intakeMessageHistorical(action.messageId)) throw new Error("SAV_MESSAGE_HISTORICAL_OUTSIDE_AUTOMATION");
  if (!action.messageId || !await isSavMessageEligible(action.messageId)) throw new Error("SAV_MESSAGE_BEFORE_CUTOVER");
  if (savReleaseStage() === "v0" && ["create_ticket", "link_ticket"].includes(action.kind)) await assertSavCurrentTicketReview(action);
  if (isSavPartnershipForward(action)) await assertSavCurrentPartnershipForward(action);
  else if (savReleaseStage() === "v0" && action.kind === "send_reply") await assertSavCurrentManualReply(action);
  if (!isSavPartnershipForward(action) && ["send_reply", "request_human"].includes(action.kind)) assertSavOutboundRecipientAllowed(thread.customerEmail);
  return { action, thread, latest };
}

export async function assertSavWriteAllowed(actionId:string){
 const authority=await loadSavWriteAuthority(actionId);
 await guardLegacyIntakeOccupation(authority.action);
 return loadSavWriteAuthority(actionId);
}
