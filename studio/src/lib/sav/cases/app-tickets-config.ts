import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { savV2EntrySmartOn, unifiedCaseEntryOn } from "./smart-entry-switch";
import { threadlessReplySubject } from "./threadless-config";
import { smartAutonomyEnabled } from "./smart/smart-autonomy";

/*
 * SAV-138 (Ugo 25/11): HubSpot tickets created from the Limova app (no mail thread) are picked up by the existing reconcile pass (`app-tickets.ts`).
 *
 * `SAV_APP_TICKETS_MODE` (production only, `VERCEL_ENV=production`):
 *   - absent, empty or any other value: `off`. Strictly today's behaviour: not one extra HubSpot call, no row written.
 *   - `shadow`: each pass reads the new open unowned support tickets (bounded search), applies the category gate and records, per ticket, what it WOULD do
 *     (`sav.sync_state`, keys `sav-app-ticket.v1:shadow:<ticketId>`, readable through the admin MCP tool `app_tickets_report`). No owner change, no case,
 *     no model, no mail, no Slack.
 *   - `live`: same detection and gate, then the ticket is assigned to the Agent SAV owner (`SAV_V2_HUBSPOT_OWNER_ID`) ONCE and enters the existing threadless
 *     path (`startV2FromThreadlessTicket`). Live also needs `SAV_APP_TICKETS_SOURCE_TYPES`; without it the live pass does nothing.
 * `SAV_APP_TICKETS_SOURCE_TYPES`: comma-separated HubSpot `source_type` values the app's tickets carry (e.g. the value shadow shows for them). `EMAIL` (V1's
 *   tickets) is never accepted. Shadow ignores it (it records every non-mail source type, so Ugo can see which one the app uses).
 * `SAV_APP_TICKETS_LOOKBACK_MINUTES`: how far before its first run each mode looks (default 60, max 1440). Never a replay of old tickets.
 *
 * First mail (Ugo 25/11): in `live`, and ONLY for a case this path opened (its owner transition key starts with `hubspot-app-ticket:`, stored on the case's
 * ticket event), the smart brain may answer the ticket's first turn: the case is opened with the agent instead of `smart_no_thread`, and its first mail leaves
 * on a new Gmail thread from contact@ to the HubSpot contact (SAV-96's circuit), under the smart reply's own rights. Any other value of the mode: nothing sent.
 *
 * Category gate (Ugo 25/11, overrides the 19/11 rule for these two categories only): a ticket whose HubSpot category contains « Facturation » or
 * « Résiliation » is never touched: no assignment, no model, no Slack notice, no customer message; it stays with the team.
 */

type Env = Readonly<Record<string, string | undefined>>;
export type SavAppTicketsMode = "off" | "shadow" | "live";

export function savAppTicketsMode(env: Env = process.env): SavAppTicketsMode {
  if (env.VERCEL_ENV !== "production") return "off";
  const value = env.SAV_APP_TICKETS_MODE;
  if (value === "live" && unifiedCaseEntryOn(env)) return "shadow";
  return value === "shadow" || value === "live" ? value : "off";
}

const SOURCE_TYPE = /^[A-Z][A-Z0-9_]{0,39}$/;
export function savAppTicketsSourceTypes(env: Env = process.env): string[] {
  return [...new Set((env.SAV_APP_TICKETS_SOURCE_TYPES ?? "").split(",").map(value => value.trim()))]
    .filter(value => SOURCE_TYPE.test(value) && value !== SAV_HUBSPOT_SUPPORT.source);
}

/** The two categories that are never touched. HubSpot stores a multi-select as `a;b`. */
export const SAV_APP_TICKETS_GATED_CATEGORIES: readonly string[] = [SAV_HUBSPOT_SUPPORT.categories.billing, SAV_HUBSPOT_SUPPORT.categories.cancellation];
export function appTicketCategoryGated(categories: string | null | undefined): boolean {
  return (categories ?? "").split(";").map(value => value.trim()).some(value => SAV_APP_TICKETS_GATED_CATEGORIES.includes(value));
}

/** A HubSpot source type as recorded (never free text): the value itself when it looks like an enum, else `OTHER`; none: `NONE`. */
export const appTicketSourceLabel = (value: string | null | undefined) => !value ? "NONE" : SOURCE_TYPE.test(value) ? value : "OTHER";

/** The owner transition key prefix of a ticket this path assigned: the durable marker of an app ticket case. */
export const APP_TICKET_TRANSITION_PREFIX = "hubspot-app-ticket:";
export const isAppTicketTransition = (key: string | null | undefined) => typeof key === "string" && key.startsWith(APP_TICKET_TRANSITION_PREFIX);

/** Whether the smart brain may write the first mail of this ticket case NOW: an app ticket case, the mode `live`, the smart entry on. Read at every step. */
export const appTicketSmartFirstMail = (env: Env, ownerTransitionKey: string | null | undefined) =>
  isAppTicketTransition(ownerTransitionKey) && savAppTicketsMode(env) === "live" && savV2EntrySmartOn(env);

export const threadlessSmartFirstMail = (env: Env, ownerTransitionKey: string | undefined) =>
  Boolean(ownerTransitionKey) && (isAppTicketTransition(ownerTransitionKey) ? appTicketSmartFirstMail(env, ownerTransitionKey)
    : savV2EntrySmartOn(env) && smartAutonomyEnabled(env));

/** The first mail's subject: the ticket's own (one clean line, no « Re: », 200 characters at most), else « Votre demande Limova ». */
export const APP_TICKET_DEFAULT_SUBJECT = "Votre demande Limova";
export function appTicketReplySubject(subject: string | null | undefined): string {
  let line = (subject ?? "").replace(/[\p{Cc}\p{Cs}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  while (/^(?:re|fw|fwd|tr)\s*:/i.test(line)) line = line.replace(/^(?:re|fw|fwd|tr)\s*:\s*/i, "");
  // At most 200 UTF-16 units (the send check's limit), cut between characters: never half an emoji.
  let cut = "";
  for (const character of line) { if (cut.length + character.length > 200) break; cut += character; }
  return cut.trim() || APP_TICKET_DEFAULT_SUBJECT;
}

/** The subject a first mail of this stored ticket must carry: an app ticket case's own (above), any other ticket's SAV-96 Access subject, unchanged. */
export const threadlessExpectedReplySubject = (stored: Readonly<{ ownerTransitionKey: string; source: Readonly<{ ticketId: string; subject: string }> }>) =>
  isAppTicketTransition(stored.ownerTransitionKey) ? appTicketReplySubject(stored.source.subject) : threadlessReplySubject(stored.source.ticketId);
