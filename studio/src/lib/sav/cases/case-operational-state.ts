import { readCaseClocks } from "./case-active-clock";
import { sql } from "drizzle-orm";
import type { requireDb } from "@/db";
import { decryptSavPayload } from "../crypto";
import { SAV_CASE_OWNERS, SAV_CASE_PHASES, SAV_CASE_ADMISSION_REASONS, SAV_CASE_AWAITING_V2_ATTRIBUTION,
  caseOwnerAllowsPhase, type CaseOwner, type CasePhase } from "./case-types";

export const operationalLabels = {
  processing: "En cours", waiting: "En attente du client", treated: "Traité par l’agent",
  team: "Passé à l’équipe", failed: "En panne",
} as const;
type State = keyof typeof operationalLabels;
export const operationalReasonLabels: Record<string, string> = {
  handoff_pending: "Remise à confirmer", awaiting_v2_attribution: "Attribution à Setup en attente",
  invalid_owner_phase: "Propriétaire et étape incohérents", closure_unconfirmed: "Clôture à vérifier",
  human_owner: "Ticket pris par un membre de l’équipe", handoff_confirmed: "Remise confirmée",
  blocked_technical: "Incident technique", blocked_reconcile: "Effet à vérifier", needs_review: "Revue nécessaire",
  technical_wait: "Nouvelle tentative attendue", deferred_budget: "Budget en attente", reconciling: "Effet en vérification",
  knowledge_missing: "Fiche manquante", decision_refused: "Décision refusée", no_progress: "Aucun progrès enregistré",
};
export type OperationalCase = { state: State; paused: boolean; reason: string | null; clock?: { activeMs: number | null; overdue: boolean; action: string | null } };
const handoffReasons = new Set<string>([...SAV_CASE_ADMISSION_REASONS, "decision_refused", "technical_exhausted", "knowledge_missing",
  "knowledge_conflict", "evidence_inaccessible", "diagnosis_out_of_tools", "repeated_failure", "explicit_human_request", "sensitive_request"]);
type Facts = { owner: string; phase: string; endedBy?: string; reason?: string; handoffConfirmed: boolean };

export function operationalCase(facts: Facts): OperationalCase {
  const { phase, owner } = facts, paused = owner === "system_hold";
  const result = (state: State, reason: string | null = null) => ({ state, reason, paused });
  if (!SAV_CASE_OWNERS.includes(owner as CaseOwner) || !SAV_CASE_PHASES.includes(phase as CasePhase)
    || !caseOwnerAllowsPhase(owner as CaseOwner, phase as CasePhase)) return result("failed", "invalid_owner_phase");
  if (phase === "human_owned") return result("team", "human_owner");
  if (phase === "handoff_pending") {
    if (facts.reason === SAV_CASE_AWAITING_V2_ATTRIBUTION) return result("processing", facts.reason);
    if (!facts.handoffConfirmed) return result("processing", "handoff_pending");
    return result("team", facts.reason && handoffReasons.has(facts.reason) ? facts.reason : "handoff_confirmed");
  }
  if (phase === "resolved" || phase === "closed_no_reply") {
    return facts.endedBy === phase ? result("treated", phase) : result("failed", "closure_unconfirmed");
  }
  if (phase === "awaiting_customer") return result("waiting");
  if (phase === "needs_review" || phase === "blocked_technical" || phase === "blocked_reconcile") return result("failed", phase);
  return result("processing", ["technical_wait", "deferred_budget", "reconciling"].includes(phase) ? phase : null);
}

type Reader = Pick<ReturnType<typeof requireDb>, "execute" | "select">;
type ProjectionRow = { id: string; phase: string; owner: string; payload: string; handoffConfirmed: boolean };
/** Match the exact handoff generation used by the stage writer. An old receipt
 * or a queued execution from the current generation cannot confirm delivery. */
export async function readOperationalCases(db: Reader, ids: string[], now = Date.now()) {
  const result = new Map<string, OperationalCase>();
  if (!ids.length) return result;
  const query = await db.execute<ProjectionRow>(sql`
    select c.id, c.owner, c.phase, c.payload_ciphertext as payload,
      exists(select 1 from sav.case_effect_executions x join sav.intake_effects f on f.execution_id=x.id
        where x.case_id=c.id and f.kind='ticket_stage' and f.state='confirmed' and f.confirmed_at is not null
        and x.reply_key='case-stage:' || c.id || ':handoff:handoff-v' || coalesce(
          (select max(e.case_version) from sav.case_events e where e.case_id=c.id and e.kind='owner_changed'),
          (select min(e.case_version) from sav.case_events e where e.case_id=c.id and
            e.kind=case when cardinality(c.thread_ids)=0 then 'crm_observed' else 'admission_decided' end)
        )) as "handoffConfirmed"
    from sav.cases c where c.id=any(${`{${ids.join(",")}}`}::uuid[])`);
  const rows = Array.isArray(query) ? query : (query as { rows: ProjectionRow[] }).rows;
  for (const row of rows) {
    const body = decryptSavPayload<{ handoff?: { reason?: string }; cycle?: { endedBy?: string } }>(row.payload);
    result.set(row.id, operationalCase({ ...row, reason: body.handoff?.reason, endedBy: body.cycle?.endedBy }));
  }
  await readCaseClocks(db, ids, result, now);
  return result;
}
