// SAV-223 (Ugo 09/12): ONE mechanism for every way the automation lets go of a dossier (historical, « Traité hors Studio », the agent de tri stopped after
// creating the ticket, a hand-over decided and never written, an admission refusal that wrote nothing). Rather than patching each exit, each reconcile pass
// runs one bounded HubSpot search of the OPEN Support tickets owned by Setup and quiet for 30 min, reads what is left locally for each (V2 case, V1 threads,
// owner handover marker, effects in flight) and applies `decideSetupRelease`. A ticket to release gets, in this order, one note with the real motive (while
// Setup still owns it) then one PATCH: stage « Nouveau », owner empty. Never « En attente de nous », never the priority.
//
// Safety: the ticket is read again just before the write (Support pipeline, owner still Setup, stage still the one searched, not closed); a ticket a person
// owns is never in the search and is refused again at that last read. Idempotent: a durable row per ticket in `sav.sync_state` (the table the owner handover
// poll already uses for its per-ticket rows) records note then stage, so a replay, a stale search index or a crash between the two writes never writes a
// second note or a second stage. A 429 (or any HubSpot answer through the shared transport, `requestSavHubspot`) stops the pass and holds the next one until
// HubSpot's due time. `observe` reads, decides and records what it WOULD release (no write to HubSpot, no per-ticket row). Off: not one call.
import "server-only";
import { and, eq, inArray, or, sql } from "drizzle-orm";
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
import { decideSetupRelease, parseSetupReleaseState, SETUP_RELEASE_OPEN_STAGES, SETUP_RELEASE_QUIET_MS, SETUP_RELEASE_STATE_KEY, setupReleaseMode, setupReleaseNoteText,
  type IntakeExit, type SetupReleaseFacts, type SetupReleaseMode, type SetupReleaseMotive, type SetupReleaseState as PassState } from "./setup-release-rules";

type Env = Record<string, string | undefined>;
type Db = ReturnType<typeof requireDb>;
export type SetupReleaseRequest = <T>(path: string, init: RequestInit, summarize: (status: number, payload: unknown) => string) => Promise<T>;
export type SetupReleaseDeps = { env?: Env; now?: () => Date; deadlineMs?: number; request?: SetupReleaseRequest };

export const SETUP_RELEASE_TICKET_PREFIX = "sav-v2-setup-release.ticket:";
export const setupReleaseTicketKey = (ticketId: string) => SETUP_RELEASE_TICKET_PREFIX + ticketId;
const PAGE_SIZE = 100;
/** At most this many tickets released per pass (2 writes each). Every ticket of the search page is examined (local reads only). */
export const SETUP_RELEASE_MAX_WRITES = 5;
const MAX_EXAMINED = PAGE_SIZE;
const MAX_LISTED = 100;
const MAX_THREADS = 20;
const LEASE_MS = 240_000;
/** A ticket released less than this long ago is never released again (a stale search index, a replay). Later, a new assignment to Setup is a new cycle. */
const RELEASED_HOLD_MS = 24 * 3_600_000;
const DEFAULT_RETRY_MS = 60_000;
const MAX_TICKET_FAILURES = 3;
const CRM_ID = /^\d{1,30}$/;
const ENGAGED = ["dispatched", "acked", "uncertain"];
const NOTE_TO_TICKET = 228;


const searchSchema = z.object({
  results: z.array(z.object({ id: z.string().regex(CRM_ID), properties: z.object({
    hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string().nullish(), hs_pipeline_stage: z.string().nullish(), hs_lastmodifieddate: z.string().nullish() }) })),
  paging: z.object({ next: z.object({ after: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String) }).optional() }).optional(),
});
const ticketSchema = z.object({ id: z.string(), properties: z.object({
  hubspot_owner_id: z.string().nullish(), hs_pipeline: z.string().nullish(), hs_pipeline_stage: z.string().nullish() }) });
/** `note`: « written » (HubSpot answered with its id) or « unknown » (sent, answer lost: it may exist). Either way it is never written again in this cycle. */
const ledgerSchema = z.object({ motive: z.string(), note: z.enum(["written", "unknown"]).optional(), noteId: z.string().optional() }).strict();

