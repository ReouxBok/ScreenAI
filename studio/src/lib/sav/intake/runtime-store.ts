import { uncertainRecoveryThreadSql, beforeSavRecoveryCutoff, beforeSavRecoveryCutoffSql, recoveryArrivalSql, recoveryResumeSql, recoveryPauseRecorded, SAV_RECOVERY_CUTOFF } from "../recovery-cutoff";
import { assertSavSharedSpend, SavSharedSpendExhaustedError } from "../shared-spend";
import type { ExecutionPayload } from "./execution-types";
import { intakeAutomatedMessage, type IntakeAutomation } from "./automated-message";
import { readRecoveryDue, DEFAULT_INTAKE_READ_RECOVERY } from "./read-recovery";
import { readIntakeOperatorInformation } from "./operator-information";
import { writeReadRecoveryMarker,readRecoverySql,noReadRecoverySql } from "./read-recovery-store";
import { holdIntakeResume, noResumeHoldSql, recordIntakeResumeProgress } from "./resume-progress-store";
import { intakeResumeDecision, parseIntakeResumeProof, withoutIntakeResumeProof, intakeResumeProofKey, type IntakeResumeDecision, type IntakeResumeProof, type IntakeResumeProbe } from "./resume-progress";
import { intakeAttemptBudget, intakeActiveBlockSql, intakeRescueOpenSql, intakeRescueConsumedSql, SAV_INTAKE_RESCUE_KINDS, SAV_INTAKE_ANALYSIS_TIMING, SAV_INTAKE_DISPATCH_LANES, SAV_INTAKE_ATTEMPT_POLICY, intakeCallBlocksDispatch, intakeInFlightCallSql, SAV_INTAKE_BLOCKING_JOURNAL_KINDS, SAV_INTAKE_CALL_POLICY, SAV_INTAKE_TRANSIENT_RETRY, SAV_INTAKE_RELEASE_REANALYSIS_KIND, intakeReleaseReanalysisSql, intakeCountedAttemptsSql } from "./attempt-policy";
import { findSavExternalCompletion, hasUnsettledSavHumanAction, hasUnsettledSavIntakeWork, readSavExternalCompletion, listSavExternalCompletionMessageIds, savExternalCompletionEvents, savExternalDisposition } from "../external-completion";
import "server-only";
import { reconcileIntakeZeroThoughtUsage } from "./model-usage";
import { SAV_INTAKE_OPERATIONAL_PROFILE, intakeBlockedByUnsettled, intakeBudgetUsage } from "./budget-profile";
import { IntakeBudgetExhaustedError, intakeExhaustedLimit } from "./budget-limit";
import { effectiveIntakeBudgetPins } from "./budget-override";
import { assertSavAgentAnalysisAllowed, readSavAgentPause, readSavAgentPauseWindow, SAV_AGENT_ANALYSIS_PAUSE_CODES } from "./agent-pause";
import { intakeRunBoundSql, recordIntakeRoutingKey } from "./run-binding";
import { intakeLaunchMatches } from "./launch-boundary";
import { intakeConsoleInstalled } from "./console-capability";
import { intakeRunConfigurationBound, intakeHumanRefused, intakeHasHumanDecision, intakeRunCandidateContactIds } from "./human-binding";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { requireDb } from "@/db";
import { auditLogs, savActions, savMessages, savThreads, savIntakeRuns, savIntakeJournal, savIntakeModelCalls, savIntakeHumanEvents, savIntakeIdentityEpisodes, savIntakeEffects, savIntakeExecutions } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload, savContentHash } from "../crypto";
import { savAttachmentInventorySchema } from "../attachment-contract";
import { prepareSavIntakeMessage, intakeForwardNeedsOriginal } from "./message";
import { invalidIntakeAddressMetadata, SAV_INTAKE_INVALID_SOURCE } from "./source-validation";
import { intakeAttemptOutcome, SAV_INTAKE_ATTEMPT_OUTCOME_KIND } from "./attempt-outcome";
import { intakeRoutingFinalSql, intakeSensitiveHumanChoice, SAV_INTAKE_LAST_RESORT_KIND, SAV_INTAKE_LAST_RESORT_REASONS, SAV_INTAKE_NO_ACTION_AFTER_MS, SAV_INTAKE_NO_ACTION_WINDOW_MS, SAV_INTAKE_SENSITIVE_LAST_RESORT } from "./no-silent-end";
import { unbilledProviderStatus } from "./model-usage";
import { intakeMaxCallReservation, intakeRequestReservation, storedIntakeReservation, type IntakeRequestSize } from "./request-reservation";
import type { SavGeminiMetadata } from "../gemini-response";
import { intakeRuntimeHash, SAV_INTAKE_RUNTIME_REVISION, type IntakeRuntimeConfig, type IntakeRuntimePayload } from "./runtime-contract";
import type { EngineInput } from "./engine-types";
import { postgresErrorCause } from "../pg-error-cause";
import { savEffectiveReceivedAt, savNotAfterAnchor, savEffectiveReceivedAtOfRow } from "@/lib/sav/message-order";

type Tx = Parameters<Parameters<ReturnType<typeof requireDb>["transaction"]>[0]>[0];
type Run = typeof savIntakeRuns.$inferSelect;
type Body = { text: string; headers?: Record<string, string>; attachments?: unknown[]; attachmentInventory?: unknown };
export type IntakeLease = { run: Run; token: string; input: EngineInput; provenance: Map<string, ReturnType<typeof prepareSavIntakeMessage>["provenance"]>; body: Body; sourceHash: string; recoveringRead?: true;
  /** RFC Message-IDs of the support mails stored in the same bounded thread window. */
  supportMessageIds?: string[]; automation?: IntakeAutomation;
  /** The HubSpot ticket of the Gmail thread, read with the snapshot; its history is bounded last (SAV-92). */
  threadTicketId?: string | null;
  /** SAV-242: the reason of the one last-resort claim of this mail (no model, no CRM read). */
  lastResort?: string;
  /** SAV-242: finance or cancellation in the stored analysis: the last resort never uses an existing ticket, always a team ticket. */
  lastResortTeamOnly?: true };
const fail = (): never => { throw Error("SAV_INTAKE_RUNTIME_CONTEXT_CHANGED"); };
const budgetColumns={id:savIntakeModelCalls.id,messageKey:savIntakeModelCalls.messageKey,requestHash:savIntakeModelCalls.requestHash,state:savIntakeModelCalls.state,reservedNanoUsd:savIntakeModelCalls.reservedNanoUsd,chargedNanoUsd:savIntakeModelCalls.chargedNanoUsd,payloadCiphertext:savIntakeModelCalls.payloadCiphertext,createdAt:savIntakeModelCalls.createdAt,runId:savIntakeModelCalls.runId};
/** A received unbilled rejection settled at zero with its explicit marker (see settleSavIntakeCall). */
function unbilledProviderRow(row: Pick<typeof savIntakeModelCalls.$inferSelect, "state" | "chargedNanoUsd" | "payloadCiphertext">) {
  if (row.state !== "settled" || row.chargedNanoUsd !== 0) return false;
  const data = decryptSavPayload<{ usageReconciliation?: string; providerStatus?: number }>(row.payloadCiphertext);
  return data.usageReconciliation === "provider_http_error_unbilled.v1" && Number.isSafeInteger(data.providerStatus)
    && unbilledProviderStatus(data.providerStatus);
}
/** The ledger row a dispatch of this exact body maps to, shared by preflight and reservation:
 * a cached result is reused; an explicitly unbilled provider rejection is followed by a new,
 * separately reserved retry row (chain transientRetry:k); any other consumed row is refused,
 * and usage that may still settle blocks everything. SAV-92: in the operational profile a
 * definitively uncertain row (intakeCallBlocksDispatch false) stays in the ledger at its reserved
 * price and is followed, like an unbilled rejection, by a new separately reserved row. */
async function resolveIntakeDispatch(tx: Pick<Tx, "select">, rows: readonly { id: string; messageKey: string; requestHash: string; state: string; chargedNanoUsd: number; payloadCiphertext: string; createdAt: Date }[], messageId: string, base: string,
  definitiveUncertaintyFollows = false, now = new Date()) {
  const messageKey = intakeRuntimeHash(messageId);
  // A replay of this pause's mail may have a cached analysis predating the resume.
  // Leave the cache and budget of every other message as they were.
  const original = rows.find(row => row.messageKey === messageKey && row.requestHash === base);
  if (original) {
    const [pauseMail] = await tx.select({ id: savMessages.id }).from(savMessages)
      .where(and(eq(savMessages.id, messageId), recoveryArrivalSql(savMessages.receivedAt), sql`${original.createdAt.toISOString()}::timestamptz < ${recoveryResumeSql}`));
    if (pauseMail) base = intakeRuntimeHash({ cutoff: SAV_RECOVERY_CUTOFF, requestHash: base });
  }
  let hash = base;
  for (let k = 1; k <= SAV_INTAKE_CALL_POLICY.perMessage; k++) {
    const prior = rows.find(row => row.messageKey === messageKey && row.requestHash === hash);
    if (!prior) return { kind: "new" as const, hash };
    if (prior.state !== "settled") {
      if (!definitiveUncertaintyFollows || intakeCallBlocksDispatch(prior, now)) throw Error("SAV_INTAKE_RUNTIME_USAGE_UNCERTAIN");
      hash = intakeRuntimeHash({ transientRetry: k, body: base }); continue;
    }
    const [row] = await tx.select({ resultCiphertext: savIntakeModelCalls.resultCiphertext }).from(savIntakeModelCalls).where(eq(savIntakeModelCalls.id, prior.id));
    if (row?.resultCiphertext) return { kind: "cached" as const, id: prior.id, resultCiphertext: row.resultCiphertext };
    if (!unbilledProviderRow(prior)) throw Error("SAV_INTAKE_RUNTIME_CALL_ALREADY_CONSUMED");
    hash = intakeRuntimeHash({ transientRetry: k, body: base });
  }
  throw Error("SAV_INTAKE_RUNTIME_CALL_ALREADY_CONSUMED");
}
/** Validates every ledger row and returns whether the per-request input bound is revoked:
 * one settled call whose provider-reported input exceeded the bound it reserved.
 * The SQL check keeps charged <= reserved. A real cost above the original reservation is
 * therefore settled by raising the row's reservation to that exact cost in the same update;
 * the original amount stays in the descriptor and the overrun marker, both checked here. */
function budgetRowsValid(rows: Pick<typeof savIntakeModelCalls.$inferSelect,"reservedNanoUsd"|"chargedNanoUsd"|"payloadCiphertext"|"state">[]) {
  let revoked = false;
  for (const row of rows) {
    const data = decryptSavPayload<{ metadata?: SavGeminiMetadata; reservation?: { reservedNanoUsd?: unknown }; reservationExceeded?: { originalReservedNanoUsd?: unknown } }>(row.payloadCiphertext), m = data.metadata ?? {};
    // Rows reserved before per-request reservations carry the full quote and no descriptor.
    const reservation = data.reservation === undefined ? null : storedIntakeReservation(data.reservation, Number(data.reservation?.reservedNanoUsd));
    if (data.reservation === undefined ? row.reservedNanoUsd !== 817_152_000 : !reservation) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    // A received unbilled rejection is settled at zero with its explicit marker (see settleSavIntakeCall).
    if (unbilledProviderRow(row)) continue;
    const { inputTokens: i, outputTokens: o, thoughtTokens: t, totalTokens: total } = m;
    const known = [i, o, t, total].every(n => Number.isSafeInteger(n) && Number(n) >= 0) && Number(i) > 0 && Number(i) <= 1_048_576
      && Number(o) + Number(t) <= 8192 && Number(i) + Number(o) + Number(t) === total;
    if (!Number.isSafeInteger(row.chargedNanoUsd) || row.chargedNanoUsd < 0
      || (row.state === "settled" ? !known || row.chargedNanoUsd !== Number(i) * 750 + (Number(o) + Number(t)) * 3750 : row.chargedNanoUsd !== row.reservedNanoUsd)) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    // The marker must match the counters: it can be neither forged nor dropped.
    const exceeded = row.state === "settled" && reservation !== null && Number(i) > reservation.inputTokenBound;
    if (Boolean(data.reservationExceeded) !== exceeded) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    // Only an overrun may move the stored reservation, exactly to the real cost, never past the full quote.
    if (reservation && (exceeded
      ? data.reservationExceeded?.originalReservedNanoUsd !== reservation.reservedNanoUsd
        || row.reservedNanoUsd !== Math.max(reservation.reservedNanoUsd, row.chargedNanoUsd) || row.reservedNanoUsd > 817_152_000
      : row.reservedNanoUsd !== reservation.reservedNanoUsd)) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    revoked ||= exceeded;
  }
  return { revoked };
}

const latest = async (tx: Pick<Tx, "select">, threadId: string) => (await tx.select().from(savMessages).where(and(eq(savMessages.threadId, threadId), eq(savMessages.direction, "inbound")))
  .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1))[0];
