// SAV-223 (Ugo 09/12): carries out the release requests the exits recorded (`setup-release-request.ts`), and the DAILY read-only check of the tickets owned by
// Setup. A release is, in this order, one note with the real motive (while Setup still owns the ticket) then one PATCH: stage « Nouveau », owner empty. Never
// « En attente de nous », never the priority.
//
// Safety: the ticket is read again just before the first write (Support pipeline, owner still Setup, an open stage); a ticket a person owns is never written.
// The local guards are read again too (`decideRequestedRelease`): an owner handover or an effect in flight waits, a dossier the automation took back drops the
// request. Idempotent: the per-ticket row records note then stage, so a replay or a crash between the two writes never writes a second note or a second stage.
// A 429 (through the shared transport, `requestSavHubspot`) stops the pass and holds the next one until HubSpot's due time. `observe`: no HubSpot write.
import "server-only";
import { and, asc, eq, inArray, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savIntakeConsole, savIntakeEffects, savIntakeExecutions, savMessages, savSyncState, savThreads } from "@/db/schema";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { requestSavHubspot, SavCrmReadError } from "../hubspot-transport";
import { readSavAgentPause } from "../intake/agent-pause";
import { getSavExternalCompletion, savExternalDisposition } from "../external-completion";
import { intakeMessageHistorical } from "../intake/launch-boundary";
import { savEffectiveReceivedAt } from "../message-order";
import { readCaseByTicket } from "./case-store";
import { v2HubspotOwnerId } from "./intake-boundary";
import { ownerHandoverMarkerKey } from "./owner-handover-markers";
import { SETUP_RELEASE_OPEN, SETUP_RELEASE_TICKET_PREFIX, setupReleaseTicketKey } from "./setup-release-request";
import { decideRequestedRelease, decideSetupRelease, parseSetupReleaseState, SETUP_RELEASE_OPEN_STAGES, SETUP_RELEASE_QUIET_MS, SETUP_RELEASE_STATE_KEY, setupReleaseMode,
  setupReleaseNoteText, type IntakeExit, type SetupReleaseFacts, type SetupReleaseMode, type SetupReleaseMotive, type SetupReleaseState as PassState } from "./setup-release-rules";

type Env = Record<string, string | undefined>;
type Db = ReturnType<typeof requireDb>;
export type SetupReleaseRequest = <T>(path: string, init: RequestInit, summarize: (status: number, payload: unknown) => string) => Promise<T>;
export type SetupReleaseDeps = { env?: Env; now?: () => Date; deadlineMs?: number; request?: SetupReleaseRequest };

const PAGE_SIZE = 100;
/** The daily check reads at most this many pages (500 tickets); the rest is counted from HubSpot's total. */
const MAX_PAGES = 5;
/** At most this many tickets WRITTEN per pass (note and/or stage), out of at most DRAIN_BATCH requests read. A ticket only read (a person's, already released,
 * gone) takes no slot (SAV-234). */
export const SETUP_RELEASE_MAX_WRITES = 5;
const DRAIN_BATCH = 20;
const MAX_LISTED = 100;
/** The check runs once a day (Ugo 09/12): a pass less than this long after the last one does nothing. */
const CHECK_EVERY_MS = 23 * 3_600_000;
const DRAIN_STATE_KEY = "sav-v2-setup-release.drain.v1";
const TICKET_MARGIN_MS = 65_000;
/** A request still not started after this long is dropped (the switch from observe to on, a request left behind): a later exit records a new one. */
const REQUEST_EXPIRY_MS = 24 * 3_600_000;
const MAX_THREADS = 20;
const LEASE_MS = 240_000;
const DEFAULT_RETRY_MS = 60_000;
const MAX_TICKET_FAILURES = 3;
const CRM_ID = /^\d{1,30}$/;
const ENGAGED = ["dispatched", "acked", "uncertain"];
const NOTE_TO_TICKET = 228;


