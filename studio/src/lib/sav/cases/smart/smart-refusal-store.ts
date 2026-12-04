import "server-only";
import { confirmedReminderOrigin, finalTextProblem } from "./smart-reply-final";
import type { CaseReplyProposal } from "../case-effects";
import { listCaseEvents, type CaseTx } from "../case-store";
import { caseReplyTriggerOf } from "../investigation-intent";
import { readCaseInvestigationProgress } from "../investigation-record";
import { reviewedReplyBody } from "../case-reply-outbound";
import { createHash } from "node:crypto";
import { and, asc, gte, like, lt } from "drizzle-orm";
import { requireDb } from "@/db";
import { savSyncState } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload } from "../../crypto";

export const SMART_REFUSAL_PREFIX = "sav-v2-smart-refusal.v1";
const retention = 30 * 86_400_000;

export type SmartRefusal = {
  caseId: string; inputKey: string; call: number | null; caseVersion?: number; pass: number;
  control: "cerveau" | "contre_lecture" | "validateur" | "derniere_porte";
  body: string; problems: ReadonlyArray<{ code: string; sentence: string }>;
  sources: ReadonlyArray<{ cardId: string; version: string }>;
  next: "reecriture" | "equipe";
};

async function withinArchiveDeadline(caseId: string, write: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([write(), new Promise<void>(resolve => {
      timer = setTimeout(() => { console.warn("sav_smart_refusal_write_slow", { caseId }); resolve(); }, 1500);
    })]);
  } catch { console.warn("sav_smart_refusal_write_failed", { caseId }); }
  finally { if (timer) clearTimeout(timer); }
}

export function storeFinalReplyRefusal(proposal: CaseReplyProposal, code: string, next: SmartRefusal["next"]) {
  return withinArchiveDeadline(proposal.caseId, () => requireDb().transaction(tx => archiveFinalRefusal(tx, proposal, code, next)));
}

export type RecordedReply = Pick<CaseReplyProposal, "caseId" | "triggerEventId" | "caseVersion" | "purpose" | "text" | "procedures">;

export async function archiveFinalRefusal(tx: CaseTx, proposal: RecordedReply, code: string, next: SmartRefusal["next"], body = reviewedReplyBody(proposal.text)) {
  if (proposal.purpose === "reminder") {
    const origin = await confirmedReminderOrigin(tx, proposal);
    if (origin && origin.proposal.purpose !== "reminder" && finalTextProblem(origin)) {
      await archiveFinalRefusal(tx, origin.proposal, code, next);
      await insertSmartRefusal(tx, { caseId: proposal.caseId, inputKey: proposal.triggerEventId, call: null, caseVersion: proposal.caseVersion, pass: 1,
        control: "derniere_porte", body, problems: [{ code: `origine_${code}`, sentence: reviewedReplyBody(origin.proposal.text) }], next, sources: [] }, new Date());
      return;
    }
  }
  let sources = (proposal.procedures ?? []).map(({ procedure }) => ({ cardId: procedure.knowledgeId, version: procedure.contentVersionId }));
  try {
    const events = await listCaseEvents(proposal.caseId, undefined, tx);
    const input = events.find(event => caseReplyTriggerOf([event], `in:${event.id}`) === proposal.triggerEventId);
    if (input) {
      const reading = readCaseInvestigationProgress(events.filter(event => event.caseVersion <= proposal.caseVersion + 1), `in:${input.id}`);
      if (reading.state === "found" && reading.record.decision) sources = reading.record.decision.knowledge.map(card => ({ cardId: card.knowledgeId, version: card.contentVersionId }));
    }
  } catch { console.warn("sav_smart_refusal_sources_unavailable", { caseId: proposal.caseId }); }
  await insertSmartRefusal(tx, { caseId: proposal.caseId, inputKey: proposal.triggerEventId, call: null, caseVersion: proposal.caseVersion, pass: 1,
    control: "derniere_porte", body, problems: [{ code, sentence: body }], next, sources }, new Date());
}

/** A repeated delivery of the same rejection has the same key and cannot extend retention. */
export function storeSmartRefusal(refusal: SmartRefusal, now = new Date(), durable = false) {
  // R2 consumes the refusal before the next model call. Wait for its durable row.
  if (durable) return insertSmartRefusal(requireDb(), refusal, now);
  return withinArchiveDeadline(refusal.caseId, () => writeSmartRefusal(refusal, now));
}

async function insertSmartRefusal(db: Pick<CaseTx, "insert" | "delete">, refusal: SmartRefusal, now = new Date()) {
  const id = createHash("sha256").update(JSON.stringify([refusal.inputKey, refusal.call, refusal.caseVersion ?? null, refusal.pass, refusal.control, refusal.body, refusal.problems])).digest("hex");
  await db.insert(savSyncState).values({ key: `${SMART_REFUSAL_PREFIX}:${refusal.caseId}:${id}`, status: "done",
    cursor: encryptSavPayload(refusal), startedAt: now, completedAt: now, updatedAt: now }).onConflictDoNothing();
  await purgeSmartRefusals(now, db);
}

async function writeSmartRefusal(refusal: SmartRefusal, now: Date) {
  try {
    await insertSmartRefusal(requireDb(), refusal, now);
  } catch {
    console.warn("sav_smart_refusal_write_failed", { caseId: refusal.caseId, control: refusal.control });
  }
}

export async function purgeSmartRefusals(now = new Date(), db: Pick<CaseTx, "delete"> = requireDb()) {
  await db.delete(savSyncState).where(and(like(savSyncState.key, `${SMART_REFUSAL_PREFIX}:%`), lt(savSyncState.startedAt, new Date(now.getTime() - retention))));
}

/** Staff dossier only. A read failure leaves the other parts of the dossier available. */
export async function readSmartRefusals(caseId: string, now = new Date()) {
  try {
    if (!/^[a-f0-9-]{36}$/i.test(caseId)) return { available: false, drafts: [] };
    const rows = await requireDb().select({ cursor: savSyncState.cursor }).from(savSyncState)
      .where(and(like(savSyncState.key, `${SMART_REFUSAL_PREFIX}:${caseId}:%`), gte(savSyncState.startedAt, new Date(now.getTime() - retention))))
      .orderBy(asc(savSyncState.startedAt), asc(savSyncState.key));
    return { available: true, drafts: rows.map(row => decryptSavPayload<SmartRefusal>(row.cursor!)) };
  } catch {
    return { available: false, drafts: [] };
  }
}
