import { sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { listSavExternalCompletionMessageIds } from "../external-completion";
import { decryptSavPayload } from "../crypto";
import type { IntakeRuntimePayload } from "./runtime-contract";

/** SAV-242 (`SAV_INTAKE_NO_SILENT_END=on`): journal kind of the ONE last-resort claim of a mail (whatever its version). */
export const SAV_INTAKE_LAST_RESORT_KIND = "last_resort_claimed";
/** Dead ends lifted once by the last resort, with the reason written in the team's note. `source_invalid` and `deterministic_block` stay blocked:
 * their input cannot carry even a team ticket (invalid address, invalid input). */
export const SAV_INTAKE_LAST_RESORT_REASONS: Readonly<Record<string, string>> = {
  rescue_failed: "analyse automatique impossible, même après la reprise",
  attempts_exhausted: "analyse automatique impossible, tentatives épuisées",
  private_resource_unavailable: "texte d’avertissement HubSpot indisponible",
  forwarded_origin_unverified: "origine du mail relayé non vérifiée",
  other_evidence_unavailable: "preuve du classement « Autre » indisponible",
};
/** The team's note of a last resort: the real reason, and the thread's ticket when the Studio knows one (never customer text). */
export function intakeLastResortNote(reason: string, threadTicketId: string | null | undefined) {
  return `Dernier recours de l’agent de tri : ${reason}. Ticket créé pour l’équipe, aucun envoi au client.${threadTicketId ? ` Ticket du fil : #${threadTicketId}.` : ""}`;
}

/** A customer mail still without any HubSpot action this long after its reception is counted and alerted (Ugo 17/12). */
export const SAV_INTAKE_NO_ACTION_AFTER_MS = 2 * 3_600_000;
type Row = { message_id: string; received_at: string | Date; payload: string | null };
export type IntakeWithoutHubspotAction = { count: number; oldestHours: number; messageIds: string[]; truncated: boolean };

/** Read only. The latest inbound mail of each open thread, inside the launch window, received more than 2 h ago, with no HubSpot effect confirmed
 * after its reception by V1 or by a V2 case of its thread, no V1 « no ticket » decision (noise, thanks, outside support) and no completion outside
 * the Studio. Ids and ages only. */
export async function countIntakeWithoutHubspotAction(db: ReturnType<typeof requireDb> = requireDb(), now = new Date(), limit = 500): Promise<IntakeWithoutHubspotAction> {
  const before = new Date(now.getTime() - SAV_INTAKE_NO_ACTION_AFTER_MS).toISOString();
  const handled = new Set(await listSavExternalCompletionMessageIds(db, false));
  const result = await db.execute(sql`select m.id as message_id, least(m.received_at, m.created_at) as received_at, r.payload_ciphertext as payload
    from sav.messages m join sav.threads t on t.id = m.thread_id
      join sav.sync_state l on l.key = 'sav-intake-launch:' || m.mailbox_id::text and l.status = 'intake_launch_v1'
      left join sav.intake_runs r on r.message_id = m.id and r.is_current
    where m.direction = 'inbound' and least(m.received_at, m.created_at) < ${before}::timestamptz and t.status not in ('resolved', 'closed_no_action')
      and m.received_at > (l.cursor::jsonb->>'receivedAfter')::timestamptz and m.created_at > (l.cursor::jsonb->>'createdAfter')::timestamptz
      and m.id = (select n.id from sav.messages n where n.thread_id = m.thread_id and n.direction = 'inbound'
        order by least(n.received_at, n.created_at) desc, n.created_at desc, n.id desc limit 1)
      and not exists(select 1 from sav.intake_executions e join sav.intake_effects f on f.execution_id = e.id
        where e.thread_id = t.id and f.state = 'confirmed' and f.confirmed_at >= least(m.received_at, m.created_at))
      and not exists(select 1 from sav.case_effect_executions x join sav.cases c on c.id = x.case_id join sav.intake_effects f on f.execution_id = x.id
        where t.id = any(c.thread_ids) and f.state = 'confirmed' and f.confirmed_at >= least(m.received_at, m.created_at))
    order by least(m.received_at, m.created_at) asc, m.id asc limit ${Math.max(1, Math.min(1000, limit)) + 1}`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: Row[] }).rows ?? []) as Row[];
  const silent = rows.slice(0, limit).filter(row => {
    if (handled.has(row.message_id)) return false;
    try { return row.payload ? decryptSavPayload<IntakeRuntimePayload>(row.payload).plan?.decision.disposition.kind !== "no_ticket" : true; }
    catch { return true; }
  });
  const oldest = silent[0] ? Math.floor((now.getTime() - new Date(silent[0].received_at).getTime()) / 3_600_000) : 0;
  return { count: silent.length, oldestHours: oldest, messageIds: silent.slice(0, 50).map(row => row.message_id), truncated: rows.length > limit };
}