const searchSchema = z.object({
  total: z.number().int().nonnegative().optional(),
  results: z.array(z.object({ id: z.string().regex(CRM_ID), properties: z.object({
    hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string().nullish(), hs_pipeline_stage: z.string().nullish(), hs_lastmodifieddate: z.string().nullish() }) })),
  paging: z.object({ next: z.object({ after: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String) }).optional() }).optional(),
});
const ticketSchema = z.object({ id: z.string(), properties: z.object({
  hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string().nullish(), hs_pipeline_stage: z.string().nullish() }) });
/** `note`: « written » (HubSpot answered with its id) or « unknown » (sent, answer lost: it may exist). Either way it is never written again in this cycle. */
const ledgerSchema = z.object({ motive: z.string(), note: z.enum(["written", "unknown"]).optional(), noteId: z.string().optional() }).strict();

type Skipped = { skipped: "off" | "owner_unconfigured" | "token_missing" | "deadline" | "leased" | "rate_limited" | "not_due" };
export type SetupReleaseDrainResult = Skipped
  | { status: "ok" | "partial" | "rate_limited"; mode: Exclude<SetupReleaseMode, "off">; requests: number; released: number; wouldRelease: number; notApplied: number;
      dropped: number; failed: number; writesHeld: string | null; skipped: Record<string, number> };
export type SetupCheckResult = Skipped
  | { status: "ok" | "partial" | "rate_limited" | "search_failed"; mode: Exclude<SetupReleaseMode, "off">; total: number; found: number; stale: number; skipped: Record<string, number> };

const fault = (status: number) => `HUBSPOT_HTTP_${status}`;
const rateLimit = (error: unknown) => error instanceof SavCrmReadError && error.diagnostic.code === "HUBSPOT_HTTP_429"
  ? { retryAt: error.diagnostic.retryAt ?? null } : null;
/** A write HubSpot answered with a refusal (nothing applied). Anything else after a write was sent may have applied. */
const rejected = (error: unknown) => error instanceof SavCrmReadError && error.diagnostic.origin === "http" && error.diagnostic.status >= 400 && error.diagnostic.status < 500;
const httpStatus = (error: unknown) => error instanceof SavCrmReadError && error.diagnostic.origin === "http" ? error.diagnostic.status : null;
/** The ticket is gone from HubSpot (merged, deleted): nothing to release, ever. */
const gone = (error: unknown) => [404, 410].includes(httpStatus(error) ?? 0);
/** The token or the app's rights (401, 403): says nothing about the ticket. The pass stops, no failure is counted, the next pass retries a minute later. */
const accessDenied = (error: unknown) => [401, 403].includes(httpStatus(error) ?? 0);

/**
 * One pass at a time across the cron and its fallback: a lease on the pass's own row (same pattern as the owner handover poll). Null: another pass holds it;
 * `leaseAt` null: HubSpot asked to wait (429) and its due time has not come, or (daily check) the last pass is less than a day old.
 */
async function claim(key: string, now: Date, notBefore?: (state: PassState) => boolean) {
  return requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    const [row] = await tx.select().from(savSyncState).where(eq(savSyncState.key, key)).for("update");
    if (row?.status === "running" && row.updatedAt.getTime() > now.getTime() - LEASE_MS) return null;
    const state = parseSetupReleaseState(row?.cursor);
    if (state.retryAt && state.retryAt > now.getTime()) return { state, leaseAt: null, reason: "rate_limited" as const };
    if (notBefore?.(state)) return { state, leaseAt: null, reason: "not_due" as const };
    const values = { status: "running", cursor: JSON.stringify(state), updatedAt: now, startedAt: now };
    await tx.insert(savSyncState).values({ key, ...values }).onConflictDoUpdate({ target: savSyncState.key, set: values });
    return { state, leaseAt: now, reason: null };
  });
}

async function finish(key: string, leaseAt: Date, state: PassState, error: string | null, now: Date) {
  await requireDb().update(savSyncState).set({ status: error ? "failed" : "idle", cursor: JSON.stringify(state), lastError: error, updatedAt: now, completedAt: now })
    .where(and(eq(savSyncState.key, key), eq(savSyncState.status, "running"), eq(savSyncState.updatedAt, leaseAt)));
}

