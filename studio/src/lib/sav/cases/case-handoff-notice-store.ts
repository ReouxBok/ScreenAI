// V2 human handoff notice (local, OFF): admission, driver and pass of the Slack notice, on the EXISTING executor and ledger.
// There is one executor (`intake/executor.ts::executeIntakePass`) and one ledger (`sav.intake_effects` + its journal); this file only says what is different for a notice:
//   admission  `enqueueHandoffNotice`: ONE case execution per final handoff decision (unique key = case + input), sealed with the decision's report and nothing else.
//              Idempotent: a second call, a concurrent call, a replay after a crash all return the same execution.
//   driver     what is checked before every plan, marker and send (mode, pauses, the execution's permission, the lease, and under the case lock that the decision is still
//              the final word); the CRM is read just before the plan so the links are verified; what is recorded once the post is confirmed.
//   pass       `runHandoffNoticePass`: the open notices, oldest first. A Slack answer that is lost or unclear is verified by reading the channel, never posted again.
//   note       SAV-92 (Ugo 14/11): once the post is confirmed, the same execution writes ONE HubSpot note on the case's ticket with the synthesis of the stored case,
//              through the EXISTING V2 case note effect (`buildCaseNoteIntent` / `buildCaseNoteAssociateIntent`: key `note:<caseId>:handoff:<hash of input>`,
//              marker before the call, an uncertain result only verified, never written again). Only when the policy grants `append_case_note`; otherwise
//              the notice ends as before and the journal says the note was not granted.
// Nothing here is called by a route, a cron or an action: the caller injects the clock, the network and the policy. OFF until `SAV_HANDOFF_NOTICE=on` AND the execution
// policy grants `notify_case_handoff`; `SAV_CASE_EFFECTS` (reply and note effects) is neither read nor needed.
import { caseReplyTriggerOf } from "./investigation-intent";
import { smartAutonomyEnabled, SMART_PARTIAL_TRANSFER, SMART_UNSENT_TRANSFER } from "./smart/smart-autonomy";
import { readSmartTeamTask, SMART_TEAM_TASK_KEY_PREFIX } from "./case-smart-team-tasks";
import { SAV_CASE_KNOWLEDGE_EMBEDDING_PURPOSE } from "./investigation-budgeted-retrieval";
import { caseHandoffNoticeRows, customerNoticeReplyState, smartTaskNoticeKeys } from "./case-customer-notice-store";
import { handoffReplyTrigger } from "./case-terminal-reply";
import "server-only";
import { parkCaseEffect } from "../recovery-cutoff";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, like, lt, lte, ne, notExists, notLike, or, sql } from "drizzle-orm";
import { after } from "next/server";
import { requireDb } from "@/db";
import { savCaseCalls, savCaseEffectExecutions, savCaseEvents, savCaseReplyValidations, savIntakeEffectJournal, savIntakeEffects, savMessages, savThreads } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { readSavAgentPause, SAV_AGENT_PAUSE_CODES, savAgentPauseCode } from "../intake/agent-pause";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "../intake/execution-policy";
import { deferExecutionEffect, executionJournal, type ExecutionLease, type ExecutionTx } from "../intake/execution-store";
import type { PassDriver } from "../intake/executor";
import { executeIntakePass } from "../intake/executor";
import type { Effect, EffectAck, EffectIntent, Execution, ExecutionOptions, ExecutionPayload, ExecutorAdapters } from "../intake/execution-types";
import { savIntakeRuntimeConfig } from "../intake/runtime-contract";
import { ownedExecution, settleVerification } from "./case-effect-driver";
import { caseEffectSchemaInstalled } from "./case-effect-recovery";
import { ticketHandbackSchemaInstalled } from "./case-schema-v11";
import { createHandoffCrmReader, type HandoffCrmReader } from "./case-handoff-crm";
import { nextSweepPage } from "./case-sweep-cursor";
import {
  handoffSlackWorkedOnly, buildHandoffNoticeIntent, CONVERSATION_LINE_PREFIX, HANDOFF_NOTICE_CONTRACT, handoffNoteText, HANDOFF_NOTICE_KEY_PREFIX, awaitingHandoff, staleHandoffEventKinds, handoffNoticeFacts, handoffNoticeKey, handoffNoticeTrigger,
  agentNotTakenNoticeTrigger, entryRefusalNotice, HANDOFF_REASON_LABELS, judgeHandoffCrm, readHandoffNoticeConfig, renderHandoffNotice, teamPartNoticeTriggers, type HandoffNoticeFacts, type HandoffNoticeTrigger,
} from "./case-handoff-notice";
import type { CaseEvent } from "./case-types";
import { createHandoffSlackAdapters, SLACK_NOT_POSTED_PREFIX, type HandoffSlackAdapters } from "./case-handoff-slack";
import { handoffConversationId, type CaseHandoffReceived } from "./case-handoff-summary";
import { caseReceivedAttachments, type CaseStoredMailBody } from "./investigation-customer-attachments";
import { caseCustomerOwnText } from "./investigation-customer-context";
import { buildCaseNoteAssociateIntent, buildCaseNoteIntent, type CaseNoteCreateIntent } from "./case-effect-intents";
import { caseNoteAssociationKey, caseNoteKey, caseReplyKey, readCaseEffectsMode, SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { createIntakeExecutorAdapters } from "../intake/execution-adapters";
import { investigationHandoffCommand, readCaseInvestigationProgress } from "./investigation-record";
import { lockCaseForWrite, listCaseEvents, readCase } from "./case-store";
import { SAV_SMART_HANDOFF_REASONS } from "./smart/smart-contract";
import { readSmartHandoffTraceReason, SMART_HANDOFF_TRACE_TIMEOUT_MS } from "./smart/smart-trace-store";
import { caseNotTakenWhy } from "./case-reply-summary-note";
import { handoffActivationSinceMs } from "./case-handoff-stage";

const LEASE_MS = 80_000;
/** After this many refusals by Slack itself (nothing posted) the effect is no longer taken back: it is verified and left to a person. */
export const HANDOFF_NOT_POSTED_RETRIES = 3;
const fault = (code: string): never => { throw Error(`SAV_HANDOFF_NOTICE_${code}`); };
const code = (error: unknown) => (error instanceof Error ? error.message : "UNKNOWN_ERROR").replace(/[^A-Z0-9_.:-]/gi, "_").slice(0, 160);

/** The sealed payload of a notice execution: what the decision said, already made safe. The channel, the portal and the links are never in it (read when the notice is planned). */
export type HandoffNoticePayload = Readonly<{ contract: typeof HANDOFF_NOTICE_CONTRACT; key: string; facts: HandoffNoticeFacts; teamOwnerId: string | null; smartAutonomy?: true;
  /** SAV-92: the HubSpot handoff note, sealed at admission (text and time never rebuilt). Absent from notices admitted before it existed. */
  note?: Readonly<{ interactionId: string; text: string; at: string }> }>;
const ackOf = (effect: Effect) => effect.ackCiphertext ? decryptSavPayload<EffectAck>(effect.ackCiphertext) : null;
const NOTE_KINDS = new Set(["note_create", "note_associate"]);

/**
 * The HubSpot note of a handoff: team-facing, from the sealed synthesis of the stored case (already masked). Undefined without a synthesis.
 * SAV-92 (Ugo 16/11): a short narrative (`handoffNoteText`), no longer the structured list. Same single note, same `interactionId` (hence the same
 * business keys and the same `[Studio intake: …]` marker the HubSpot verification and the reconciliation rely on); the text is sealed at admission.
 */
export function handoffNoteOf(facts: HandoffNoticeFacts, at: string): HandoffNoticePayload["note"] | undefined {
  if (!facts.summary) return undefined;
  const interactionId = `handoff:${createHash("sha256").update(facts.inputKey).digest("hex").slice(0, 32)}`;
  return { interactionId, text: handoffNoteText({ ...facts, summary: facts.summary }), at };
}
const payloadOf = (row: typeof savCaseEffectExecutions.$inferSelect) => decryptSavPayload<HandoffNoticePayload>(row.payloadCiphertext);
const effectIntent = (effect: Effect) => decryptSavPayload<EffectIntent>(effect.intentCiphertext);

// ---------------------------------------------------------------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------------------------------------------------------------

export type EnqueueHandoffNoticeResult =
  | Readonly<{ ok: true; executionId: string; created: boolean; key: string }>
  | Readonly<{ ok: false; code: "notice_off" | "case_unknown" | "no_trigger" | "no_thread"; why?: string }>;

async function readJournal(caseId: string) {
  const events = [];
  for (let page = await listCaseEvents(caseId, { limit: 500 }); page.length; page = await listCaseEvents(caseId, { afterVersion: page.at(-1)!.caseVersion, limit: 500 })) {
    events.push(...page);
    if (page.length < 500) break;
  }
  return events;
}

/**
 * SAV-92 (15/11): the files received on the case's last stored customer mails (names masked, type, size), read only; null when unreadable.
 * SAV-92 (16/11): and the customer's OWN text of those mails (quoted history and our replies left out), only scanned for links by the synthesis (never sealed).
 */
async function readReceivedAttachments(threadIds: readonly string[]): Promise<CaseHandoffReceived | null> {
  if (!threadIds.length) return null;
  try {
    const rows = await requireDb().select({ body: savMessages.bodyCiphertext }).from(savMessages)
      .where(and(inArray(savMessages.threadId, [...threadIds]), eq(savMessages.direction, "inbound"))).orderBy(sql`${savMessages.receivedAt} desc`).limit(10);
    const bodies = rows.map(row => { try { return decryptSavPayload<CaseStoredMailBody>(row.body); } catch { return null; } });
    const linkTexts = bodies.flatMap(body => { try { return typeof body?.text === "string" ? [caseCustomerOwnText(body.text)] : []; } catch { return []; } });
    return { ...caseReceivedAttachments(bodies), ...(linkTexts.length ? { linkTexts } : {}) };
  } catch { return null; }
}

/**
 * The trigger, read from the STORED case: the latest investigation record holds an accepted decision to hand the case to the team and nothing happened since. Nothing comes
 * from a caller except the policy the execution is queued under (as for a reply). Idempotent on (case, input): the unique reply key makes any second call, concurrent or
 * replayed, the same execution; a cancelled execution stays cancelled (its key is never reused).
 */
export async function enqueueHandoffNotice(input: Readonly<{ caseId: string; policy: Readonly<{ id: string; hash: string }>; env: () => Record<string, string | undefined>;
  /** SAV-92 (review of batch 2, finding 1): only the notice of this input (the reply passage proving the team part of the mail it answers is queued). */ inputKey?: string }>): Promise<EnqueueHandoffNoticeResult> {
  const env = input.env();
  const regularConfig = readHandoffNoticeConfig(env);
  const config = readHandoffNoticeConfig(env, true);
  if (config.mode !== "on") return { ok: false, code: "notice_off", why: regularConfig.mode === "off" ? regularConfig.why : config.why };
  if (regularConfig.mode === "off") {
    // Durable recovery only. This key is readable even if the case or event payload is corrupt.
    const [task] = await requireDb().select({ id: savCaseEvents.id }).from(savCaseEvents)
      .where(and(eq(savCaseEvents.caseId, input.caseId), eq(savCaseEvents.kind, "observation_recorded"),
        like(savCaseEvents.dedupeKey, `${SMART_TEAM_TASK_KEY_PREFIX}%`))).limit(1);
    if (!task) return { ok: false, code: "notice_off", why: regularConfig.why };
  }
  const snapshot = await readCase(input.caseId);
  if (!snapshot) return regularConfig.mode === "off"
    ? { ok: false, code: "notice_off", why: regularConfig.why } : { ok: false, code: "case_unknown" };
  const events = await readJournal(snapshot.caseId), trigger = handoffNoticeTrigger(snapshot, events);
  // SAV-92 (review of batch 2, finding 1): the latest decision's notice, then every team part an earlier input still owes the team (same key per input: idempotent).
  const parts = teamPartNoticeTriggers(snapshot, events).filter(part => !trigger.ok || part.inputKey !== trigger.inputKey);
  // SAV-99 (Ugo 19/11): a ticket a person gave the agent, that the agent did not take, is born with the team: no investigation, its own fixed notice, and
  // possibly no thread (a ticket without mail); its key is `handoff-notice:<case>:ticket:<event>` (0055 lets that one execution have no thread).
  const notTaken = !trigger.ok && !parts.length ? agentNotTakenNoticeTrigger(snapshot, events, caseNotTakenWhy) : null;
  // Ugo (25/11): only hand-overs recorded since the activation (`SAV_V2_HANDOFF_STAGE_SINCE`) are noticed, never the old cases of the window. Without a
  // valid date (or with `SAV_V2_HANDOFF_STAGE` off) the triggers behave as before. A case refused at entry never gets a notice (Ugo 25/11, firm: no trigger for it).
  const since = handoffActivationSinceMs(input.env());
  const recordedSince = (one: Extract<HandoffNoticeTrigger, { ok: true }>) => {
    if (since === null) return true;
    const at = events.find(event => event.caseVersion === one.recordedAtVersion)?.occurredAt;
    return at !== undefined && Date.parse(at) >= since;
  };
  const teamTasks = events.flatMap(event => {
    const task = readSmartTeamTask(event);
    return task ? [{ event, task }] : [];
  });
  const tasks = [];
  /** 30/11: the customer-notice tasks admitted below, by row key (`task:<event>`), with the trigger whose customer reply they stand for. */
  const customerNotices = new Map<string, string>();
  for (const { event, task } of teamTasks) {
    if (task.kind === "customer_notice") {
      const db = requireDb();
      if (await customerNoticeReplyState(db, snapshot.caseId, task.inputKey)) continue;
      if (task.waitForModelReply && readCaseEffectsMode(env).mode === "supervised" && handoffReplyTrigger(snapshot, events, env) === task.inputKey) {
        const replyKey = caseReplyKey(snapshot.caseId, task.inputKey);
        const [parent] = await db.select({ state: savCaseEffectExecutions.state }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.replyKey, replyKey));
        const validations = await db.select({ state: savCaseReplyValidations.state }).from(savCaseReplyValidations).where(eq(savCaseReplyValidations.replyKey, replyKey));
        if (parent ? parent.state !== "refused" : !validations.length || validations.some(row => row.state === "proposed" || row.state === "approved")) continue;
      }
    }
    if (task.kind === "customer_notice") customerNotices.set(`task:${event.id}`, task.inputKey);
    const reason = task.kind === "sensitive_request" ? "smart_sensitive_task" as const
      : task.kind === "customer_notice" ? "smart_customer_notice" as const : "smart_transferred_task" as const;
    tasks.push({ ok: true as const, caseId: snapshot.caseId, ticketId: snapshot.ticketId, inputKey: `task:${event.id}`, recordedAtVersion: event.caseVersion, reason,
      report: { need: task.need, expected: null, observed: null, trialIds: [], hypotheses: [], missingInformation: [], expectedIntervention: HANDOFF_REASON_LABELS[reason] } });
  }
  const coveredByTask = trigger.ok && (trigger.reason === SMART_PARTIAL_TRANSFER || trigger.reason === SMART_UNSENT_TRANSFER) &&
    teamTasks.some(({ task }) => trigger.reason === SMART_PARTIAL_TRANSFER ? task.kind === "transferred_request" && task.inputKey === trigger.inputKey
      : task.kind === "customer_notice");
  const triggered = [...(trigger.ok && !coveredByTask ? [trigger] : []), ...parts, ...(notTaken?.ok ? [notTaken] : []), ...tasks]
    .filter(one => input.inputKey === undefined || one.inputKey === input.inputKey);
  const all = triggered.filter(row => {
    if (row.inputKey.startsWith("task:")) return true;
    if (row.reason === SMART_PARTIAL_TRANSFER || row.reason === SMART_UNSENT_TRANSFER) return smartAutonomyEnabled(env);
    if (!recordedSince(row)) return false;
    if (input.env().SAV_HANDOFF_NOTICE === "on") return true;
    const read = readCaseInvestigationProgress(events, row.inputKey);
    return smartAutonomyEnabled(input.env()) && read.state === "found" && read.record.decision?.validation.outcome === "accepted"
      && Boolean(read.record.decision.validation.decision.smartAutonomy);
  });
  if (!all.length) {
    if (regularConfig.mode === "off") return { ok: false, code: "notice_off", why: regularConfig.why };
    if (triggered.length) return { ok: false, code: "no_trigger", why: since === null ? "handoff_since_missing" : "handoff_before_since" };
    return { ok: false, code: "no_trigger", why: trigger.ok ? "input_other" : notTaken?.ok === false && notTaken.why !== "not_handoff" ? notTaken.why : trigger.why };
  }
  const threadId = snapshot.threadIds.at(-1) ?? null;
  // A durable task can use the ticket-only key even when the general notice must wait for a thread.
  const admissible = threadId ? all : all.filter(row => row.inputKey.startsWith("task:") || row === notTaken);
  if (!admissible.length) return { ok: false, code: "no_thread" };
  if (!threadId && !await ticketHandbackSchemaInstalled(requireDb())) return { ok: false, code: "no_thread", why: "schema_v11_missing" };
  // 30/11: ONE Slack message per hand-off. With the regular notice on, the customer-notice task rides on the main notice of this pass as one line
  // (`customerNotice`), unless that notice was already queued without it or the task already has its own. A task already folded is never queued again,
  // whatever the switches.
  const fold = admissible.some(row => customerNotices.has(row.inputKey))
    ? await foldCustomerNotice(snapshot.caseId, admissible, trigger, customerNotices, regularConfig.mode === "on") : null;
  const queue = fold ? admissible.filter(row => !fold.dropped.has(row.inputKey)) : admissible;
  if (!queue.length) return { ok: false, code: "no_trigger", why: "customer_notice_folded" };
  const attachments = await readReceivedAttachments(snapshot.threadIds);
  const conversationId = config.analysisEmoji ? handoffConversationId(snapshot.body, attachments) : null;
  // The Smart trace already holds the note reason. Match the accepted proposal, including when its validation resumed later.
  let modelReason: HandoffNoticeFacts["modelReason"];
  if (conversationId && trigger.ok && admissible.includes(trigger)) {
    const read = readCaseInvestigationProgress(events, trigger.inputKey);
    if (read.state === "found" && read.record.decision?.validation.outcome === "accepted"
      && read.record.decision.validation.decision.nextAction.kind === "handoff") {
      const { attempts, proposal } = read.record.progress;
      const call = attempts.findLast(attempt => attempt.result === "validated");
      if (proposal && call?.result === "validated" && call.outcome === "accepted") {
        const controller = new AbortController();
        const expiresAt = performance.now() + SMART_HANDOFF_TRACE_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // The deadline also covers waiting for a connection, before PostgreSQL can enforce its timeout.
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(controller.signal.reason); }, SMART_HANDOFF_TRACE_TIMEOUT_MS);
          });
          const reason = await Promise.race([
            readSmartHandoffTraceReason({ caseId: snapshot.caseId, inputKey: trigger.inputKey, call: call.call, caseVersion: proposal.proposedOn }, expiresAt, controller.signal),
            deadline,
          ]);
          modelReason = SAV_SMART_HANDOFF_REASONS.find(value => value === reason);
        } catch {
          console.warn("sav_handoff_trace_read_failed", { caseId: snapshot.caseId, code: controller.signal.aborted || performance.now() >= expiresAt ? "timeout" : "read_failed" });
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }
  const transfer = snapshot.body.handoff?.smartTransfer;
  const unsentTrigger = transfer && !transfer.sent ? caseReplyTriggerOf(events, transfer.inputKey) ?? transfer.inputKey : null;
  let first: EnqueueHandoffNoticeResult | null = null;
  for (const one of queue) {
    const stored = readCaseInvestigationProgress(events, one.inputKey);
    const durable = one.inputKey.startsWith("task:") || one.reason === SMART_PARTIAL_TRANSFER || one.reason === SMART_UNSENT_TRANSFER;
    const smart = stored.state === "found" && stored.record.decision?.validation.outcome === "accepted" && Boolean(stored.record.decision.validation.decision.smartAutonomy);
    const result = await admitHandoffNotice(one, snapshot, threadId, attachments, config.teamOwnerId, input.policy,
      { stageWritesTaskNote: unsentTrigger !== null && customerNotices.get(one.inputKey) === unsentTrigger,
        modelReason: one === trigger ? modelReason : undefined, conversationId, ...(durable || smart && smartAutonomyEnabled(env) ? { smartAutonomy: true } : {}),
        ...(fold?.host === one && fold.customerNotice ? { customerNotice: fold.customerNotice } : {}) });
    first ??= result;
  }
  return first!;
}

