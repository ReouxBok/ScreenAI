import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savIntakeExecutions, savIntakeRuns, savIntakeObservationBindings, savResolutionObservations,
  savMessages, savThreads, savAgentRuns, savObservationCycles, savSyncState } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload, savContentHash } from "../crypto";
import { intakeConsoleInstalled } from "./console-capability";
import { activeExecutionEffects, admissionLock, executionMessageHash, type ExecutionTx } from "./execution-store";
import { requiredExecutionKinds } from "./executor";
import { intakeRuntimeHash, type IntakeRuntimePayload } from "./runtime-contract";
import { savIntakeSourceSnapshot, intakeSourceMatches } from "./runtime-store";
import type { ExecutionPayload, EffectIntent, EffectAck } from "./execution-types";
import type { IntakePlan } from "./engine-types";
import type { ObservationEvent } from "../observation-source";
import { savEffectiveReceivedAt } from "@/lib/sav/message-order";
export type IntakeObservationBaseline = {
  revision: "sav-intake-observation.v1"; origin: "intake"; executionId: string; runId: string; version: number;
  messageId: string; threadId: string; ticketId: string; plan: IntakePlan; acceptedFingerprint: string;
  confirmedAt: string; localSourceHash: string; effects: Array<{ id: string; kind: string; intent: EffectIntent; ack: EffectAck | null; proof: unknown }>;
  resolutionDraft: null;
};
type Db = Pick<ReturnType<typeof requireDb>, "select">;
/** Reads every retained decision of this dossier and other threads explicitly
 * bound to its ticket. A later support label cannot erase sensitive history. */
export async function intakeDossierSensitive(threadId: string, ticketId: string | null, db: Db = requireDb()) {
  const siblings = ticketId ? await db.select({ threadId: savThreads.id }).from(savThreads).where(eq(savThreads.hubspotTicketId, ticketId)) : [];
  const executions = ticketId ? await db.select({threadId:savIntakeExecutions.threadId}).from(savIntakeExecutions).where(eq(savIntakeExecutions.ticketId,ticketId)) : [];
  const ids = [...new Set([threadId, ...siblings.map(row => row.threadId), ...executions.map(row=>row.threadId)])];
  const runs = await db.select({ payload: savIntakeRuns.payloadCiphertext }).from(savIntakeRuns).where(inArray(savIntakeRuns.threadId, ids));
  for (const row of runs) {
    const plan = decryptSavPayload<IntakeRuntimePayload>(row.payload).plan;
    if (plan && (plan.decision.requests.some(r => ["finance", "cancellation"].includes(r.kind)) || ["finance", "cancellation"].includes(plan.decision.classification))) return true;
  }
  const legacy = await db.select({ ciphertext: savAgentRuns.proposalCiphertext }).from(savAgentRuns)
    .innerJoin(savMessages, eq(savMessages.id, savAgentRuns.messageId)).where(inArray(savMessages.threadId, ids));
  return legacy.some(row => {
    if (!row.ciphertext) return false;
    const proposal = decryptSavPayload<import("../proposal").SavStructuredProposal>(row.ciphertext);
    return proposal.category === "billing" || /cancellation|refund|legal|security/.test(proposal.decision.reasonCode);
  });
}
/** Why a confirmed execution does not (yet) get its follow-up, as a code. The scan
 * below binds only when this returns no blocker; the diagnostic reads the same answer
 * without writing. The conditions are unchanged, they are only named (SAV-45). */
export type IntakeObservationBlocker = "execution_missing" | "execution_not_confirmed" | "ticket_missing" | "thread_ticket_mismatch" | "run_not_current" | "newer_inbound"
  | "run_version_changed" | "plan_fingerprint_changed" | "not_ticket_disposition" | "effects_incomplete" | "completion_missing" | "completion_source_changed";