type ThreadState = IntakeExit | "done" | "active";
/**
 * V1's way out of one mail thread: historical, a Studio disposition, or the console's own final status; `done` when V1 finished and relayed it. With the
 * latest customer mail's date (a new mail is activity). The console row's own date is NOT activity: each projection refresh rewrites it.
 */
async function threadExit(db: Db, threadId: string): Promise<{ state: ThreadState; mailAtMs: number | null }> {
  const [message] = await db.select().from(savMessages).where(and(eq(savMessages.threadId, threadId), eq(savMessages.direction, "inbound")))
    .orderBy(sql`${savEffectiveReceivedAt} desc`, sql`${savMessages.createdAt} desc`, sql`${savMessages.id} desc`).limit(1);
  if (!message) return { state: "active", mailAtMs: null };
  return { state: await messageExit(db, threadId, message), mailAtMs: Math.min(message.receivedAt.getTime(), message.createdAt.getTime()) };
}
async function messageExit(db: Db, threadId: string, message: typeof savMessages.$inferSelect): Promise<ThreadState> {
  if (await intakeMessageHistorical(message.id)) return "historical";
  const completion = await getSavExternalCompletion(message, db);
  if (completion) {
    const status = savExternalDisposition(completion).status;
    return status === "human_other" ? "human_other" : status === "human_review" ? "human_review" : "handled_externally";
  }
  const [projection] = await db.select().from(savIntakeConsole).where(eq(savIntakeConsole.threadId, threadId));
  if (!projection || projection.epoch !== projection.projectedEpoch) return "active";
  if (projection.status === "human_refused" || projection.status === "refused") return "intake_refused";
  if (projection.status === "routed_forwarded" || projection.status === "routed_archived") return "routed";
  if (projection.status === "sensitive_team") return "sensitive_team";
  return projection.status === "confirmed" ? "done" : "active";
}

/** Everything the rule needs about one ticket, read locally (no HubSpot call). */
export async function readSetupReleaseFacts(ticket: Readonly<{ id: string; stage: string; modifiedMs: number }>): Promise<SetupReleaseFacts> {
  const db = requireDb();
  const [marker] = await db.select({ status: savSyncState.status }).from(savSyncState).where(eq(savSyncState.key, ownerHandoverMarkerKey(ticket.id)));
  const snapshot = await readCaseByTicket(ticket.id);
  const caseEngaged = snapshot ? await db.select({ id: savIntakeEffects.id }).from(savIntakeEffects)
    .innerJoin(savCaseEffectExecutions, eq(savCaseEffectExecutions.id, savIntakeEffects.executionId))
    .where(and(eq(savCaseEffectExecutions.caseId, snapshot.caseId), inArray(savIntakeEffects.state, ENGAGED))).limit(1) : [];
  const linked = await db.select({ id: savThreads.id }).from(savThreads).where(eq(savThreads.hubspotTicketId, ticket.id)).limit(MAX_THREADS);
  const executions = await db.select({ id: savIntakeExecutions.id, threadId: savIntakeExecutions.threadId, state: savIntakeExecutions.state, updatedAt: savIntakeExecutions.updatedAt })
    .from(savIntakeExecutions).where(linked.length ? or(eq(savIntakeExecutions.ticketId, ticket.id), inArray(savIntakeExecutions.threadId, linked.map(row => row.id)))
      : eq(savIntakeExecutions.ticketId, ticket.id)).limit(MAX_THREADS * 5);
  const threadIds = [...new Set([...linked.map(row => row.id), ...executions.map(row => row.threadId)])].slice(0, MAX_THREADS);
  const intakeEngaged = executions.length ? await db.select({ id: savIntakeEffects.id }).from(savIntakeEffects)
    .where(and(inArray(savIntakeEffects.executionId, executions.map(row => row.id)), inArray(savIntakeEffects.state, ENGAGED))).limit(1) : [];
  const threads: Awaited<ReturnType<typeof threadExit>>[] = [];
  for (const threadId of threadIds) threads.push(await threadExit(db, threadId));
  const exits = threads.map(thread => thread.state);
  const running = executions.some(row => row.state === "pending" || row.state === "running");
  const active = running || exits.includes("active");
  const times = [...executions.map(row => row.updatedAt.getTime()), ...threads.flatMap(thread => thread.mailAtMs === null ? [] : [thread.mailAtMs])];
  return {
    ticketId: ticket.id, stage: ticket.stage, ticketModifiedMs: ticket.modifiedMs,
    ownerHandoverPending: !!marker && ["pending", "running", "waiting"].includes(marker.status),
    effectEngaged: caseEngaged.length > 0 || intakeEngaged.length > 0,
    case: snapshot ? { owner: snapshot.owner, phase: snapshot.phase, updatedAtMs: Date.parse(snapshot.updatedAt), handoffReason: snapshot.body.handoff?.reason ?? null } : null,
    intake: { threads: threadIds.length, active, relayed: exits.includes("done"), exit: active ? null : exits.find((exit): exit is IntakeExit => exit !== "done" && exit !== "active") ?? null,
      lastActivityMs: times.length ? Math.max(...times) : null },
  };
}

