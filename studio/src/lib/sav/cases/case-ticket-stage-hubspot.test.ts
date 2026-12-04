import { describe, expect, it } from "vitest";
import { createCaseTicketStageAdapters, TICKET_STAGE_NOT_APPLIED_PREFIX } from "./case-ticket-stage-hubspot";
import { buildTicketStageIntent } from "./case-ticket-stage";
import { caseTicketStageKey } from "./customer-return";

/*
 * The HubSpot side of the `ticket_stage` effect, on a function-shaped synthetic HubSpot (no socket). Every refusal below is « zero PATCH »: the counter is the proof.
 * Ticket ids, owners and stage ids are synthetic placeholders.
 */
const TICKET = "9100001", PILOT = "424242", TEAM = "999111", CASE = "30000000-0000-4000-8000-000000000009";
const ENV = { SAV_V2_TICKET_STAGES: "on", SAV_V2_STAGE_WAITING_CUSTOMER: "2", SAV_V2_STAGE_CLOSED: "4", HUBSPOT_ACCESS_TOKEN: "synthetic-token" };

function hubspot(ticket: { pipeline: string; stage: string; owner: string | null }, mode: "ok" | "reject" | "lose" = "ok") {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const state = { ...ticket };
  const network = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.origin !== "https://api.hubapi.com" || url.pathname !== `/crm/v3/objects/tickets/${TICKET}`) throw Error("UNEXPECTED_REQUEST");
    if (method === "PATCH") {
      if (mode === "reject") return new Response("{}", { status: 403 });
      if (mode === "lose") throw Error("SOCKET_CLOSED");
      const written = JSON.parse(String(init!.body)).properties;
      state.stage = written.hs_pipeline_stage;
      if (written.hubspot_owner_id !== undefined) state.owner = written.hubspot_owner_id || null;
      return Response.json({ id: TICKET });
    }
    return Response.json({ id: TICKET, properties: { hs_pipeline: state.pipeline, hs_pipeline_stage: state.stage, hubspot_owner_id: state.owner } });
  }) as typeof fetch;
  return { network, calls, state, patches: () => calls.filter(call => call.method === "PATCH") };
}
const intentOf = (target: "waiting_customer" | "closed" = "waiting_customer", stageId = target === "waiting_customer" ? "2" : "4", owner = PILOT) =>
  buildTicketStageIntent({ key: caseTicketStageKey(CASE, target, target === "closed" ? "cycle-1" : "reply:x"), target, stageId, ticketId: TICKET, caseId: CASE }, owner);
const adapters = (h: ReturnType<typeof hubspot>, env: Record<string, string | undefined> = ENV) => createCaseTicketStageAdapters({ network: h.network, env: () => env });
const signal = () => new AbortController().signal;
const refusal = async (promise: Promise<unknown>) => (await promise.then(() => "no refusal", error => (error as Error).message));

