// V2 ticket states (local, OFF): admission of the `ticket_stage` effect. ONE case execution per (case, target, trigger), planned by pole A's rule (`planCaseTicketStage`).
// « Waiting for the customer » is queued INSIDE the transaction that records a confirmed reply (so a confirmed reply without its stage cannot exist, and a replay or a
// recovery returns the same row); « closed » is queued by `case-resolution.ts`. This file depends on no driver: the reply driver calls it from its receipt.
import "server-only";
import { and, asc, desc, eq, gt, gte, inArray, like, max } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCaseEvents, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { ticketHandbackSchemaInstalled } from "./case-schema-v11";
import { executionJournal, type ExecutionTx } from "../intake/execution-store";
import { TICKET_STAGE_CONTRACT, TICKET_STAGE_GENERATION, TICKET_STAGE_LEGACY_CANCELLED, type TicketStagePayload } from "./case-ticket-stage";
import { caseThreadlessHandoffNoteText } from "./case-reply-summary-note";
import { caseDedupeKey, caseTeamPartRequests, SAV_CASE_ADMISSION_TEAM_REASONS, SAV_CASE_AWAITING_V2_ATTRIBUTION, SAV_CASE_OWNER_RETURN_COMMAND, type CaseSnapshot } from "./case-types";
import { caseHandoffStageEnabled, customerReplyStageMode, planCaseTicketStage, readCaseTicketStageConfig, type CaseTicketStageTrigger } from "./customer-return";


export type EnqueueTicketStageResult =
  | Readonly<{ ok: true; executionId: string; created: boolean; key: string }>
  | Readonly<{ ok: false; reason: string }>;
type StageCase = Pick<CaseSnapshot, "caseId" | "ticketId" | "owner" | "phase" | "sensitivity" | "body" | "threadIds" | "admission">;

/**
 * SAV-92 (review of batch 2, finding 2): the team still has its part of the customer's message. Only the team parts of the admission in force (the latest
 * mail: a new customer mail re-qualifies the case and ends the freeze of the previous one), and only until a person replies on the case after that admission
 * (an observed `human_outbound`: the team answered its part). A request handed off for another reason never freezes the stage. Read in the caller's transaction.
 */
export async function caseTeamPartPending(tx: ExecutionTx, snapshot: Pick<CaseSnapshot, "caseId" | "admission" | "body">): Promise<boolean> {
  if (!caseTeamPartRequests(snapshot).length) return false;
  const [reply] = await tx.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, snapshot.caseId), eq(savCaseEvents.kind, "outbound_observed"),
    eq(savCaseEvents.direction, "human_outbound"), gt(savCaseEvents.caseVersion, snapshot.admission?.version ?? 0))).limit(1);
  return !reply;
}

/** SAV-224: an agent reply observed on the case after the customer mail recorded at `version` (the « attente de contact » that must win over « Nouveau »). */
export async function agentRepliedAfter(tx: Pick<ExecutionTx, "select">, caseId: string, version: number): Promise<boolean> {
  const [row] = await tx.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.direction, "agent_outbound"),
    gt(savCaseEvents.caseVersion, version))).limit(1);
  return Boolean(row);
}

/** Date of the latest customer mail recorded on the case, read in the caller's transaction. */
export async function lastCustomerInboundAt(tx: ExecutionTx, caseId: string): Promise<string | null> {
  const [row] = await tx.select({ at: max(savCaseEvents.occurredAt) }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "inbound_confirmed")));
  return row?.at ? new Date(row.at).toISOString() : null;
}

/**
 * SAV-92 (17/11): the version of the V2 hand-over still in force, read in the caller's transaction: the case is with the team on a hand-over nobody took yet
 * (`human_takeover` sets `humanSince`; a case waiting for its V2 attribution is not a hand-over). The latest `owner_changed` is then that hand-over.
 */