const journal = async (tx: Tx, runId: string, kind: string, value: unknown) => {
  await tx.insert(savIntakeJournal).values({ runId, kind, payloadCiphertext: encryptSavPayload(value) });
};
/** A blocking marker is final for its run: only a new version (or a person) can move the dossier. */
const blockedRun = async (tx: Tx, runId: string, kinds: readonly string[] = SAV_INTAKE_BLOCKING_JOURNAL_KINDS) =>
  (await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(eq(savIntakeRuns.id, runId), intakeActiveBlockSql(sql`${savIntakeRuns.id}`, kinds))).limit(1)).length > 0;
/** SAV-242: the last resort was already claimed for this mail (any version). */
const lastResortUsedSql = (messageId: SQL) => sql`exists(select 1 from sav.intake_journal lr join sav.intake_runs lrr on lrr.id = lr.run_id
  where lrr.message_id = ${messageId} and lr.kind = ${SAV_INTAKE_LAST_RESORT_KIND})`;
/** SAV-242: the reason of a dead end the last resort may lift (null: none, already used, a person's decision, or a marker it never lifts). */
async function intakeLastResortReason(tx: Tx, run: Run, exhausted: boolean, now: Date) {
  if (run.humanChoiceCiphertext || await intakeHasHumanDecision(run.messageId, tx)) return null;
  // A mail V1 already routed to its end (archive, Sacha, Nathan...) never gets one (review P1-A).
  const [used] = await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(eq(savIntakeRuns.id, run.id),
    or(lastResortUsedSql(sql`${savIntakeRuns.messageId}`), intakeRoutingFinalSql(sql`${savIntakeRuns.messageId}`)))).limit(1);
  if (run.state === "observed") return !used && await sensitiveLastResortDue(tx, run, now) ? SAV_INTAKE_SENSITIVE_LAST_RESORT : null;
  if (used || await blockedRun(tx, run.id, SAV_INTAKE_BLOCKING_JOURNAL_KINDS.filter(kind => !Object.hasOwn(SAV_INTAKE_LAST_RESORT_REASONS, kind)))) return null;
  for (const [kind, reason] of Object.entries(SAV_INTAKE_LAST_RESORT_REASONS)) if (await blockedRun(tx, run.id, [kind])) return reason;
  return exhausted ? SAV_INTAKE_LAST_RESORT_REASONS.attempts_exhausted : null;
}
/** SAV-242: a finance or cancellation mail left to the team's choice (observed human_choice), still without any confirmed V1 effect 2 h after reception. */
async function sensitiveLastResortDue(tx: Pick<Tx, "select">, run: Run, now: Date) {
  if (!intakeSensitiveHumanChoice(decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext))) return false;
  const [message] = await tx.select({ receivedAt: savMessages.receivedAt }).from(savMessages).where(eq(savMessages.id, run.messageId));
  return Boolean(message) && now.getTime() - message.receivedAt.getTime() >= SAV_INTAKE_NO_ACTION_AFTER_MS;
}
/** SAV-88: the rescue granted on this run, still unclaimed for the message (see attempt-policy.ts). */
const rescueOpen = async (tx: Tx, run: Pick<Run, "id" | "messageId">) =>
  (await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(eq(savIntakeRuns.id, run.id), intakeRescueOpenSql(sql`${savIntakeRuns.id}`, sql`${savIntakeRuns.messageId}`))).limit(1)).length > 0;
/** The rescue was used (claimed and not given back, or failed): on this run only with `onRun`, else on any version of the message. */
const rescueConsumed = async (tx: Tx, runId: string, onRun = false) => (await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns)
  .where(and(eq(savIntakeRuns.id, runId), intakeRescueConsumedSql(sql`${savIntakeRuns.messageId}`, onRun ? sql`${savIntakeRuns.id}` : undefined))).limit(1)).length > 0;
/** The attempt budget ran out: a run that already consumed its rescue ends "à traiter à la main", never a second rescue. */
const exhaustionKind = async (tx: Tx, runId: string) => await rescueConsumed(tx, runId) ? SAV_INTAKE_RESCUE_KINDS.failed : "attempts_exhausted";
const attemptRows = (tx: Tx, messageId: string) => tx.select({ id: savIntakeRuns.id, attempts: savIntakeRuns.attempts, payloadCiphertext: savIntakeRuns.payloadCiphertext,
  releaseOnly: sql<boolean>`${intakeReleaseReanalysisSql(sql`${savIntakeRuns.id}`)}` }).from(savIntakeRuns).where(eq(savIntakeRuns.messageId, messageId));
export const SAV_INTAKE_SOURCE_REVISION = "sav-intake-source.v2";
/** Exchanged content only: supportContext, attachmentRead and other derived fields are excluded. */
function intakeSourceContentHash(bodyCiphertext: string) {
  const body = decryptSavPayload<Body & { html?: string }>(bodyCiphertext);
  return savContentHash({ text: body.text, html: body.html ?? null, headers: body.headers ?? null,
    attachments: body.attachments ?? null, attachmentInventory: body.attachmentInventory ?? null });
}
/** A recorded hash still describes the current sources if it matches v2, or the
 * v1 value of a run recorded before the upgrade. Never compare snapshots with !==. */
export function intakeSourceMatches(snapshot: { sourceHash: string; legacySourceHash: string }, recorded: string | null | undefined) {
  return typeof recorded === "string" && recorded.length > 0 && (recorded === snapshot.sourceHash || recorded === snapshot.legacySourceHash);
}
/** Keep the recorded value while the sources still match, so equality between
 * recorded hashes (run, completion, binding) survives the v2 upgrade. */
/** Storage time bounds a provider date that lies in the future (clock skew, imported mail). */
export const intakeEffectiveReceivedAt = savEffectiveReceivedAtOfRow;
export function intakeRecordedSourceHash(snapshot: { sourceHash: string; legacySourceHash: string }, recorded: string | null | undefined) {
  return intakeSourceMatches(snapshot, recorded) ? recorded! : snapshot.sourceHash;
}
export async function savIntakeSourceSnapshot(tx: Pick<Tx, "select">, message: typeof savMessages.$inferSelect, now: Date) {
  const rows = await tx.select().from(savMessages).where(and(eq(savMessages.threadId, message.threadId), savNotAfterAnchor(message.id)))
    .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(51);
  const prepared = rows.slice(0, 50).map(row => {
    const body = decryptSavPayload<Body>(row.bodyCiphertext);
    return { body, ...prepareSavIntakeMessage({ id: row.id, threadId: row.threadId, fromEmail: row.fromEmail, toEmails: row.toEmails,
      // A provider date later than local storage is not trusted for analysis; the raw value stays on the row.
      direction: row.direction, receivedAt: intakeEffectiveReceivedAt(row).toISOString(), subject: row.subject, body: body.text,
      bodyComplete: typeof body.text === "string" && body.text.length < 100_000, unresolvedAttachments: Boolean(body.attachments?.length) || body.attachmentInventory !== undefined && !savAttachmentInventorySchema.safeParse(body.attachmentInventory).data?.complete }) };
  });
  const current = prepared.find(p => p.message.id === message.id); if (!current) return fail();
  const information = await readIntakeOperatorInformation(message.threadId, message.id, tx);
  if (information) current.message = { ...current.message, operatorInformation: information };
  let previousIdentification: EngineInput["previousIdentification"], identificationContinuation: EngineInput["identificationContinuation"];
  const [episode] = await tx.select().from(savIntakeIdentityEpisodes).where(eq(savIntakeIdentityEpisodes.threadId, message.threadId));
  if (episode && episode.initialMessageId !== message.id && episode.initialEffectId) {
    const [effect] = await tx.select().from(savIntakeEffects).where(eq(savIntakeEffects.id, episode.initialEffectId));
    const [execution] = effect ? await tx.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, effect.executionId)) : [];
    const recipient = decryptSavPayload<{email:string;mailbox?:string;gmailThread?:string}>(episode.recipientCiphertext);
    const initial = prepared.find(p => p.message.id === episode.initialMessageId)?.message;
    const initialRow = rows.find(r => r.id === episode.initialMessageId);
    if (effect?.kind === "identity_send" && effect.state === "confirmed" && effect.ackCiphertext && effect.verificationCiphertext
      && execution?.threadId === message.threadId && execution.messageId === episode.initialMessageId
      && initial && initialRow?.mailboxId === message.mailboxId && initial.direction === "inbound" && initial.contentComplete
      // SAV-235: the reply comes from whom the confirmed identification email went to: the initial sender, or the customer a colleague relayed.
      && (initial.fromEmail.toLowerCase() === message.fromEmail.toLowerCase() || recipient.email.toLowerCase() !== initial.fromEmail.toLowerCase())
      && recipient.email.toLowerCase() === message.fromEmail.toLowerCase()
      && initial.receivedAt < current.message.receivedAt) {
      previousIdentification = {messageId:initial.id,address:recipient.email,state:"confirmed"};
      identificationContinuation = {initialMessageId:initial.id,confirmedEffectId:effect.id};
    }
  }
  const [thread] = await tx.select({ updatedAt: savThreads.updatedAt, aiPaused: savThreads.aiPaused, humanRequestedAt: savThreads.humanRequestedAt, ticketId: savThreads.hubspotTicketId }).from(savThreads).where(eq(savThreads.id, message.threadId));
  const identity = (row: typeof rows[number]) => ({ id: row.id, threadId: row.threadId, mailboxId: row.mailboxId,
    fromEmail: row.fromEmail, toEmails: row.toEmails, subject: row.subject, direction: row.direction, receivedAt: row.receivedAt });
  // v2 hashes what the customer and the team actually exchanged. Ciphertext is
  // re-encrypted with a fresh IV whenever derived data (CRM context, attachment
  // reads) is stored, and thread timestamps/pause flags move without new
  // evidence: neither may invalidate an analysis on its own.
  const messageSourceHash = intakeRuntimeHash({ revision: SAV_INTAKE_SOURCE_REVISION, rows: rows.map(row => ({ ...identity(row), content: intakeSourceContentHash(row.bodyCiphertext) })),
    ...(identificationContinuation ? {identificationContinuation} : {}), thread: { ticketId: thread?.ticketId ?? null } });
  // v1, kept only to recognize runs recorded before the v2 upgrade.
  const legacyMessageHash = intakeRuntimeHash({ rows: rows.map(row => ({ ...identity(row), bodyCiphertext: row.bodyCiphertext })),
    ...(identificationContinuation ? {identificationContinuation} : {}), thread });
  const bind = (hash: string) => information ? intakeRuntimeHash({ exchangedSources: hash, operatorInformation: information }) : hash;
  const sourceHash = bind(messageSourceHash), legacySourceHash = bind(legacyMessageHash);
  return { sourceHash, legacySourceHash, messageSourceHash, threadTicketId: thread?.ticketId ?? null, body: current.body, provenance: new Map(prepared.map(p => [p.message.id, p.provenance])),
    supportMessageIds: prepared.flatMap(p => p.message.direction === "outbound" && p.body.headers?.["x-studio-automation-headers"] === "singleton-v1" && typeof p.body.headers?.["message-id"] === "string" ? [p.body.headers["message-id"].trim()] : []),
    input: { message: current.message, latestInboundMessageId: message.id, mode: "current", now: now.toISOString(), identificationAttemptId: message.id,
      ...(current.provenance.subject ? { sourceSubject: current.provenance.subject } : {}),
      ...(identificationContinuation ? {previousIdentification,identificationContinuation} : {}),
      conversation: { data: prepared.map(p => p.message).reverse(), status: rows.length > 50 ? "partial" : "complete", observedAt: now.toISOString() } } satisfies EngineInput };
}

/** The console projects only the latest inbound. A receipt may shortcut that whole thread only
 * if all older inbound messages have positive terminal evidence. Unknown or truncated history
 * requires a person to verify the earlier requests. A read label or superseded run alone proves nothing. */
async function priorAutomationReview(tx: Pick<Tx, "select">, data: Awaited<ReturnType<typeof savIntakeSourceSnapshot>>, currentReaderEvent?: string): Promise<EngineInput["priorRequestReview"]> {
  const ids = data.input.conversation.data.filter(m => m.direction === "inbound" && m.id !== data.input.message.id).map(m => m.id);
  const truncated = data.input.conversation.status !== "complete";
  const unknown = { messageIds: ids, truncated };
  if (!ids.length) return truncated ? unknown : undefined;
  const threadId = data.input.message.threadId;
  if (await hasUnsettledSavIntakeWork(threadId, tx, currentReaderEvent) ||
      hasUnsettledSavHumanAction(await tx.select().from(savActions).where(eq(savActions.threadId, threadId)))) return unknown;
  const messages = await tx.select().from(savMessages).where(and(eq(savMessages.threadId, threadId), inArray(savMessages.id, ids)));
  const events = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityType, "sav_message"), inArray(auditLogs.entityId, ids), inArray(auditLogs.action, savExternalCompletionEvents)));
  const receipts = await tx.select({ messageId: savIntakeExecutions.messageId, payload: savIntakeExecutions.payloadCiphertext }).from(savIntakeExecutions)
    .innerJoin(savIntakeEffects, eq(savIntakeEffects.executionId, savIntakeExecutions.id))
    .where(and(eq(savIntakeExecutions.threadId, threadId), inArray(savIntakeExecutions.messageId, ids), eq(savIntakeExecutions.state, "confirmed"),
      sql`${savIntakeExecutions.ticketId} is not null`, eq(savIntakeEffects.kind, "email_associate"), eq(savIntakeEffects.state, "confirmed"),
      sql`${savIntakeEffects.confirmedAt} is not null and ${savIntakeEffects.verificationCiphertext} is not null`));
  const verified = new Map<string, string>();
  if (receipts.length) {
    const { executionMessageHash } = await import("./execution-store");
    for (const receipt of receipts) {
      const message = messages.find(m => m.id === receipt.messageId);
      if (!message) continue;
      try {
        const { completion } = decryptSavPayload<ExecutionPayload>(receipt.payload);
        if (completion?.sourceHash && completion.messageHash === executionMessageHash(message)) verified.set(message.id, completion.sourceHash);
      } catch { /* An unreadable receipt is not terminal evidence. */ }
    }
  }
  const unresolved = new Set(ids);
  for (const m of messages) {
    const mark = findSavExternalCompletion(m, events);
    if (mark) {
      if (savExternalDisposition(mark).view !== "to_validate") unresolved.delete(m.id);
    } else {
      const hash = verified.get(m.id);
      if (hash && intakeSourceMatches(await savIntakeSourceSnapshot(tx, m, new Date()), hash)) unresolved.delete(m.id);
    }
  }
  return unresolved.size || truncated ? { messageIds: [...unresolved], truncated } : undefined;
}

