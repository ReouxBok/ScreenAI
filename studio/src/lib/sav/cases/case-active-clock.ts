import { sql } from "drizzle-orm";
import type { requireDb } from "@/db";
import { decryptSavPayload } from "../crypto";
import { readSavAgentPause } from "../intake/agent-pause";
import type { CaseInvestigationWaitReason } from "./investigation-runner";
import type { OperationalCase } from "./case-operational-state";

const hour = 3_600_000;
type Window = { start: number; end: number };
export const waitActions: Record<CaseInvestigationWaitReason, string> = {
  deferred_budget: "Attendre la prochaine période de budget", case_budget: "Vérifier le budget du dossier",
  technical_wait: "Vérifier la prochaine tentative", usage_uncertain: "Vérifier le reçu de consommation",
  technical_exhausted: "Examiner la panne technique", paused: "Attendre la reprise",
  decision_refused: "Lire le motif du refus", context_invalid: "Vérifier le contexte disponible",
  knowledge_request_invalid: "Vérifier la demande de connaissance", knowledge_changed: "Relire les fiches à jour",
};

/** Pauses may overlap across intake, V2 and the case itself. Charge their union once. */
export function activeMilliseconds(since: number, now: number, windows: readonly Window[]) {
  let cursor = since, active = 0;
  for (const window of [...windows].sort((a, b) => a.start - b.start)) {
    if (window.end <= cursor || window.start >= now) continue;
    active += Math.max(0, window.start - cursor);
    cursor = Math.max(cursor, Math.min(now, window.end));
  }
  return active + Math.max(0, now - cursor);
}
type Clock = { activeMs: number | null; overdue: boolean; action: string | null };
export function caseClock(current: OperationalCase, since: number, now: number, windows: Window[], reliable: boolean, wait?: string): OperationalCase & { clock: Clock } {
  const activeMs = reliable ? activeMilliseconds(since, now, windows) : null;
  const overdue = activeMs !== null && activeMs >= hour && current.state === "processing";
  const action = wait && Object.hasOwn(waitActions, wait) ? waitActions[wait as CaseInvestigationWaitReason] : null;
  return { ...current, ...(overdue ? { state: "failed" as const, reason: wait ?? current.reason ?? "no_progress" } : {}),
    clock: { activeMs, overdue, action } };
}

type Reader = Pick<ReturnType<typeof requireDb>, "execute" | "select">;
type Transition = { agent: string; at: string; previous: string; next: string };
type OwnerEvent = { at: string; payload: string };
type CaseTime = { id: string; since: string; held: boolean; owners: OwnerEvent[]; observations: OwnerEvent[] };
const millis = (at: string) => new Date(at).getTime();
const levels = ["running", "actions_paused", "fully_paused"];

export async function readCaseClocks(db: Reader, ids: string[], states: Map<string, OperationalCase>, now: number) {
  const caseTimes = await db.execute<CaseTime>(sql`
    select c.id, c.owner='system_hold' as held, greatest(c.created_at,
      (select max(e.created_at) from sav.case_events e where e.case_id=c.id and e.kind in ('inbound_confirmed','outbound_observed')),
      (select max(f.confirmed_at) from sav.case_effect_executions x join sav.intake_effects f on f.execution_id=x.id
        where x.case_id=c.id and f.state='confirmed')
    )::text as since,
    coalesce((select json_agg(json_build_object('at',e.created_at,'payload',e.payload_ciphertext) order by e.case_version)
      from sav.case_events e where e.case_id=c.id and e.kind='owner_changed'),'[]') as owners,
    coalesce((select json_agg(json_build_object('at',e.created_at,'payload',e.payload_ciphertext) order by e.case_version)
      from sav.case_events e where e.case_id=c.id and e.kind='observation_recorded'
      and e.dedupe_key like 'observation:%' and e.created_at >= c.created_at),'[]') as observations
    from sav.cases c where c.id=any(${`{${ids.join(",")}}`}::uuid[])`);
  const transitions = await db.execute<Transition>(sql`
    select entity_id as agent, created_at::text as at, technical_metadata->>'previousLevel' as previous, technical_metadata->>'nextLevel' as next
    from public.audit_logs where action='sav_agent_pause_set' and entity_type='sav_agent_pause' and entity_id in ('intake','v2')
    order by created_at,id limit 10001`);
  const records = <T>(query: unknown): T[] => Array.isArray(query) ? query : (query as { rows: T[] }).rows;
  const global: Window[] = [];
  let reliable = records<Transition>(transitions).length <= 10000;
  let globallyPaused = false;
  for (const agent of ["intake", "v2"] as const) {
    const current = await readSavAgentPause(db, agent);
    let level = "running", start = 0;
    for (const change of records<Transition>(transitions).filter(t => t.agent === agent)) {
      if (change.previous !== level || !levels.includes(change.next)) reliable = false;
      if (level !== "running") global.push({ start, end: millis(change.at) });
      start = millis(change.at);
      level = change.next;
    }
    if (level !== "running") global.push({ start, end: now });
    if (current.level !== "running") globallyPaused = true;
    if (current.invalid || current.level !== level) reliable = false;
  }
  for (const row of records<CaseTime>(caseTimes)) {
    const state = states.get(row.id);
    if (!state) continue;
    const windows = [...global];
    let heldSince: number | null = null, known = reliable, since = millis(row.since);
    for (const event of row.owners) {
      const { detail } = decryptSavPayload<{ detail?: { from?: string; to?: string } }>(event.payload);
      const at = millis(event.at);
      if (!detail?.from || !detail.to) { known = false; continue; }
      if (detail.from === "system_hold") {
        if (heldSince === null) known = false;
        else windows.push({ start: heldSince, end: at });
        heldSince = null;
      } else if (detail.to === "system_hold") heldSince = at;
      else since = Math.max(since, at);
    }
    if (heldSince !== null) windows.push({ start: heldSince, end: now });
    if (row.held !== (heldSince !== null)) known = false;
    let wait: { reason?: string; since?: string } | undefined;
    let lastDecision: string | undefined;
    for (const event of row.observations) {
      const { detail } = decryptSavPayload<{ detail?: { applied?: boolean; record?: {
        kind?: string; inputKey?: string; decision?: { validation?: { outcome?: string; decision?: unknown } };
        progress?: { waiting?: typeof wait };
      } } }>(event.payload);
      const record = detail?.record;
      wait = record?.progress?.waiting;
      const validation = record?.decision?.validation;
      if (!detail?.applied || record?.kind !== "sav-case-investigation.v1" || !record.inputKey
        || validation?.outcome !== "accepted" || !validation.decision) continue;
      const decision = JSON.stringify([record.inputKey, validation.decision]);
      if (decision !== lastDecision) since = Math.max(since, millis(event.at));
      lastDecision = decision;
    }
    const reason = wait?.since && millis(wait.since) >= since && wait.reason && Object.hasOwn(waitActions, wait.reason) ? wait.reason : undefined;
    states.set(row.id, caseClock({ ...state, paused: state.paused || globallyPaused }, since, now, windows, known, reason));
  }
}