export async function openHandoffVersion(tx: ExecutionTx, snapshot: Pick<CaseSnapshot, "caseId" | "owner" | "phase" | "body"> & Partial<Pick<CaseSnapshot, "threadIds">>): Promise<number | undefined> {
  const handoff = snapshot.body.handoff;
  if (snapshot.owner !== "human" || snapshot.phase !== "handoff_pending" || !handoff || handoff.humanSince || handoff.reason === SAV_CASE_AWAITING_V2_ATTRIBUTION) return undefined;
  const [row] = await tx.select({ version: savCaseEvents.caseVersion }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, snapshot.caseId), eq(savCaseEvents.kind, "owner_changed")))
    .orderBy(desc(savCaseEvents.caseVersion)).limit(1);
  if (row) return row.version;
  // Ugo (25/11): a case refused at entry (a team reason of the admission) is born with the team WITH its mail: no `owner_changed`, its hand-over is its
  // FIRST admission decision (one version per case: a later re-admission keeps the same key).
  if (snapshot.threadIds?.length && SAV_CASE_ADMISSION_TEAM_REASONS.some(reason => reason === handoff.reason)) {
    const [admitted] = await tx.select({ version: savCaseEvents.caseVersion }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, snapshot.caseId), eq(savCaseEvents.kind, "admission_decided")))
      .orderBy(asc(savCaseEvents.caseVersion)).limit(1);
    return admitted?.version;
  }
  if (snapshot.threadIds?.length !== 0) return undefined;
  // SAV-99 (Ugo 19/11): a ticket a person gave the agent without any mail, that the agent did not take, is born with the team (`openCaseFromHubspotTicket`
  // with a wait reason): no `owner_changed`, its hand-over is that birth, i.e. its one `crm_observed` input.
  const [born] = await tx.select({ version: savCaseEvents.caseVersion }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, snapshot.caseId), eq(savCaseEvents.kind, "crm_observed")))
    .orderBy(asc(savCaseEvents.caseVersion)).limit(1);
  return born?.version;
}

/** SAV-190: the hand-over at this version is the return of a person's assignment the agent did not take (`returnCaseTicketToTeam`, its command key). */
async function ownerReturnHandoff(tx: Pick<ExecutionTx, "select">, caseId: string, version: number): Promise<boolean> {
  const [event] = await tx.select({ key: savCaseEvents.dedupeKey }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.caseVersion, version))).limit(1);
  return !!event?.key.startsWith(caseDedupeKey.command(SAV_CASE_OWNER_RETURN_COMMAND));
}

/** SAV-190 r6: the case without mail was opened by a person's assignment to Setup (its stored transition key), not by an app ticket. */
async function threadlessFromOwnerAssignment(tx: Pick<ExecutionTx, "select">, caseId: string): Promise<boolean> {
  const [{ readCaseThreadlessSource }, { isOwnerAssignmentKey }] = await Promise.all([import("./case-store"), import("./threadless-guard")]);
  const source = await readCaseThreadlessSource(tx, caseId);
  return !!source && isOwnerAssignmentKey(source.ownerTransitionKey);
}

/**
 * SAV-190 r8 (review Astra r7, point 2): whether a queued hand-over stage hands back a person's assignment the agent did not take. The flag the queue writes
 * since r6, or, for a stage queued by `main` (no flag), the same provenance read again on the case: the executor and the report never rely on the flag alone.
 */
export async function stageIsOwnerHandBack(db: Pick<ExecutionTx, "select">, caseId: string, threadIds: readonly string[], payload: TicketStagePayload): Promise<boolean> {
  if (payload.ownerHandBack) return true;
  if (payload.trigger.kind !== "handoff_recorded" || payload.intent.target !== "handoff") return false;
  return await ownerReturnHandoff(db, caseId, payload.trigger.caseVersion) || (!threadIds.length && await threadlessFromOwnerAssignment(db, caseId));
}

/**
 * SAV-190 r9 (review Astra r8, stopping rule): a hand-back of a person's assignment that `main` queued (no generation) and that nothing has sent yet (every
 * effect still `planned`, or none) is never run as queued: it is cancelled, with no HubSpot call, and the ticket is evaluated again by the r8 rules. One
 * effect already sent, acknowledged, uncertain or confirmed: kept, only verified and finished as today (never sent again).
 */