type AdmittedNotice = Extract<HandoffNoticeTrigger, { ok: true }>;
/**
 * 30/11: which customer-notice task (at most one) rides on which notice of this pass, and the tasks not to queue on their own. The host is the decision's
 * notice, else the first other notice; it must not exist yet (a notice already queued keeps its sealed text), nor may the task's own notice.
 */
async function foldCustomerNotice(caseId: string, rows: readonly AdmittedNotice[], trigger: HandoffNoticeTrigger, customerNotices: ReadonlyMap<string, string>, allowFold: boolean) {
  const existing = await caseHandoffNoticeRows(requireDb(), caseId);
  const keys = new Set(existing.map(row => row.key));
  const folded = new Set(existing.flatMap(row => row.foldedTaskId ? [row.foldedTaskId] : []));
  const taskId = (row: AdmittedNotice) => row.inputKey.slice("task:".length);
  const queued = (row: AdmittedNotice) => (row.inputKey.startsWith("task:") ? smartTaskNoticeKeys(caseId, taskId(row)) : [handoffNoticeKey(caseId, row.inputKey)]).some(key => keys.has(key));
  const dropped = new Set(rows.filter(row => customerNotices.has(row.inputKey) && folded.has(taskId(row))).map(row => row.inputKey));
  const hosts = rows.filter(row => !customerNotices.has(row.inputKey));
  const host = hosts.find(row => row === trigger) ?? hosts[0];
  const task = allowFold && host && !queued(host) ? rows.find(row => customerNotices.has(row.inputKey) && !dropped.has(row.inputKey) && !queued(row)) : undefined;
  const notice = task ? customerNotices.get(task.inputKey) : undefined;
  if (!host || !task || notice === undefined) return { dropped, host: null, customerNotice: null };
  dropped.add(task.inputKey);
  return { dropped, host, customerNotice: { taskId: taskId(task), trigger: notice } };
}