export async function intakeObservationBlocker(tx: ExecutionTx, executionId: string, lock = false) {
    const executionQuery = tx.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, executionId));
    const [execution] = await (lock ? executionQuery.for("update") : executionQuery);
    if (!execution) return { blocker: "execution_missing" as const };
    const threadQuery = tx.select().from(savThreads).where(eq(savThreads.id, execution.threadId));
    const [thread] = await (lock ? threadQuery.for("update") : threadQuery);
    const [run] = execution.runId ? await tx.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, execution.runId)) : [];
    const [latest] = await tx.select().from(savMessages).where(and(eq(savMessages.threadId, execution.threadId), eq(savMessages.direction, "inbound")))
      .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1);
    const payload = decryptSavPayload<ExecutionPayload>(execution.payloadCiphertext), plan = payload.plan;
    const effects = await activeExecutionEffects(execution.id, tx), required = requiredExecutionKinds(payload);
    const blocker: IntakeObservationBlocker | null = execution.state !== "confirmed" ? "execution_not_confirmed" : !execution.ticketId ? "ticket_missing"
      : thread?.hubspotTicketId !== execution.ticketId ? "thread_ticket_mismatch" : !run?.isCurrent ? "run_not_current" : latest?.id !== execution.messageId ? "newer_inbound"
      : run.id !== payload.lastRunId || run.version !== execution.runVersion ? "run_version_changed"
      : payload.acceptedFingerprint !== decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext).plan?.fingerprint ? "plan_fingerprint_changed"
      : plan.decision.disposition.kind !== "ticket" && plan.decision.disposition.kind !== "sender_ticket" ? "not_ticket_disposition"
      : !required.length || required.some(kind => !effects.some(e => e.kind === kind && e.state === "confirmed")) || effects.some(e => e.state !== "confirmed") ? "effects_incomplete"
      : !payload.completion || payload.completion.messageHash !== executionMessageHash(latest) ? "completion_missing"
      : !intakeSourceMatches(await savIntakeSourceSnapshot(tx, latest, new Date()), payload.completion.sourceHash) ? "completion_source_changed" : null;
    // With no blocker, every fact the binding needs is proven present.
    return { blocker, facts: blocker ? undefined : { execution: { ...execution, ticketId: execution.ticketId! }, run: run!, payload: { ...payload, completion: payload.completion! }, plan, effects } };
}
/** Bounds of one follow-up scan (12/11). The two lanes below share the same rule (intakeObservationBlocker) and the same
 * binding transaction; they only choose which unbound confirmed executions are looked at in this pass. */
export const INTAKE_TRACKING_SCAN = { recent: 20, backlog: 40, budgetMs: 30_000 } as const;
export type IntakeTrackingScanOptions = { recent?: number; backlog?: number; deadlineMs?: number };
/** Binds the follow-up of confirmed executions. Two lanes per pass:
 * - recent: the most recently updated unbound confirmed executions (newest first), so a dossier just confirmed is bound
 *   at the next pass, however many old executions can never bind (newer inbound, run no longer current, not a ticket...);
 * - backlog: the persisted oldest-first cursor (sav-intake-tracking-scan-v1), with a larger batch, so an old execution
 *   whose blocker disappeared without touching it is still bound within a few passes.
 * An unlocked read skips a blocked candidate without taking the admission lock; a candidate with no blocker is re-checked
 * under the admission lock and the row locks, then bound once (an existing binding wins). Stops at the deadline. */