export async function legacyHandBackStage(db: Pick<ExecutionTx, "select">, caseId: string, threadIds: readonly string[], payload: TicketStagePayload,
  effectStates: readonly string[]): Promise<"cancel" | "engaged" | null> {
  if (payload.generation !== undefined || payload.trigger.kind !== "handoff_recorded" || !await stageIsOwnerHandBack(db, caseId, threadIds, payload)) return null;
  return effectStates.every(state => state === "planned") ? "cancel" : "engaged";
}

const OPEN_STAGES = ["pending", "running", "waiting", "uncertain"];

/**
 * SAV-190 r9: before the ticket's hand-back is planned again, its hand-back stages since the assignment (`since`) are read: one from `main` that sent nothing
 * is cancelled; any other one open or confirmed (sent by `main`, or this code's) is `engaged`: only verified, never planned a second time.
 */
export async function cancelLegacyHandBackStages(caseId: string, threadIds: readonly string[], since: Date, now = new Date()): Promise<{ engaged: boolean }> {
  const db = requireDb();
  const rows = await db.select().from(savCaseEffectExecutions).where(and(eq(savCaseEffectExecutions.caseId, caseId),
    like(savCaseEffectExecutions.replyKey, "case-stage:%:handoff:%"), inArray(savCaseEffectExecutions.state, [...OPEN_STAGES, "confirmed"]),
    gte(savCaseEffectExecutions.createdAt, since)));
  let engaged = false;
  for (const row of rows) {
    const effects = await db.select({ state: savIntakeEffects.state }).from(savIntakeEffects).where(eq(savIntakeEffects.executionId, row.id));
    const legacy = row.state === "confirmed" ? null
      : await legacyHandBackStage(db, caseId, threadIds, decryptSavPayload<TicketStagePayload>(row.payloadCiphertext), effects.map(effect => effect.state));
    // A pass holding its lease right now holds it too (`HOLD_LEGACY_REEVALUATION`, no call): cancelled all the same, its later write is fenced out.
    if (legacy !== "cancel") {
      engaged = true;
      continue;
    }
    await db.update(savCaseEffectExecutions).set({ state: "refused", reason: TICKET_STAGE_LEGACY_CANCELLED, leaseToken: null, leaseUntil: null, updatedAt: now })
      .where(and(eq(savCaseEffectExecutions.id, row.id), eq(savCaseEffectExecutions.state, row.state)));
  }
  return { engaged };
}

/** A's rule on the facts read in the caller's transaction, exactly as the queue applies it (also read by the reply's summary note, SAV-92 16/11, so the
 * note names only a stage this very rule plans). Null: the key could not be built. Writes nothing. */
export async function planCaseTicketStageNow(tx: ExecutionTx, input: Readonly<{ snapshot: StageCase; trigger: CaseTicketStageTrigger; env: () => Record<string, string | undefined> }>) {
  const { snapshot } = input;
  // Read outside the catch, as before: an unreadable configuration fails the caller's transaction, it is never taken for « no stage ».
  const config = readCaseTicketStageConfig(input.env());
  const handoff = input.trigger.kind === "handoff_recorded";
  try {
    // SAV-92 (17/11): a hand-over trigger reads only what its rule needs (its switch, the hand-over in force); the other triggers read exactly what they read before.
    const handoffVersion = handoff ? await openHandoffVersion(tx, snapshot) : undefined;
    return planCaseTicketStage({
      config, caseId: snapshot.caseId, ticketId: snapshot.ticketId,
      case: { owner: snapshot.owner, phase: snapshot.phase, sensitivity: snapshot.sensitivity, cycle: snapshot.body.cycle,
        ...(!handoff && await caseTeamPartPending(tx, snapshot) ? { teamPartPending: true } : {}), ...(handoffVersion === undefined ? {} : { handoffVersion }) },
      trigger: input.trigger, lastCustomerInboundAt: handoff ? null : await lastCustomerInboundAt(tx, snapshot.caseId),
      ...(handoff ? { handoffStage: caseHandoffStageEnabled(input.env()) } : {}),
      ...(input.trigger.kind === "customer_reply_recorded" ? { customerReplyStage: customerReplyStageMode(input.env()) === "on",
        agentRepliedSince: await agentRepliedAfter(tx, snapshot.caseId, input.trigger.caseVersion) } : {}),
    });
  } catch { return null; }
}

