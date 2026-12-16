import { describe, expect, it, vi } from "vitest";
import { APP_TICKET_CONTACT_CASE, associateAppTicketContact, findAppTicketContact, type AppTicketHubspotCall } from "./app-ticket-contact";
import { appTicketsCatchupSince, appTicketsEmailProperties, appTicketsUnifiedOn, savAppTicketsMode } from "./app-tickets-config";

/*
 * SAV-233 (Ugo 14/12): the contact rule a–e of a ticket without mail. FICTIONAL HubSpot (addresses under example.invalid); every call is recorded.
 */
const TICKET = "4401";
const ENV = { SAV_APP_TICKETS_EMAIL_PROPERTIES: "app_user_email" };

function crm(input: { associated?: string[]; properties?: Record<string, string | null>; contacts?: { id: string; email: string; archived?: boolean }[]; total?: number }) {
  const call = vi.fn<AppTicketHubspotCall>(async (path, method) => {
    if (path === `/crm/v4/objects/tickets/${TICKET}/associations/contacts?limit=2`) return { results: (input.associated ?? []).map(toObjectId => ({ toObjectId })) };
    if (path.startsWith(`/crm/v3/objects/tickets/${TICKET}?properties=`)) return { id: TICKET, properties: input.properties ?? {} };
    if (path === "/crm/v3/objects/contacts/search" && method === "POST") {
      const rows = (input.contacts ?? []).map(row => ({ id: row.id, archived: row.archived, properties: { email: row.email } }));
      return { total: input.total ?? rows.length, results: rows };
    }
    if (method === "PUT") return {};
    throw Error(`UNEXPECTED_SYNTHETIC_PATH ${path}`);
  });
  return call;
}
const writes = (call: ReturnType<typeof crm>) => call.mock.calls.filter(([, method]) => method === "PUT");