async function admitHandoffNotice(trigger: Extract<HandoffNoticeTrigger, { ok: true }>, snapshot: NonNullable<Awaited<ReturnType<typeof readCase>>>, threadId: string | null,
  attachments: Awaited<ReturnType<typeof readReceivedAttachments>>, teamOwnerId: string | null, policy: Readonly<{ id: string; hash: string }>,
  analysis: { stageWritesTaskNote: boolean; modelReason?: HandoffNoticeFacts["modelReason"]; conversationId: string | null; smartAutonomy?: true; customerNotice?: HandoffNoticeFacts["customerNotice"] }): Promise<EnqueueHandoffNoticeResult> {
  // SAV-99: a ticket the agent did not take already gets its one short note from its hand-over stage (`case-ticket-stage-store.ts`): no second note here.
  const { modelReason, conversationId, customerNotice } = analysis;
  const facts = { ...handoffNoticeFacts(trigger, snapshot.body, attachments), ...(modelReason ? { modelReason } : {}), ...(conversationId ? { conversationId } : {}),
    ...(customerNotice ? { customerNotice } : {}) };
  const note = analysis.stageWritesTaskNote || trigger.reason === "agent_not_taken" || trigger.reason === SMART_PARTIAL_TRANSFER || trigger.reason === SMART_UNSENT_TRANSFER ||
    trigger.reason === "smart_transferred_task" && snapshot.body.handoff?.smartTransfer?.sent ? undefined : handoffNoteOf(facts, new Date().toISOString());
  return requireDb().transaction(async (tx): Promise<EnqueueHandoffNoticeResult> => {
    let key = handoffNoticeKey(trigger.caseId, trigger.inputKey);
    let noticeThreadId = threadId;
    if (trigger.inputKey.startsWith("task:")) {
      const keys = smartTaskNoticeKeys(snapshot.caseId, trigger.inputKey.slice("task:".length));
      noticeThreadId = (await lockCaseForWrite(tx, snapshot.caseId)).threadIds.at(-1) ?? null;
      // Reuse the same task even if Gmail has since been attached to the ticket.
      const [previous] = await tx.select({ id: savCaseEffectExecutions.id, key: savCaseEffectExecutions.replyKey })
        .from(savCaseEffectExecutions).where(inArray(savCaseEffectExecutions.replyKey, keys));
      if (previous) return { ok: true, executionId: previous.id, created: false, key: previous.key };
      key = noticeThreadId ? keys[0] : keys[1];
    }
    const payload: HandoffNoticePayload = { contract: HANDOFF_NOTICE_CONTRACT, key, facts, teamOwnerId, ...(analysis.smartAutonomy ? { smartAutonomy: true } : {}), ...(note ? { note } : {}) };
    const [created] = await tx.insert(savCaseEffectExecutions).values({
      caseId: snapshot.caseId, replyKey: key, threadId: noticeThreadId, policyId: policy.id, policyHash: policy.hash, payloadCiphertext: encryptSavPayload(payload),
    }).onConflictDoNothing().returning({ id: savCaseEffectExecutions.id });
    if (created) {
      await executionJournal(tx, created.id, "handoff_notice_admitted", { key, reason: trigger.reason, recordedAtVersion: trigger.recordedAtVersion });
      return { ok: true, executionId: created.id, created: true, key };
    }
    const [existing] = await tx.select({ id: savCaseEffectExecutions.id }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.replyKey, key));
    return existing ? { ok: true, executionId: existing.id, created: false, key } : { ok: false, code: "no_trigger", why: "key_conflict" };
  });
}