describe("the stage write: the last look before the only PATCH", () => {
  it("a Support ticket owned by the pilot is moved to the stage the configuration names, with ONE PATCH of the stage property alone", async () => {
    const h = hubspot({ pipeline: "0", stage: "1", owner: PILOT });
    const ack = await adapters(h).dispatch(intentOf(), signal());
    expect(ack).toEqual({ id: TICKET });
    expect(h.patches()).toEqual([{ method: "PATCH", path: `/crm/v3/objects/tickets/${TICKET}`, body: { properties: { hs_pipeline_stage: "2" } } }]);
    await expect(adapters(h).verify(intentOf(), ack, new Date(), signal())).resolves.toMatchObject({ confirmed: true, attributed: true });
  });

  it("COUNTER-TEST pipeline: a commercial ticket owned by the pilot gets ZERO PATCH, for both targets", async () => {
    for (const target of ["waiting_customer", "closed"] as const) {
      const h = hubspot({ pipeline: "88888888", stage: "1", owner: PILOT });
      expect(await refusal(adapters(h).dispatch(intentOf(target), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}PIPELINE_NOT_SUPPORT`);
      expect(h.patches()).toHaveLength(0);
      expect(h.state.stage).toBe("1");
    }
    // A ticket whose pipeline is not readable is not Support either.
    const unknown = hubspot({ pipeline: "", stage: "1", owner: PILOT });
    expect(await refusal(adapters(unknown).dispatch(intentOf(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}PIPELINE_NOT_SUPPORT`);
    expect(unknown.patches()).toHaveLength(0);
  });

  it("COUNTER-TEST configuration: a sealed stage that is no longer the configured one (changed, removed or turned off) gets ZERO PATCH, and not even a read", async () => {
    const sealed = intentOf("waiting_customer", "2");
    for (const env of [{ ...ENV, SAV_V2_STAGE_WAITING_CUSTOMER: "3" }, { ...ENV, SAV_V2_STAGE_WAITING_CUSTOMER: undefined }, { ...ENV, SAV_V2_TICKET_STAGES: "off" }]) {
      const h = hubspot({ pipeline: "0", stage: "1", owner: PILOT });
      expect(await refusal(adapters(h, env).dispatch(sealed, signal()))).toMatch(new RegExp(`^${TICKET_STAGE_NOT_APPLIED_PREFIX}(STAGE_CONFIG_CHANGED|STAGES_OFF)$`));
      expect(h.patches()).toHaveLength(0);
      expect(h.calls).toHaveLength(0);
    }
    // The closed stage is judged against the closed stage, not the waiting one: a « waiting » stage id sealed under the closed target is refused.
    const crossed = intentOf("closed", "2");
    const h = hubspot({ pipeline: "0", stage: "1", owner: PILOT });
    expect(await refusal(adapters(h).dispatch(crossed, signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}STAGE_CONFIG_CHANGED`);
    expect(h.patches()).toHaveLength(0);
  });

  it("an owner who is not the pilot, a ticket already closed (for « waiting »), a rejected or unreadable ticket: zero PATCH, and a lost answer after the PATCH stays unknown", async () => {
    const taken = hubspot({ pipeline: "0", stage: "1", owner: TEAM });
    expect(await refusal(adapters(taken).dispatch(intentOf(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}OWNER_CHANGED`);
    const closed = hubspot({ pipeline: "0", stage: "4", owner: PILOT });
    expect(await refusal(adapters(closed).dispatch(intentOf(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_CLOSED`);
    expect([taken, closed].flatMap(h => h.patches())).toHaveLength(0);
    const rejected = hubspot({ pipeline: "0", stage: "1", owner: PILOT }, "reject");
    expect(await refusal(adapters(rejected).dispatch(intentOf(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}HTTP_403`);
    const lost = hubspot({ pipeline: "0", stage: "1", owner: PILOT }, "lose");
    expect(await refusal(adapters(lost).dispatch(intentOf(), signal()))).toBe("SAV_TICKET_STAGE_RESULT_UNKNOWN");
    const noToken = hubspot({ pipeline: "0", stage: "1", owner: PILOT });
    expect(await refusal(adapters(noToken, { ...ENV, HUBSPOT_ACCESS_TOKEN: undefined }).dispatch(intentOf(), signal()))).toBe("SAV_TICKET_STAGE_TOKEN_MISSING");
    expect(noToken.calls).toHaveLength(0);
  });

  it("the verification is read-only and needs the stage AND the pilot owner AND the Support pipeline; otherwise it does not confirm", async () => {
    const moved = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    await expect(adapters(moved).verify(intentOf(), null, new Date(), signal())).resolves.toMatchObject({ confirmed: true });
    for (const state of [{ pipeline: "0", stage: "1", owner: PILOT }, { pipeline: "0", stage: "2", owner: TEAM }, { pipeline: "88888888", stage: "2", owner: PILOT }]) {
      const h = hubspot(state);
      await expect(adapters(h).verify(intentOf(), null, new Date(), signal())).resolves.toMatchObject({ confirmed: false, attributed: false });
      expect(h.calls.every(call => call.method === "GET")).toBe(true);
    }
  });
});

describe("SAV-92 (17/11): the hand-over stage, « Nouveau » and no owner", () => {
  const HANDOFF_ENV = { ...ENV, SAV_V2_HANDOFF_STAGE: "on" };
  const handoffIntent = (stageId = "1") => buildTicketStageIntent({ key: caseTicketStageKey(CASE, "handoff", "handoff-v7"), target: "handoff", stageId, ticketId: TICKET, caseId: CASE }, PILOT);

  it("the pilot's Support ticket: ONE PATCH of the stage « 1 » and an empty owner, verified by « 1 » AND no owner", async () => {
    expect(handoffIntent().properties).toEqual({ hs_pipeline_stage: "1", hubspot_owner_id: "" });
    const h = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    const ack = await adapters(h, HANDOFF_ENV).dispatch(handoffIntent(), signal());
    expect(ack).toEqual({ id: TICKET });
    expect(h.patches()).toEqual([{ method: "PATCH", path: `/crm/v3/objects/tickets/${TICKET}`, body: { properties: { hs_pipeline_stage: "1", hubspot_owner_id: "" } } }]);
    expect(h.state).toMatchObject({ stage: "1", owner: null });
    await expect(adapters(h, HANDOFF_ENV).verify(handoffIntent(), ack, new Date(), signal())).resolves.toMatchObject({ confirmed: true });
    // Still owned by the pilot, taken by a person, or another stage: not confirmed.
    for (const state of [{ pipeline: "0", stage: "1", owner: PILOT }, { pipeline: "0", stage: "1", owner: TEAM }, { pipeline: "0", stage: "2", owner: null }])
      await expect(adapters(hubspot(state), HANDOFF_ENV).verify(handoffIntent(), null, new Date(), signal())).resolves.toMatchObject({ confirmed: false });
  });

  it("COUNTER-TEST: a closed ticket (stage 4 or the configured closed stage), a person's ticket, the switch off or another stage sealed: ZERO PATCH", async () => {
    const closed = hubspot({ pipeline: "0", stage: "4", owner: PILOT });
    expect(await refusal(adapters(closed, HANDOFF_ENV).dispatch(handoffIntent(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_CLOSED`);
    const configuredClosed = hubspot({ pipeline: "0", stage: "5", owner: PILOT });
    expect(await refusal(adapters(configuredClosed, { ...HANDOFF_ENV, SAV_V2_STAGE_CLOSED: "5" }).dispatch(handoffIntent(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}TICKET_CLOSED`);
    const taken = hubspot({ pipeline: "0", stage: "2", owner: TEAM });
    expect(await refusal(adapters(taken, HANDOFF_ENV).dispatch(handoffIntent(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}OWNER_CHANGED`);
    const off = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    expect(await refusal(adapters(off, ENV).dispatch(handoffIntent(), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}HANDOFF_STAGE_OFF`);
    expect(off.calls).toHaveLength(0);
    const other = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    expect(await refusal(adapters(other, HANDOFF_ENV).dispatch(handoffIntent("2"), signal()))).toBe(`${TICKET_STAGE_NOT_APPLIED_PREFIX}STAGE_CONFIG_CHANGED`);
    expect([closed, configuredClosed, taken, off, other].flatMap(h => h.patches())).toHaveLength(0);
  });

  it("Ugo 25/11: SAV_V2_HANDOFF_PRIORITY=high adds the HIGH priority to the hand-over PATCH only; any other value keeps the PATCH byte-identical", async () => {
    const high = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    await adapters(high, { ...HANDOFF_ENV, SAV_V2_HANDOFF_PRIORITY: "high" }).dispatch(handoffIntent(), signal());
    expect(high.patches().map(call => call.body)).toEqual([{ properties: { hs_pipeline_stage: "1", hubspot_owner_id: "", hs_ticket_priority: "HIGH" } }]);
    for (const value of [undefined, "", "HIGH", "on", "medium"]) {
      const h = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
      await adapters(h, { ...HANDOFF_ENV, SAV_V2_HANDOFF_PRIORITY: value }).dispatch(handoffIntent(), signal());
      expect(h.patches().map(call => JSON.stringify(call.body))).toEqual([JSON.stringify({ properties: { hs_pipeline_stage: "1", hubspot_owner_id: "" } })]);
    }
    // The other targets never carry it, switch on or not.
    const waiting = hubspot({ pipeline: "0", stage: "1", owner: PILOT });
    await adapters(waiting, { ...HANDOFF_ENV, SAV_V2_HANDOFF_PRIORITY: "high" }).dispatch(intentOf(), signal());
    expect(waiting.patches().map(call => call.body)).toEqual([{ properties: { hs_pipeline_stage: "2" } }]);
  });

  it("Ugo 04/12: the hand-back of a person's assignment (`ownerReturnSince`) writes « Nouveau » alone, never the owner; confirmed by the stage whoever owns the ticket", async () => {
    const since = "2026-12-04T08:00:00.000Z";
    const intent = buildTicketStageIntent({ key: caseTicketStageKey(CASE, "handoff", "handoff-v7"), target: "handoff", stageId: "1", ticketId: TICKET, caseId: CASE }, PILOT, since);
    expect(intent.properties).toEqual({ hs_pipeline_stage: "1" });
    const h = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    const network = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await h.network(input, init);
      if ((init?.method ?? "GET") !== "GET") return response;
      const body = await response.json() as Record<string, unknown>;
      return Response.json({ ...body, propertiesWithHistory: { hubspot_owner_id: [{ timestamp: since, value: PILOT }] } });
    }) as typeof fetch;
    const owned = createCaseTicketStageAdapters({ network, env: () => HANDOFF_ENV });
    const ack = await owned.dispatch(intent, signal());
    expect(h.patches().map(call => call.body)).toEqual([{ properties: { hs_pipeline_stage: "1" } }]);
    expect(h.state).toMatchObject({ stage: "1", owner: PILOT });
    // A person took it just after the PATCH: still confirmed (the stage is written; the person keeps the ticket).
    h.state.owner = TEAM;
    await expect(owned.verify(intent, ack, new Date(), signal())).resolves.toMatchObject({ confirmed: true });
    await expect(createCaseTicketStageAdapters({ network: hubspot({ pipeline: "0", stage: "2", owner: TEAM }).network, env: () => HANDOFF_ENV })
      .verify(intent, null, new Date(), signal())).resolves.toMatchObject({ confirmed: false });
    // With the HIGH priority switch: the priority, still never the owner.
    const high = hubspot({ pipeline: "0", stage: "2", owner: PILOT });
    const highNetwork = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await high.network(input, init);
      if ((init?.method ?? "GET") !== "GET") return response;
      return Response.json({ ...await response.json() as Record<string, unknown>, propertiesWithHistory: { hubspot_owner_id: [{ timestamp: since, value: PILOT }] } });
    }) as typeof fetch;
    await createCaseTicketStageAdapters({ network: highNetwork, env: () => ({ ...HANDOFF_ENV, SAV_V2_HANDOFF_PRIORITY: "high" }) }).dispatch(intent, signal());
    expect(high.patches().map(call => call.body)).toEqual([{ properties: { hs_pipeline_stage: "1", hs_ticket_priority: "HIGH" } }]);
  });

  it("the other targets never touch the owner", () => {
    expect(intentOf("waiting_customer").properties).toEqual({ hs_pipeline_stage: "2" });
    expect(intentOf("closed").properties).toEqual({ hs_pipeline_stage: "4" });
  });
});