describe("contact rule a–e", () => {
  it("a) one associated contact: taken as it is, no property read, no search", async () => {
    const call = crm({ associated: ["901"] });
    expect(await findAppTicketContact(TICKET, ENV, call)).toEqual({ outcome: "contact_associated", contactId: "901" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("b) no contact, one address, exactly one existing contact: found (the caller associates it), nothing written here", async () => {
    const call = crm({ properties: { app_user_email: " Client.Fictif@Example.invalid " }, contacts: [{ id: "902", email: "client.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, ENV, call)).toEqual({ outcome: "contact_found_by_email", contactId: "902", property: "app_user_email", email: "client.fictif@example.invalid" });
    const search = call.mock.calls.find(([path]) => path === "/crm/v3/objects/contacts/search")![2] as { filterGroups: { filters: unknown[] }[] };
    expect(search.filterGroups[0]!.filters).toEqual([{ propertyName: "email", operator: "EQ", value: "client.fictif@example.invalid" }]);
    expect(writes(call)).toEqual([]);
  });
  it("c) one address, no existing contact (an archived one or another address does not count): not found, never created", async () => {
    for (const contacts of [[], [{ id: "903", email: "client.fictif@example.invalid", archived: true }], [{ id: "904", email: "autre@example.invalid" }]]) {
      const call = crm({ properties: { app_user_email: "client.fictif@example.invalid" }, contacts });
      expect(await findAppTicketContact(TICKET, ENV, call)).toEqual({ outcome: "contact_not_found", property: "app_user_email", email: "client.fictif@example.invalid" });
      expect(writes(call)).toEqual([]);
    }
  });
  it("d) several associated contacts, several contacts for the address, or several addresses: ambiguous", async () => {
    expect((await findAppTicketContact(TICKET, ENV, crm({ associated: ["1", "2"] }))).outcome).toBe("contact_ambiguous");
    expect((await findAppTicketContact(TICKET, ENV, crm({ properties: { app_user_email: "a@example.invalid" },
      contacts: [{ id: "905", email: "a@example.invalid" }, { id: "906", email: "a@example.invalid" }] }))).outcome).toBe("contact_ambiguous");
    expect((await findAppTicketContact(TICKET, ENV, crm({ properties: { app_user_email: "a@example.invalid" }, contacts: [{ id: "905", email: "a@example.invalid" }], total: 2 }))).outcome)
      .toBe("contact_ambiguous");
    expect((await findAppTicketContact(TICKET, { SAV_APP_TICKETS_EMAIL_PROPERTIES: "p1,p2" },
      crm({ properties: { p1: "a@example.invalid", p2: "b@example.invalid" } }))).outcome).toBe("contact_ambiguous");
  });
  it("e) no contact and no address (empty, invalid, or an unlisted property): missing; no search", async () => {
    for (const [env, properties] of [[ENV, {}], [ENV, { app_user_email: "pas une adresse" }], [{}, { app_user_email: "a@example.invalid" }]] as const) {
      const call = crm({ properties: { ...properties } });
      expect(await findAppTicketContact(TICKET, env, call)).toEqual({ outcome: "contact_missing" });
      expect(call.mock.calls.some(([path]) => path.includes("/contacts/search"))).toBe(false);
    }
  });
  it("the same address in two properties is one address", async () => {
    const call = crm({ properties: { p1: "a@example.invalid", p2: "A@example.invalid" }, contacts: [{ id: "907", email: "a@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, { SAV_APP_TICKETS_EMAIL_PROPERTIES: "p1,p2" }, call)).toMatchObject({ outcome: "contact_found_by_email", contactId: "907" });
  });
  it("b) from the subject, then the description (Ugo 15/12): one distinct address, limova.ai ignored, HTML tolerated", async () => {
    const subject = crm({ properties: { subject: "Accès bloqué pour Client.Fictif@Example.invalid", content: "<p>Écrire à <a href=\"mailto:client.fictif@example.invalid\">client.fictif@example.invalid</a> ou support@limova.ai</p>" },
      contacts: [{ id: "910", email: "client.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, {}, subject)).toEqual({ outcome: "contact_found_by_email", contactId: "910", property: "subject", email: "client.fictif@example.invalid" });
    const content = crm({ properties: { subject: "Problème d'accès", content: "Mon adresse : client.fictif@example.invalid. Merci (équipe : agent@app.limova.ai)" },
      contacts: [{ id: "911", email: "client.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, {}, content)).toEqual({ outcome: "contact_found_by_email", contactId: "911", property: "content", email: "client.fictif@example.invalid" });
    expect(writes(content)).toEqual([]);
  });
  it("c/d/e) from the text: no existing contact → not found; two distinct addresses → ambiguous, no search; only limova.ai or none → missing", async () => {
    expect(await findAppTicketContact(TICKET, {}, crm({ properties: { content: "client.fictif@example.invalid" } }))).toEqual({ outcome: "contact_not_found", property: "content", email: "client.fictif@example.invalid" });
    const two = crm({ properties: { subject: "a@example.invalid", content: "b@example.invalid" } });
    expect(await findAppTicketContact(TICKET, {}, two)).toEqual({ outcome: "contact_ambiguous" });
    expect(two.mock.calls.some(([path]) => path.includes("/contacts/search"))).toBe(false);
    const cases: Record<string, string>[] = [{ subject: "support@limova.ai", content: "contact@LIMOVA.AI" }, { subject: "Sans adresse", content: "pas@ une adresse" }, {}];
    for (const properties of cases) {
      expect(await findAppTicketContact(TICKET, {}, crm({ properties }))).toEqual({ outcome: "contact_missing" });
    }
  });
  it("`text: false` (a ticket a person assigned): the configured properties only, never the subject or the description (as before 15/12)", async () => {
    const third = { subject: "Pour tiers.fictif@example.invalid", content: "Écrire à tiers.fictif@example.invalid" };
    const onlyText = crm({ properties: { ...third, app_user_email: null }, contacts: [{ id: "913", email: "tiers.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, ENV, onlyText, { text: false })).toEqual({ outcome: "contact_missing" });
    expect(onlyText.mock.calls.some(([path]) => path.includes("/contacts/search"))).toBe(false);
    expect(onlyText.mock.calls.find(([path]) => path.includes("?properties="))![0]).toBe(`/crm/v3/objects/tickets/${TICKET}?properties=app_user_email`);
    // No property configured: no ticket read at all.
    const none = crm({ properties: third });
    expect(await findAppTicketContact(TICKET, {}, none, { text: false })).toEqual({ outcome: "contact_missing" });
    expect(none).toHaveBeenCalledTimes(1);
    // The property still counts, the text never adds a second address.
    const property = crm({ properties: { ...third, app_user_email: "client.fictif@example.invalid" }, contacts: [{ id: "914", email: "client.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, ENV, property, { text: false })).toEqual({ outcome: "contact_found_by_email", contactId: "914", property: "app_user_email", email: "client.fictif@example.invalid" });
  });
  it("a long description (beyond the old 2 000 characters) is read, not refused", async () => {
    const call = crm({ properties: { content: `${"x ".repeat(5_000)} client.fictif@example.invalid` }, contacts: [{ id: "912", email: "client.fictif@example.invalid" }] });
    expect(await findAppTicketContact(TICKET, {}, call)).toMatchObject({ outcome: "contact_found_by_email", contactId: "912" });
  });
  it("a HubSpot read that fails throws (the caller retries later), never guesses", async () => {
    await expect(findAppTicketContact(TICKET, ENV, async () => { throw Error("HUBSPOT_HTTP_503"); })).rejects.toThrow("HUBSPOT_HTTP_503");
  });
  it("the association is the HubSpot default ticket → contact one, nothing else", async () => {
    const call = crm({});
    await associateAppTicketContact(TICKET, "902", call);
    expect(call.mock.calls).toEqual([[`/crm/v4/objects/tickets/${TICKET}/associations/default/contacts/902`, "PUT"]]);
  });
  it("maps each outcome to its letter for the report", () => {
    expect(APP_TICKET_CONTACT_CASE).toEqual({ contact_associated: "a", contact_found_by_email: "b", contact_not_found: "c", contact_ambiguous: "d", contact_missing: "e" });
  });
});

describe("settings", () => {
  const PROD = { VERCEL_ENV: "production", SAV_APP_TICKETS_MODE: "live", SAV_V2_UNIFIED_ENTRY: "on" };
  it("SAV_APP_TICKETS_UNIFIED: only `on` keeps live under the unified entry; off, live is read as shadow (main)", () => {
    expect(savAppTicketsMode(PROD)).toBe("shadow");
    for (const value of ["", "ON", "true", "live"]) expect(savAppTicketsMode({ ...PROD, SAV_APP_TICKETS_UNIFIED: value })).toBe("shadow");
    expect(savAppTicketsMode({ ...PROD, SAV_APP_TICKETS_UNIFIED: "on" })).toBe("live");
    expect(savAppTicketsMode({ ...PROD, SAV_APP_TICKETS_MODE: "shadow", SAV_APP_TICKETS_UNIFIED: "on" })).toBe("shadow");
    expect(savAppTicketsMode({ ...PROD, SAV_APP_TICKETS_MODE: "", SAV_APP_TICKETS_UNIFIED: "on" })).toBe("off");
    expect(appTicketsUnifiedOn({ SAV_APP_TICKETS_UNIFIED: "on" })).toBe(true);
  });
  it("email properties: HubSpot internal names only, deduplicated, five at most", () => {
    expect(appTicketsEmailProperties({ SAV_APP_TICKETS_EMAIL_PROPERTIES: " App_Email ,bad name,app_email,x1,x2,x3,x4,x5" })).toEqual(["app_email", "x1", "x2", "x3", "x4"]);
    expect(appTicketsEmailProperties({})).toEqual([]);
  });
  it("catch-up: a valid past date 14 days back at most; anything else means new tickets only", () => {
    const now = Date.parse("2026-12-14T16:00:00.000Z");
    expect(appTicketsCatchupSince({ SAV_APP_TICKETS_CATCHUP_SINCE: "2026-12-11" }, now)).toBe(Date.parse("2026-12-11"));
    expect(appTicketsCatchupSince({ SAV_APP_TICKETS_CATCHUP_SINCE: "2026-12-11T00:00:00+01:00" }, now)).toBe(Date.parse("2026-12-10T23:00:00.000Z"));
    for (const value of [undefined, "", "2026-11-25", "2026-12-15", "demain", "11/12/2026"]) expect(appTicketsCatchupSince({ SAV_APP_TICKETS_CATCHUP_SINCE: value }, now)).toBeNull();
  });
});