/**
 * Plans with A's rule, then queues. Inside the caller's transaction, the case already locked by the caller. Idempotent: the unique key makes a second call, a concurrent call or
 * a replay the same execution; a cancelled execution stays cancelled (its key is never reused). Never throws for a rule that says no: the reason is returned.
 */
export async function enqueueCaseTicketStage(tx: ExecutionTx, input: Readonly<{
  snapshot: StageCase; trigger: CaseTicketStageTrigger; policy: Readonly<{ id: string; hash: string }>; env: () => Record<string, string | undefined>; threadId?: string;
  /** SAV-92 (16/11): sealed with a « closed » stage only (its closure note's families); never part of the key, never read for « waiting ». */
  closureFamilies?: readonly string[];
  smartClosure?: { caseVersion: number };
}>): Promise<EnqueueTicketStageResult> {
  const { snapshot } = input;
  const planned = await planCaseTicketStageNow(tx, input);
  if (!planned) return { ok: false, reason: "key_invalid" };
  if (!planned.plan) return { ok: false, reason: planned.reason };
  const threadId = input.threadId ?? snapshot.threadIds.at(-1);
  // SAV-99: the hand-over of a ticket without any mail (no thread) is the one stage that needs none; every other stage keeps its thread.
  const threadless = input.trigger.kind === "handoff_recorded" && !snapshot.threadIds.length;
  if (!threadId && (!threadless || !await ticketHandbackSchemaInstalled(tx))) return { ok: false, reason: "no_thread" };
  const key = planned.intent.key;
  // SAV-190 (review Astra 03/12, P1-2): a person's assignment the agent did not take, given back on a case WITH mail, leaves the same short note with its reason.
  const ownerReturn = planned.intent.target === "handoff" && input.trigger.kind === "handoff_recorded" && await ownerReturnHandoff(tx, snapshot.caseId, input.trigger.caseVersion);
  // SAV-190 r6 (Ugo 04/12): such a hand-back, or the one of a ticket without mail born from a person's assignment (never an app ticket's), writes « Nouveau »
  // and its note, never the priority.
  const ownerHandBack = ownerReturn || (threadless && await threadlessFromOwnerAssignment(tx, snapshot.caseId));
  const ownerReturnNote = ownerReturn && snapshot.threadIds.length && !snapshot.body.handoff?.smartTransfer?.note ? caseThreadlessHandoffNoteText(snapshot.body.handoff?.reason) : undefined;
  const payload: TicketStagePayload = { contract: TICKET_STAGE_CONTRACT, generation: TICKET_STAGE_GENERATION, intent: planned.intent, trigger: input.trigger,
    ...(planned.intent.target === "handoff" && snapshot.body.handoff?.smartTransfer?.note ? { smartHandoffNote: snapshot.body.handoff.smartTransfer.note } : {}),
    ...(ownerReturnNote ? { smartHandoffNote: ownerReturnNote } : {}),
    ...(ownerHandBack ? { ownerHandBack: true as const } : {}),
    ...(planned.intent.target === "closed" && input.smartClosure ? { smartClosure: input.smartClosure } : {}),
    ...(planned.intent.target === "closed" && input.closureFamilies ? { closureFamilies: [...new Set(input.closureFamilies)].slice(0, 20) } : {}) };
  const [created] = await tx.insert(savCaseEffectExecutions).values({
    caseId: snapshot.caseId, replyKey: key, threadId: threadId ?? null, policyId: input.policy.id, policyHash: input.policy.hash, payloadCiphertext: encryptSavPayload(payload),
  }).onConflictDoNothing().returning({ id: savCaseEffectExecutions.id });
  if (created) {
    await executionJournal(tx, created.id, "ticket_stage_admitted", { key, target: planned.intent.target, trigger: input.trigger.kind });
    return { ok: true, executionId: created.id, created: true, key };
  }
  const [existing] = await tx.select({ id: savCaseEffectExecutions.id }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.replyKey, key));
  return existing ? { ok: true, executionId: existing.id, created: false, key } : { ok: false, reason: "key_conflict" };
}