function noticeInSnapshot(data: Awaited<ReturnType<typeof savIntakeSourceSnapshot>>, forReviewOnly = false) {
  return intakeAutomatedMessage({ message: forReviewOnly ? { ...data.input.message, operatorInformation: undefined } : data.input.message,
    headers: data.body.headers, bodyText: data.body.text, subject: data.provenance.get(data.input.message.id)?.subject,
    attachments: data.body.attachments, supportMessageIds: data.supportMessageIds });
}

/** Human revisions use the fresh stored notice and original messages, just like the automatic claim. */
export async function intakePriorNoticeReview(tx: Pick<Tx, "select">, data: Awaited<ReturnType<typeof savIntakeSourceSnapshot>>, currentReaderEvent?: string) {
  return noticeInSnapshot(data, true) ? priorAutomationReview(tx, data, currentReaderEvent) : undefined;
}

const unclaimedMessage = sql`(${savMessages.analysisStatus} = 'pending' and ${savMessages.analysisAttempts} = 0 and ${savMessages.analysisStartedAt} is null and ${savMessages.processedAt} is null
  and not exists (select 1 from sav.decisions d where d.message_id = ${savMessages.id})
  and not exists (select 1 from sav.agent_runs a where a.message_id = ${savMessages.id})
  and not exists (select 1 from sav.pilot_items p where p.message_id = ${savMessages.id})
  and not exists (select 1 from sav.actions a where a.message_id = ${savMessages.id})
  and not exists (select 1 from sav.proposal_reviews r where r.message_id = ${savMessages.id}))`;
// A configuration rotation cannot replace evidence for an action that has
// already left the system. A genuinely new inbound has a different message ID.
const noCommittedExecutionFor = (messageId: ReturnType<typeof sql>) => sql`not exists(select 1 from sav.intake_executions e where e.message_id=${messageId}
  and (e.state in ('confirmed','refused') or exists(select 1 from sav.intake_effects f where f.execution_id=e.id
    and (f.state<>'planned' or f.dispatched_at is not null or f.dispatch_token is not null or f.ack_ciphertext is not null or f.verification_ciphertext is not null or f.confirmed_at is not null))))`;
const noCommittedExecution = noCommittedExecutionFor(sql`${savMessages.id}`);
/** A release still re-creates the version of an open dossier, decided ones included: a human command (reclassifying an
 * acknowledgement or an Autre) and an execution are bound to the current configuration, so leaving a decided dossier on
 * an older configuration would leave such a command waiting forever (Astra, review of cd1d47eb). What a release no longer
 * does is consume the lifetime attempt budget.
 * The run a new version of this same mail would only re-run because of a release: the latest version that holds an
 * accepted analysis, on sources that still match, without human decision or blocking marker. Versions created by
 * earlier releases and never claimed are skipped (they inherit the same anchor). Any failed, blocked or changed run: null. */
async function releaseReanalysisAnchor(tx: Tx, message: typeof savMessages.$inferSelect) {
  const runs = await tx.select({ id: savIntakeRuns.id, version: savIntakeRuns.version, configHash: savIntakeRuns.configHash, attempts: savIntakeRuns.attempts, sourceHash: savIntakeRuns.sourceHash,
    humanChoiceCiphertext: savIntakeRuns.humanChoiceCiphertext, payloadCiphertext: savIntakeRuns.payloadCiphertext, releaseOnly: sql<boolean>`${intakeReleaseReanalysisSql(sql`${savIntakeRuns.id}`)}` })
    .from(savIntakeRuns).where(eq(savIntakeRuns.messageId, message.id)).orderBy(desc(savIntakeRuns.version)).limit(20);
  for (const run of runs) {
    if (await blockedRun(tx, run.id)) return null;
    let analysed: boolean;
    try { analysed = Boolean(decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext).plan); } catch { return null; }
    if (run.releaseOnly && run.attempts === 0 && !analysed) continue;
    if (!analysed || !run.sourceHash || run.humanChoiceCiphertext) return null;
    try { return intakeSourceMatches(await savIntakeSourceSnapshot(tx, message, new Date()), run.sourceHash) ? run : null; } catch { return null; }
  }
  return null;
}
const eligible = (message: typeof savMessages.$inferSelect, config: IntakeRuntimeConfig) => message.direction === "inbound" && message.mailboxId === config.mailboxId
  && message.receivedAt.getTime() > Date.parse(config.receivedAfter) && message.createdAt.getTime() > Date.parse(config.createdAfter);
/** Called after durable mail insertion. Recovery finds an interrupted enqueue. */
export async function enqueueSavIntakeMessage(messageId: string, config: IntakeRuntimeConfig) {
  return (await enqueueSavIntakeRun(messageId, config))?.id ?? null;
}
/** SAV-217 (Astra): the run of this mail, and whether this call created it (false: an existing version answered « already queued »). */
async function enqueueSavIntakeRun(messageId: string, config: IntakeRuntimeConfig): Promise<{ id: string; created: boolean } | null> {
  return requireDb().transaction(async tx => {
    const [message] = await tx.select().from(savMessages).where(eq(savMessages.id, messageId));
    if (!await intakeLaunchMatches(config, tx) || !message) return null;
    if (await beforeSavRecoveryCutoff(message.receivedAt, tx)) {
      await tx.update(savMessages).set({ analysisStatus: "before_recovery_cutoff" }).where(and(eq(savMessages.id, message.id), unclaimedMessage));
      return null;
    }
    if (!eligible(message, config) || await intakeHumanRefused(messageId, tx)) return null;
    await tx.select().from(savThreads).where(eq(savThreads.id, message.threadId)).for("update");
    if ((await latest(tx, message.threadId))?.id !== message.id || await readSavExternalCompletion(message, tx)) return null;
    const [uncommitted] = await tx.select({id:savMessages.id}).from(savMessages).where(and(eq(savMessages.id,message.id),noCommittedExecution));
    if (!uncommitted) return null;
    // SAV-195: with the switch on, a configuration that creates runs records its routing key, so the next release can bind them.
    if (config.releaseBinding) await recordIntakeRoutingKey(tx, config.configHash, config.releaseBinding.routingKey);
    // Switch on (Astra r1): only the current version answers « already queued »; a superseded version bound again by a
    // return to an earlier routing (A → B → A) must not hide the current one, which then gets a new version and a decision.
    const [same] = await tx.select().from(savIntakeRuns).where(and(eq(savIntakeRuns.messageId, message.id), intakeRunBoundSql(sql`${savIntakeRuns.configHash}`, config),
      config.releaseBinding ? eq(savIntakeRuns.isCurrent, true) : undefined));
    if (same) return { id: same.id, created: false };
    // SAV-217: a mail whose versions are all closed, one of them under this exact configuration (typically taken over by the V2 entry),
    // is already present: nothing queued, no error. A mail with an open version elsewhere is NOT skipped: its failure is isolated and retried (see enqueueIsolated).
    if (config.releaseBinding && await closedUnderConfiguration(tx, message.id, config.configHash)) return null;
    if (await intakeHasHumanDecision(messageId, tx)) return null;
    const anchor = await releaseReanalysisAnchor(tx, message);
    // Atomic ownership claim races safely with the legacy pending->processing UPDATE.
    const owned = await tx.update(savMessages).set({ analysisStatus: "intake_pending" }).where(and(eq(savMessages.id, message.id),
      or(unclaimedMessage, sql`${savMessages.analysisStatus} like 'intake_%'`))).returning({ id: savMessages.id });
    if (!owned.length) return null;
    const [last] = await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.threadId, message.threadId)).orderBy(desc(savIntakeRuns.version)).limit(1);
    // A pending automatic retry of this same message keeps its due time across versions.
    const [due] = await tx.select({ leaseUntil: savIntakeRuns.leaseUntil }).from(savIntakeRuns).where(and(eq(savIntakeRuns.messageId, message.id), eq(savIntakeRuns.isCurrent, true),
      eq(savIntakeRuns.state, "waiting"), isNull(savIntakeRuns.leaseToken), gt(savIntakeRuns.leaseUntil, new Date())));
    await tx.update(savIntakeRuns).set({ isCurrent: false, state: "superseded", leaseToken: null, leaseUntil: null, freshUntil: null, updatedAt: new Date() })
      .where(and(eq(savIntakeRuns.threadId, message.threadId), eq(savIntakeRuns.isCurrent, true)));
    if (last) await journal(tx, last.id, "superseded", { nextMessageId: message.id });
    const [run] = await tx.insert(savIntakeRuns).values({ threadId: message.threadId, messageId: message.id, version: (last?.version ?? 0) + 1,
      configHash: config.configHash, policyHash: config.policyHash, ...(due?.leaseUntil ? { leaseUntil: due.leaseUntil } : {}), payloadCiphertext: encryptSavPayload({ revision: SAV_INTAKE_RUNTIME_REVISION, effects: "not_connected",
        ...(config.pipeline === "simple" ? { pipeline: "simple" } : {}) }) }).returning();
    await journal(tx, run.id, "queued", { messageId: message.id, version: run.version, configHash: config.configHash, pipeline: config.pipeline ?? "current" });
    if (anchor) await journal(tx, run.id, SAV_INTAKE_RELEASE_REANALYSIS_KIND, { anchorRunId: anchor.id, anchorVersion: anchor.version, anchorConfigHash: anchor.configHash, sourceHash: anchor.sourceHash });
    return { id: run.id, created: true };
  });
}
const SAV_INTAKE_CATCHUP_FAILED = "sav_intake_catchup_failed", SAV_INTAKE_CATCHUP_RETRY_MS = 15 * 60_000;
/** Fallback of the failure audit, per process, bounded: mails whose failure could not be recorded, with the end of their delay. */
const catchupFailuresHeld = new Map<string, number>();
function heldCatchupFailures(now = Date.now()) {
  for (const [id, until] of catchupFailuresHeld) if (until <= now) catchupFailuresHeld.delete(id);
  while (catchupFailuresHeld.size > 200) catchupFailuresHeld.delete(catchupFailuresHeld.keys().next().value!);
  return catchupFailuresHeld;
}
const closedUnderConfigurationSql = (messageId: SQL, configHash: string) => sql`(exists (select 1 from sav.intake_runs r where r.message_id = ${messageId} and r.config_hash = ${configHash})
  and not exists (select 1 from sav.intake_runs o where o.message_id = ${messageId} and o.is_current))`;
/** SAV-217: a failure of this mail's catch-up recorded less than SAV_INTAKE_CATCHUP_RETRY_MS ago (`messageId`: text). */
const recentCatchupFailureSql = (messageId: SQL) => sql`exists (select 1 from public.audit_logs f where f.entity_type = 'sav_message' and f.action = ${SAV_INTAKE_CATCHUP_FAILED}
  and f.entity_id = ${messageId} and f.created_at > now() - (interval '1 millisecond' * ${SAV_INTAKE_CATCHUP_RETRY_MS}))`;
async function closedUnderConfiguration(tx: Pick<Tx, "select">, messageId: string, configHash: string) {
  const [row] = await tx.select({ closed: sql<boolean>`${closedUnderConfigurationSql(sql`${savMessages.id}`, configHash)}` }).from(savMessages).where(eq(savMessages.id, messageId));
  return row?.closed === true;
}
/** SAV-217 (Astra): at most one failure row per mail and per SAV_INTAKE_CATCHUP_RETRY_MS, even when passes overlap: the lock orders them,
 * the second one sees the first one's committed row and writes nothing. Returns whether a row was written. Exported for the native test. */