export type HandoffNoticeSweepResult = Readonly<{ examined: number; created: number; existing: number; refused: Readonly<Record<string, number>>; windowEnded: boolean; stoppedByDeadline: boolean }>;
/**
 * The safety net of the hook: the cases touched since `since` are read again, at most `limit` per call, walking the window from a durable cursor (`case-sweep-cursor.ts`),
 * so a decision persisted just before a crash still reaches the team and no case is starved by the ones before it. The same idempotent admission (one unique key per
 * notice): a case read twice, by two sweeps or two laps, queues nothing twice. A case without a final handoff decision is counted as refused for its reason, nothing is written.
 */
export async function enqueueHandoffNotices(input: Readonly<{ policy: Readonly<{ id: string; hash: string }>; env: () => Record<string, string | undefined>; since: Date; limit?: number;
  /** Epoch ms after which no new case is started (the caller's budget). The cases already handled keep their effect; the cursor stops after them. */ deadlineMs?: number;
  /** The clock the deadline is judged on, in ms (tests inject one). */ now?: () => number }>): Promise<HandoffNoticeSweepResult> {
  const page = await nextSweepPage({ name: "handoff", since: input.since, limit: input.limit ?? 50 });
  let created = 0, existing = 0;
  const refused: Record<string, number> = {};
  let handled = 0;
  for (const id of page.ids) {
    if (input.deadlineMs !== undefined && (input.now ?? Date.now)() >= input.deadlineMs) break;
    try {
      const result = await enqueueHandoffNotice({ caseId: id, policy: input.policy, env: input.env });
      if (result.ok) { if (result.created) created++; else existing++; }
      else refused[result.why ?? result.code] = (refused[result.why ?? result.code] ?? 0) + 1;
    } catch (error) {
      const env = input.env();
      if (env.SAV_HANDOFF_NOTICE === "on" && !smartAutonomyEnabled(env)) throw error;
      // The next lap retries this case; an unreadable item cannot strand later cases.
      refused.admission_failed = (refused.admission_failed ?? 0) + 1;
      console.warn("sav_handoff_notice_admission_failed", { caseId: id });
    }
    handled++;
  }
  await page.commit(handled);
  return { examined: handled, created, existing, refused, windowEnded: page.windowEnded && handled === page.ids.length, stoppedByDeadline: handled < page.ids.length };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------------------------------------

type ScheduleAfterResponse = (task: () => Promise<void>) => void;

export type HandoffNoticeDriverDeps = Readonly<{
  env: () => Record<string, string | undefined>;
  /** The read-only CRM reading that verifies the links; a failed reading holds the pass (it is read again), it never becomes « no contact ». */
  crm: HandoffCrmReader;
  addAnalysisReaction?: HandoffSlackAdapters["addAnalysisReaction"];
  scheduleAfterResponse?: ScheduleAfterResponse;
}>;

export function createHandoffNoticeDriver(deps: HandoffNoticeDriverDeps): PassDriver {
  const payloads = new WeakMap<ExecutionLease, HandoffNoticePayload>();
  const caseIds = new WeakMap<ExecutionLease, string>();
  /** `SAV_HANDOFF_SLACK_WORKED_ONLY=on`: why this pass leaves Slack out (the HubSpot note still goes). Absent: the Slack message is planned as before. */
  const slackSkipped = new WeakMap<ExecutionLease, string>();
  /** Set while the pass writes this notice's Slack post (not its note): the « one Slack per case » rule applies to the post only, never to the note (Ugo 01/12). */
  const writingSlack = new WeakSet<ExecutionLease>();

  /**
   * Ugo (30/11): #sav-ia only carries cases the agent really worked. Under `SAV_HANDOFF_SLACK_WORKED_ONLY=on`, no Slack message for a « Avis de transfert à vérifier »
   * (`smart_customer_notice`), nor for a case without one dispatched model call (a knowledge embedding is not one).
   * SAV-227 (Ugo 10/12): a sensitive request (`smart_sensitive_task`) is left out only when the agent never worked the case BEFORE it: no dispatched model call
   * reserved at a case version lower than the task's. A cancellation refused at entry: no Slack; « je résilie » after an exchange with the agent: one Slack (one per case).
   */
  /** Ugo (30/11): one Slack message per case. Another notice of the case already posted (or posting): this one's Slack is left out, its note still goes. */
  async function caseAlreadyPosted(payload: HandoffNoticePayload): Promise<string | null> {
    const [other] = await requireDb().select({ id: savIntakeEffects.id }).from(savIntakeEffects).where(and(
      eq(savIntakeEffects.kind, "handoff_notify"), like(savIntakeEffects.businessKey, `${HANDOFF_NOTICE_KEY_PREFIX}${payload.facts.caseId.toLowerCase()}:%`),
      ne(savIntakeEffects.businessKey, payload.key), inArray(savIntakeEffects.state, ["dispatched", "acked", "uncertain", "confirmed"]))).limit(1);
    return other ? "case_already_notified" : null;
  }

  async function slackSkipWhy(payload: HandoffNoticePayload): Promise<string | null> {
    if (payload.facts.reason === "smart_customer_notice") return "sensitive_or_customer_notice";
    const sensitive = payload.facts.reason === "smart_sensitive_task";
    const [call] = await requireDb().select({ key: savCaseCalls.callKey }).from(savCaseCalls)
      .where(and(eq(savCaseCalls.caseId, payload.facts.caseId), isNotNull(savCaseCalls.dispatchedAt), ne(savCaseCalls.purpose, SAV_CASE_KNOWLEDGE_EMBEDDING_PURPOSE),
        sensitive ? lt(savCaseCalls.caseVersion, payload.facts.recordedAtVersion) : undefined)).limit(1);
    return call ? null : sensitive ? "sensitive_or_customer_notice" : "no_model_call";
  }

  /**
   * Under the execution lock and the case lock (the order of the reply driver), in the transaction that writes a plan or a marker: the mode, the pauses, the lease and that the
   * decision is still the final word. A newer mail, a newer investigation, a person's command or an owner change after the decision cancels the notice for good (the key is
   * never reused: a new decision is a new input and a new key); a person who took the case before it left cancels it too.
   */
  async function fence(tx: ExecutionTx, lease: ExecutionLease) {
    if (!await ownedExecution(tx, lease)) return fault("LEASE_LOST");
    // Ugo (25/11, firm): an entry-refusal notice (created by PR #365's sweep, before its withdrawal) is never posted. Checked first, before any hold, so it ends
    // for good (`refused`, no retry, no alert) at its first plan or its last look before Slack, whatever the switches.
    if (entryRefusalNotice(payloads.get(lease)!.key, payloads.get(lease)!.facts.reason)) return fault("CANCELLED_ENTRY_REFUSAL");
    const payload = payloads.get(lease)!, caseId = caseIds.get(lease)!;
    const task = payload.facts.inputKey.startsWith("task:");
    const smartTransfer = payload.facts.reason === SMART_PARTIAL_TRANSFER || payload.facts.reason === SMART_UNSENT_TRANSFER;
    const durable = task || smartTransfer;
    if (readHandoffNoticeConfig(deps.env(), durable).mode !== "on") return fault("HOLD_NOTICE_OFF");
    for (const agent of ["intake", "v2"] as const) {
      const pause = savAgentPauseCode(await readSavAgentPause(tx, agent));
      if (pause) return fault(`HOLD_PAUSED_${agent.toUpperCase()}`);
    }
    const locked = await lockCaseForWrite(tx, caseId);
    if (!task && locked.body.handoff?.humanSince) return fault("CANCELLED_TAKEN_BY_PERSON");
    // Ugo (30/11): one Slack message per case. Under the case lock, so two notices of one case a few seconds apart never both reach Slack: the later one ends here.
    if (handoffSlackWorkedOnly(deps.env()) && !slackSkipped.has(lease) && writingSlack.has(lease)) {
      const [own] = await tx.select({ state: savIntakeEffects.state }).from(savIntakeEffects).where(eq(savIntakeEffects.businessKey, payload.key)).limit(1);
      const [other] = own?.state === "confirmed" ? [] : await tx.select({ id: savIntakeEffects.id }).from(savIntakeEffects).where(and(
        eq(savIntakeEffects.kind, "handoff_notify"), like(savIntakeEffects.businessKey, `${HANDOFF_NOTICE_KEY_PREFIX}${caseId.toLowerCase()}:%`),
        ne(savIntakeEffects.businessKey, payload.key), inArray(savIntakeEffects.state, ["dispatched", "acked", "uncertain", "confirmed"]))).limit(1);
      if (other) return fault("CANCELLED_CASE_ALREADY_NOTIFIED");
    }
    if (!durable && deps.env().SAV_HANDOFF_NOTICE !== "on" && !(payload.smartAutonomy && smartAutonomyEnabled(deps.env()))) return fault("HOLD_NOTICE_OFF");
    const recordedVersion = payload.facts.recordedAtVersion;
    if (task) {
      const [event] = await tx.select().from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId),
        eq(savCaseEvents.id, payload.facts.inputKey.slice(5)), eq(savCaseEvents.caseVersion, recordedVersion)));
      const stored = event && readSmartTeamTask({ ...event, kind: event.kind as CaseEvent["kind"],
        detail: decryptSavPayload<{ detail: CaseEvent["detail"] }>(event.payloadCiphertext).detail });
      if (!stored) return fault("CANCELLED_STALE_INPUT");
      if (stored.kind === "customer_notice") {
        // The reply driver takes this same case lock before marking Gmail.
        const sent = await customerNoticeReplyState(tx, caseId, stored.inputKey);
        if (sent === "confirmed") return fault("CANCELLED_CUSTOMER_NOTIFIED");
        if (sent) return fault("HOLD_CUSTOMER_NOTICE_IN_FLIGHT");
      }
    }
    // Verify the transfer from the journal under the case lock. This also fences
    // sealed executions created before durable transfers existed.
    const transfer = awaitingHandoff(locked, payload.facts.reason) && (await tx.select({ id: savCaseEvents.id }).from(savCaseEvents)
      .where(and(eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.caseVersion, recordedVersion), eq(savCaseEvents.kind, "owner_changed"),
        eq(savCaseEvents.dedupeKey, "cmd:" + investigationHandoffCommand(recordedVersion - 1)))).limit(1))[0];
    // SAV-92 (review of batch 2, finding 1): a team part is never cancelled by a later event; only a person taking the case (above) cancels it.
    const staleKinds = task ? [] : staleHandoffEventKinds(Boolean(transfer), payload.facts.reason);
    const [later] = staleKinds.length ? await tx.select({ kind: savCaseEvents.kind }).from(savCaseEvents)
      .where(and(eq(savCaseEvents.caseId, caseId), gt(savCaseEvents.caseVersion, payload.facts.recordedAtVersion),
        notLike(savCaseEvents.dedupeKey, `${SMART_TEAM_TASK_KEY_PREFIX}%`), inArray(savCaseEvents.kind, staleKinds))).limit(1) : [];
    if (later) return fault("CANCELLED_STALE_INPUT");
    // Counter-review of 66e648a: a partial "team part" notice whose wait reached its bound never leaves (the whole mail went to the team, the agent sent
    // nothing): the fixed whole-mail notice, under its own key, carries the case. The detail is encrypted: the transfer is found by its command key.
    if (payload.facts.reason === "outside_active_blocks") {
      // Counter-review n°2 (dfd02e0): only the bound of THIS decision's input: no newer decision (`observation_recorded`) between it and the transfer.
      // The bound of a later mail leaves this partial notice alone: its reply did leave.
      const [whole] = await tx.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, caseId), gt(savCaseEvents.caseVersion, recordedVersion),
        eq(savCaseEvents.kind, "owner_changed"), like(savCaseEvents.dedupeKey, "cmd:team-part-wait-handoff-v%"),
        sql`not exists (select 1 from sav.case_events as decided where decided.case_id = ${caseId} and decided.kind = 'observation_recorded'
          and decided.case_version > ${recordedVersion} and decided.case_version < ${savCaseEvents.caseVersion})`)).limit(1);
      if (whole) return fault("CANCELLED_WHOLE_MAIL_HANDED_OFF");
    }
    // The lock waits above can cross the lease expiry: judged again against a clock read after the last of them.
    if (!await ownedExecution(tx, lease)) return fault("LEASE_LOST");
  }

  async function withdraw(lease: ExecutionLease, effect: Effect, reason: string) {
    return requireDb().transaction(async tx => {
      const owned = await ownedExecution(tx, lease);
      if (!owned) return false;
      const [back] = await tx.update(savIntakeEffects).set({ state: "planned", dispatchToken: null, dispatchedAt: null })
        .where(and(eq(savIntakeEffects.id, effect.id), eq(savIntakeEffects.state, "dispatched"), eq(savIntakeEffects.dispatchToken, lease.token),
          eq(savIntakeEffects.attemptId, effect.attemptId), isNull(savIntakeEffects.ackCiphertext))).returning();
      if (back) await executionJournal(tx, lease.row.id, "dispatch_withdrawn", { attemptId: back.attemptId, reason, dispatch: false }, back.id);
      return Boolean(back);
    });
  }
  /** After the marker and before the provider call, a refusal takes the effect back to `planned` (the proven no-send transition); otherwise it only refuses. */
  async function refuseNewWork(lease: ExecutionLease, refusal: string): Promise<never> {
    const [marked] = await requireDb().select().from(savIntakeEffects)
      .where(and(eq(savIntakeEffects.executionId, lease.row.id), eq(savIntakeEffects.state, "dispatched"), eq(savIntakeEffects.dispatchToken, lease.token), isNull(savIntakeEffects.ackCiphertext)));
    if (marked) await withdraw(lease, marked, `SAV_HANDOFF_NOTICE_${refusal}`);
    return fault(refusal);
  }

  /** The guard of every plan, marker and the last look before Slack. */
  async function newWorkGuard(lease: ExecutionLease, options: Parameters<PassDriver["live"]>[1], permission: string) {
    for (const agent of ["intake", "v2"] as const) {
      const state = await readSavAgentPause(requireDb(), agent);
      if (savAgentPauseCode(state)) throw Error(SAV_AGENT_PAUSE_CODES[state.invalid ? "invalid" : state.level as "actions_paused" | "fully_paused"]);
    }
    if (options.signal.aborted) return fault("ABORTED");
    const { policy } = await readIntakeExecutionAuthority(options.config);
    if (!policy.mutations.includes(permission as typeof policy.mutations[number])) return fault("MUTATION_NOT_GRANTED");
    try {
      await requireDb().transaction(tx => fence(tx, lease));
    } catch (error) {
      const refusal = /^SAV_HANDOFF_NOTICE_((?:CANCELLED|HOLD)_[A-Z0-9_]+)$/.exec(error instanceof Error ? error.message : "");
      if (refusal) return refuseNewWork(lease, refusal[1]!);
      throw error;
    }
  }

  /**
   * After the confirmed post: the HubSpot note, on the existing case note effect. A planned row is returned as stored (never rebuilt); a new note is planned only
   * when the policy grants `append_case_note`. Create first, then associate from the CONFIRMED creation's object id, as for every case note.
   */
  async function nextNoteIntent(lease: ExecutionLease, effects: readonly Effect[], options: Parameters<PassDriver["nextIntent"]>[2], ready: (effect: Effect) => boolean): Promise<EffectIntent | null> {
    const payload = payloads.get(lease)!, note = payload.note;
    if (!note) return null;
    const caseId = payload.facts.caseId;
    const created = effects.find(effect => effect.businessKey === caseNoteKey(caseId, note.interactionId));
    const associated = effects.find(effect => effect.businessKey === caseNoteAssociationKey(caseId, note.interactionId));
    if (created && created.state !== "confirmed") return ready(created) ? effectIntent(created) : null;
    if (!created) {
      // 01/12: a second notice of the same case carries the same note key; the note another notice already wrote (or is writing) is not written twice, and
      // it never holds this notice's Slack post.
      const [taken] = await requireDb().select({ id: savIntakeEffects.id }).from(savIntakeEffects).where(eq(savIntakeEffects.businessKey, caseNoteKey(caseId, note.interactionId))).limit(1);
      if (taken) return null;
      const { policy } = await readIntakeExecutionAuthority(options.config);
      if (!policy.mutations.includes(SAV_CASE_EFFECT_PERMISSIONS.note)) return null;
      return buildCaseNoteIntent({ caseId, interactionId: note.interactionId, ticketId: payload.facts.ticketId, sourceMessageId: caseId, text: note.text, at: note.at }) as unknown as EffectIntent;
    }
    if (associated) return associated.state !== "confirmed" && ready(associated) ? effectIntent(associated) : null;
    const objectId = ackOf(created)?.id;
    if (!objectId) return fault("NOTE_ACK_MISSING");
    return buildCaseNoteAssociateIntent({ caseId, interactionId: note.interactionId, created: effectIntent(created) as unknown as CaseNoteCreateIntent, createEffectId: created.id, objectId }) as unknown as EffectIntent;
  }

  const driver: PassDriver = {
    async claim(executionId) {
      return requireDb().transaction(async (tx): Promise<{ lease: ExecutionLease } | { blocked: "occupied" | "before_recovery_cutoff" }> => {
        const now = new Date();
        const [row] = await tx.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, executionId)).for("update");
        // Only a notice is claimed here: a reply execution has its own driver and a payload this one cannot read.
        if (!row || !row.replyKey.startsWith(HANDOFF_NOTICE_KEY_PREFIX) || row.state === "confirmed" || row.state === "refused" || row.leaseUntil && row.leaseUntil > now) return { blocked: "occupied" };
        const payload = payloadOf(row);
        if (await parkCaseEffect(tx, row, { version: payload.facts.recordedAtVersion })) return { blocked: "before_recovery_cutoff" };
        const token = randomUUID();
        const [claimed] = await tx.update(savCaseEffectExecutions).set({ leaseToken: token, leaseUntil: new Date(now.getTime() + LEASE_MS), state: "running", updatedAt: now })
          .where(eq(savCaseEffectExecutions.id, executionId)).returning();
        const lease: ExecutionLease = {
          row: { id: claimed.id, threadId: claimed.threadId, messageId: claimed.caseId, policyId: claimed.policyId, policyHash: claimed.policyHash } as unknown as Execution,
          token, payload: { keys: [] } as unknown as ExecutionPayload,
          caseEffect: { assertLocal: t => fence(t, lease), withdraw: (effect, reason) => withdraw(lease, effect, reason) },
        };
        payloads.set(lease, payload); caseIds.set(lease, claimed.caseId);
        return { lease };
      });
    },
    async adopt() { /* a notice is never re-planned against a newer run */ },
    async nextIntent(lease, effects, options) {
      const payload = payloads.get(lease)!;
      const existing = effects.find(effect => effect.businessKey === payload.key);
      // Ugo (25/11, firm): nothing planned yet for an entry-refusal notice: it ends here for good, before the CRM reading (see `fence`).
      if (!effects.length && entryRefusalNotice(payload.key, payload.facts.reason)) return fault("CANCELLED_ENTRY_REFUSAL");
      const config = readHandoffNoticeConfig(deps.env(), payload.facts.inputKey.startsWith("task:") ||
        payload.facts.reason === SMART_PARTIAL_TRANSFER || payload.facts.reason === SMART_UNSENT_TRANSFER);
      // The notice's own switch holds what is not planned yet (the Slack post and the note alike), as before.
      if (!existing && config.mode !== "on") return fault("HOLD_NOTICE_OFF");
      // Ugo (01/12): the HubSpot note and the Slack post are independent; neither waits for the other's confirmation. Order: a note step not sent yet, then
      // the Slack post (sent, or verified), then the note's verifications. A step whose read is scheduled later is returned last (the pass ends on its schedule);
      // a step that used its five reads (`givenUp`) holds nothing.
      const later: Effect[] = [];
      const ready = (effect: Effect) => {
        if (givenUp(effect)) return false;
        if (notDue(effect)) { later.push(effect); return false; }
        return true;
      };
      writingSlack.delete(lease);
      const note = await nextNoteIntent(lease, effects, options, ready);
      const noteRow = note ? effects.find(effect => effect.businessKey === note.key) : undefined;
      if (note && (!noteRow || noteRow.state === "planned")) return note;
      // A ledger row that exists is what was planned: its stored intent is returned, never a rebuilt one.
      const slack = existing ? (existing.state !== "confirmed" && ready(existing) ? effectIntent(existing) : null) : await nextSlackIntent();
      if (slack) { writingSlack.add(lease); return slack; }
      return note ?? (later[0] ? effectIntent(later[0]) : null);

      async function nextSlackIntent(): Promise<EffectIntent | null> {
      if (config.mode !== "on") return fault("HOLD_NOTICE_OFF");
      if (handoffSlackWorkedOnly(deps.env())) {
        const why = await slackSkipWhy(payload) ?? await caseAlreadyPosted(payload);
        if (why) { slackSkipped.set(lease, why); return null; }
        slackSkipped.delete(lease);
      }
      // SAV-99: a notice without thread (a ticket without mail the agent did not take) has no customer address to verify the contact with.
      const [thread] = lease.row.threadId ? await requireDb().select({ customerEmail: savThreads.customerEmail }).from(savThreads).where(eq(savThreads.id, lease.row.threadId)) : [];
      // The CRM reading happens outside any transaction and BEFORE the plan: a failed reading holds the pass (read again later), it never plans an unverified link.
      const reading = await deps.crm({ ticketId: payload.facts.ticketId }, AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]));
      // 30/11: as the task's own notice did, a folded customer notice waits while the customer reply is in flight (it may still fail), and once that
      // reply is confirmed the notice no longer asks the team to tell the customer.
      const folded = payload.facts.customerNotice;
      const replied = folded ? await customerNoticeReplyState(requireDb(), payload.facts.caseId, folded.trigger) : null;
      if (replied && replied !== "confirmed") return fault("HOLD_CUSTOMER_NOTICE_IN_FLIGHT");
      const facts = replied ? { ...payload.facts, customerNotice: undefined } : payload.facts;
      const render = renderHandoffNotice(facts, judgeHandoffCrm(reading, { ticketId: payload.facts.ticketId, customerEmail: thread?.customerEmail ?? null }), config.portalId, Boolean(config.analysisEmoji), payload.key);
      return buildHandoffNoticeIntent({ render, caseId: payload.facts.caseId, ticketId: payload.facts.ticketId, channel: config.channel });
      }
    },
    async preflight(lease, options, intent) {
      if (!intent) return;
      await newWorkGuard(lease, options, intent.permission);
    },
    async live(lease, options, permission) {
      // After a confirmation nothing is checked: a confirmed receipt does not depend on the world as it is now. A verification never comes here with a permission.
      if (!permission) return;
      await newWorkGuard(lease, options, permission);
    },
    applyVerification: settleVerification,
    /**
     * An error past the marker. Slack's own refusal (nothing posted) takes the effect back to `planned`, a bounded number of times; anything else (a lost answer, a timeout,
     * an unclear answer) leaves it uncertain: it is only verified from then on, whoever owns the case.
     */
    async deferEffect(lease, seen, reason) {
      if (reason.startsWith(SLACK_NOT_POSTED_PREFIX)) {
        const [{ n }] = await requireDb().select({ n: sql<number>`count(*)::int` }).from(savIntakeEffectJournal)
          .where(and(eq(savIntakeEffectJournal.executionId, lease.row.id), eq(savIntakeEffectJournal.kind, "dispatch_withdrawn"))) as [{ n: number }];
        if (n < HANDOFF_NOT_POSTED_RETRIES && await withdraw(lease, seen, reason)) return;
      }
      await requireDb().transaction(async tx => {
        const owned = await ownedExecution(tx, lease);
        if (!owned) return;
        const [fresh] = await tx.select().from(savIntakeEffects).where(and(eq(savIntakeEffects.id, seen.id), eq(savIntakeEffects.executionId, lease.row.id))).for("update");
        if (!fresh || owned.leaseUntil <= new Date() || fresh.attemptId !== seen.attemptId || fresh.dispatchToken !== lease.token || fresh.state === "planned" || fresh.state === "confirmed") return;
        await deferExecutionEffect(fresh, reason, tx);
      });
    },
    async finish(lease, effects) {
      const payload = payloads.get(lease)!;
      const receipt = await requireDb().transaction(async tx => {
        const owned = await ownedExecution(tx, lease);
        if (!owned) return fault("LEASE_LOST");
        const notice = effects.find(effect => effect.businessKey === payload.key);
        const skipped = notice ? undefined : slackSkipped.get(lease);
        const [fresh] = notice ? await tx.select().from(savIntakeEffects).where(eq(savIntakeEffects.id, notice.id)).for("share") : [];
        if (!skipped && (!fresh || (fresh.state !== "confirmed" && !givenUp(fresh)))) return fault("RECEIPT_MISSING");
        const note = payload.note, noteRows = note ? effects.filter(effect => effect.businessKey === caseNoteKey(payload.facts.caseId, note.interactionId)
          || effect.businessKey === caseNoteAssociationKey(payload.facts.caseId, note.interactionId)) : [];
        // A planned note is never left half done: both steps confirmed (or given up after five reads), or the execution stays open (verified, never written again).
        if (noteRows.some(effect => effect.state !== "confirmed" && !givenUp(effect)) || (noteRows.length === 1 && noteRows[0]!.state === "confirmed")) return fault("NOTE_RECEIPT_MISSING");
        const partial = (fresh && fresh.state !== "confirmed") || noteRows.some(effect => effect.state !== "confirmed");
        await tx.update(savCaseEffectExecutions).set({ state: "confirmed", leaseToken: null, leaseUntil: null, reason: partial ? "SAV_HANDOFF_NOTICE_STEP_GIVEN_UP" : null, updatedAt: new Date() })
          .where(and(eq(savCaseEffectExecutions.id, lease.row.id), eq(savCaseEffectExecutions.leaseToken, lease.token)));
        await executionJournal(tx, lease.row.id, "execution_confirmed", { ...(fresh ? { noticeEffectId: fresh.id, ...(fresh.state === "confirmed" ? {} : { slack: "given_up" }) } : { slack: "skipped", why: skipped }),
          note: !note ? "none" : !noteRows.length ? "not_granted" : noteRows.every(effect => effect.state === "confirmed") ? "confirmed" : "given_up", ...(noteRows.length ? { noteEffectIds: noteRows.map(effect => effect.id) } : {}) });
        return fresh ?? null;
      });
      if (!receipt) return;
      const { addAnalysisReaction, scheduleAfterResponse = after } = deps;
      const { modelReason, conversationId } = payload.facts;
      if (addAnalysisReaction && modelReason === "real_bug" && conversationId) {
        try {
          const config = readHandoffNoticeConfig(deps.env());
          if (config.mode !== "on" || !config.analysisEmoji) return;
          scheduleAfterResponse(async () => {
            try {
              const config = readHandoffNoticeConfig(deps.env());
              if (config.mode !== "on" || !config.analysisEmoji) return;
              if (!effectIntent(receipt).text?.split("\n").includes(`${CONVERSATION_LINE_PREFIX}\`${conversationId}\``)) return;
              const ack = ackOf(receipt);
              if (typeof ack?.channel !== "string" || typeof ack.ts !== "string") throw Error("invalid_slack_receipt");
              await addAnalysisReaction({ channel: ack.channel, ts: ack.ts, emoji: config.analysisEmoji });
            } catch (error) {
              try {
                await requireDb().transaction(tx => executionJournal(tx, lease.row.id, "analysis_signal_failed", { code: code(error) }, receipt.id));
              } catch { /* The confirmed transfer is final even if its diagnostic cannot be written. */ }
            }
          });
        } catch {
          console.warn("sav_handoff_analysis_schedule_failed", { executionId: lease.row.id });
        }
      }
    },
    async end(lease, state, reason) {
      await requireDb().transaction(async tx => {
        // A cancellation is final (the key is never reused); a hold, a pause or an uncertainty keeps the execution open.
        const cancelled = reason.startsWith("SAV_HANDOFF_NOTICE_CANCELLED_");
        const [row] = await tx.update(savCaseEffectExecutions).set({
          state: cancelled ? "refused" : state, reason: reason.slice(0, 200), leaseToken: null, leaseUntil: null, updatedAt: new Date(),
        }).where(and(eq(savCaseEffectExecutions.id, lease.row.id), eq(savCaseEffectExecutions.leaseToken, lease.token))).returning({ id: savCaseEffectExecutions.id });
        await executionJournal(tx, lease.row.id, row ? (cancelled ? "handoff_notice_cancelled" : "pass_waiting") : "obsolete_pass", { state, reason });
      });
    },
  };
  return driver;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pass
