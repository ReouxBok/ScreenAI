/** SAV-242 (Ugo 17/12): no customer mail ends without a HubSpot action. With SAV_INTAKE_NO_SILENT_END=on (zero mode), a definitive HubSpot read
 * failure ends on the thread's or the customer's newest open ticket (« Nouveau », owner kept, note with the real reason), else a team ticket without
 * owner; finance and cancellation go to the team, nothing is sent. Off: main exactly. Fictional data only (`@exemple.invalid`). */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import { savIntakeDecisionSchema } from "./contract";
import { savIntakeNoSilentEndEnabled, savIntakeToValidatePolicy } from "./to-validate-rules";
import { intakeLastResortNote } from "./no-silent-end";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakeTicket, MessageAnalysis, ReadResult } from "./engine-types";

const at = "2026-12-17T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000242", threadId = "20000000-0000-4000-8000-000000000242";
const MAILBOX = "contact@exemple.invalid", CUSTOMER = "client@exemple.invalid", HUMAN = "901";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
const unreadable = <T>(data: T, failureCode: string): ReadResult<T> => ({ status: "partial", data, observedAt: at, failureCode });
const daysBefore = (days: number) => new Date(Date.parse(at) - days * 86_400_000).toISOString();
const PROD = { zeroToValidate: true as const, liveRouting: true as const, identifyAndRoute: true as const, threadAlwaysLink: true as const, ticketDecide: true as const };
const ticket = (id: string, stage: IntakeTicket["stage"], createdDaysAgo: number, closedDaysAgo?: number): IntakeTicket => ({
  id, contactIds: ["101"], stage, createdAt: daysBefore(createdDaysAgo), ...(closedDaysAgo !== undefined ? { closedAt: daysBefore(closedDaysAgo) } : {}),
  ownerId: HUMAN, subject: `Sujet fictif ${id}`, content: "Contenu fictif" });
type Kind = MessageAnalysis["requests"][number]["kind"];