export async function recordSavIntakeCatchupFailure(messageId: string, failure: { messageId: string; sqlState?: string; constraint?: string; errorCode: string }) {
  return requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${SAV_INTAKE_CATCHUP_FAILED}:${messageId}`}))`);
    const [recent] = await tx.select({ recorded: sql<boolean>`${recentCatchupFailureSql(sql`${messageId}`)}` }).from(savMessages).where(eq(savMessages.id, messageId));
    if (recent?.recorded === true) return false;
    await tx.insert(auditLogs).values({ actorEmail: "system", action: SAV_INTAKE_CATCHUP_FAILED, entityType: "sav_message", entityId: messageId, technicalMetadata: failure });
    return true;
  });
}
/** SAV-217: one mail of a catch-up batch never stops the others. Its failure is logged and recorded (ids and Postgres cause only);
 * the mail then waits SAV_INTAKE_CATCHUP_RETRY_MS before it is selected again. Returns whether this call created a version
 * (an existing version reused by a concurrent pass is not counted). At most one failure row per mail and per delay, even when passes overlap. */
async function enqueueIsolated(messageId: string, config: IntakeRuntimeConfig) {
  try { return (await enqueueSavIntakeRun(messageId, config))?.created === true; }
  catch (error) {
    const failure = { messageId, ...postgresErrorCause(error), errorCode: error instanceof Error && /^SAV_[A-Z0-9_]+$/.test(error.message) ? error.message : "QUERY_FAILED" };
    console.error("sav_intake_catchup_mail_failed", failure);
    await recordSavIntakeCatchupFailure(messageId, failure).catch(() => {
        // The audit is down too: this process still holds the mail back for the same delay (another instance may retry it once).
        catchupFailuresHeld.set(messageId, Date.now() + SAV_INTAKE_CATCHUP_RETRY_MS);
        console.error("sav_intake_catchup_mail_failed", { messageId, errorCode: "SAV_INTAKE_CATCHUP_FAILURE_NOT_RECORDED" });
      });
    return false;
  }
}
/** SAV-217: how many versions this pass really created, one mail at a time. */
async function enqueueAll(ids: { id: string }[], config: IntakeRuntimeConfig) {
  let queued = 0;
  for (const { id } of ids) if (await enqueueIsolated(id, config)) queued++;
  return queued;
}
/** Scope and latest-inbound predicate prevent a broad historical replay. */
export async function catchupSavIntake(config: IntakeRuntimeConfig, limit = 4) {
  const held = heldCatchupFailures();
  const completedIds = await listSavExternalCompletionMessageIds(requireDb(), false, config.mailboxId);
  const notCompleted = completedIds.length ? sql`${savMessages.id} not in (${sql.join(completedIds.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
  const noHuman = await intakeConsoleInstalled() ? sql`not exists(select 1 from sav.intake_human_events h where h.message_id=${savMessages.id})` : undefined;
  const queueable = and(sql`not (${beforeSavRecoveryCutoffSql(savMessages.receivedAt)})`, eq(savMessages.mailboxId, config.mailboxId), eq(savMessages.direction, "inbound"),
    gt(savMessages.receivedAt, new Date(config.receivedAfter)), gt(savMessages.createdAt, new Date(config.createdAfter)),
    or(unclaimedMessage, sql`${savMessages.analysisStatus} like 'intake_%'`), noHuman, noCommittedExecution, notCompleted,
    sql`not exists (select 1 from sav.intake_runs r where r.message_id = ${savMessages.id} and ${intakeRunBoundSql(sql`r.config_hash`, config)}${config.releaseBinding ? sql` and r.is_current` : sql``})`,
    // SAV-217: the twin of the « already present » answer of enqueue (switch off, the clause above already covers it).
    config.releaseBinding ? sql`not (${closedUnderConfigurationSql(sql`${savMessages.id}`, config.configHash)})` : undefined,
    held.size ? sql`${savMessages.id} not in (${sql.join([...held.keys()].map(id => sql`${id}::uuid`), sql`, `)})` : undefined,
    // SAV-217: a mail whose catch-up failed recently waits its turn, so failing mails never hold the head of the batch; it is tried again later.
    sql`not ${recentCatchupFailureSql(sql`${savMessages.id}::text`)}`,
    sql`not exists (select 1 from sav.messages m where m.thread_id = ${savMessages.threadId} and m.direction = 'inbound' and (least(m.received_at,m.created_at),m.created_at,m.id) > (${savEffectiveReceivedAt},${savMessages.createdAt},${savMessages.id}))`);
  limit = Math.min(4, Math.max(1, limit));
  if (await recoveryPauseRecorded(requireDb())) {
    const oldest = await requireDb().select({ id: savMessages.id }).from(savMessages).where(and(queueable, recoveryArrivalSql(savMessages.receivedAt)))
      .orderBy(savMessages.receivedAt, savMessages.createdAt, savMessages.id).limit(limit);
    const queued = await enqueueAll(oldest, config);
    if (oldest.length) return queued;
  }
  // SAV-211 D (Astra r1, r2): only in the recovery window of a pause, mail of the pause (and of the last 6 h) is queued before the
  // older stock, newest first, one slot kept for the stock. Outside it, the order of 74aa794f exactly: the oldest four first.
  const pause = await intakePauseRecentSince(new Date());
  if (!pause) {
    const oldest = await requireDb().select({ id: savMessages.id }).from(savMessages).where(queueable).orderBy(savMessages.createdAt).limit(limit);
    return await enqueueAll(oldest, config);
  }
  const recentSince = await intakeRecentSince(new Date());
  const recent = await requireDb().select({ id: savMessages.id }).from(savMessages).where(and(queueable, sql`${savEffectiveReceivedAt} >= ${recentSince.toISOString()}::timestamptz`))
    .orderBy(sql`${savEffectiveReceivedAt} desc`, savMessages.createdAt).limit(limit);
  const stock = await requireDb().select({ id: savMessages.id }).from(savMessages).where(and(queueable, sql`${savEffectiveReceivedAt} < ${recentSince.toISOString()}::timestamptz`))
    .orderBy(savMessages.createdAt).limit(limit);
  const messages = [...recent.slice(0, limit - Math.min(stock.length, SAV_INTAKE_DISPATCH_LANES.oldStockSlots)), ...stock].slice(0, limit);
  return await enqueueAll(messages, config);
}
/** `resumeProbe`: what the bounded CRM re-read found for a run that waits on an incomplete read (see resume-progress.ts). `onHold`: told why a claim was refused without taking an attempt. */
type ResumeReservation = { proof: IntakeResumeProof; token: string; pauseSetAt: string | null };
export type IntakeClaimOptions = {
  probe?: (proof: IntakeResumeProof, check: () => Promise<void>) => Promise<IntakeResumeProbe>;
  onHold?: (cause: Extract<IntakeResumeDecision, { kind: "hold" }>["cause"]) => void;
  /** SAV-242: `SAV_INTAKE_NO_SILENT_END=on` (absent: main's claim exactly). A wait on CRM progress no longer holds, and a dead end takes the last resort once. */
  noSilentEnd?: boolean;
};
export async function claimSavIntakeRun(id: string, config: IntakeRuntimeConfig, now = new Date(), options: IntakeClaimOptions = {}): Promise<IntakeLease | null> {
  const first = await claimOrReserve(id, config, now, options);
  if (!first || "run" in first) return first;
  try {
    const check = async () => {
      const db = requireDb(), [row] = await db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, id));
      if (!row || !row.isCurrent || row.state !== "waiting" || row.leaseToken !== first.token || !row.leaseUntil || row.leaseUntil <= new Date()
        || !await intakeRunConfigurationBound(row, config, db)) throw Error("SAV_INTAKE_RUNTIME_CONTEXT_CHANGED");
      const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, row.threadId));
      const pause = await readSavAgentPause(db);
      const [message] = await db.select().from(savMessages).where(and(eq(savMessages.id, row.messageId), noCommittedExecution));
      if (!thread || thread.aiPaused || pause.level === "fully_paused" || (pause.setting?.setAt ?? null) !== first.pauseSetAt ||
        !message || await readSavExternalCompletion(message, db) || await intakeHasHumanDecision(row.messageId, db)) throw Error("SAV_INTAKE_RUNTIME_CONTEXT_CHANGED");
      const proof = parseIntakeResumeProof(decryptSavPayload<IntakeRuntimePayload>(row.payloadCiphertext).resumeProof);
      if (!proof || intakeResumeProofKey(proof) !== intakeResumeProofKey(first.proof) || (await latest(db, row.threadId))?.id !== message.id
        || (await savIntakeSourceSnapshot(db, message, new Date())).sourceHash !== proof.sourceHash) throw Error("SAV_INTAKE_RUNTIME_CONTEXT_CHANGED");
    };
    const probe = await options.probe!(first.proof, check);
    const claimed = await claimOrReserve(id, config, new Date(), options, { ...first, result: probe });
    return claimed && "run" in claimed ? claimed : null;
  } finally {
    // A refused or crashed probe must never clear a newer lease or count as an analysis.
    await requireDb().update(savIntakeRuns).set({ leaseToken: null, leaseUntil: null })
      .where(and(eq(savIntakeRuns.id, id), eq(savIntakeRuns.leaseToken, first.token), eq(savIntakeRuns.state, "waiting")));
  }
}
async function claimOrReserve(id: string, config: IntakeRuntimeConfig, now: Date, options: IntakeClaimOptions,
  finished?: ResumeReservation & { result: IntakeResumeProbe }): Promise<IntakeLease | ResumeReservation | null> {
  return requireDb().transaction(async tx => {
    const [initial] = await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, id)); if (!initial) return null;
    const [thread] = await tx.select().from(savThreads).where(eq(savThreads.id, initial.threadId)).for("update");
    const [run] = await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, id)).for("update");
    // Full agent pause: no claim and no write, so the run resumes exactly as it was left
    // (state, reason, attempts). Callers apply their env checks first; this only restricts.
    const pause = await readSavAgentPause(tx);
    if (pause.level === "fully_paused" || finished && finished.pauseSetAt !== (pause.setting?.setAt ?? null)) return null;
    // SAV-92: an "uncertain" run is claimable again in the operational profile; the in-flight check below still holds it while a call may settle.
    const operational = config.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE;
    // SAV-242: an observed sensitive human choice is claimable only for its last resort (checked again below with the other conditions).
    const sensitiveDue = run.state === "observed" && options.noSilentEnd && !finished && await sensitiveLastResortDue(tx, run, now);
    if (!run.isCurrent || !await intakeRunConfigurationBound(run, config, tx) || [...(sensitiveDue ? [] : ["observed"]), "superseded", ...(operational ? [] : ["uncertain"])].includes(run.state)) return null;
    if (finished) {
      if (run.state !== "waiting" || run.leaseToken !== finished.token || !run.leaseUntil || run.leaseUntil <= new Date()) return null;
    } else if (run.leaseUntil && run.leaseUntil > now) return null;
    const message = await latest(tx, run.threadId);
    if (!message || message.id !== run.messageId || !eligible(message, config) || await beforeSavRecoveryCutoff(message.receivedAt, tx)) {
      await tx.update(savIntakeRuns).set({ state: "superseded", isCurrent: false, leaseToken: null, leaseUntil: null, freshUntil: null }).where(eq(savIntakeRuns.id, id)); return null;
    }
    if (await readSavExternalCompletion(message, tx)) return null;
    const [uncommitted] = await tx.select({ id: savMessages.id }).from(savMessages).where(and(eq(savMessages.id, message.id), noCommittedExecution, sql`not ${uncertainRecoveryThreadSql(savMessages.id)}`));
    if (!uncommitted) return null;
    const budget = intakeAttemptBudget(run.id, await attemptRows(tx, run.messageId));
    // SAV-88: an open rescue lifts ONLY a lifetime exhaustion, on a version that still has a slot; any other marker still blocks.
    // Evaluated identically on the fenced second pass after a resume probe, or a run holding a CRM proof could never take its rescue.
    const rescue = budget.exhausted !== "per_version" && run.attempts < SAV_INTAKE_ATTEMPT_POLICY.perVersion && await rescueOpen(tx, run)
      && !await blockedRun(tx, run.id, SAV_INTAKE_BLOCKING_JOURNAL_KINDS.filter(k => k !== "attempts_exhausted"));
    // SAV-242: a dead end (exhausted, or blocked by a marker the last resort lifts) gets ONE last resort per mail, never a second one.
    const lastResort = options.noSilentEnd && !rescue && !finished ? await intakeLastResortReason(tx, run, Boolean(budget.exhausted), now) : null;
    if (sensitiveDue && !lastResort) return null;
    if (!rescue && !lastResort && await blockedRun(tx, run.id)) return null;
    const priorPayload = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
    const retry = lastResort ? null : readRecoveryDue(priorPayload.readRecovery, config, now);
    const recoveringRead = Boolean(retry && priorPayload.input && priorPayload.semantics?.records.some(r => r.method === "analyseMessage"));
    if (finished && priorPayload.readRecovery) return null;
    if (!lastResort && priorPayload.readRecovery && (!retry || ["exhausted", "invalidated", "complete"].includes(priorPayload.readRecovery.state))) return null;
    if(recoveringRead&&retry){
      if(!await intakeConsoleInstalled(tx))return null;
      const [human]=await tx.select({id:savIntakeHumanEvents.id}).from(savIntakeHumanEvents).where(eq(savIntakeHumanEvents.messageId,run.messageId)).limit(1);
      if(human||thread.aiPaused||thread.humanRequestedAt && thread.humanRequestedAt >= message.createdAt){retry.state="invalidated";priorPayload.readRecovery=retry;priorPayload.reason="SAV_INTAKE_READ_HUMAN_PRIORITY";
        await tx.update(savIntakeRuns).set({payloadCiphertext:encryptSavPayload(priorPayload)}).where(eq(savIntakeRuns.id,run.id));await writeReadRecoveryMarker(tx,run.id,retry);return null;}
    }
    const pending = (await tx.select({ state: savIntakeModelCalls.state, createdAt: savIntakeModelCalls.createdAt }).from(savIntakeModelCalls).where(and(eq(savIntakeModelCalls.runId, id), inArray(savIntakeModelCalls.state, ["dispatched", "uncertain"]))))
      .filter(row => !operational || intakeCallBlocksDispatch(row, now));
    const reason = pending.length ? "usage_uncertain" : thread.aiPaused ? "paused" : budget.exhausted && !recoveringRead && !rescue && !lastResort ? "attempts_exhausted" : null;
    if (reason) {
      // A durable marker: the run leaves scheduling but stays visible as blocked.
      if (reason === "attempts_exhausted" && !await blockedRun(tx, id)) await journal(tx, id, await exhaustionKind(tx, id), { cause: budget.exhausted, failed: budget.failed, total: budget.total, policy: SAV_INTAKE_ATTEMPT_POLICY });
      await tx.update(savIntakeRuns).set({ state: pending.length ? "uncertain" : "waiting", leaseToken: null, leaseUntil: null, freshUntil: null, updatedAt: now }).where(eq(savIntakeRuns.id, id));
      await tx.update(savMessages).set({ analysisStatus: pending.length ? "intake_uncertain" : "intake_waiting" }).where(eq(savMessages.id, run.messageId));
      await journal(tx, id, "waiting", { reason }); return null;
    }
    let data: Awaited<ReturnType<typeof savIntakeSourceSnapshot>>;
    try { data = await savIntakeSourceSnapshot(tx, message, now); }
    catch (error) {
      if (!invalidIntakeAddressMetadata(error)) throw error;
      const payload = decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
      await tx.update(savIntakeRuns).set({ state: "waiting", payloadCiphertext: encryptSavPayload({ ...payload, reason: SAV_INTAKE_INVALID_SOURCE }),
        leaseToken: null, leaseUntil: null, freshUntil: null, updatedAt: now }).where(eq(savIntakeRuns.id, id));
      await tx.update(savMessages).set({ analysisStatus: "intake_waiting" }).where(eq(savMessages.id, run.messageId));
      await journal(tx, id, "source_invalid", { reason: SAV_INTAKE_INVALID_SOURCE, attemptsUnchanged: true });
      return null;
    }
    const candidate = noticeInSnapshot(data);
    const priorRequestReview = await intakePriorNoticeReview(tx, data);
    const automation = priorRequestReview ? noticeInSnapshot(data, true) : candidate;
    if (automation && (run.humanChoiceCiphertext || await intakeHasHumanDecision(run.messageId, tx))) return null;
    if(config.budgetProfile===SAV_INTAKE_OPERATIONAL_PROFILE) {
      // Budget deferral is not an analysis attempt. Never burn the two durable
      // attempts merely because another dossier used today's shared margin.
      // A read recovery can finish without a model call. Any actual new call
      // still passes its unchanged plan/reservation budget guards.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('sav-intake-runtime-model-budget-v1'))`);
      const rows=await tx.select(budgetColumns).from(savIntakeModelCalls);
      const {revoked}=budgetRowsValid(rows);
      const budgetNow=new Date(),usage=intakeBudgetUsage(rows,await effectiveIntakeBudgetPins(tx,config),budgetNow);
      const messageKey=intakeRuntimeHash(run.messageId);
      // SAV-92: only a call that may still settle holds the mail; a definitively uncertain one stays counted in usage above.
      const unknown=rows.some(row=>row.messageKey===messageKey&&intakeCallBlocksDispatch(row,budgetNow));
      // The largest single call this dossier may need, not the smaller amount it will reserve.
      const quote=intakeMaxCallReservation(config.model,budgetNow,revoked);
      if(unknown||!recoveringRead&&!automation&&!intakeForwardNeedsOriginal(data.input.message)&&(usage.remainingCalls<1||usage.remainingNanoUsd<quote.reservedNanoUsd||usage.remainingRollingNanoUsd<quote.reservedNanoUsd)) {
        const payload=decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
        // The shared margin, not this dossier. Only the daily margin frees at the next UTC day; the
        // rolling 30-day margin frees when older spend leaves the window, so no date is promised.
        const rolling=usage.remainingRollingNanoUsd<quote.reservedNanoUsd;
        const reason=unknown?"SAV_INTAKE_RUNTIME_USAGE_UNCERTAIN":rolling?"SAV_INTAKE_RUNTIME_ROLLING_BUDGET_DEFERRED":"SAV_INTAKE_RUNTIME_DAILY_BUDGET_DEFERRED";
        await tx.update(savIntakeRuns).set({state:unknown?"uncertain":"waiting",payloadCiphertext:encryptSavPayload({...payload,reason}),leaseToken:null,leaseUntil:null,freshUntil:null,updatedAt:budgetNow}).where(eq(savIntakeRuns.id,id));
        await tx.update(savMessages).set({analysisStatus:unknown?"intake_uncertain":"intake_waiting"}).where(eq(savMessages.id,run.messageId));
        // Whether unsettled reservations alone block it: their release stays a separate, validated operation.
        await journal(tx,id,"budget_deferred_before_attempt",{reason,attemptsUnchanged:true,requiredNanoUsd:quote.reservedNanoUsd,
          unsettledCalls:usage.uncertainCallCount+usage.inFlightCallCount,unsettledNanoUsd:usage.uncertainNanoUsd+usage.inFlightNanoUsd,
          blockedByUnsettled:!unknown&&intakeBlockedByUnsettled(usage,quote.reservedNanoUsd)});
        return null;
      }
    }
    if (recoveringRead && retry && retry.sourceHash !== data.sourceHash) {
      retry.state = "invalidated"; priorPayload.readRecovery = retry;priorPayload.reason="SAV_INTAKE_READ_SOURCE_CHANGED";
      await tx.update(savIntakeRuns).set({ payloadCiphertext: encryptSavPayload(priorPayload), state: "waiting", leaseToken: null, leaseUntil: null, freshUntil: null, updatedAt: now }).where(eq(savIntakeRuns.id,id));
      await writeReadRecoveryMarker(tx,id,retry);
      await journal(tx,id,"read_retry_stopped",{reason:"SAV_INTAKE_READ_SOURCE_CHANGED",attemptsUnchanged:true}); return null;
    }
    if (!recoveringRead && !lastResort) {
      // A wait that ended on an incomplete CRM read is resumed only on progress: otherwise no attempt, no model call, nothing written to the run.
      // SAV-242: with the setting on, no such wait is kept: the engine now ends a definitive CRM failure on a HubSpot effect.
      const proof = options.noSilentEnd ? null : parseIntakeResumeProof(priorPayload.resumeProof);
      if (finished && (!proof || intakeResumeProofKey(proof) !== intakeResumeProofKey(finished.proof) ||
        config.configHash !== proof.configHash || data.sourceHash !== proof.sourceHash)) return null;
      const resume = intakeResumeDecision(proof, { configHash: config.configHash, sourceHash: data.sourceHash }, finished?.result ?? null);
      if (proof && (run.humanChoiceCiphertext || await intakeHasHumanDecision(run.messageId, tx))) return null;
      if (proof && resume.kind === "hold" && resume.cause === "unchecked" && options.probe) {
        // Commit this short reservation before network I/O. The second pass takes all the same locks and revalidates the same proof.
        const token = randomUUID();
        await tx.update(savIntakeRuns).set({ leaseToken: token, leaseUntil: new Date(now.getTime() + 30_000) }).where(eq(savIntakeRuns.id, id));
        return { token, proof, pauseSetAt: pause.setting?.setAt ?? null };
      }
      if (resume.kind === "hold") { await holdIntakeResume(tx, run.id, proof!, resume.cause, now, finished?.result ?? null); options.onHold?.(resume.cause); return null; }
      if (resume.cause === "progress" && finished?.result.state === "progress") await recordIntakeResumeProgress(tx, run.id, finished.result);
    }
    if (recoveringRead && retry) {
      retry.state = "claimed"; retry.attempts++; retry.retryAt = new Date(now.getTime() + (config.readRecovery ?? DEFAULT_INTAKE_READ_RECOVERY).delayMs).toISOString();
      priorPayload.readRecovery = retry;
      await writeReadRecoveryMarker(tx,run.id,retry);
    }
    const token = randomUUID();
    const [claimed] = await tx.update(savIntakeRuns).set({ state: "analysing", leaseToken: token, leaseUntil: new Date(now.getTime() + SAV_INTAKE_ANALYSIS_TIMING.leaseMs),
      attempts: run.attempts + (recoveringRead || lastResort ? 0 : 1), sourceHash: data.sourceHash, updatedAt: now,
      ...(recoveringRead ? { payloadCiphertext: encryptSavPayload(priorPayload) } : priorPayload.resumeProof ? { payloadCiphertext: encryptSavPayload(withoutIntakeResumeProof(priorPayload)) } : {}) }).where(eq(savIntakeRuns.id, id)).returning();
    await tx.update(savMessages).set({ analysisStatus: "intake_analysing" }).where(eq(savMessages.id, run.messageId));
    // SAV-88: the rescue is consumed by this very claim (same transaction, same locks): exactly one per message.
    if (rescue && budget.exhausted && !recoveringRead) await journal(tx, id, SAV_INTAKE_RESCUE_KINDS.claimed, { attempt: claimed.attempts, cause: budget.exhausted, failed: budget.failed, total: budget.total });
    // SAV-242: the last resort is recorded by this very claim (same transaction, same locks): exactly one per mail. It takes no analysis attempt.
    if (lastResort) await journal(tx, id, SAV_INTAKE_LAST_RESORT_KIND, { attempt: claimed.attempts, reason: lastResort });
    await journal(tx, id, recoveringRead ? "read_retry_claimed" : "claimed", { attempt: claimed.attempts, technicalAttempt: recoveringRead ? retry!.attempts : 0, sourceHash: data.sourceHash });
    return { run: claimed, token, ...data, input: { ...data.input, ...(priorRequestReview ? { priorRequestReview } : {}) }, ...(automation ? { automation } : {}), ...(recoveringRead ? { recoveringRead: true as const } : {}),
      ...(lastResort ? { lastResort } : {}),
      ...(lastResort && ["finance", "cancellation"].includes(priorPayload.plan?.decision.classification ?? "") ? { lastResortTeamOnly: true as const } : {}) };
  });
}
async function assertLease(tx: Tx, lease: IntakeLease, config: IntakeRuntimeConfig, now: Date) {
  const [thread] = await tx.select().from(savThreads).where(eq(savThreads.id, lease.run.threadId)).for("update");
  const [run] = await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, lease.run.id)).for("update");
  const message = await latest(tx, lease.run.threadId);
  if (!thread || thread.aiPaused || !run?.isCurrent || run.state !== "analysing" || run.leaseToken !== lease.token || !run.leaseUntil || run.leaseUntil <= now
    || run.humanChoiceCiphertext !== lease.run.humanChoiceCiphertext || !await intakeRunConfigurationBound(run, config, tx) || Date.parse(config.expiresAt) <= now.getTime() || message?.id !== run.messageId || await beforeSavRecoveryCutoff(message.receivedAt, tx)) return fail();
  const [uncommitted] = await tx.select({ id: savMessages.id }).from(savMessages).where(and(eq(savMessages.id, message.id), noCommittedExecution, sql`not ${uncertainRecoveryThreadSql(savMessages.id)}`));
  const snapshot = await savIntakeSourceSnapshot(tx, message, now);
  if (lease.automation && (run.humanChoiceCiphertext || await intakeHasHumanDecision(run.messageId, tx) || intakeRuntimeHash(await priorAutomationReview(tx, snapshot) ?? null) !== intakeRuntimeHash(lease.input.priorRequestReview ?? null))) return fail();
  if (!uncommitted || await readSavExternalCompletion(message, tx) || !intakeSourceMatches(snapshot, lease.sourceHash)) return fail();
  // A full pause during an analysis stops it before any further reservation or publication.
  await assertSavAgentAnalysisAllowed(tx);
  return run;
}
export async function assertSavIntakeLease(lease: IntakeLease, config: IntakeRuntimeConfig, now = new Date()) {
  await requireDb().transaction(tx => assertLease(tx, lease, config, now));
}
export async function saveSavIntakeResult(lease: IntakeLease, config: IntakeRuntimeConfig, payload: IntakeRuntimePayload, state: "observed" | "waiting", now = new Date()) {
  return requireDb().transaction(async tx => {
    await assertLease(tx, lease, config, now);
    const oldest = Math.min(Date.parse(lease.input.now), ...(payload.plan?.decision.evidence.map(e => Date.parse(e.observedAt)) ?? []));
    const freshUntil = new Date(oldest + 300_000);
    if (freshUntil <= now) { state = "waiting"; payload.reason = "SAV_INTAKE_RUNTIME_SOURCES_STALE"; }
    await tx.update(savIntakeRuns).set({ state, payloadCiphertext: encryptSavPayload(payload), freshUntil,
      leaseToken: null, leaseUntil: null, updatedAt: now }).where(eq(savIntakeRuns.id, lease.run.id));
    await tx.update(savMessages).set({ analysisStatus: state === "observed" ? "intake_observed" : "intake_waiting" }).where(eq(savMessages.id, lease.run.messageId));
    await journal(tx, lease.run.id, state, payload);
    // SAV-120: a compact, always readable trace of why this attempt ended without a decision (closed codes only).
    if (state === "waiting") await journal(tx, lease.run.id, SAV_INTAKE_ATTEMPT_OUTCOME_KIND, intakeAttemptOutcome(payload));
    // SAV-88: the rescue had to conclude. "observed" is a V1 decision taken (ticket, identification, no ticket, or a
    // human choice for the team's queue); any other end (collect_context without a human choice, stale sources,
    // rejected output, recorded provider error) is a dead end: "à traiter à la main", unless a read retry is scheduled.
    if (state === "waiting" && payload.readRecovery?.state !== "scheduled" && await rescueConsumed(tx, lease.run.id, true) && !await blockedRun(tx, lease.run.id, [SAV_INTAKE_RESCUE_KINDS.failed]))
      await journal(tx, lease.run.id, SAV_INTAKE_RESCUE_KINDS.failed, { reason: payload.reason ?? null, disposition: payload.plan?.decision.disposition.kind ?? null });
    if (state === "waiting" && payload.plan?.decision.disposition.kind === "collect_context") {
      const dependency = payload.plan.decision.disposition.reasons.find(reason =>
        reason === "private_resource_unavailable" || reason === "forwarded_origin_unverified" || reason === "other_evidence_unavailable");
      if (dependency) await journal(tx, lease.run.id, dependency, { reason: dependency });
    }
    if (payload.readRecovery) await writeReadRecoveryMarker(tx,lease.run.id,payload.readRecovery);
    if (payload.readRecovery?.state === "scheduled") await journal(tx,lease.run.id,"read_retry_scheduled",{operation:payload.readRecovery.operation,reason:payload.readRecovery.code,technicalAttempt:payload.readRecovery.attempts,retryAt:payload.readRecovery.retryAt});
    if (payload.readRecovery && ["exhausted","invalidated"].includes(payload.readRecovery.state)) await journal(tx,lease.run.id,"read_retry_stopped",{reason:payload.readRecovery.code,technicalAttempt:payload.readRecovery.attempts});
  });
}
/** Fenced failure storage preserves a partial result without reviving an old lease. */
export async function failSavIntakeRun(lease: IntakeLease, payload: IntakeRuntimePayload, uncertain = false, options: { deterministic?: boolean } = {}) {
  await requireDb().transaction(async tx => {
    await tx.select().from(savThreads).where(eq(savThreads.id, lease.run.threadId)).for("update");
    // A deterministic local input error gives back the attempt taken by the claim and blocks the run explicitly.
    const deterministic = Boolean(options.deterministic && !uncertain);
    // An analysis stopped by the agent pause gives its attempt back without any blocking marker.
    const paused = !uncertain && !deterministic && SAV_AGENT_ANALYSIS_PAUSE_CODES.has(payload.reason ?? "");
    const rows = await tx.update(savIntakeRuns).set({ state: uncertain ? "uncertain" : "waiting", payloadCiphertext: encryptSavPayload(payload),
      ...(deterministic || paused && !lease.recoveringRead ? { attempts: sql`greatest(${savIntakeRuns.attempts} - 1, 0)` } : {}),
      freshUntil: null, leaseToken: null, leaseUntil: null, updatedAt: new Date() }).where(and(eq(savIntakeRuns.id, lease.run.id), eq(savIntakeRuns.leaseToken, lease.token), eq(savIntakeRuns.isCurrent, true))).returning();
    if (rows.length && deterministic) await journal(tx, lease.run.id, "deterministic_block", { reason: payload.reason, attemptRefunded: true });
    else if (rows.length && paused) {
      await journal(tx, lease.run.id, "agent_paused", { reason: payload.reason, attemptRefunded: !lease.recoveringRead });
      // SAV-88: a pause gives the rescue back with the attempt: it runs once the agent resumes, it is never counted as failed.
      if (!lease.recoveringRead && await rescueConsumed(tx, lease.run.id, true)) await journal(tx, lease.run.id, SAV_INTAKE_RESCUE_KINDS.returned, { reason: payload.reason });
    }
    else if (rows.length && !uncertain && !payload.readRecovery) {
      // The last allowed attempt failed: mark it now so the console shows the cause instead of a silent wait.
      const budget = intakeAttemptBudget(lease.run.id, await attemptRows(tx, lease.run.messageId));
      if (budget.exhausted && !await blockedRun(tx, lease.run.id)) await journal(tx, lease.run.id, await exhaustionKind(tx, lease.run.id),
        { cause: budget.exhausted, failed: budget.failed, total: budget.total, policy: SAV_INTAKE_ATTEMPT_POLICY, ...intakeAttemptOutcome(payload) });
    }
    // SAV-88: a rescue that ends here without a scheduled read retry did not conclude: terminal, whatever the error (a pause excepted, above).
    if (rows.length && !uncertain && !paused && payload.readRecovery?.state !== "scheduled" && await rescueConsumed(tx, lease.run.id, true)
      && !await blockedRun(tx, lease.run.id, [SAV_INTAKE_RESCUE_KINDS.failed])) await journal(tx, lease.run.id, SAV_INTAKE_RESCUE_KINDS.failed, { reason: payload.reason ?? null });
    if (rows.length) {
      if(payload.readRecovery)await writeReadRecoveryMarker(tx,lease.run.id,payload.readRecovery);
      await tx.update(savMessages).set({ analysisStatus: uncertain ? "intake_uncertain" : "intake_waiting" }).where(eq(savMessages.id, lease.run.messageId));
      await journal(tx, lease.run.id, "interrupted", payload);
      await journal(tx, lease.run.id, SAV_INTAKE_ATTEMPT_OUTCOME_KIND, intakeAttemptOutcome(payload));
    } else {
      const [existing] = await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(eq(savIntakeRuns.id, lease.run.id));
      if (existing) await journal(tx, lease.run.id, "obsolete_partial_result", { sourceHash: lease.sourceHash, payload });
    }
  });
}
/** SAV-211 D: mail received since the start of a pause still under way, or lifted less than the recent window ago, counts as
 * recent: after a weekend pause it passes before the older stock instead of after it. Otherwise the plain recent window. */