// ---------------------------------------------------------------------------------------------------------------------------------

const OPEN = ["pending", "running", "waiting", "uncertain"] as const;
const ENGAGED = ["dispatched", "acked", "uncertain"] as const;
const engagedState = (effect: Effect) => (ENGAGED as readonly string[]).includes(effect.state);
/** A sent step that used its five read-only verifications: nothing resets it, a person looks; it no longer holds the other step of the notice. */
const givenUp = (effect: Effect) => engagedState(effect) && effect.reconcileAttempts >= 5;
const notDue = (effect: Effect) => engagedState(effect) && Boolean(effect.nextReconcileAt && effect.nextReconcileAt > new Date());

/**
 * Open notices a pass may take now, oldest first: the lease is free, and either nothing is engaged yet (a plan, a marker and a send are due) or an engaged effect is due for
 * its read-only verification (fewer than five reads, its schedule reached). An engaged effect that used its five reads is not listed: nothing resets it, a person looks.
 */
export async function pendingHandoffNoticeExecutions(limit = 5, now = new Date(), smartTasksOnly = false) {
  const e = savCaseEffectExecutions, db = requireDb();
  const engaged = db.select({ one: sql`1` }).from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, e.id), inArray(savIntakeEffects.state, [...ENGAGED])));
  const engagedDue = db.select({ one: sql`1` }).from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, e.id), inArray(savIntakeEffects.state, [...ENGAGED]),
    lt(savIntakeEffects.reconcileAttempts, 5), or(isNull(savIntakeEffects.nextReconcileAt), lte(savIntakeEffects.nextReconcileAt, now))));
  // 0055 uses the same ticket key shape for traditional handbacks. A task's event identifies its own rows.
  const ticketTask = db.select({ one: sql`1` }).from(savCaseEvents).where(and(eq(savCaseEvents.caseId, e.caseId),
    like(savCaseEvents.dedupeKey, `${SMART_TEAM_TASK_KEY_PREFIX}%`),
    eq(e.replyKey, sql`concat(${HANDOFF_NOTICE_KEY_PREFIX}::text, ${e.caseId}, ':ticket:', ${savCaseEvents.id})`)));
  return db.select({ id: e.id }).from(e).where(and(
    smartTasksOnly ? or(like(e.replyKey, `${HANDOFF_NOTICE_KEY_PREFIX}%:task:%`), sql`exists ${ticketTask}`)
      : like(e.replyKey, `${HANDOFF_NOTICE_KEY_PREFIX}%`),
    inArray(e.state, [...OPEN]), or(isNull(e.leaseUntil), lte(e.leaseUntil, now)),
    or(notExists(engaged), sql`exists ${engagedDue}`),
  )).orderBy(asc(e.updatedAt), asc(e.id)).limit(Math.min(Math.max(Math.trunc(limit), 1), 20));
}