function fixture(options: { on?: boolean; kind?: Kind; tickets?: IntakeTicket[]; threadTicketId?: string | null; history?: Record<string, string>;
  ticketsFailure?: string; lastResort?: string } = {}) {
  const message = { id: mid, threadId, fromEmail: CUSTOMER, toEmails: [MAILBOX], currentText: "Mon agent téléphonique ne répond plus.", contentComplete: true,
    direction: "inbound" as const, receivedAt: at };
  const input: EngineInput = { message, conversation: read([message]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "fixture-attempt" };
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource },
    toValidate: { ...PROD, threadTicketId: options.threadTicketId ?? null, ...(options.on ? { noSilentEnd: true as const } : {}),
      ...(options.lastResort ? { lastResort: options.lastResort } : {}) } };
  const contacts: Record<string, IntakeContact> = { "101": { id: "101", emails: [CUSTOMER] } };
  const kind = options.kind ?? "support";
  const analysis: MessageAnalysis = { messageId: mid, requests: [{ id: "r0", kind, currentMessageId: mid }],
    ticketSummary: { title: "Agent téléphonique muet", description: "L'agent téléphonique ne répond plus.", requestIds: ["r0"] } };
  const tickets = options.tickets ?? [];
  const calls = { model: 0, crm: 0, assess: 0 };
  const adapters: IntakeAdapters = {
    analyseMessage: async () => { calls.model++; return structuredClone(analysis); },
    findContactsByEmail: async email => { calls.crm++; return read(Object.values(contacts).filter(c => c.emails.includes(email))); },
    directAssociations: async () => { calls.crm++; return read([]); },
    getContact: async id => { calls.crm++; return read(contacts[id]); },
    ticketsForContact: async () => { calls.crm++; return options.ticketsFailure ? unreadable([], options.ticketsFailure) : read(structuredClone(tickets)); },
    ticketHistory: async id => { calls.crm++; return options.history?.[id] ? unreadable([], options.history[id]) : read([]); },
    assessIssues: async () => { calls.assess++; return { investigationComplete: true, tickets: tickets.map(t => ({ ticketId: t.id, relation: "different" as const,
      requestIds: [], evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`] })) }; },
  };
  return { calls, run: () => planSavIntake(input, adapters, policy) };
}
const mutations = (plan: Awaited<ReturnType<ReturnType<typeof fixture>["run"]>>) => plan.steps.map(step => step.mutation);

describe("setting", () => {
  it("is on only with the exact value « on » and zero mode", () => {
    expect(savIntakeNoSilentEndEnabled({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_NO_SILENT_END: "on" })).toBe(true);
    for (const value of [undefined, "off", "ON", "true", "observe"]) expect(savIntakeNoSilentEndEnabled({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_NO_SILENT_END: value })).toBe(false);
    expect(savIntakeNoSilentEndEnabled({ SAV_INTAKE_NO_SILENT_END: "on" })).toBe(false);
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on" })).not.toHaveProperty("noSilentEnd");
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_NO_SILENT_END: "on" })).toMatchObject({ noSilentEnd: true });
  });
});

describe("unreadable HubSpot history (the 43 dossiers of 01–17/12)", () => {
  it("thread ticket open: mail attached, back to « Nouveau », owner untouched, note with the real reason, no comparison", async () => {
    const f = fixture({ on: true, threadTicketId: "501", tickets: [ticket("501", "open", 5)], history: { "501": "history_body_unavailable" } });
    const plan = await f.run();
    const d = plan.decision.disposition;
    expect(d.kind).toBe("ticket");
    if (d.kind !== "ticket") return;
    expect(d.target).toMatchObject({ operation: "link", ticketId: "501", alreadyNew: false });
    expect(mutations(plan)).toEqual(expect.arrayContaining(["link_ticket", "associate_email", "set_ticket_new", "append_ticket_note"]));
    expect(mutations(plan)).not.toContain("create_ticket");
    expect(mutations(plan)).not.toContain("send_identity_template");
    expect(plan.noteText).toContain("Historique HubSpot du ticket #501 illisible (history_body_unavailable)");
    expect(f.calls.assess).toBe(0);
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
  it("no thread ticket: the customer's newest open ticket takes the mail, with the note", async () => {
    const f = fixture({ on: true, tickets: [ticket("501", "open", 9), ticket("502", "open", 2)], history: { "501": "history_limit" } });
    const plan = await f.run();
    const d = plan.decision.disposition;
    if (d.kind !== "ticket") throw Error(d.kind);
    expect(d.target).toMatchObject({ operation: "link", ticketId: "502" });
    expect(plan.noteText).toContain("comparaison impossible : historique HubSpot illisible");
    expect(plan.noteText).toContain("#501 illisible (history_limit)");
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
  it("thread ticket closed 3 days ago: reopened in « Nouveau », its human owner kept", async () => {
    const plan = await fixture({ on: true, threadTicketId: "501", tickets: [ticket("501", "closed", 10, 3)], history: { "501": "history_body_unavailable" } }).run();
    const d = plan.decision.disposition;
    if (d.kind !== "ticket") throw Error(d.kind);
    expect(d.target).toMatchObject({ operation: "reopen", ticketId: "501", preserveOwnerId: HUMAN });
    expect(mutations(plan)).toContain("set_ticket_new");
  });
  it("cancellation: never put into another open ticket, a ticket for the team, nothing sent", async () => {
    const plan = await fixture({ on: true, kind: "cancellation", tickets: [ticket("501", "open", 2)], history: { "501": "history_body_unavailable" } }).run();
    const d = plan.decision.disposition;
    if (d.kind !== "ticket") throw Error(d.kind);
    expect(plan.decision.classification).toBe("cancellation");
    expect(d.target.operation).toBe("create");
    expect(plan.newTicket).toMatchObject({ owner: "leave_unassigned", stage: "new" });
    expect(mutations(plan)).not.toContain("send_identity_template");
    expect(plan.noteText).toContain("illisible");
  });
  it("setting off: main exactly (collect_context « history_incomplete », no ticket)", async () => {
    const plan = await fixture({ threadTicketId: "501", tickets: [ticket("501", "open", 5)], history: { "501": "history_body_unavailable" } }).run();
    expect(plan.decision.disposition).toMatchObject({ kind: "collect_context", reasons: expect.arrayContaining(["history_incomplete"]) });
    expect(plan.steps).toEqual([]);
  });
  it("a provider outage (503) keeps main's bounded retries, even with the setting on", async () => {
    const plan = await fixture({ on: true, threadTicketId: "501", tickets: [ticket("501", "open", 5)], history: { "501": "HUBSPOT_HTTP_503" } }).run();
    expect(plan.decision.disposition.kind).toBe("collect_context");
  });
});

describe("other definitive HubSpot read failure", () => {
  it("ticket list unreadable: a team ticket without owner, note with the code; off: main's wait", async () => {
    const on = await fixture({ on: true, ticketsFailure: "ticket_limit" }).run();
    expect(on.decision.disposition.kind).toBe("sender_ticket");
    expect(on.newTicket).toMatchObject({ contactId: null, owner: "leave_unassigned", stage: "new" });
    expect(on.noteText).toContain("Lecture HubSpot impossible (ticket_limit)");
    expect(mutations(on)).toEqual(expect.arrayContaining(["create_ticket", "associate_email", "append_ticket_note"]));
    expect(savIntakeDecisionSchema.safeParse(on.decision).success).toBe(true);
    expect((await fixture({ ticketsFailure: "ticket_limit" }).run()).decision.disposition.kind).toBe("collect_context");
  });
  it("finance: the team ticket keeps the finance classification, nothing sent", async () => {
    const plan = await fixture({ on: true, kind: "finance", ticketsFailure: "page_limit" }).run();
    expect(plan.decision).toMatchObject({ classification: "finance", disposition: { kind: "sender_ticket" } });
    expect(mutations(plan)).not.toContain("send_identity_template");
  });
});

describe("last resort of a dead end", () => {
  it("no model and no HubSpot read: a team ticket with the real reason and the thread's ticket", async () => {
    const note = intakeLastResortNote("analyse automatique impossible, tentatives épuisées", "501");
    const f = fixture({ on: true, lastResort: note });
    const plan = await f.run();
    expect(f.calls).toEqual({ model: 0, crm: 0, assess: 0 });
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.noteText).toContain("Dernier recours de l’agent de tri : analyse automatique impossible, tentatives épuisées.");
    expect(plan.noteText).toContain("Ticket du fil : #501.");
    expect(plan.newTicket).toMatchObject({ owner: "leave_unassigned", stage: "new" });
    expect(mutations(plan)).not.toContain("send_identity_template");
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
});