async function intakeRecentSince(now: Date) {
  const plain = new Date(now.getTime() - SAV_INTAKE_DISPATCH_LANES.recentWindowMs);
  const started = await intakePauseRecentSince(now);
  return started && started < plain ? started : plain;
}
/** SAV-211 D (Astra r2): the start of a pause still under way, or lifted less than the recent window ago; null otherwise. */
async function intakePauseRecentSince(now: Date) {
  const window = await readSavAgentPauseWindow(requireDb());
  if (!window || window.resumedAt && now.getTime() - Date.parse(window.resumedAt) >= SAV_INTAKE_DISPATCH_LANES.recentWindowMs) return null;
  return new Date(window.startedAt);
}
export async function pendingSavIntakeRuns(config: IntakeRuntimeConfig, now = new Date(), schedulingFilter?: ReturnType<typeof sql>, limit: number = SAV_INTAKE_DISPATCH_LANES.normalBatch) {
  limit = Math.max(1, Math.min(SAV_INTAKE_DISPATCH_LANES.catchUpBatch, Math.floor(limit)));
  const completedIds = await listSavExternalCompletionMessageIds(requireDb(), false, config.mailboxId);
  const notCompleted = completedIds.length ? sql`${savIntakeRuns.messageId} not in (${sql.join(completedIds.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
  const noHuman = await intakeConsoleInstalled() ? sql`not exists(select 1 from sav.intake_human_events h where h.message_id=${savIntakeRuns.messageId})` : undefined;
  const recovery = readRecoverySql(sql`${savIntakeRuns.id}`,config,now);
  const legacy = noReadRecoverySql(sql`${savIntakeRuns.id}`);
  const eligible = and(sql`exists(select 1 from sav.messages m where m.id = ${savIntakeRuns.messageId} and not (${beforeSavRecoveryCutoffSql(sql`m.received_at`)}))`, eq(savIntakeRuns.isCurrent, true), intakeRunBoundSql(sql`${savIntakeRuns.configHash}`, config),
    // SAV-88: an open rescue lifts only the lifetime exhaustion; the claim re-checks everything under its locks.
    or(sql`not ${intakeActiveBlockSql(sql`${savIntakeRuns.id}`)}`, and(intakeRescueOpenSql(sql`${savIntakeRuns.id}`, sql`${savIntakeRuns.messageId}`), sql`not ${intakeActiveBlockSql(sql`${savIntakeRuns.id}`, SAV_INTAKE_BLOCKING_JOURNAL_KINDS.filter(k => k !== "attempts_exhausted"))}`)),
    or(and(lt(savIntakeRuns.attempts, 2),legacy), recovery), noHuman, notCompleted, schedulingFilter, sql`not ${uncertainRecoveryThreadSql(savIntakeRuns.messageId)}`, noCommittedExecutionFor(sql`${savIntakeRuns.messageId}`), noResumeHoldSql(sql`${savIntakeRuns.id}`, now),
    // Coarse lifetime bound in SQL; the claim applies the full per-version/failed/total policy.
    or(sql`${intakeCountedAttemptsSql(sql`${savIntakeRuns.messageId}`)} < ${SAV_INTAKE_ATTEMPT_POLICY.totalPerMessage}`, recovery, intakeRescueOpenSql(sql`${savIntakeRuns.id}`, sql`${savIntakeRuns.messageId}`)),
    sql`exists (select 1 from sav.threads t where t.id = ${savIntakeRuns.threadId} and not t.ai_paused)`,
    // A scheduled transient retry carries its due time in leaseUntil (no lease token): not before then.
    or(and(inArray(savIntakeRuns.state, ["pending", "waiting"]), or(isNull(savIntakeRuns.leaseUntil), lte(savIntakeRuns.leaseUntil, now))),
      and(eq(savIntakeRuns.state, "analysing"), lt(savIntakeRuns.leaseUntil, now)),
      // SAV-92: a run left "uncertain" by a model call returns to normal scheduling once no call of its mail may still
      // settle (operational profile). Its uncertain cost stays in the ledger; attempts and limits above are unchanged.
      config.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE ? and(eq(savIntakeRuns.state, "uncertain"), or(isNull(savIntakeRuns.leaseUntil), lte(savIntakeRuns.leaseUntil, now)),
        sql`not ${intakeInFlightCallSql(sql`${savIntakeRuns.messageId}`, now)}`) : undefined));
  // SAV-92 fix 4: recent customer mails first (newest first), then the older stock.
  const receivedAt = sql`(select least(m.received_at, m.created_at) from sav.messages m where m.id = ${savIntakeRuns.messageId})`;
  const received = sql`(select m.received_at from sav.messages m where m.id = ${savIntakeRuns.messageId})`;
  const duringPause = recoveryArrivalSql(received);
  const recovering = await recoveryPauseRecorded(requireDb()) && (await requireDb().select({ id: savIntakeRuns.id }).from(savIntakeRuns)
    .where(and(eligible, duringPause)).limit(1)).length > 0;
  const recentSince = sql`${recovering ? SAV_RECOVERY_CUTOFF : (await intakeRecentSince(now)).toISOString()}::timestamptz`;
  const columns = { id: savIntakeRuns.id, attempts: savIntakeRuns.attempts, payloadCiphertext: savIntakeRuns.payloadCiphertext, configHash: savIntakeRuns.configHash };
  const recent = await requireDb().select(columns).from(savIntakeRuns).where(and(eligible, recovering ? duringPause : sql`${receivedAt} >= ${recentSince}`))
    .orderBy(recovering ? sql`(select m.received_at from sav.messages m where m.id = ${savIntakeRuns.messageId})` : sql`${receivedAt} desc`, savIntakeRuns.createdAt, savIntakeRuns.id).limit(limit);
  // A budget deferral updates the last examination. Rotate the stock slots so
  // deferred mail cannot starve newly arrived model-free receipts.
  const stock = await requireDb().select(columns).from(savIntakeRuns).where(and(eligible, sql`(${receivedAt} is null or ${receivedAt} < ${recentSince})`))
    .orderBy(savIntakeRuns.updatedAt, savIntakeRuns.createdAt, savIntakeRuns.id).limit(limit);
  const due = (rows: typeof recent) => rows.filter(row => {
    try { const payload=decryptSavPayload<IntakeRuntimePayload>(row.payloadCiphertext);
      // A bound run keeps its own configuration hash (SAV-195): its read retry is judged against it.
      return payload.readRecovery ? Boolean(readRecoveryDue(payload.readRecovery,{...config,configHash:row.configHash},now)) : row.attempts<2;
    } catch { return false; }
  });
  const fresh = due(recent), old = due(stock);
  // One slot (when the stock has work) is always kept for the older stock: recent mail first, never only recent mail.
  const head = recovering ? fresh : fresh.slice(0, limit - Math.min(old.length, SAV_INTAKE_DISPATCH_LANES.oldStockSlots));
  return [...head, ...old].slice(0, limit).map(({id})=>({id}));
}
/** SAV-242 (`SAV_INTAKE_NO_SILENT_END=on`): the dead ends the normal selection leaves out (blocked by a marker the last resort lifts, out of attempts,
 * or held on CRM progress), then the sensitive mails left to the team's choice with no action 2 h after reception; never a mail already routed to its
 * end, never twice. The claim re-checks everything under its locks. Oldest examination first. */
export async function pendingSavIntakeLastResortRuns(config: IntakeRuntimeConfig, now = new Date(), limit = 2) {
  const completedIds = await listSavExternalCompletionMessageIds(requireDb(), false, config.mailboxId);
  const notCompleted = completedIds.length ? sql`${savIntakeRuns.messageId} not in (${sql.join(completedIds.map(id => sql`${id}::uuid`), sql`, `)})` : undefined;
  const noHuman = await intakeConsoleInstalled() ? sql`not exists(select 1 from sav.intake_human_events h where h.message_id=${savIntakeRuns.messageId})` : undefined;
  const lifted = Object.keys(SAV_INTAKE_LAST_RESORT_REASONS), kept = SAV_INTAKE_BLOCKING_JOURNAL_KINDS.filter(kind => !lifted.includes(kind));
  const bounded = Math.max(1, Math.min(10, limit));
  const common = and(eq(savIntakeRuns.isCurrent, true), intakeRunBoundSql(sql`${savIntakeRuns.configHash}`, config),
    sql`exists(select 1 from sav.messages m where m.id = ${savIntakeRuns.messageId} and not (${beforeSavRecoveryCutoffSql(sql`m.received_at`)}))`,
    noHuman, notCompleted, isNull(savIntakeRuns.humanChoiceCiphertext), sql`not ${uncertainRecoveryThreadSql(savIntakeRuns.messageId)}`, noCommittedExecutionFor(sql`${savIntakeRuns.messageId}`),
    sql`exists (select 1 from sav.threads t where t.id = ${savIntakeRuns.threadId} and not t.ai_paused)`, or(isNull(savIntakeRuns.leaseUntil), lte(savIntakeRuns.leaseUntil, now)),
    sql`not ${lastResortUsedSql(sql`${savIntakeRuns.messageId}`)}`, sql`not ${intakeRoutingFinalSql(sql`${savIntakeRuns.messageId}`)}`);
  const deadEnds = await requireDb().select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(common, inArray(savIntakeRuns.state, ["pending", "waiting"]),
    sql`not ${intakeActiveBlockSql(sql`${savIntakeRuns.id}`, kept)}`,
    or(intakeActiveBlockSql(sql`${savIntakeRuns.id}`, lifted), sql`${savIntakeRuns.attempts} >= ${SAV_INTAKE_ATTEMPT_POLICY.perVersion}`,
      sql`${intakeCountedAttemptsSql(sql`${savIntakeRuns.messageId}`)} >= ${SAV_INTAKE_ATTEMPT_POLICY.totalPerMessage}`, sql`not ${noResumeHoldSql(sql`${savIntakeRuns.id}`, now)}`)))
    .orderBy(savIntakeRuns.updatedAt, savIntakeRuns.id).limit(bounded);
  if (deadEnds.length >= bounded) return deadEnds;
  const due = new Date(now.getTime() - SAV_INTAKE_NO_ACTION_AFTER_MS);
  const observed = await requireDb().select({ id: savIntakeRuns.id, payloadCiphertext: savIntakeRuns.payloadCiphertext }).from(savIntakeRuns).where(and(common, eq(savIntakeRuns.state, "observed"),
    sql`exists(select 1 from sav.messages sm where sm.id = ${savIntakeRuns.messageId} and sm.received_at <= ${due.toISOString()}::timestamptz
      and sm.received_at >= ${new Date(now.getTime() - SAV_INTAKE_NO_ACTION_WINDOW_MS).toISOString()}::timestamptz)`))
    .orderBy(desc(savIntakeRuns.updatedAt), savIntakeRuns.id).limit(500);
  const sensitive = observed.filter(row => { try { return intakeSensitiveHumanChoice(decryptSavPayload<IntakeRuntimePayload>(row.payloadCiphertext)); } catch { return false; } });
  return [...deadEnds, ...sensitive.map(({ id }) => ({ id }))].slice(0, bounded);
}
/** Read-only preflight for a complete comparison batch. This is not a reservation:
 * each dispatch still acquires its normal lock and enforces the same limits. */
export async function assertSavIntakeCallPlan(messageId: string, config: IntakeRuntimeConfig, hashes: readonly string[], sizes?: readonly IntakeRequestSize[]) {
  if (!hashes.length || hashes.length > 3 || new Set(hashes).size !== hashes.length || hashes.some(h => !/^[a-f0-9]{64}$/.test(h))
    || sizes && sizes.length !== hashes.length) throw Error("SAV_INTAKE_RUNTIME_DISPATCH_REJECTED");
  await requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('sav-intake-runtime-model-budget-v1'))`);
    await assertSavAgentAnalysisAllowed(tx);
    const rows = await tx.select(budgetColumns).from(savIntakeModelCalls), messageKey = intakeRuntimeHash(messageId);
    const { revoked } = budgetRowsValid(rows);
    const now = new Date(), operational = config.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE;
    if (rows.some(row => operational ? row.messageKey === messageKey && intakeCallBlocksDispatch(row, now) : row.state !== "settled")) throw Error("SAV_INTAKE_RUNTIME_USAGE_UNCERTAIN");
    const own = rows.filter(row => row.messageKey === messageKey);
    // The exact rows the next dispatches will use: cache, unbilled-rejection retry, retry after a definitive uncertainty, or new.
    const resolved = await Promise.all(hashes.map(h => resolveIntakeDispatch(tx, rows, messageId, h, operational, now)));
    const needed = resolved.filter(r => r.kind === "new").length;
    // The same amounts the dispatches will reserve: each new request at its own size.
    const neededNanoUsd = resolved.reduce((sum, r, i) => r.kind === "new" ? sum + intakeRequestReservation(config.model, sizes?.[i], now, revoked).reservedNanoUsd : sum, 0);
    // The same per-version bound as the reservation, for the current version of this message.
    const [current] = await tx.select({ id: savIntakeRuns.id }).from(savIntakeRuns).where(and(eq(savIntakeRuns.messageId, messageId), eq(savIntakeRuns.isCurrent, true))).limit(1);
    const version = current ? rows.filter(row => row.runId === current.id).length : 0;
    const usage = intakeBudgetUsage(rows, await effectiveIntakeBudgetPins(tx, config), now);
    // The plan reserves each new request at its own size: compare the exact total, not needed × one price.
    const limit = intakeExhaustedLimit({ own: own.length, version, needed, perMessage: SAV_INTAKE_CALL_POLICY.perMessage, perVersion: SAV_INTAKE_CALL_POLICY.perVersion, priceNanoUsd: 0, nanoUsd: neededNanoUsd, usage });
    if (limit) throw new IntakeBudgetExhaustedError(limit);
  });
}
async function reserveIntakeCall(tx: Tx, run: Run, config: IntakeRuntimeConfig, requestHash: string, now: Date, size?: IntakeRequestSize) {
    // A malformed size is refused before the ledger is read or the lock is taken.
    if (size) intakeRequestReservation(config.model, size, now);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('sav-intake-runtime-model-budget-v1'))`);
    // Under the budget lock, like the Studio pause write: no reservation once a full pause is committed.
    await assertSavAgentAnalysisAllowed(tx);
    const rows = await tx.select(budgetColumns).from(savIntakeModelCalls), messageKey = intakeRuntimeHash(run.messageId);
    const { revoked } = budgetRowsValid(rows);
    const operational = config.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE, ledgerNow = new Date();
    const resolved = await resolveIntakeDispatch(tx, rows, run.messageId, requestHash, operational, ledgerNow);
    if (resolved.kind === "cached") return { id: resolved.id, cached: decryptSavPayload<{ json: unknown; metadata: SavGeminiMetadata }>(resolved.resultCiphertext) };
    requestHash = resolved.hash;
    if (rows.some(row => operational ? row.messageKey === messageKey && intakeCallBlocksDispatch(row, ledgerNow) : row.state !== "settled")) throw Error("SAV_INTAKE_RUNTIME_USAGE_UNCERTAIN");
    const budgetNow=config.budgetProfile===SAV_INTAKE_OPERATIONAL_PROFILE ? new Date() : now;
    if(!Number.isFinite(now.getTime())||now>budgetNow)throw Error("SAV_INTAKE_RUNTIME_LEDGER_CLOCK_REJECTED");
    // Sized from the exact body; a caller without a size, or a revoked bound, reserves the full window.
    const price = intakeRequestReservation(config.model, size, budgetNow, revoked);
    const usage = intakeBudgetUsage(rows,await effectiveIntakeBudgetPins(tx,config),budgetNow);
    const limit = intakeExhaustedLimit({ own: rows.filter(row => row.messageKey === messageKey).length, version: rows.filter(row => row.runId === run.id).length, needed: 1,
      perMessage: SAV_INTAKE_CALL_POLICY.perMessage, perVersion: SAV_INTAKE_CALL_POLICY.perVersion, priceNanoUsd: price.reservedNanoUsd, usage });
    if (limit) throw new IntakeBudgetExhaustedError(limit);
    try { await assertSavSharedSpend(tx, price.reservedNanoUsd, budgetNow); }
    catch(error) { if(error instanceof SavSharedSpendExhaustedError) throw new IntakeBudgetExhaustedError(error.limit); throw error; }
    const [row] = await tx.insert(savIntakeModelCalls).values({ runId: run.id, messageKey, requestHash, state: "dispatched", reservedNanoUsd: price.reservedNanoUsd,
      chargedNanoUsd: price.reservedNanoUsd, createdAt:budgetNow, payloadCiphertext: encryptSavPayload({ model: config.model, configHash: config.configHash, reservation: price }) }).returning();
    return { id: row.id, cached: null };
}
export async function reserveSavIntakeCall(lease: IntakeLease, config: IntakeRuntimeConfig, requestHash: string, now = new Date(), size?: IntakeRequestSize) {
  return requireDb().transaction(async tx => { await assertLease(tx,lease,config,now); return reserveIntakeCall(tx,lease.run,config,requestHash,now,size); });
}
export type IntakeHumanAnalysisAuthority={eventId:string;parentRunId:string;token:string};
async function assertHumanAnalysis(tx:Tx, authority:IntakeHumanAnalysisAuthority,config:IntakeRuntimeConfig,now:Date) {
  const [anchor]=await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id,authority.parentRunId)); if(!anchor)return fail();
  const [thread]=await tx.select().from(savThreads).where(eq(savThreads.id,anchor.threadId)).for("update");
  const [run]=await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id,anchor.id)).for("update");
  const [event]=await tx.select().from(savIntakeHumanEvents).where(eq(savIntakeHumanEvents.id,authority.eventId)).for("update");
  if(!run?.isCurrent||!thread||thread.aiPaused||!event||event.kind!=="classify"||event.state!=="reading"||event.leaseToken!==authority.token
    ||!event.leaseUntil||event.leaseUntil<=now||event.parentRunId!==run.id||event.threadId!==run.threadId||event.messageId!==run.messageId||event.sourceHash!==run.sourceHash
    ||event.baseConfigHash!==config.configHash||!await intakeRunConfigurationBound(run,config,tx,event.id))return fail();
  const body=decryptSavPayload<import("./human-binding").HumanEventPayload>(event.payloadCiphertext);
  const [message]=await tx.select().from(savMessages).where(eq(savMessages.id,run.messageId));
  if(!message||await beforeSavRecoveryCutoff(message.receivedAt, tx)||await readSavExternalCompletion(message,tx)||body.parentPayloadHash!==intakeRuntimeHash(decryptSavPayload(run.payloadCiphertext))||body.policyHash!==config.policyHash||body.resourcesHash!==config.resourcesHash
    ||!body.reinvestigate&&(body.classification===undefined||body.classification==="other")||(await latest(tx,run.threadId))?.id!==run.messageId
    ||!intakeSourceMatches(await savIntakeSourceSnapshot(tx,message,now),run.sourceHash))return fail();
  return run;
}
export async function assertIntakeHumanAnalysis(authority:IntakeHumanAnalysisAuthority,config:IntakeRuntimeConfig) {
  await requireDb().transaction(tx=>assertHumanAnalysis(tx,authority,config,new Date()));
}
export async function reserveIntakeHumanCall(authority:IntakeHumanAnalysisAuthority,config:IntakeRuntimeConfig,requestHash:string,size?:IntakeRequestSize) {
  return requireDb().transaction(async tx=>{const now=new Date(),run=await assertHumanAnalysis(tx,authority,config,now);return reserveIntakeCall(tx,run,config,requestHash,now,size);});
}
export async function settleSavIntakeCall(id: string, metadata?: SavGeminiMetadata, result?: { json: unknown; metadata: SavGeminiMetadata }, providerStatus?: number) {
  return requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('sav-intake-runtime-model-budget-v1'))`);
    const [row] = await tx.select().from(savIntakeModelCalls).where(eq(savIntakeModelCalls.id, id)).for("update"); if (!row) return fail();
    if (row.state !== "dispatched") return row.state === "settled";
    const { inputTokens: i, outputTokens: o, thoughtTokens: t, totalTokens: total } = metadata ?? {};
    const valid = [i, o, t, total].every(n => Number.isSafeInteger(n) && Number(n) >= 0) && Number(i) >= 1 && Number(i) <= 1_048_576
      && Number(o) + Number(t) <= 8192 && Number(i) + Number(o) + Number(t) === total;
    // Gemini billing contract: a failed 400 or 500 request is not charged in tokens but still
    // counts against quota (ai.google.dev/gemini-api/docs/billing, "Am I charged for failed requests?").
    // Only a RECEIVED documented status is settled at zero, with its status kept for reconciliation;
    // it still counts as a dispatch. Timeouts, lost answers and other statuses stay uncertain.
    const unbilled = !valid && unbilledProviderStatus(providerStatus) && !result;
    const cost = valid ? Number(i) * 750 + (Number(o) + Number(t)) * 3750 : unbilled ? 0 : row.reservedNanoUsd;
    // The descriptor survives settlement. A real input above the reserved bound is charged in full
    // (never capped) and marked: it revokes the per-request bound for every later reservation.
    const prior = decryptSavPayload<{ reservation?: unknown }>(row.payloadCiphertext).reservation;
    const reservation = prior === undefined ? null : storedIntakeReservation(prior, row.reservedNanoUsd);
    if (prior !== undefined && !reservation) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    const exceeded = valid && reservation !== null && Number(i) > reservation.inputTokenBound;
    // Output and thinking are bounded by the request, so only an input overrun can cost more than
    // the reservation. The same update raises the reservation to that exact cost (SQL charged <= reserved);
    // it is never above the full quote, since valid counters stay within the model limits.
    if (cost > row.reservedNanoUsd && !exceeded) throw Error("SAV_INTAKE_RUNTIME_LEDGER_REJECTED");
    await tx.update(savIntakeModelCalls).set({ state: valid || unbilled ? "settled" : "uncertain", chargedNanoUsd: cost, reservedNanoUsd: Math.max(row.reservedNanoUsd, cost),
      payloadCiphertext: encryptSavPayload({ metadata: metadata ?? {}, ...(prior === undefined ? {} : { reservation: prior }),
        ...(exceeded ? { reservationExceeded: { originalReservedNanoUsd: row.reservedNanoUsd } } : {}),
        ...(unbilled ? { usageReconciliation: "provider_http_error_unbilled.v1", providerStatus } : {}) }), resultCiphertext: valid && result && row.runId ? encryptSavPayload(result) : null, settledAt: new Date() }).where(eq(savIntakeModelCalls.id, id));
    return valid || unbilled;
  });
}
/** Bounded accounting repair for the previous deployment's omitted-zero bug.
 * Only confined, non-executable runs are eligible. This settles cost from the
 * original encrypted counters; it never restores output, retries or a plan. */