export type HandoffNoticeRuntimeDeps = Readonly<{
  env: () => Record<string, string | undefined>;
  network: typeof fetch;
  deadlineMs: number;
  limit?: number;
  /** Tests inject the runtime pins / policy the V1 environment would provide; by default they are read exactly like the case effects pass. */
  context?: Pick<ExecutionOptions, "runtime" | "policy">;
  crm?: HandoffCrmReader;
  adapters?: Pick<HandoffSlackAdapters, "dispatch" | "verify"> & Partial<Pick<HandoffSlackAdapters, "addAnalysisReaction">>;
  scheduleAfterResponse?: ScheduleAfterResponse;
  /** SAV-92: the HubSpot note's adapters (tests inject them); by default the existing executor adapters, built only when a note is dispatched or verified. */
  hubspot?: Pick<ExecutorAdapters, "dispatch" | "verify">;
  schemaInstalled?: () => Promise<boolean>;
}>;
export type HandoffNoticePassResult =
  | Readonly<{ skipped: "notice_off" | "execution_off" | "schema_absent" | "observation_required" | "nothing_due" | (string & {}) }>
  | Readonly<{ skipped: null; processed: ReadonlyArray<Readonly<{ executionId: string; state: string; reason: string | null }>> }>;

/** One bounded pass: the due notices, each on the existing executor with the notice driver. Only two ports are ever called: Slack for the post and, for the
 * granted HubSpot handoff note (SAV-92), the existing executor's HubSpot dispatch/verify. No CRM read, no Gmail. */