type TicketOutcome = "released" | "not_applied" | "rate_limited" | "failed" | "uncertain";

async function readLedger(ticketId: string) {
  const [row] = await requireDb().select().from(savSyncState).where(eq(savSyncState.key, setupReleaseTicketKey(ticketId)));
  if (!row) return null;
  const data = ledgerSchema.safeParse((() => { try { return JSON.parse(row.cursor ?? ""); } catch { return null; } })());
  return { status: row.status, updatedAt: row.updatedAt, startedAt: row.startedAt ?? row.updatedAt, failures: row.processedCount, data: data.success ? data.data : null };
}

async function writeLedger(ticketId: string, status: string, data: z.infer<typeof ledgerSchema>, failures: number, lastError: string | null, now: Date) {
  const set = { status, cursor: JSON.stringify(data), processedCount: failures, lastError, updatedAt: now, ...(status === "released" ? { completedAt: now } : {}) };
  await requireDb().insert(savSyncState).values({ key: setupReleaseTicketKey(ticketId), startedAt: now, ...set }).onConflictDoUpdate({ target: savSyncState.key, set });
}

/**
 * The two writes of one release, each recorded before it is sent. A note already written (or whose answer was lost) is never written again; the stage is the
 * write that matters, so a note that could not be confirmed never blocks it. A refusal before applying (4xx) counts a failure; three of them park the ticket.
 */
