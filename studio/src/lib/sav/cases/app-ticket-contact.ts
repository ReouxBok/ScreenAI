import { z } from "zod";
import { requestSavHubspot } from "../hubspot-transport";
import { appTicketsEmailProperties } from "./app-tickets-config";

/*
 * SAV-233 (Ugo 14/12), behind `SAV_APP_TICKETS_UNIFIED=on`: the contact of a HubSpot ticket that has no mail (an app ticket, or a ticket a person assigned to
 * Setup). App tickets are always customers: no Sacha / Nathan / noise sorting here.
 *   a) `contact_associated`: the ticket has exactly one associated contact.
 *   b) `contact_found_by_email`: no associated contact, ONE distinct address in the configured ticket properties, then the ticket's subject and description
 *      (Ugo 15/12: the app writes it there; format regex only, limova.ai addresses ignored), exactly ONE existing contact with that exact email.
 *      The caller may associate them (`associateAppTicketContact`); a contact is never created.
 *   c) `contact_not_found`: one address, no existing contact.
 *   d) `contact_ambiguous`: several associated contacts, several addresses, or several contacts for the address.
 *   e) `contact_missing`: no associated contact and no address (or no property configured).
 * Only reads, except `associateAppTicketContact`. The address itself is never returned to a report (outcome and property name only).
 */

export type AppTicketContactOutcome = "contact_associated" | "contact_found_by_email" | "contact_not_found" | "contact_ambiguous" | "contact_missing";
export const APP_TICKET_CONTACT_CASE: Readonly<Record<AppTicketContactOutcome, "a" | "b" | "c" | "d" | "e">> = {
  contact_associated: "a", contact_found_by_email: "b", contact_not_found: "c", contact_ambiguous: "d", contact_missing: "e",
};
/** `email`: the address read (rules b and c), for the caller only; never written to a row or a report. */
export type AppTicketContact = Readonly<{ outcome: AppTicketContactOutcome; contactId?: string; property?: string; email?: string }>;
export type AppTicketHubspotCall = (path: string, method: "GET" | "POST" | "PUT" | "PATCH", body?: unknown) => Promise<unknown>;

const CRM_ID = z.union([z.string().regex(/^\d{1,30}$/), z.number().int().nonnegative().transform(String)]);
const associationsSchema = z.object({ results: z.array(z.object({ toObjectId: CRM_ID })), paging: z.object({ next: z.unknown().optional() }).optional() });
const ticketSchema = z.object({ id: z.string(), properties: z.record(z.string(), z.string().nullish()) });
/** The ticket's own text fields read after the configured properties, in this order (Ugo 15/12: subject, then description). */
export const APP_TICKET_TEXT_PROPERTIES = ["subject", "content"] as const;
const TEXT_SCAN_LIMIT = 20_000;
// An address FORMAT only (never an intent): local part, @, a dotted domain. Each match is validated again below.
const ADDRESS_IN_TEXT = /[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,24}/gi;
const OWN_DOMAIN = /(^|\.)limova\.ai$/;
const searchSchema = z.object({ total: z.number().int().nonnegative().optional(), results: z.array(z.object({
  id: z.string().regex(/^\d{1,30}$/), archived: z.boolean().optional(), properties: z.object({ email: z.string().max(254).nullish() }),
})) });
const address = z.email().max(254);

const normalized = (value: string | null | undefined) => {
  const parsed = address.safeParse((value ?? "").trim().toLowerCase());
  return parsed.success ? parsed.data : null;
};

/** The distinct addresses written in a text field (HTML or plain), in order, each validated as an address. */
function addressesIn(text: string | null | undefined): string[] {
  const matches = (text ?? "").slice(0, TEXT_SCAN_LIMIT).match(ADDRESS_IN_TEXT) ?? [];
  return [...new Set(matches.map(value => normalized(value)).filter((value): value is string => Boolean(value)))];
}

/**
 * `text: false` (Astra review 15/12, a ticket a PERSON assigned to Setup): only the configured properties are read, never the subject or the description,
 * as before the 15/12 change (an address quoted in the text may be a third party's). App tickets keep reading the text (Ugo 15/12).
 */