export async function runHandoffNoticePass(deps: HandoffNoticeRuntimeDeps): Promise<HandoffNoticePassResult> {
  const env = deps.env();
  const regular = readHandoffNoticeConfig(env).mode === "on";
  if (!regular && readHandoffNoticeConfig(env, true).mode !== "on") return { skipped: "notice_off" };
  const limit = Math.min(Math.max(Math.trunc(deps.limit ?? 3), 1), 5);
  const schemaInstalled = deps.schemaInstalled ?? caseEffectSchemaInstalled;
  if (!regular && !await schemaInstalled()) return { skipped: "notice_off" };
  const durable = regular ? null : await pendingHandoffNoticeExecutions(limit, new Date(), true);
  if (durable?.length === 0) return { skipped: "notice_off" };
  let config: ReturnType<typeof intakeExecutionConfig>;
  try { config = intakeExecutionConfig(env); } catch (error) { return { skipped: code(error) }; }
  if (!config) return { skipped: "execution_off" };
  if (regular && !await schemaInstalled()) return { skipped: "schema_absent" };
  const db = requireDb();
  for (const agent of ["intake", "v2"] as const) {
    const pause = savAgentPauseCode(await readSavAgentPause(db, agent));
    if (pause) return { skipped: pause };
  }
  let context = deps.context;
  if (!context) {
    let runtime: ReturnType<typeof savIntakeRuntimeConfig>;
    try { runtime = savIntakeRuntimeConfig(env); } catch (error) { return { skipped: code(error) }; }
    if (!runtime) return { skipped: "observation_required" };
    try { context = { runtime, policy: (await readIntakeExecutionAuthority(config)).policy }; } catch (error) { return { skipped: code(error) }; }
  }
  const slack = deps.adapters ?? createHandoffSlackAdapters({ network: deps.network, env: deps.env });
  const forbidden = (port: string) => async () => { throw Error(`SAV_HANDOFF_NOTICE_FORBIDDEN_PORT_${port.toUpperCase()}`); };
  let hub = deps.hubspot;
  const hubspot = () => hub ??= createIntakeExecutorAdapters({ network: deps.network, env: deps.env });
  const adapters: ExecutorAdapters = {
    // The HubSpot note goes to the existing executor adapters; everything else (the post) to Slack only.
    dispatch: (intent, signal) => NOTE_KINDS.has(intent.kind) ? hubspot().dispatch(intent, signal) : slack.dispatch(intent, signal),
    verify: (intent, ack, at, signal) => NOTE_KINDS.has(intent.kind) ? hubspot().verify(intent, ack, at, signal) : slack.verify(intent, ack, at, signal), readCrm: forbidden("readCrm"), gmailCurrent: forbidden("gmailCurrent"), gmailPermissions: forbidden("gmailPermissions"),
    scope: (() => { throw Error("SAV_HANDOFF_NOTICE_FORBIDDEN_PORT_SCOPE"); }) as ExecutorAdapters["scope"],
  };
  const crm = deps.crm ?? createHandoffCrmReader({ network: deps.network, env: deps.env });
  const due = durable ?? await pendingHandoffNoticeExecutions(limit);
  if (!due.length) return { skipped: "nothing_due" };
  const processed: Array<{ executionId: string; state: string; reason: string | null }> = [];
  for (const { id } of due) {
    // The budget is spent: no new notice is started (the next pass lists it again; an engaged post is only verified then).
    if (Date.now() >= deps.deadlineMs) break;
    const options: ExecutionOptions = { config, ...context, env: deps.env, adapters, signal: AbortSignal.timeout(Math.max(1, deps.deadlineMs - Date.now())) };
    await executeIntakePass(id, options, {}, createHandoffNoticeDriver({ env: deps.env, crm, addAnalysisReaction: slack.addAnalysisReaction, scheduleAfterResponse: deps.scheduleAfterResponse }));
    const [row] = await db.select({ state: savCaseEffectExecutions.state, reason: savCaseEffectExecutions.reason }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, id));
    processed.push({ executionId: id, state: row?.state ?? "unknown", reason: row?.reason ?? null });
  }
  return { skipped: null, processed };
}