export async function ensureIntakeObservations(options: IntakeTrackingScanOptions | number = {}) {
  if (!await intakeConsoleInstalled()) return { skipped: "migration_absent" };
  const scan = typeof options === "number" ? { backlog: options } : options;
  const clamp = (value: number | undefined, fallback: number) => Math.min(100, Math.max(0, Math.floor(value ?? fallback)));
  const recentLimit = clamp(scan.recent, INTAKE_TRACKING_SCAN.recent), backlogLimit = clamp(scan.backlog, INTAKE_TRACKING_SCAN.backlog);
  const deadline = Math.min(scan.deadlineMs ?? Infinity, Date.now() + INTAKE_TRACKING_SCAN.budgetMs);
  const db = requireDb(), key = "sav-intake-tracking-scan-v1";
  const [storedCursor] = await db.select().from(savSyncState).where(eq(savSyncState.key,key));
  const cursor = storedCursor?.cursor ? JSON.parse(storedCursor.cursor) as {at:string;id:string} : null;
  const base = and(eq(savIntakeExecutions.state,"confirmed"), sql`${savIntakeExecutions.ticketId} is not null`,
    sql`not exists(select 1 from sav.intake_observation_bindings b where b.execution_id=${savIntakeExecutions.id})`);
  const columns = { id: savIntakeExecutions.id, at: savIntakeExecutions.updatedAt };
  const recent = recentLimit ? await db.select(columns).from(savIntakeExecutions).where(base)
    .orderBy(desc(savIntakeExecutions.updatedAt), desc(savIntakeExecutions.id)).limit(recentLimit) : [];
  let backlog = backlogLimit ? await db.select(columns).from(savIntakeExecutions)
    .where(and(base,cursor ? sql`(${savIntakeExecutions.updatedAt},${savIntakeExecutions.id}) > (${cursor.at}::timestamptz,${cursor.id}::uuid)` : undefined))
    .orderBy(savIntakeExecutions.updatedAt, savIntakeExecutions.id).limit(backlogLimit) : [];
  if (backlogLimit && !backlog.length && cursor) backlog = await db.select(columns).from(savIntakeExecutions)
    .where(base).orderBy(savIntakeExecutions.updatedAt,savIntakeExecutions.id).limit(backlogLimit);
  const seen = new Set<string>();
  const candidates = [...recent.map(row => ({ ...row, lane: "recent" as const })), ...backlog.map(row => ({ ...row, lane: "backlog" as const }))];
  let created = 0, deadlineReached = false, lastBacklog: { id: string; at: Date } | null = null;
  for (const candidate of candidates) {
   if (Date.now() >= deadline) { deadlineReached = true; break; }
   if (!seen.has(candidate.id)) {
    seen.add(candidate.id);
    const unlocked = await requireDb().transaction(tx => intakeObservationBlocker(tx, candidate.id));
    if (!unlocked.blocker) await requireDb().transaction(async tx => {
    await admissionLock(tx);
    const checked = await intakeObservationBlocker(tx, candidate.id, true);
    if (checked.blocker) return;
    const { execution, run, payload, plan, effects } = checked.facts!;
    const [existing] = await tx.select().from(savIntakeObservationBindings).where(eq(savIntakeObservationBindings.executionId, execution.id));
    if (existing) return;
    const baseline: IntakeObservationBaseline = { revision: "sav-intake-observation.v1", origin: "intake", executionId: execution.id,
      runId: run.id, version: run.version, messageId: execution.messageId, threadId: execution.threadId, ticketId: execution.ticketId,
      plan, acceptedFingerprint: payload.acceptedFingerprint, confirmedAt: execution.updatedAt.toISOString(), resolutionDraft: null,
      localSourceHash: payload.completion.sourceHash,
      effects: effects.map(e => ({ id: e.id, kind: e.kind, intent: decryptSavPayload<EffectIntent>(e.intentCiphertext),
        ack: e.ackCiphertext ? decryptSavPayload<EffectAck>(e.ackCiphertext) : null, proof: e.verificationCiphertext ? decryptSavPayload(e.verificationCiphertext) : null })) };
    const sensitive = await intakeDossierSensitive(execution.threadId, execution.ticketId, tx);
    const [observation] = await tx.insert(savResolutionObservations).values({ threadId: execution.threadId, messageId: execution.messageId,
      trackingOrigin: "intake", hubspotTicketId: execution.ticketId, state: "pending_first_sync" }).returning();
    await tx.insert(savIntakeObservationBindings).values({ observationId: observation.id, executionId: execution.id, runId: run.id,
      threadId: execution.threadId, messageId: execution.messageId, sensitive, baselineCiphertext: encryptSavPayload(baseline), baselineHash: intakeRuntimeHash(baseline) });
    created++;
    });
   }
   if (candidate.lane === "backlog") lastBacklog = candidate;
  }
  // Only the backlog lane moves the persisted cursor, once per pass, to the last backlog candidate checked; the recent lane
  // is re-read from the newest at every pass.
  if (lastBacklog) { const value = JSON.stringify({ at: lastBacklog.at.toISOString(), id: lastBacklog.id });
    await db.insert(savSyncState).values({ key, cursor: value }).onConflictDoUpdate({ target: savSyncState.key, set: { cursor: value, updatedAt: new Date() } }); }
  return deadlineReached ? { created, deadlineReached } : { created };
}
export async function readIntakeObservationBinding(observationId: string, db: Db = requireDb()) {
  if (!await intakeConsoleInstalled(db)) return null;
  const [binding] = await db.select().from(savIntakeObservationBindings).where(eq(savIntakeObservationBindings.observationId, observationId));
  if (!binding) return null;
  const baseline = decryptSavPayload<IntakeObservationBaseline>(binding.baselineCiphertext);
  if (baseline.revision !== "sav-intake-observation.v1" || baseline.origin !== "intake" || intakeRuntimeHash(baseline) !== binding.baselineHash) throw Error("SAV_INTAKE_OBSERVATION_BINDING_INVALID");
  return { ...binding, baseline };
}
export async function readIntakeLearningQualification(threadId: string, db: Db = requireDb()) {
  const [observation] = await db.select().from(savResolutionObservations).where(and(eq(savResolutionObservations.threadId, threadId), eq(savResolutionObservations.trackingOrigin, "intake")))
    .orderBy(desc(savResolutionObservations.createdAt), desc(savResolutionObservations.id)).limit(1);
  if (!observation) return null;
  const binding = await readIntakeObservationBinding(observation.id, db);
  const [thread] = await db.select().from(savThreads).where(eq(savThreads.id, threadId));
  const [latest] = await db.select().from(savMessages).where(and(eq(savMessages.threadId, threadId), eq(savMessages.direction, "inbound")))
    .orderBy(desc(savEffectiveReceivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1);
  if (!binding || !thread || thread.aiPaused || latest?.id !== binding.messageId || thread.hubspotTicketId !== binding.baseline.ticketId
    || binding.sensitive || await intakeDossierSensitive(threadId, thread.hubspotTicketId, db)) return { allowed: false, fingerprint: null };
  const [run] = await db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, binding.runId));
  const [execution] = await db.select().from(savIntakeExecutions).where(eq(savIntakeExecutions.id, binding.executionId));
  const source = await savIntakeSourceSnapshot(db, latest, new Date());
  if (!run?.isCurrent || execution?.state !== "confirmed" || execution.runId !== run.id || !intakeSourceMatches(source, binding.baseline.localSourceHash)
    || decryptSavPayload<IntakeRuntimePayload>(run.payloadCiphertext).plan?.fingerprint !== binding.baseline.acceptedFingerprint
    || decryptSavPayload<ExecutionPayload>(execution.payloadCiphertext).acceptedFingerprint !== binding.baseline.acceptedFingerprint)
    return { allowed: false, fingerprint: null };
  return { allowed: true, fingerprint: savContentHash({ origin: "intake", bindingHash: binding.baselineHash,
    messageId: latest.id, runId: run.id, version: run.version, sourceHash: binding.baseline.localSourceHash, cycle: observation.cycle }) };
}
/** Attribute receipts by provider IDs AND exact content fingerprints. A copied
 * intake note/template is still AI evidence, never an independent human fix. */