export async function findAppTicketContact(ticketId: string, env: Readonly<Record<string, string | undefined>>, call: AppTicketHubspotCall,
  options: Readonly<{ text?: boolean }> = {}): Promise<AppTicketContact> {
  const associated = associationsSchema.parse(await call(`/crm/v4/objects/tickets/${ticketId}/associations/contacts?limit=2`, "GET"));
  const ids = [...new Set(associated.results.map(row => row.toObjectId))];
  if (associated.paging?.next || ids.length > 1) return { outcome: "contact_ambiguous" };
  if (ids.length === 1) return { outcome: "contact_associated", contactId: ids[0]! };

  const properties = appTicketsEmailProperties(env);
  const text = options.text ?? true;
  if (!text && !properties.length) return { outcome: "contact_missing" };
  const read = text ? [...properties, ...APP_TICKET_TEXT_PROPERTIES.filter(name => !properties.includes(name))] : properties;
  const ticket = ticketSchema.parse(await call(`/crm/v3/objects/tickets/${ticketId}?properties=${read.join(",")}`, "GET"));
  if (ticket.id !== ticketId) throw Error("SAV_APP_TICKET_CONTACT_MISMATCH");
  const fromProperties = properties.map(property => ({ property, email: normalized(ticket.properties[property]) }));
  const fromText = !text ? [] : APP_TICKET_TEXT_PROPERTIES.flatMap(property => addressesIn(ticket.properties[property]).map(email => ({ property, email })));
  const found = !text ? fromProperties.filter(row => row.email)
    : [...fromProperties, ...fromText].filter(row => row.email && !OWN_DOMAIN.test(row.email.slice(row.email.lastIndexOf("@") + 1)));
  const addresses = [...new Set(found.map(row => row.email!))];
  if (!addresses.length) return { outcome: "contact_missing" };
  if (addresses.length > 1) return { outcome: "contact_ambiguous" };
  const email = addresses[0]!, property = found[0]!.property;

  const search = await findAppContactByEmail(email, call);
  if (search.outcome === "ambiguous") return { outcome: "contact_ambiguous", property };
  return search.outcome === "found" ? { outcome: "contact_found_by_email", contactId: search.contactId, property, email } : { outcome: "contact_not_found", property, email };
}

/** The EXISTING contact whose own email is exactly this address: one, none, or several. Never creates one. Throws when HubSpot cannot be read. */
export async function findAppContactByEmail(email: string, call: AppTicketHubspotCall): Promise<{ outcome: "found"; contactId: string } | { outcome: "none" | "ambiguous" }> {
  const search = searchSchema.parse(await call("/crm/v3/objects/contacts/search", "POST", {
    filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }], properties: ["email"], limit: 2,
  }));
  // The search is checked, never trusted: only a live contact whose own email is exactly this address counts.
  const exact = [...new Set(search.results.filter(row => !row.archived && normalized(row.properties.email) === email).map(row => row.id))];
  if (exact.length > 1 || (search.total ?? 0) > 1) return { outcome: "ambiguous" };
  return exact.length === 1 ? { outcome: "found", contactId: exact[0]! } : { outcome: "none" };
}

/** SAV-233 point 3: the distinct addresses written in a text (address format only), limova.ai ones ignored. */
export const appTicketAddressesIn = (text: string | null | undefined) =>
  addressesIn(text).filter(email => !OWN_DOMAIN.test(email.slice(email.lastIndexOf("@") + 1)));

/** Rule b: the ticket ↔ the ONE existing contact found (HubSpot default association). Idempotent on HubSpot's side; never creates a contact. */
export async function associateAppTicketContact(ticketId: string, contactId: string, call: AppTicketHubspotCall) {
  await call(`/crm/v4/objects/tickets/${ticketId}/associations/default/contacts/${contactId}`, "PUT");
}

/** The HubSpot port of this module with the service token (20 s per call, the transport's own read retries). */
export function appTicketHubspotCall(env: Readonly<Record<string, string | undefined>>): AppTicketHubspotCall {
  return (path, method, body) => requestSavHubspot<unknown>(path, {
    method, cache: "no-store", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, Accept: "application/json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, status => `HUBSPOT_HTTP_${status}`);
}
