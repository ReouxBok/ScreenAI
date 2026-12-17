import { sql, type SQL } from "drizzle-orm";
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
  return `Dernier recours de l’agent de tri : ${reason}. L’équipe reprend, aucun envoi au client.${threadTicketId ? ` Ticket du fil : #${threadTicketId}.` : ""}`;
}

/** A sensitive mail (finance, cancellation) left to the team's choice without any HubSpot action this long gets the last resort too (Ugo 17/12). */
export const SAV_INTAKE_SENSITIVE_LAST_RESORT = "sensible : décision de l’équipe restée sans action HubSpot";
/** The stored analysis left a finance or cancellation mail to a person's choice (V1 « human_choice »). */
export function intakeSensitiveHumanChoice(payload: Pick<IntakeRuntimePayload, "plan"> | null | undefined) {
  const plan = payload?.plan;
  return plan?.progress.kind === "human_choice" && ["finance", "cancellation"].includes(plan.decision.classification);
}
/** V1 already routed the mail to its end (safe archive, noise, Sacha, Nathan, outside support): the routing audit's final step, confirmed or uncertain.
 * Such a mail never gets a last resort and is never counted as silent. */
export const intakeRoutingFinalSql = (messageId: SQL) => sql`exists(select 1 from public.audit_logs ra where ra.entity_type = 'sav_message'
  and ra.entity_id = (${messageId})::text and ra.actor_email = 'studio-intake' and ra.action in ('sav_intake_routing_confirmed', 'sav_intake_routing_uncertain'))`;

/** A customer mail still without any HubSpot action this long after its reception is counted and alerted (Ugo 17/12). */
export const SAV_INTAKE_NO_ACTION_AFTER_MS = 2 * 3_600_000;
/** Only the last 7 days are counted, newest first, read to the end (pages of 500, 20 pages at most: beyond, `truncated`). */
export const SAV_INTAKE_NO_ACTION_WINDOW_MS = 7 * 86_400_000;
const PAGE = 500, MAX_PAGES = 20;
type Row = { message_id: string; received_at: string | Date; payload: string | null };
export type IntakeWithoutHubspotAction = { count: number; oldestHours: number; messageIds: string[]; truncated: boolean };

/** Read only. The latest inbound mail of each open thread, inside the launch window and the last 7 days, received more than 2 h ago, with no
 * HubSpot effect confirmed FOR THIS MAIL (its own V1 execution, or a V2 effect triggered by it: `…:inbound:<gmail id>`; a reminder on the thread
 * does not count), no final routing step, no V1 « no ticket » decision and no completion outside the Studio. Ids and ages only. */
export async function countIntakeWithoutHubspotAction(db: ReturnType<typeof requireDb> = requireDb(), now = new Date()): Promise<IntakeWithoutHubspotAction> {
  const before = new Date(now.getTime() - SAV_INTAKE_NO_ACTION_AFTER_MS).toISOString(), since = new Date(now.getTime() - SAV_INTAKE_NO_ACTION_WINDOW_MS).toISOString();
  const handled = new Set(await listSavExternalCompletionMessageIds(db, false));
  const silent: Row[] = [];
  let cursor: { at: string; id: string } | null = null, truncated = false;
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) { truncated = true; break; }
    const after: SQL = cursor ? sql`and (least(m.received_at, m.created_at), m.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql``;
    const result = await db.execute(sql`select m.id as message_id, least(m.received_at, m.created_at) as received_at, r.payload_ciphertext as payload
      from sav.messages m join sav.threads t on t.id = m.thread_id
        join sav.sync_state l on l.key = 'sav-intake-launch:' || m.mailbox_id::text and l.status = 'intake_launch_v1'
        left join sav.intake_runs r on r.message_id = m.id and r.is_current
      where m.direction = 'inbound' and least(m.received_at, m.created_at) < ${before}::timestamptz and least(m.received_at, m.created_at) >= ${since}::timestamptz
        and t.status not in ('resolved', 'closed_no_action')
        and m.received_at > (l.cursor::jsonb->>'receivedAfter')::timestamptz and m.created_at > (l.cursor::jsonb->>'createdAfter')::timestamptz
        and m.id = (select n.id from sav.messages n where n.thread_id = m.thread_id and n.direction = 'inbound'
          order by least(n.received_at, n.created_at) desc, n.created_at desc, n.id desc limit 1)
        and not exists(select 1 from sav.intake_executions e join sav.intake_effects f on f.execution_id = e.id where e.message_id = m.id and f.state = 'confirmed')
        and not exists(select 1 from sav.case_effect_executions x join sav.intake_effects f on f.execution_id = x.id
          where f.state = 'confirmed' and x.reply_key like '%:inbound:' || m.gmail_message_id)
        and not ${intakeRoutingFinalSql(sql`m.id`)} ${after}
      order by least(m.received_at, m.created_at) desc, m.id desc limit ${PAGE}`);
    const rows = (Array.isArray(result) ? result : (result as { rows?: Row[] }).rows ?? []) as Row[];
    silent.push(...rows.filter(row => {
      if (handled.has(row.message_id)) return false;
      try { return row.payload ? decryptSavPayload<IntakeRuntimePayload>(row.payload).plan?.decision.disposition.kind !== "no_ticket" : true; }
      // An unreadable stored analysis is not proof of a decision: the mail stays counted.
      catch { return true; }
    }));
    if (rows.length < PAGE) break;
    const last = rows[rows.length - 1];
    cursor = { at: new Date(last.received_at).toISOString(), id: last.message_id };
  }
  const oldest = silent.at(-1);
  return { count: silent.length, oldestHours: oldest ? Math.floor((now.getTime() - new Date(oldest.received_at).getTime()) / 3_600_000) : 0,
    messageIds: silent.slice(0, 50).map(row => row.message_id), truncated };
}