export type SetupReleaseResult =
  | { skipped: "off" | "owner_unconfigured" | "token_missing" | "deadline" | "leased" | "rate_limited" }
  | { status: "ok" | "partial" | "rate_limited" | "search_failed"; mode: Exclude<SetupReleaseMode, "off">; found: number; examined: number; released: number;
      wouldRelease: number; notApplied: number; failed: number; writesHeld: string | null; skipped: Record<string, number> };

const fault = (status: number) => `HUBSPOT_HTTP_${status}`;
const rateLimit = (error: unknown) => error instanceof SavCrmReadError && error.diagnostic.code === "HUBSPOT_HTTP_429"
  ? { retryAt: error.diagnostic.retryAt ?? null } : null;
/** A write HubSpot answered with a refusal (nothing applied). Anything else after a write was sent may have applied. */
const rejected = (error: unknown) => error instanceof SavCrmReadError && error.diagnostic.origin === "http" && error.diagnostic.status >= 400 && error.diagnostic.status < 500;

/** One sweep at a time across the cron and its fallback: a lease on the state row (same pattern as the owner handover poll). */
async function claim(now: Date) {
  return requireDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SETUP_RELEASE_STATE_KEY}))`);
    const [row] = await tx.select().from(savSyncState).where(eq(savSyncState.key, SETUP_RELEASE_STATE_KEY)).for("update");
    if (row?.status === "running" && row.updatedAt.getTime() > now.getTime() - LEASE_MS) return null;
    const state = parseSetupReleaseState(row?.cursor);
    if (state.retryAt && state.retryAt > now.getTime()) return { state, leaseAt: null };
    const values = { status: "running", cursor: JSON.stringify(state), updatedAt: now, startedAt: now };
    await tx.insert(savSyncState).values({ key: SETUP_RELEASE_STATE_KEY, ...values }).onConflictDoUpdate({ target: savSyncState.key, set: values });
    return { state, leaseAt: now };
  });
}

async function finish(leaseAt: Date, state: PassState, error: string | null, now: Date) {
  await requireDb().update(savSyncState).set({ status: error ? "failed" : "idle", cursor: JSON.stringify(state), lastError: error, updatedAt: now, completedAt: now })
    .where(and(eq(savSyncState.key, SETUP_RELEASE_STATE_KEY), eq(savSyncState.status, "running"), eq(savSyncState.updatedAt, leaseAt)));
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
    intake: { threads: threadIds.length, active, exit: active ? null : exits.find((exit): exit is IntakeExit => exit !== "done" && exit !== "active") ?? null,
      lastActivityMs: times.length ? Math.max(...times) : null },
  };
}

type TicketOutcome = "released" | "already_released" | "not_applied" | "rate_limited" | "failed" | "uncertain";

async function readLedger(ticketId: string) {
  const [row] = await requireDb().select().from(savSyncState).where(eq(savSyncState.key, setupReleaseTicketKey(ticketId)));
  if (!row) return null;
  const data = ledgerSchema.safeParse((() => { try { return JSON.parse(row.cursor ?? ""); } catch { return null; } })());
  return { status: row.status, updatedAt: row.updatedAt, failures: row.processedCount, data: data.success ? data.data : null };
}

async function writeLedger(ticketId: string, status: string, data: z.infer<typeof ledgerSchema>, failures: number, lastError: string | null, now: Date) {
  const set = { status, cursor: JSON.stringify(data), processedCount: failures, lastError, updatedAt: now, ...(status === "released" ? { completedAt: now } : {}) };
  await requireDb().insert(savSyncState).values({ key: setupReleaseTicketKey(ticketId), startedAt: now, ...set }).onConflictDoUpdate({ target: savSyncState.key, set });
}

/**
 * The two writes of one release, each recorded before it is sent. A note already written (or whose answer was lost) is never written again; the stage is the
 * write that matters, so a note that could not be confirmed never blocks it. A refusal before applying (4xx) counts a failure; three of them park the ticket.
 */
async function releaseTicket(input: { ticketId: string; stage: string; owner: string; motive: SetupReleaseMotive; request: SetupReleaseRequest; now: () => Date;
  onRateLimit: (retryAt: number | null) => void }): Promise<TicketOutcome> {
  const { ticketId, request, now } = input;
  const ledger = await readLedger(ticketId);
  if (ledger?.status === "released" && ledger.updatedAt.getTime() > now().getTime() - RELEASED_HOLD_MS) return "already_released";
  if (ledger?.status === "parked") return "failed";
  // A cycle is open until the stage is confirmed: its note (written or unknown) is never written twice, whatever the earlier pass left.
  const cycleOpen = ledger && ["note_pending", "note_written", "failing", "stage_uncertain"].includes(ledger.status);
  const failures = cycleOpen ? ledger.failures : 0;
  const failed = async (code: string) => {
    await writeLedger(ticketId, failures + 1 >= MAX_TICKET_FAILURES ? "parked" : "failing", data, failures + 1, code, now());
    console.warn("sav_v2_setup_release", { status: "ticket_failed", ticketId, code });
    return "failed" as const;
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
    return "failed";
  }
  const properties = current.properties;
  if (current.id !== ticketId || properties.hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId || properties.hubspot_owner_id !== input.owner
    || properties.hs_pipeline_stage !== input.stage || !SETUP_RELEASE_OPEN_STAGES.includes(properties.hs_pipeline_stage ?? "")) {
    console.info("sav_v2_setup_release", { status: "ticket_not_applied", ticketId, reason: properties.hubspot_owner_id !== input.owner ? "owner_changed" : "ticket_changed" });
    return "not_applied";
  }
  let data: z.infer<typeof ledgerSchema> = cycleOpen && ledger.data ? ledger.data : { motive: input.motive };
  // « note_pending » left by a crashed pass: the POST may have been sent. Like a lost answer, it is never sent again.
  if (cycleOpen && ledger.status === "note_pending" && !data.note) data = { ...data, note: "unknown" };
  if (!data.note) {
    await writeLedger(ticketId, "note_pending", data, failures, null, now());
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
      if (rejected(error)) return await failed("note_rejected");
      // Lost answer: the note may exist. Recorded as « unknown » (never written again) and the stage goes on.
      data = { ...data, note: "unknown" };
      await writeLedger(ticketId, "note_written", data, failures, "note_result_unknown", now());
      console.warn("sav_v2_setup_release", { status: "note_uncertain", ticketId });
    }
  }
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

/** The pass, from the reconcile cron. Bounded: one search page, at most MAX_EXAMINED dossiers read and SETUP_RELEASE_MAX_WRITES tickets released. */
export async function sweepSetupTickets(deps: SetupReleaseDeps = {}): Promise<SetupReleaseResult> {
  const env = deps.env ?? process.env, clock = deps.now ?? (() => new Date());
  const mode = setupReleaseMode(env);
  if (mode === "off") return { skipped: "off" };
  const owner = v2HubspotOwnerId(env);
  if (!owner) return { skipped: "owner_unconfigured" };
  if (!deps.request && !env.HUBSPOT_ACCESS_TOKEN) return { skipped: "token_missing" };
  const deadlineMs = deps.deadlineMs ?? Date.now() + 120_000;
  if (Date.now() + 30_000 > deadlineMs) return { skipped: "deadline" };
  const claimed = await claim(clock());
  if (!claimed) return { skipped: "leased" };
  if (!claimed.leaseAt) return { skipped: "rate_limited" };
  const { leaseAt } = claimed, state: PassState = { ...claimed.state, retryAt: undefined };
  const request: SetupReleaseRequest = deps.request ?? (<T,>(path: string, init: RequestInit, summarize: (status: number, payload: unknown) => string) =>
    requestSavHubspot<T>(path, { ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}` } }, summarize));
  const counts = { found: 0, examined: 0, released: 0, wouldRelease: 0, notApplied: 0, failed: 0 };
  const skipped: Record<string, number> = {};
  const stale: { ticketId: string; motive: string }[] = [];
  let retryAt: number | null | undefined;
  const holdUntil = (at: number | null) => { retryAt = at ?? clock().getTime() + DEFAULT_RETRY_MS; };
  const nowMs = clock().getTime();

  let page: z.infer<typeof searchSchema>;
  try {
    page = searchSchema.parse(await request("/crm/v3/objects/tickets/search", { method: "POST", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({
        filterGroups: [{ filters: [
          { propertyName: "hs_pipeline", operator: "EQ", value: SAV_HUBSPOT_SUPPORT.pipelineId },
          { propertyName: "hubspot_owner_id", operator: "EQ", value: owner },
          { propertyName: "hs_pipeline_stage", operator: "IN", values: SETUP_RELEASE_OPEN_STAGES },
          { propertyName: "hs_lastmodifieddate", operator: "LTE", value: String(nowMs - SETUP_RELEASE_QUIET_MS) },
        ] }],
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
        properties: ["hubspot_owner_id", "hs_pipeline", "hs_pipeline_stage", "hs_lastmodifieddate"], limit: PAGE_SIZE, ...(state.after ? { after: state.after } : {}),
      }) }, fault));
  } catch (error) {
    const limited = rateLimit(error);
    if (limited) holdUntil(limited.retryAt);
    await finish(leaseAt, { ...state, ...(retryAt ? { retryAt } : {}) }, limited ? null : "setup_release_search_failed", clock());
    console.warn("sav_v2_setup_release", { status: limited ? "rate_limited" : "search_failed", mode });
    return { status: limited ? "rate_limited" : "search_failed", mode, ...counts, writesHeld: null, skipped };
  }
  // A paused agent (V1 or V2) writes nothing; the pass still measures.
  let writesHeld: string | null = mode === "on" ? null : "observe";
  if (!writesHeld) for (const agent of ["intake", "v2"] as const) if ((await readSavAgentPause(requireDb(), agent)).level !== "running") writesHeld = `${agent}_paused`;
  let writes = 0, stopped = false;
  for (const row of page.results) {
    // The search filters; its rows are still checked, never trusted.
    const modifiedMs = Date.parse(row.properties.hs_lastmodifieddate ?? "");
    const stage = row.properties.hs_pipeline_stage ?? "";
    if (row.properties.hubspot_owner_id !== owner || row.properties.hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId || !SETUP_RELEASE_OPEN_STAGES.includes(stage)
      || !Number.isSafeInteger(modifiedMs)) continue;
    counts.found++;
    if (counts.examined >= MAX_EXAMINED || Date.now() + 20_000 > deadlineMs || retryAt !== undefined) { stopped = true; continue; }
    counts.examined++;
    // An unreadable dossier (contract, payload) is never released on a guess: counted, left to the team's own view.
    let facts: SetupReleaseFacts;
    try { facts = await readSetupReleaseFacts({ id: row.id, stage, modifiedMs }); } catch {
      skipped.facts_unreadable = (skipped.facts_unreadable ?? 0) + 1;
      continue;
    }
    const decision = decideSetupRelease(facts, clock().getTime());
    if (!decision.release) { skipped[decision.reason] = (skipped[decision.reason] ?? 0) + 1; continue; }
    if (writesHeld || writes >= SETUP_RELEASE_MAX_WRITES) {
      counts.wouldRelease++;
      if (stale.length < MAX_LISTED) stale.push({ ticketId: row.id, motive: decision.motive });
      console.info("sav_v2_setup_release", { status: "would_release", ticketId: row.id, motive: decision.motive, held: writesHeld ?? "write_cap" });
      continue;
    }
    writes++;
    const outcome = await releaseTicket({ ticketId: row.id, stage, owner, motive: decision.motive, request, now: clock, onRateLimit: holdUntil });
    if (outcome === "released") counts.released++;
    else if (outcome === "already_released") skipped.already_released = (skipped.already_released ?? 0) + 1;
    else if (outcome === "not_applied") counts.notApplied++;
    else if (outcome !== "rate_limited") counts.failed++;
    // Still open and owned by Setup after this pass: listed for the report.
    if (outcome !== "released" && outcome !== "already_released" && outcome !== "not_applied" && stale.length < MAX_LISTED) stale.push({ ticketId: row.id, motive: decision.motive });
  }
  const next = page.paging?.next?.after;
  const status = retryAt !== undefined ? "rate_limited" : stopped ? "partial" : "ok";
  const nextState: PassState = { v: 1, ...(stopped || retryAt !== undefined ? (state.after ? { after: state.after } : {}) : next ? { after: next } : {}),
    ...(retryAt !== undefined ? { retryAt: retryAt ?? undefined } : {}),
    last: { at: clock().toISOString(), mode, status, found: counts.found, released: counts.released, stale, skipped } };
  await finish(leaseAt, nextState, null, clock());
  console.info("sav_v2_setup_release", { status, mode, writesHeld, ...counts, skipped });
  return { status, mode, ...counts, writesHeld, skipped };
}