export async function reconcileConfinedIntakeUsage(config:IntakeRuntimeConfig) {
  if(config.budgetProfile!==SAV_INTAKE_OPERATIONAL_PROFILE)return {reconciled:0};
  return requireDb().transaction(async tx=>{
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('sav-intake-runtime-model-budget-v1'))`);
    const rows=await tx.select().from(savIntakeModelCalls).where(eq(savIntakeModelCalls.state,"uncertain"))
      .orderBy(savIntakeModelCalls.createdAt,savIntakeModelCalls.id).limit(3).for("update");
    let reconciled=0;
    for(const row of rows) {
      if(!row.runId||row.resultCiphertext!==null||row.reservedNanoUsd!==817_152_000||row.chargedNanoUsd!==817_152_000)continue;
      const [run]=await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id,row.runId));
      const [thread]=run?await tx.select().from(savThreads).where(eq(savThreads.id,run.threadId)):[];
      const [message]=run?await tx.select().from(savMessages).where(eq(savMessages.id,run.messageId)):[];
      if(!run||!thread?.aiPaused||!message||message.mailboxId!==config.mailboxId||!eligible(message,config) || await beforeSavRecoveryCutoff(message.receivedAt, tx)
        ||!['uncertain','superseded'].includes(run.state)||run.policyHash!==config.policyHash||row.messageKey!==intakeRuntimeHash(run.messageId))continue;
      const source=decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext).configuration;
      if(source?.codeRevision!=="2483091f858fd3e4c31490c8446278f493f663ba"||source.model!==config.model||source.configHash!==run.configHash
        ||source.policyHash!==config.policyHash||source.resourcesHash!==config.resourcesHash)continue;
      const original=decryptSavPayload<{metadata?:SavGeminiMetadata}>(row.payloadCiphertext),raw=original.metadata;
      if(raw?.thoughtTokens!==undefined||raw?.finishReason!=="STOP"||raw.blockReason&&raw.blockReason!=="BLOCK_REASON_UNSPECIFIED"
        ||raw.transport?.attempts!==1||raw.transport.retries!==0||raw.transport.errorCode!==null||raw.transport.model!==config.model)continue;
      const metadata=reconcileIntakeZeroThoughtUsage(raw);
      if(metadata.usageReconciliation!=="gemini_omitted_zero_thoughts.v1")continue;
      const cost=Number(metadata.inputTokens)*750+Number(metadata.outputTokens)*3750;
      await journal(tx,run.id,"verified_zero_thought_usage_reconciled",{callId:row.id,originalPayloadCiphertext:row.payloadCiphertext,
        originalState:row.state,originalChargedNanoUsd:row.chargedNanoUsd,originalSettledAt:row.settledAt,chargedNanoUsd:cost,metadata});
      await tx.update(savIntakeModelCalls).set({state:"settled",chargedNanoUsd:cost,payloadCiphertext:encryptSavPayload({...original,metadata}),settledAt:new Date()})
        .where(and(eq(savIntakeModelCalls.id,row.id),eq(savIntakeModelCalls.state,"uncertain")));
      reconciled++;
    }
    return {reconciled};
  });
}
/** Read-only contract for later worker/UI lots. Observation never means treatment. */
export async function readSavIntakeCurrent(threadId: string, config?: IntakeRuntimeConfig | null, now = new Date()) {
  const db = requireDb();
  const [run] = await db.select().from(savIntakeRuns).where(and(eq(savIntakeRuns.threadId, threadId), eq(savIntakeRuns.isCurrent, true))); if (!run) return null;
  const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, threadId));
  const [message] = await db.select().from(savMessages).where(and(eq(savMessages.threadId, threadId), eq(savMessages.direction, "inbound")))
    .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1);
  // Invalid transport addresses refuse the analysis source; the dossier must stay readable.
  let sourceInvalid = false;
  const snapshot = message?.id === run.messageId ? await db.transaction(async tx => savIntakeSourceSnapshot(tx, message, now)).catch(error => {
    if (!invalidIntakeAddressMetadata(error)) throw error;
    sourceInvalid = true; return null;
  }) : null;
  const sourceMatches = snapshot !== null && intakeSourceMatches(snapshot, run.sourceHash);
  // Downstream bindings compare against the recorded run hash; expose it when the sources still match.
  const currentSourceHash = snapshot === null ? null : sourceMatches ? run.sourceHash : snapshot.sourceHash;
  const payload=decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext);
  const candidateContactIds=await intakeRunCandidateContactIds(run,payload);
  const events = await db.select().from(savIntakeJournal).where(eq(savIntakeJournal.runId, run.id)).orderBy(savIntakeJournal.createdAt, savIntakeJournal.id);
  return { ...run, sourceMatches, sourceInvalid, currentSourceHash, candidateContactIds, fresh: Boolean(config && Date.parse(config.expiresAt) > now.getTime() && await intakeRunConfigurationBound(run, config) && run.state === "observed" && run.freshUntil && run.freshUntil > now && !thread?.aiPaused && sourceMatches),
    payload,
    humanChoice: run.humanChoiceCiphertext ? decryptSavPayload<unknown>(run.humanChoiceCiphertext) : null,
    journal: events.map(event => ({ id: event.id, kind: event.kind, createdAt: event.createdAt, payload: decryptSavPayload<unknown>(event.payloadCiphertext) })) };
}
export async function checkpointSavIntakeRun(lease: IntakeLease, payload: IntakeRuntimePayload) {
  const snapshot=structuredClone(payload);if(!lease.recoveringRead)delete snapshot.readRecovery;
  const rows = await requireDb().update(savIntakeRuns).set({ payloadCiphertext: encryptSavPayload(snapshot), updatedAt: new Date() })
    .where(and(eq(savIntakeRuns.id, lease.run.id), eq(savIntakeRuns.leaseToken, lease.token), eq(savIntakeRuns.isCurrent, true), eq(savIntakeRuns.state, "analysing"))).returning({ id: savIntakeRuns.id });
  if (!rows.length) return fail();
}
export async function readSavIntakeBudget(config: IntakeRuntimeConfig, now = new Date()) {
  const db = requireDb(), rows = await db.select(budgetColumns).from(savIntakeModelCalls);
  const { revoked } = budgetRowsValid(rows), usage = intakeBudgetUsage(rows,await effectiveIntakeBudgetPins(db,config),now);
  const requiredNanoUsd = intakeMaxCallReservation(config.model, now, revoked).reservedNanoUsd;
  return { ...usage, requiredNanoUsd, reservationBoundRevoked: revoked, blockedByUnsettled: intakeBlockedByUnsettled(usage, requiredNanoUsd) };
}

/** Transient retries scheduled for this MESSAGE across all its versions: the dispatch ordinal
 * of the next retry. A deployment creating a new version keeps this lineage. */
const retriesOfMessage = async (tx: Pick<Tx, "select">, messageId: string, kind = "retry_scheduled") => (await tx.select({ id: savIntakeJournal.id }).from(savIntakeJournal)
  .innerJoin(savIntakeRuns, eq(savIntakeRuns.id, savIntakeJournal.runId))
  .where(and(eq(savIntakeRuns.messageId, messageId), eq(savIntakeJournal.kind, kind)))).length;
export async function intakeTransientRetries(messageId: string) { return retriesOfMessage(requireDb(), messageId); }
export const SAV_INTAKE_CRM_RETRY_DELAYS = SAV_INTAKE_TRANSIENT_RETRY.delaysMinutes.slice(0, 2);
export async function intakeCrmTransientRetries(messageId: string) { return retriesOfMessage(requireDb(), messageId, "crm_retry_scheduled"); }
/** After a transient provider failure: give the attempt back and record a durable due
 * time (leaseUntil without a lease token), the cause and the retries left. Survives
 * interruptions and deployments; a superseding version simply analyses at once. */
export async function scheduleSavIntakeTransientRetry(runId: string, reason: string, now = new Date(), lane: "provider" | "crm" = "provider") {
  return requireDb().transaction(async tx => {
    const [run] = await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, runId)).for("update");
    if (!run?.isCurrent || run.state !== "waiting" || run.leaseToken) return null;
    const kind = lane === "crm" ? "crm_retry_scheduled" : "retry_scheduled";
    const done = await retriesOfMessage(tx, run.messageId, kind);
    const delays = lane === "crm" ? SAV_INTAKE_CRM_RETRY_DELAYS : SAV_INTAKE_TRANSIENT_RETRY.delaysMinutes;
    if (lane === "crm" && (done >= delays.length || run.leaseUntil && run.leaseUntil > now)) return null;
    // Terminal exit: no more automatic dispatch; the dossier is visibly blocked for the team.
    const block = async (cause: string, detail: Record<string, unknown>) => {
      await journal(tx, runId, cause === "transient_retries_exhausted" ? "retry_exhausted" : "retry_ineligible", { reason, ...detail });
      await journal(tx, runId, "attempts_exhausted", { cause, reason, ...detail });
      return null;
    };
    if (done >= delays.length) return block("transient_retries_exhausted", { retries: done });
    // Never announce a retry the dispatch budget already forbids: same policy as the reservation.
    const calls = await tx.select({ runId: savIntakeModelCalls.runId }).from(savIntakeModelCalls).where(eq(savIntakeModelCalls.messageKey, intakeRuntimeHash(run.messageId)));
    if (lane === "provider" && (calls.length >= SAV_INTAKE_CALL_POLICY.perMessage || calls.filter(c => c.runId === runId).length >= SAV_INTAKE_CALL_POLICY.perVersion)) {
      return block("call_budget", { calls: calls.length, policy: SAV_INTAKE_CALL_POLICY });
    }
    const retryAt = new Date(now.getTime() + delays[done] * 60_000);
    await tx.update(savIntakeRuns).set({ attempts: sql`greatest(${savIntakeRuns.attempts} - 1, 0)`, leaseUntil: retryAt, updatedAt: now }).where(eq(savIntakeRuns.id, runId));
    await journal(tx, runId, kind, { reason, retry: done + 1, retryAt: retryAt.toISOString(), remaining: delays.length - done - 1 });
    return { retryAt, retry: done + 1, remaining: delays.length - done - 1 };
  });
}