async function releaseTicket(input: { ticketId: string; owner: string; motive: SetupReleaseMotive; request: SetupReleaseRequest; now: () => Date;
  onRateLimit: (retryAt: number | null) => void; onWrite: () => void; onReadFailed: () => void }): Promise<TicketOutcome> {
  const { ticketId, request, now } = input;
  const ledger = await readLedger(ticketId);
  if (!ledger || !SETUP_RELEASE_OPEN.includes(ledger.status)) return "not_applied";
  // A cycle is open until the stage is confirmed: its note (written or unknown) is never written twice, whatever the earlier pass left.
  const failures = ledger.failures;
  let data: z.infer<typeof ledgerSchema> = ledger.data ?? { motive: input.motive };
  // Every failure moves the row (its `updatedAt` rotates the queue) and counts; three park it, and a definitive one (`park`) parks it at once.
  const failed = async (code: string, park = false) => {
    await writeLedger(ticketId, park || failures + 1 >= MAX_TICKET_FAILURES ? "parked" : "failing", data, failures + 1, code, now());
    console.warn("sav_v2_setup_release", { status: "ticket_failed", ticketId, code });
    return "failed" as const;
  };
  const denied = (error: unknown) => {
    console.warn("sav_v2_setup_release", { status: "hubspot_access_denied", ticketId, code: httpStatus(error) });
    input.onRateLimit(null);
    return "rate_limited" as const;
  };
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  // The last look at the ticket, just before the first write.
  let current: z.infer<typeof ticketSchema>;
  try {
    current = ticketSchema.parse(await request(`/crm/v3/objects/tickets/${ticketId}?properties=hs_pipeline,hs_pipeline_stage,hubspot_owner_id&archived=false`,
      { method: "GET", cache: "no-store", headers }, fault));
  } catch (error) {
    const limited = rateLimit(error);
    if (limited) { input.onRateLimit(limited.retryAt); return "rate_limited"; }
    if (accessDenied(error)) return denied(error);
    // A ticket HubSpot does not have (404, 410) is parked at once; any other failure (other 4xx, 5xx, unreadable answer) counts one, three park it.
    // SAV-234: a read that failed (slow or down HubSpot) also stops the pass: the reconcile pass keeps its time, the rest waits for the next pass.
    if (!gone(error)) input.onReadFailed();
    return await failed(error instanceof SavCrmReadError ? error.diagnostic.code : "ticket_unreadable", gone(error));
  }
  const properties = current.properties;
  if (current.id !== ticketId || properties.hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId || properties.hubspot_owner_id !== input.owner
    || !SETUP_RELEASE_OPEN_STAGES.includes(properties.hs_pipeline_stage ?? "")) {
    // A stage whose answer was lost and that HubSpot did apply: the release is done, not refused.
    // SAV-232 (14/12): a ticket already « Nouveau » with NO owner (never Setup's, or handed over by the V2 stage) is already where a release puts it: done, no
    // write (no second note). A person's ticket, or one in another stage, is still not written.
    const alreadyReleased = current.id === ticketId && properties.hs_pipeline === SAV_HUBSPOT_SUPPORT.pipelineId
      && !properties.hubspot_owner_id && properties.hs_pipeline_stage === SAV_HUBSPOT_SUPPORT.stages.new;
    if (alreadyReleased) {
      await writeLedger(ticketId, "released", data, 0, null, now());
      console.info("sav_v2_setup_release", { status: "ticket_released", ticketId, motive: data.motive, confirmedBy: ledger.status === "stage_uncertain" ? "read" : "already_unowned" });
      return "released";
    }
    const reason = properties.hubspot_owner_id !== input.owner ? "owner_changed" : "ticket_changed";
    await writeLedger(ticketId, "not_applied", ledger.data ?? { motive: input.motive }, 0, reason, now());
    console.info("sav_v2_setup_release", { status: "ticket_not_applied", ticketId, reason });
    return "not_applied";
  }
  // « note_pending » left by a crashed pass: the POST may have been sent. Like a lost answer, it is never sent again.
  if (ledger.status === "note_pending" && !data.note) data = { ...data, note: "unknown" };
  if (!data.note) {
    await writeLedger(ticketId, "note_pending", data, failures, null, now());
    input.onWrite();
    try {
      const note = await request<{ id?: unknown }>("/crm/v3/objects/notes", { method: "POST", cache: "no-store", headers, body: JSON.stringify({
        properties: { hs_note_body: setupReleaseNoteText(data.motive as SetupReleaseMotive), hs_timestamp: now().toISOString() },
        associations: [{ to: { id: ticketId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_TO_TICKET }] }] }) }, fault);
      data = { ...data, note: "written", ...(typeof note?.id === "string" ? { noteId: note.id } : {}) };
      await writeLedger(ticketId, "note_written", data, failures, null, now());
    } catch (error) {
      const limited = rateLimit(error);
      // Refused before applying: the note does not exist, the next pass writes it (a 429 is never counted as a failure).
      if (limited) {
        await writeLedger(ticketId, "failing", data, failures, "HUBSPOT_HTTP_429", now());
        input.onRateLimit(limited.retryAt);
        return "rate_limited";
      }
      if (accessDenied(error)) {
        await writeLedger(ticketId, "failing", data, failures, "HUBSPOT_ACCESS_DENIED", now());
        return denied(error);
      }
      if (rejected(error)) return await failed("note_rejected");
      // Lost answer: the note may exist. Recorded as « unknown » (never written again) and the stage goes on.
      data = { ...data, note: "unknown" };
      await writeLedger(ticketId, "note_written", data, failures, "note_result_unknown", now());
      console.warn("sav_v2_setup_release", { status: "note_uncertain", ticketId });
    }
  }
  input.onWrite();
  try {
    const patched = await request<{ id?: unknown }>(`/crm/v3/objects/tickets/${ticketId}`, { method: "PATCH", cache: "no-store", headers,
      body: JSON.stringify({ properties: { hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new, hubspot_owner_id: "" } }) }, fault);
    if (patched?.id !== ticketId) {
      await writeLedger(ticketId, "stage_uncertain", data, failures, "stage_result_unknown", now());
      return "uncertain";
    }
  } catch (error) {
    const limited = rateLimit(error);
    if (limited) { input.onRateLimit(limited.retryAt); return "rate_limited"; }
    if (accessDenied(error)) return denied(error);
    if (rejected(error)) return await failed("stage_rejected");
    // The PATCH may have applied. A ticket it did move leaves the search; one it did not comes back, is read again (still Setup) and gets the same PATCH,
    // never a second note.
    await writeLedger(ticketId, "stage_uncertain", data, failures, "stage_result_unknown", now());
    return "uncertain";
  }
  await writeLedger(ticketId, "released", data, 0, null, now());
  console.info("sav_v2_setup_release", { status: "ticket_released", ticketId, motive: data.motive });
  return "released";
}

