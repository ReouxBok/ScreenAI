// V2 ticket states (local, OFF): the HubSpot side of the `ticket_stage` effect on the existing executor protocol. `dispatch` is the ONE write (PATCH of the ticket's
// pipeline stage, nothing else); `verify` is read-only (GET of the same ticket). The protocol around them (marker before the call, no second call from dispatched / acked /
// uncertain, verification only, five reads then a person) is `intake/executor.ts` + `intake/execution-store.ts`, not reimplemented here.
// Before writing, the ticket is read once: a ticket that left the V2 owner, or that is closed (for a « waiting » target), is NOT written (a named refusal that left nothing
// behind). HubSpot offers no conditional write, so the read-then-write gap is the residual limit, declared in the report. Anything unclear AFTER the PATCH may have applied:
// it stays uncertain and is only verified. The token comes from the injected environment and appears nowhere else.
import type { EffectAck, EffectIntent, ExecutorAdapters } from "../intake/execution-types";
import { caseHandoffStageEnabled, readCaseTicketStageConfig, verifyCaseTicketStage, type CaseTicketStageIntent } from "./customer-return";
import { ticketStageTarget } from "./case-ticket-stage";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";

const API = "https://api.hubapi.com";
const TIMEOUT_MS = 10_000;
const TICKET = /^[0-9]{1,30}$/;
/** Prefix of the typed refusal the driver recognises to take the effect back to `planned` (the proven no-send transition). */
export const TICKET_STAGE_NOT_APPLIED_PREFIX = "SAV_TICKET_STAGE_NOT_APPLIED_";
/** HTTP answers of HubSpot that mean the stage was not written (rejected before applying). Anything else after the PATCH may have applied. */
const REJECTED = new Set([400, 401, 403, 404, 409, 422, 429]);

export type CaseTicketStageDeps = Readonly<{ network: typeof fetch; env: () => Record<string, string | undefined> }>;
const fault = (code: string): never => { throw new Error(code); };
/** Only the exact string `high` adds the HIGH priority to the hand-over write. */
const handoffPriorityHigh = (env: Readonly<Record<string, string | undefined>>) => env.SAV_V2_HANDOFF_PRIORITY === "high";

/** The only requests this module may make. */
export function isTicketStageRequest(path: string, method: string): boolean {
  return (method === "GET" || method === "PATCH") && /^\/crm\/v3\/objects\/tickets\/[0-9]{1,30}$/.test(path);
}