export function attributeIntakeObservationEvents(events: ObservationEvent[], baseline: IntakeObservationBaseline) {
  const fingerprints = new Set(baseline.effects.flatMap(e => [e.intent.text, e.intent.properties?.hs_note_body, e.intent.properties?.hs_email_text]
    .filter((v): v is string => typeof v === "string").map(v => savContentHash(v))));
  const refs = new Set(baseline.effects.flatMap(e => !e.ack?.id ? [] : e.kind === "note_create" ? [`hubspot:notes:${e.ack.id}`]
    : e.kind === "email_create" ? [`hubspot:emails:${e.ack.id}`] : e.kind === "identity_send" ? [`gmail:${e.ack.id}`] : []));
  return events.map(event => {
    const own = refs.has(event.sourceRef) || fingerprints.has(savContentHash(event.text))
      || Boolean(event.fullContentHash && fingerprints.has(event.fullContentHash));
    return own ? { ...event, kind: "ai_intake_effect", provenance: "Studio / effet IA intake confirmé, non preuve de résolution humaine" } : event;
  });
}
/** Gate at reservation, provider dispatch, settlement and candidate promotion. */
export async function intakeComparisonSourceCurrent(input: import("../learning-pipeline").SavLearningResolutionInput, db: Db = requireDb()) {
  if (!input.observationId) return input.caseContext?.origin !== "intake";
  const [observation] = await db.select().from(savResolutionObservations).where(eq(savResolutionObservations.id, input.observationId));
  if (observation?.trackingOrigin !== "intake") return input.caseContext?.origin !== "intake";
  const binding = await readIntakeObservationBinding(observation.id, db);
  const qualification = await readIntakeLearningQualification(observation.threadId, db);
  const [cycle] = input.cycleId ? await db.select().from(savObservationCycles).where(eq(savObservationCycles.id,input.cycleId)) : [];
  const summary = cycle ? decryptSavPayload<{events:ObservationEvent[]}>(cycle.summaryCiphertext) : null;
  const event = summary?.events.find(e => e.sourceRef === input.evidenceRef);
  if (!observation.closed || observation.sourceErrors.length || !cycle || cycle.cycle !== observation.cycle || cycle.observationId !== observation.id
    || cycle.sourceHash !== input.cycleSourceHash || !["resolved","evidence_observed"].includes(cycle.qualification ?? "")
    || !event || !["note","human_reply"].includes(event.kind) || !event.author || event.truncated || event.text.trim().length < 20
    || !input.evidenceExcerpt || !event.text.includes(input.evidenceExcerpt)
    || intakeRuntimeHash(input.caseContext?.events) !== intakeRuntimeHash(summary?.events)) return false;
  return Boolean(binding && qualification?.allowed && input.threadId === observation.threadId && input.ticketId === binding.baseline.ticketId
    && input.caseContext?.origin === "intake" && input.caseContext.baseline === null
    && intakeRuntimeHash(input.caseContext.intakeBaseline) === binding.baselineHash
    && input.caseContext.currentQualificationHash === qualification.fingerprint);
}