function hubspotRequest(deps: SetupReleaseDeps, env: Env): SetupReleaseRequest {
  return deps.request ?? (<T,>(path: string, init: RequestInit, summarize: (status: number, payload: unknown) => string) =>
    requestSavHubspot<T>(path, { ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}` } }, summarize));
}
function gate(deps: SetupReleaseDeps): { env: Env; mode: Exclude<SetupReleaseMode, "off">; owner: string; deadlineMs: number } | Skipped {
  const env = deps.env ?? process.env;
  const mode = setupReleaseMode(env);
  if (mode === "off") return { skipped: "off" };
  const owner = v2HubspotOwnerId(env);
  if (!owner) return { skipped: "owner_unconfigured" };
  if (!deps.request && !env.HUBSPOT_ACCESS_TOKEN) return { skipped: "token_missing" };
  const deadlineMs = deps.deadlineMs ?? Date.now() + 120_000;
  if (Date.now() + 30_000 > deadlineMs) return { skipped: "deadline" };
  return { env, mode, owner, deadlineMs };
}
/** A paused agent (V1 or V2) writes nothing; `observe` neither. */
async function writesHeldBy(mode: Exclude<SetupReleaseMode, "off">) {
  if (mode !== "on") return "observe";
  for (const agent of ["intake", "v2"] as const) if ((await readSavAgentPause(requireDb(), agent)).level !== "running") return `${agent}_paused`;
  return null;
}

/** The requests the exits recorded, every reconcile pass. Bounded: DRAIN_BATCH requests read, SETUP_RELEASE_MAX_WRITES tickets released. */
export async function drainSetupReleaseRequests(deps: SetupReleaseDeps = {}): Promise<SetupReleaseDrainResult> {
  const gated = gate(deps);
  if ("skipped" in gated) return gated;
  const { mode, owner, deadlineMs } = gated, clock = deps.now ?? (() => new Date());
  const pending = await requireDb().select({ key: savSyncState.key, status: savSyncState.status }).from(savSyncState)
    .where(and(like(savSyncState.key, `${SETUP_RELEASE_TICKET_PREFIX}%`), inArray(savSyncState.status, [...SETUP_RELEASE_OPEN])))
    .orderBy(asc(savSyncState.updatedAt)).limit(DRAIN_BATCH);
  if (!pending.length) return { status: "ok", mode, requests: 0, released: 0, wouldRelease: 0, notApplied: 0, dropped: 0, failed: 0, writesHeld: null, skipped: {} };
  const claimed = await claim(DRAIN_STATE_KEY, clock());
  if (!claimed) return { skipped: "leased" };
  if (!claimed.leaseAt) return { skipped: "rate_limited" };
  const request = hubspotRequest(deps, gated.env);
  const counts = { requests: pending.length, released: 0, wouldRelease: 0, notApplied: 0, dropped: 0, failed: 0 };
  const skipped: Record<string, number> = {};
  let retryAt: number | undefined, stopped = false, writes = 0;
  const holdUntil = (at: number | null) => { retryAt = at ?? clock().getTime() + DEFAULT_RETRY_MS; };
  const writesHeld = await writesHeldBy(mode);
  for (const row of pending) {
    // One ticket can take up to ~64 s (GET with its retry, note, stage): never started without that margin.
    if (stopped || retryAt !== undefined || writes >= SETUP_RELEASE_MAX_WRITES || Date.now() + TICKET_MARGIN_MS > deadlineMs) { stopped = true; break; }
    const ticketId = row.key.slice(SETUP_RELEASE_TICKET_PREFIX.length);
    const ledger = await readLedger(ticketId);
    if (!ledger || !CRM_ID.test(ticketId)) continue;
    const motive = (ledger.data?.motive ?? "handoff_not_written") as SetupReleaseMotive;
    if (ledger.status === "requested" && ledger.startedAt.getTime() < clock().getTime() - REQUEST_EXPIRY_MS) {
      counts.dropped++;
      skipped.request_expired = (skipped.request_expired ?? 0) + 1;
      await writeLedger(ticketId, "dropped", ledger.data ?? { motive }, 0, "request_expired", clock());
      continue;
    }
    let facts: SetupReleaseFacts;
    try { facts = await readSetupReleaseFacts({ id: ticketId, stage: "", modifiedMs: 0 }); } catch {
      skipped.facts_unreadable = (skipped.facts_unreadable ?? 0) + 1;
      continue;
    }
    const decision = decideRequestedRelease(facts, clock().getTime());
    if (!decision.release) {
      skipped[decision.reason] = (skipped[decision.reason] ?? 0) + 1;
      // Only a request never started is dropped: a release between its note and its stage waits (its note is never written twice).
      if (decision.drop && ledger.status === "requested") {
        counts.dropped++;
        await writeLedger(ticketId, "dropped", ledger.data ?? { motive }, 0, decision.reason, clock());
      } else await writeLedger(ticketId, ledger.status, ledger.data ?? { motive }, ledger.failures, decision.reason, clock());
      continue;
    }
    if (writesHeld) {
      counts.wouldRelease++;
      await writeLedger(ticketId, ledger.status, ledger.data ?? { motive }, ledger.failures, `held_${writesHeld}`, clock());
      console.info("sav_v2_setup_release", { status: "would_release", ticketId, motive, held: writesHeld });
      continue;
    }
    // SAV-234: a slot is taken only when a HubSpot write (note or stage) is sent; a ticket only read (a person's, already released, gone) takes none.
    let wrote = false;
    const outcome = await releaseTicket({ ticketId, owner, motive, request, now: clock, onRateLimit: holdUntil, onWrite: () => { wrote = true; },
      onReadFailed: () => { stopped = true; } });
    if (wrote) writes++;
    if (outcome === "released") counts.released++;
    else if (outcome === "not_applied") counts.notApplied++;
    else if (outcome !== "rate_limited") counts.failed++;
  }
  const status = retryAt !== undefined ? "rate_limited" : stopped ? "partial" : "ok";
  await finish(DRAIN_STATE_KEY, claimed.leaseAt, { v: 1, ...(retryAt !== undefined ? { retryAt } : {}) }, null, clock());
  console.info("sav_v2_setup_release", { pass: "drain", status, mode, writesHeld, ...counts, skipped });
  return { status, mode, ...counts, writesHeld, skipped };
}

/**
 * The daily safety net (Ugo 09/12: once a day, a report with an alert). READ ONLY: one HubSpot search of the open Support tickets owned by Setup and quiet for
 * 30 min, the local facts of each, and `decideSetupRelease`: the tickets no active dossier holds are listed (ids and motive codes) for the daily V2 report.
 */
export async function checkSetupTickets(deps: SetupReleaseDeps = {}): Promise<SetupCheckResult> {
  const gated = gate(deps);
  if ("skipped" in gated) return gated;
  const { mode, owner, deadlineMs } = gated, clock = deps.now ?? (() => new Date());
  const claimed = await claim(SETUP_RELEASE_STATE_KEY, clock(), state => !!state.last && Date.parse(state.last.at) > clock().getTime() - CHECK_EVERY_MS);
  if (!claimed) return { skipped: "leased" };
  if (!claimed.leaseAt) return { skipped: claimed.reason ?? "rate_limited" };
  const request = hubspotRequest(deps, gated.env);
  const nowMs = clock().getTime();
  const skipped: Record<string, number> = {};
  const stale: { ticketId: string; motive: string }[] = [];
  let found = 0, total = 0, after: string | undefined, retryAt: number | undefined, failed = false, stopped = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (Date.now() + 20_000 > deadlineMs) { stopped = true; break; }
    let result: z.infer<typeof searchSchema>;
    try {
      result = searchSchema.parse(await request("/crm/v3/objects/tickets/search", { method: "POST", cache: "no-store",
        headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({
          filterGroups: [{ filters: [
            { propertyName: "hs_pipeline", operator: "EQ", value: SAV_HUBSPOT_SUPPORT.pipelineId },
            { propertyName: "hubspot_owner_id", operator: "EQ", value: owner },
            { propertyName: "hs_pipeline_stage", operator: "IN", values: SETUP_RELEASE_OPEN_STAGES },
            { propertyName: "hs_lastmodifieddate", operator: "LTE", value: String(nowMs - SETUP_RELEASE_QUIET_MS) },
          ] }],
          sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
          properties: ["hubspot_owner_id", "hs_pipeline", "hs_pipeline_stage", "hs_lastmodifieddate"], limit: PAGE_SIZE, ...(after ? { after } : {}),
        }) }, fault));
    } catch (error) {
      const limited = rateLimit(error);
      if (limited) retryAt = limited.retryAt ?? nowMs + DEFAULT_RETRY_MS; else failed = true;
      break;
    }
    total = result.total ?? total;
    for (const row of result.results) {
      // The search filters; its rows are still checked, never trusted.
      const modifiedMs = Date.parse(row.properties.hs_lastmodifieddate ?? "");
      const stage = row.properties.hs_pipeline_stage ?? "";
      if (row.properties.hubspot_owner_id !== owner || row.properties.hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId || !SETUP_RELEASE_OPEN_STAGES.includes(stage)
        || !Number.isSafeInteger(modifiedMs)) continue;
      found++;
      // Each row reads its dossier: the deadline is checked on every row, not only per page.
      if (Date.now() + 20_000 > deadlineMs) { stopped = true; break; }
      let facts: SetupReleaseFacts;
      try { facts = await readSetupReleaseFacts({ id: row.id, stage, modifiedMs }); } catch {
        skipped.facts_unreadable = (skipped.facts_unreadable ?? 0) + 1;
        continue;
      }
      const decision = decideSetupRelease(facts, clock().getTime());
      if (!decision.release) { skipped[decision.reason] = (skipped[decision.reason] ?? 0) + 1; continue; }
      if (stale.length < MAX_LISTED) stale.push({ ticketId: row.id, motive: decision.motive });
    }
    if (stopped) break;
    after = result.paging?.next?.after;
    if (!after) break;
    if (page === MAX_PAGES - 1) stopped = true;
  }
  // A failed or rate-limited search keeps the previous summary: the report never shows a partial read as a clean day.
  const status = retryAt !== undefined ? "rate_limited" : failed ? "search_failed" : stopped ? "partial" : "ok";
  const last = retryAt !== undefined || failed ? claimed.state.last
    : { at: clock().toISOString(), mode, status, found, released: 0, stale, skipped };
  await finish(SETUP_RELEASE_STATE_KEY, claimed.leaseAt, { v: 1, ...(retryAt !== undefined ? { retryAt } : {}), ...(last ? { last } : {}) },
    failed ? "setup_check_search_failed" : null, clock());
  const log = stale.length ? console.warn : console.info;
  log("sav_v2_setup_release", { pass: "daily_check", status, mode, total, found, stale: stale.length, skipped, ...(stale.length ? { alert: "setup_tickets_without_dossier" } : {}) });
  return { status, mode, total, found, stale: stale.length, skipped };
}