export function createCaseTicketStageAdapters(deps: CaseTicketStageDeps): Pick<ExecutorAdapters, "dispatch" | "verify"> {
  async function call(method: "GET" | "PATCH", ticketId: string, signal: AbortSignal, body?: unknown, query: Record<string, string> = {}): Promise<Response> {
    const path = `/crm/v3/objects/tickets/${ticketId}`;
    if (!TICKET.test(ticketId) || !isTicketStageRequest(path, method)) return fault("SAV_TICKET_STAGE_REQUEST_FORBIDDEN");
    const token = deps.env().HUBSPOT_ACCESS_TOKEN;
    if (!token) return fault("SAV_TICKET_STAGE_TOKEN_MISSING");
    const url = new URL(path, API);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return deps.network(url.toString(), {
      method, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function json(response: Response): Promise<Record<string, unknown> | null> {
    try { const value = await response.json() as unknown; return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
  }
  const PROPERTIES = { properties: "hs_pipeline,hs_pipeline_stage,hubspot_owner_id", archived: "false" };
  async function readTicket(ticketId: string, signal: AbortSignal, withOwnerHistory = false) {
    const response = await call("GET", ticketId, signal, undefined, withOwnerHistory ? { ...PROPERTIES, propertiesWithHistory: "hubspot_owner_id" } : PROPERTIES);
    const body = response.status === 200 ? await json(response) : null;
    const properties = body?.properties as Record<string, unknown> | undefined;
    if (!body || body.id !== ticketId || !properties) return null;
    const text = (value: unknown) => typeof value === "string" && value ? value : null;
    return { pipeline: text(properties.hs_pipeline), stage: text(properties.hs_pipeline_stage), ownerId: text(properties.hubspot_owner_id),
      latestOwnerChange: withOwnerHistory ? latestOwnerChange(body) : null };
  }
  /** SAV-190: the ticket's latest owner change (one row at the latest date), or null when the history is absent, unreadable or ambiguous. */
  function latestOwnerChange(body: Record<string, unknown>): { at: number; value: string | null } | null {
    const history = (body.propertiesWithHistory as Record<string, unknown> | undefined)?.hubspot_owner_id;
    if (!Array.isArray(history) || !history.length) return null;
    const rows = history.map(row => {
      const item = row as Record<string, unknown> | null;
      return { at: typeof item?.timestamp === "string" ? Date.parse(item.timestamp) : NaN, value: typeof item?.value === "string" && item.value ? item.value : null };
    });
    if (rows.some(row => !Number.isFinite(row.at))) return null;
    const at = Math.max(...rows.map(row => row.at)), latest = rows.filter(row => row.at === at);
    return latest.length === 1 ? latest[0]! : null;
  }
  const plan = (intent: EffectIntent): CaseTicketStageIntent | null => {
    const target = ticketStageTarget(intent), stageId = intent.properties?.hs_pipeline_stage;
    return target && typeof intent.ticketId === "string" && typeof stageId === "string" && typeof intent.sourceMessageId === "string"
      ? { key: intent.key, target, stageId, ticketId: intent.ticketId, caseId: intent.sourceMessageId } : null;
  };

  return {
    async dispatch(intent: EffectIntent, signal: AbortSignal): Promise<EffectAck> {
      const stage = intent.kind === "ticket_stage" ? plan(intent) : null;
      if (!stage || typeof intent.expectedOwnerId !== "string") return fault("SAV_TICKET_STAGE_INTENT_INVALID");
      const config = readCaseTicketStageConfig(deps.env());
      if (config.mode !== "on") return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}STAGES_OFF`);
      // The stage sealed in the intent must still be the one the configuration names for this target: a configuration changed since the plan writes nothing.
      // SAV-92 (17/11): the hand-over writes V1's own « Nouveau » stage, under its own switch.
      if (stage.target === "handoff" && !caseHandoffStageEnabled(deps.env())) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}HANDOFF_STAGE_OFF`);
      const expectedStage = stage.target === "waiting_customer" ? config.waitingCustomer : stage.target === "closed" ? config.closed : SAV_HUBSPOT_SUPPORT.stages.new;
      if (stage.stageId !== expectedStage) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}STAGE_CONFIG_CHANGED`);
      // The last look at the ticket itself, before the only write.
      let current: Awaited<ReturnType<typeof readTicket>>;
      const since = stage.target === "handoff" && typeof intent.expectedOwnerSince === "string" ? Date.parse(intent.expectedOwnerSince) : null;
      if (since !== null && !Number.isFinite(since)) return fault("SAV_TICKET_STAGE_INTENT_INVALID");
      try { current = await readTicket(stage.ticketId, signal, since !== null); } catch (error) { if (error instanceof Error && error.message === "SAV_TICKET_STAGE_TOKEN_MISSING") throw error; current = null; }
      if (!current) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_UNREADABLE`);
      // Only a ticket of the Support pipeline is ever moved: a ticket of another pipeline (commercial...) owned by the same V2 owner gets no write.
      if (current.pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}PIPELINE_NOT_SUPPORT`);
      if (current.ownerId !== intent.expectedOwnerId) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}OWNER_CHANGED`);
      // SAV-190 (review Astra 04/12, point 2): the hand-back of a person's assignment is written only while THAT assignment is still the ticket's latest owner
      // change: a later one (a person giving the ticket again, its webhook missing) or an unreadable history writes nothing. The residual gap is this GET -> PATCH.
      if (since !== null && (current.latestOwnerChange?.at !== since || current.latestOwnerChange.value !== intent.expectedOwnerId)) {
        return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}OWNER_TRANSITION_CHANGED`);
      }
      if (stage.target === "waiting_customer" && current.stage === config.closed) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_CLOSED`);
      // SAV-92 (17/11): a closed ticket (stage 4, or the configured closed stage) is never reopened by a hand-over.
      if (stage.target === "handoff" && (current.stage === config.closed || current.stage === SAV_HUBSPOT_SUPPORT.stages.closed)) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_CLOSED`);
      // The hand-over is the only write that also clears the owner (empty value = no owner in HubSpot); every other target writes the stage alone.
      // Ugo (04/12, SAV-190): the hand-back of a person's assignment (`expectedOwnerSince`) NEVER touches the owner: HubSpot has no conditional write, so
      // clearing it could undo a person who takes the ticket between the read above and this PATCH. « Nouveau » (and the note) only.
      // Ugo (25/11): under `SAV_V2_HANDOFF_PRIORITY=high`, the hand-over also sets the ticket's priority to HIGH (V1's value at ticket creation). Off: unchanged.
      const properties = stage.target === "handoff"
        ? { hs_pipeline_stage: stage.stageId, ...(since === null ? { hubspot_owner_id: "" } : {}), ...(handoffPriorityHigh(deps.env()) ? { hs_ticket_priority: "HIGH" } : {}) }
        : { hs_pipeline_stage: stage.stageId };
      let response: Response;
      try {
        response = await call("PATCH", stage.ticketId, signal, { properties });
      } catch (error) {
        if (error instanceof Error && error.message === "SAV_TICKET_STAGE_TOKEN_MISSING") throw error;
        return fault("SAV_TICKET_STAGE_RESULT_UNKNOWN");
      }
      if (REJECTED.has(response.status)) return fault(`${TICKET_STAGE_NOT_APPLIED_PREFIX}HTTP_${response.status}`);
      const body = response.status === 200 ? await json(response) : null;
      if (!body || body.id !== stage.ticketId) return fault("SAV_TICKET_STAGE_RESULT_UNKNOWN");
      return { id: stage.ticketId };
    },

    async verify(intent: EffectIntent, _ack: EffectAck | null, _dispatchedAt: Date, signal: AbortSignal) {
      const stage = intent.kind === "ticket_stage" ? plan(intent) : null;
      if (!stage || typeof intent.expectedOwnerId !== "string") return fault("SAV_TICKET_STAGE_INTENT_INVALID");
      const row = await readTicket(stage.ticketId, signal);
      if (!row) return fault("SAV_TICKET_STAGE_VERIFY_UNAVAILABLE");
      // The stage asked AND the V2 owner kept: the rule of pole A. The state itself is the proof (a stage is not a unique mark), so « attributed » follows « confirmed ».
      // Ugo (04/12): a hand-back that kept the owner is confirmed by « Nouveau » alone (whoever owns the ticket now).
      const keptOwner = stage.target === "handoff" && typeof intent.expectedOwnerSince === "string";
      const verdict = verifyCaseTicketStage(stage, { stage: row.stage, ownerId: keptOwner ? null : row.ownerId }, intent.expectedOwnerId);
      if (verdict === "unreadable") return fault("SAV_TICKET_STAGE_VERIFY_UNAVAILABLE");
      const confirmed = verdict === "confirmed" && row.pipeline === SAV_HUBSPOT_SUPPORT.pipelineId;
      return { confirmed, attributed: confirmed, ...(confirmed ? { ack: { id: stage.ticketId } } : {}) };
    },
  };
}
