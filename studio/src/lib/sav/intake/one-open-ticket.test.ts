/** SAV-239 (Ugo 16/12): one interlocutor per customer. With SAV_INTAKE_ONE_OPEN_TICKET=on (zero mode) the sorting agent links a customer's mail to the
 * ticket of its Gmail thread (found in HubSpot even when the team created it outside the Studio) or to the customer's open ticket, whatever its subject or
 * owner, with a note naming what the mail adds. No open ticket: main's rules. Off: main exactly. Fictional data only (`@exemple.invalid`). */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import { savIntakeDecisionSchema } from "./contract";
import { decideIntakeRouting, intakeRoutingPlanFacts, type SavIntakeRoutingAnalysis } from "./routing-rules";
import { savIntakeAlsoAboutNote, savIntakeThreadTicketsFromHistory } from "./one-open-ticket";
import { savIntakeOneOpenTicketEnabled, savIntakeToValidatePolicy } from "./to-validate-rules";
import { intakeRuntimeConfigurationHash, intakeRuntimeRoutingKey, savIntakeRuntimePins } from "./runtime-contract";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakeHistory, IntakeMessage, IntakePlan, IntakeTicket, MessageAnalysis, ReadResult } from "./engine-types";

const at = "2026-12-16T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000239", priorMid = "10000000-0000-4000-8000-000000000240", threadId = "20000000-0000-4000-8000-000000000239";
const MAILBOX = "contact@exemple.invalid", CUSTOMER = "client@exemple.invalid";
const SETUP = "900", HUMAN = "901";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
const daysBefore = (days: number, hours = 0) => new Date(Date.parse(at) - days * 86_400_000 - hours * 3_600_000).toISOString();
type Kind = MessageAnalysis["requests"][number]["kind"];
/** The production profile's « À valider » switches; `oneOpenTicket` is added per test. */
const PROD = { zeroToValidate: true as const, liveRouting: true as const, identifyAndRoute: true as const, threadAlwaysLink: true as const, ticketDecide: true as const, threadTicketId: null };
const ticket = (id: string, stage: IntakeTicket["stage"], createdDaysAgo: number, ownerId: string | null = HUMAN, closedDaysAgo?: number): IntakeTicket => ({
  id, contactIds: ["101"], stage, createdAt: daysBefore(createdDaysAgo), ...(closedDaysAgo !== undefined ? { closedAt: daysBefore(closedDaysAgo) } : {}),
  ownerId, subject: `Sujet fictif ${id}`, content: "Contenu fictif" });
/** The email HubSpot logged for a Gmail message (the reader's JSON), a few minutes off the Gmail date. */
const loggedEmail = (id: string, when: string, from: string, to: string): IntakeHistory[number] => ({ id: `emails:${id}`, kind: "email",
  at: new Date(Date.parse(when) + 3 * 60_000).toISOString(), text: JSON.stringify({ from, to, direction: "EMAIL", subject: "Re: sujet fictif", body: "Corps fictif" }) });

function fixture(options: { on?: boolean; kinds?: Kind[]; tickets?: IntakeTicket[]; histories?: Record<string, IntakeHistory>; prior?: IntakeMessage;
  routing?: SavIntakeRoutingAnalysis; relation?: "same" | "different" } = {}) {
  const message: IntakeMessage = { id: mid, threadId, fromEmail: CUSTOMER, toEmails: [MAILBOX], currentText: "Mon associé n'a plus accès.", contentComplete: true,
    direction: "inbound", receivedAt: at };
  const input: EngineInput = { message, conversation: read(options.prior ? [options.prior, message] : [message]), latestInboundMessageId: mid, now: at,
    mode: "current", identificationAttemptId: "fixture-attempt" };
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource },
    toValidate: { ...PROD, ...(options.on ? { oneOpenTicket: true as const } : {}) } };
  const contacts: Record<string, IntakeContact> = { "101": { id: "101", emails: [CUSTOMER] } };
  const kinds = options.kinds ?? ["support"];
  const analysis: MessageAnalysis = { messageId: mid, requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })),
    ticketSummary: { title: "Accès de l'associé", description: "Le client signale que son associé n'a plus accès.", requestIds: kinds.map((_, i) => `r${i}`) },
    ...(options.routing ? { routing: options.routing } : {}) };
  const tickets = options.tickets ?? [];
  const calls = { assess: 0 };
  const adapters: IntakeAdapters = {
    analyseMessage: async () => structuredClone(analysis),
    findContactsByEmail: async email => read(Object.values(contacts).filter(c => c.emails.includes(email))),
    directAssociations: async () => read([]),
    getContact: async id => read(contacts[id]),
    ticketsForContact: async () => ({ ...read(structuredClone(tickets)), reconstructedAsOf: at }),
    ticketHistory: async id => read(options.histories?.[id] ?? []),
    // The model judges every ticket « different » (the 16/12 case), with valid proofs.
    assessIssues: async () => { calls.assess += 1; return { investigationComplete: true, tickets: tickets.map(t => ({ ticketId: t.id, relation: options.relation ?? "different",
      requestIds: options.relation === "same" ? kinds.map((_, i) => `r${i}`) : [], evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`] })) }; },
  };
  return { input, policy, contacts, calls, adapters, run: () => planSavIntake(input, adapters, policy) };
}
const ticketOf = (plan: IntakePlan) => { const d = plan.decision.disposition; if (d.kind !== "ticket") throw Error(`not a ticket: ${d.kind}`); return d; };
/** The team's reply of 14 days ago, stored in this Gmail thread, and the email HubSpot logged for it on the ticket the team created. */
const teamReply: IntakeMessage = { id: priorMid, threadId, fromEmail: MAILBOX, toEmails: [CUSTOMER], currentText: "Réponse fictive de l'équipe.", contentComplete: true,
  direction: "outbound", receivedAt: daysBefore(14, 2) };

describe("setting on: an open ticket of the customer takes the mail, whatever its subject or owner", () => {
  it.each([["a person", HUMAN], ["Setup", SETUP]])("open ticket owned by %s, other subject: linked, back to « Nouveau », owner kept, note, no comparison", async (_label, owner) => {
    const f = fixture({ on: true, tickets: [ticket("501", "open", 5, owner)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "501", alreadyNew: false });
    expect(plan.steps.map(step => step.mutation)).toEqual(expect.arrayContaining(["link_ticket", "associate_email", "set_ticket_new", "append_ticket_note"]));
    expect(plan.steps.map(step => step.mutation)).not.toContain("create_ticket");
    expect(plan.noteText).toContain("Le client parle aussi de : Accès de l'associé — Le client signale que son associé n'a plus accès.");
    expect(plan.newTicket).toBeUndefined();
    expect(f.calls.assess).toBe(0);
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
  it("open ticket whose owner HubSpot did not return: still linked (a link writes no owner); setting off: a new ticket", async () => {
    const unread = (): IntakeTicket => { const t = ticket("501", "open", 5); delete t.ownerId; return t; };
    expect(ticketOf(await fixture({ on: true, tickets: [unread()] }).run()).target).toMatchObject({ operation: "link", ticketId: "501" });
    expect(ticketOf(await fixture({ tickets: [unread()] }).run()).target).toMatchObject({ operation: "create" });
  });
  it("same case, setting off: main creates a second ticket (the model said « different »)", async () => {
    const f = fixture({ tickets: [ticket("501", "open", 5, SETUP)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "create" });
    expect(f.calls.assess).toBe(1);
  });
  it("two open tickets: the newest, note « Client avec plusieurs tickets ouverts » (no second « Autres tickets ouverts » line)", async () => {
    const f = fixture({ on: true, tickets: [ticket("501", "new", 9), ticket("502", "open", 2, SETUP)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "502" });
    expect(plan.noteText).toContain("Client avec plusieurs tickets ouverts : #502, #501.");
    expect(plan.noteText).not.toContain("Autres tickets ouverts");
  });
  it("finance: same ticket, the sensitive note, never Setup nor any send planned (the V2 entry never admits a sensitive mail)", async () => {
    const f = fixture({ on: true, kinds: ["finance"], tickets: [ticket("501", "open", 5, SETUP)] });
    const plan = await f.run();
    expect(plan.decision.classification).toBe("finance");
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "501" });
    expect(plan.noteText).toContain("Nouveau message sensible (facturation/résiliation)");
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
  });
  it("no open ticket: main's rules (closed 3 days ago, same subject → reopened; « different » → new ticket)", async () => {
    const same = fixture({ on: true, relation: "same", tickets: [ticket("501", "closed", 20, HUMAN, 3)] });
    expect(ticketOf(await same.run()).target).toMatchObject({ operation: "reopen", ticketId: "501", preserveOwnerId: HUMAN });
    const different = fixture({ on: true, tickets: [ticket("501", "closed", 20, HUMAN, 3)] });
    expect(ticketOf(await different.run()).target).toMatchObject({ operation: "create" });
  });
});

describe("setting on: a reply in a Gmail thread whose ticket the team created outside the Studio", () => {
  const history = { "460": [loggedEmail("1", teamReply.receivedAt, MAILBOX, CUSTOMER)] };
  it("closed 14 days ago: found through its HubSpot history, reopened in « Nouveau », owner kept (setting off: a new ticket, the 16/12 case)", async () => {
    const off = fixture({ prior: teamReply, histories: history, tickets: [ticket("460", "closed", 20, HUMAN, 14)] });
    expect(ticketOf(await off.run()).target).toMatchObject({ operation: "create" });
    const f = fixture({ on: true, prior: teamReply, histories: history, tickets: [ticket("460", "closed", 20, HUMAN, 14)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "reopen", ticketId: "460", preserveOwnerId: HUMAN });
    expect(plan.noteText).toContain("Ticket du fil probablement retrouvé dans HubSpot (même adresse, à 10 minutes près) : #460.");
    expect(plan.noteText).not.toContain("Le client parle aussi de");
    expect(plan.decision.evidence.find(e => e.id === "history-thread-ticket")).toMatchObject({ source: "crm_ticket", sourceId: "460" });
    expect(f.calls.assess).toBe(0);
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
  it("closed 20 days ago, another ticket open: the open one, both named in the note", async () => {
    const f = fixture({ on: true, prior: teamReply, histories: history, tickets: [ticket("460", "closed", 30, HUMAN, 20), ticket("502", "open", 2, SETUP)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "502" });
    expect(plan.noteText).toContain("Le client a probablement répondu dans le fil du ticket #460 : Accès de l'associé — ");
    expect(plan.noteText).not.toContain("Le client parle aussi de");
  });
  it("closed 20 days ago, nothing open: a new ticket with the old one as predecessor (main's 15-day rule)", async () => {
    const f = fixture({ on: true, prior: teamReply, histories: history, tickets: [ticket("460", "closed", 30, HUMAN, 20)] });
    expect(ticketOf(await f.run()).target).toMatchObject({ operation: "create", predecessor: { ticketId: "460" } });
  });
  it("thread ticket closed 14 days ago and another ticket open (Ugo 16/12): the open one, back to « Nouveau », the closed one never reopened", async () => {
    const f = fixture({ on: true, prior: teamReply, histories: history, tickets: [ticket("460", "closed", 20, HUMAN, 14), ticket("502", "open", 2, SETUP)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "502", alreadyNew: false });
    expect(plan.steps.map(step => step.mutation)).toContain("set_ticket_new");
    expect(plan.noteText).toContain("Le client a probablement répondu dans le fil du ticket #460 : Accès de l'associé");
    expect(plan.noteText).not.toContain("plusieurs tickets ouverts");
  });
  it("Studio-known thread ticket closed 3 days ago and another ticket open: the open one too", async () => {
    const f = fixture({ on: true, tickets: [ticket("460", "closed", 20, HUMAN, 3), ticket("502", "new", 2, SETUP)] });
    f.policy.toValidate = { ...f.policy.toValidate, threadTicketId: "460" };
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "502", alreadyNew: true });
    // A thread ticket the Studio stored is certain: the note stays affirmative.
    expect(plan.noteText).toContain("Le client a répondu dans le fil du ticket #460 : ");
    expect(plan.noteText).not.toContain("probablement");
  });
  it("thread ticket open and another open: the thread's ticket, both named", async () => {
    const f = fixture({ on: true, prior: teamReply, histories: history, tickets: [ticket("460", "open", 20, HUMAN), ticket("502", "open", 2, SETUP)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "link", ticketId: "460" });
    expect(plan.noteText).toContain("Client avec plusieurs tickets ouverts : #460, #502.");
    expect(plan.noteText).not.toContain("Le client a répondu dans le fil");
  });
  it("two tickets match the thread by address and time: the newest, the other named as « probablement du même fil »", async () => {
    const both = { ...history, "461": [loggedEmail("2", teamReply.receivedAt, MAILBOX, CUSTOMER)] };
    const f = fixture({ on: true, prior: teamReply, histories: both, tickets: [ticket("460", "closed", 20, HUMAN, 14), ticket("461", "closed", 18, HUMAN, 14)] });
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ operation: "reopen", ticketId: "461" });
    expect(plan.noteText).toContain("Ticket du fil probablement retrouvé dans HubSpot (même adresse, à 10 minutes près) : #461.");
    expect(plan.noteText).toContain("Autres tickets probablement du même fil : #460.");
  });
});

describe("savIntakeThreadTicketsFromHistory: a data match only", () => {
  const thread = [teamReply, { ...teamReply, id: mid, fromEmail: CUSTOMER, toEmails: [MAILBOX], direction: "inbound" as const, receivedAt: at }];
  it("matches the team's reply (recipient) or the customer's mail (sender) within ten minutes", () => {
    expect(savIntakeThreadTicketsFromHistory(CUSTOMER, thread, [{ ticketId: "460", history: [loggedEmail("1", teamReply.receivedAt, MAILBOX, `autre@exemple.invalid;${CUSTOMER.toUpperCase()}`)] },
      { ticketId: "461", history: [loggedEmail("2", at, CUSTOMER, MAILBOX)] }])).toEqual(["460", "461"]);
  });
  it("never matches another customer, a time 11 minutes off, a note, or an unreadable logged email", () => {
    const off = { ...loggedEmail("3", teamReply.receivedAt, MAILBOX, CUSTOMER), at: new Date(Date.parse(teamReply.receivedAt) + 11 * 60_000).toISOString() };
    expect(savIntakeThreadTicketsFromHistory(CUSTOMER, thread, [{ ticketId: "1", history: [loggedEmail("4", teamReply.receivedAt, MAILBOX, "autre@exemple.invalid")] },
      { ticketId: "2", history: [off] }, { ticketId: "3", history: [{ id: "notes:1", kind: "note", at: teamReply.receivedAt, text: CUSTOMER }] },
      { ticketId: "4", history: [{ id: "emails:9", kind: "email", at: teamReply.receivedAt, text: "pas du JSON" }] }])).toEqual([]);
  });
  it("the note is bounded and falls back to the mail's text", () => {
    expect(savIntakeAlsoAboutNote(undefined, "  Texte du mail ")).toBe("Le client parle aussi de : Texte du mail");
    expect(savIntakeAlsoAboutNote({ title: "T", description: "x".repeat(900) }, "").length).toBeLessThanOrEqual("Le client parle aussi de : ".length + 500);
  });
});

describe("invariants with the setting on", () => {
  it("unknown sender: identification email, no ticket", async () => {
    const f = fixture({ on: true, tickets: [ticket("501", "open", 5)] }); delete f.contacts["101"];
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent" });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
  });
  it.each([["lead_commercial", "commercial"], ["partenariat", "partnership"]] as const)("a %s first mail from a customer with an open ticket is still routed, never linked",
    async (cls, kind) => {
    const route: SavIntakeRoutingAnalysis = { class: cls, confidence: "high", justification: "Classe synthétique." };
    const on = await fixture({ on: true, kinds: [kind], routing: route, tickets: [ticket("501", "open", 5)] }).run();
    const off = await fixture({ kinds: [kind], routing: route, tickets: [ticket("501", "open", 5)] }).run();
    expect(on.fingerprint).toBe(off.fingerprint);
    expect(decideIntakeRouting({ messageId: mid, zeroToValidate: true, identifyAndRoute: true, model: route, plan: intakeRoutingPlanFacts(on),
      thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false } })).toMatchObject({ action: "forward" });
  });
});

describe("setting off and old stock", () => {
  it("off: the plan of every scenario is the one without the setting (fingerprints computed with origin/main 13fc022a's engine)", async () => {
    const scenarios = [
      fixture({ tickets: [ticket("501", "open", 5, SETUP)] }),
      fixture({ prior: teamReply, histories: { "460": [loggedEmail("1", teamReply.receivedAt, MAILBOX, CUSTOMER)] }, tickets: [ticket("460", "closed", 20, HUMAN, 14)] }),
      fixture({ kinds: ["finance"], tickets: [ticket("501", "new", 9), ticket("502", "open", 2, SETUP)] }),
    ];
    const fingerprints = [];
    for (const scenario of scenarios) fingerprints.push((await scenario.run()).fingerprint);
    expect(fingerprints).toEqual(MAIN_FINGERPRINTS);
  });
  it("a plan stored by main (a second ticket) is still a valid decision under the new code: the executor runs the stored plan, never a new choice", async () => {
    const stored = JSON.parse(JSON.stringify(await fixture({ tickets: [ticket("501", "open", 5, SETUP)] }).run())) as IntakePlan;
    expect(savIntakeDecisionSchema.safeParse(stored.decision).success).toBe(true);
    expect(ticketOf(stored).target.operation).toBe("create");
  });
  it("setting: exactly « on » and zero on; off keeps main's launch hash and routing key, on is a new configuration", () => {
    expect(savIntakeOneOpenTicketEnabled({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ONE_OPEN_TICKET: "on" })).toBe(true);
    expect(savIntakeOneOpenTicketEnabled({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ONE_OPEN_TICKET: "ON" })).toBe(false);
    expect(savIntakeOneOpenTicketEnabled({ SAV_INTAKE_ONE_OPEN_TICKET: "on" })).toBe(false);
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ONE_OPEN_TICKET: "on" })?.oneOpenTicket).toBe(true);
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on" })?.oneOpenTicket).toBeUndefined();
    const pins = savIntakeRuntimePins.parse({ mailboxId: "30000000-0000-4000-8000-000000000239", createdAfter: at, receivedAfter: at, expiresAt: "2026-12-31T00:00:00.000Z",
      codeRevision: "a".repeat(40), resourcesHash: "0".repeat(64), policyHash: "0".repeat(64), maxNanoUsd: 1_000_000_000, maxCalls: 30 });
    const env = (value?: string) => ({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", ...(value ? { SAV_INTAKE_ONE_OPEN_TICKET: value } : {}) });
    const hash = (value?: string) => intakeRuntimeConfigurationHash(pins, env(value)), key = (value?: string) => intakeRuntimeRoutingKey(pins, env(value));
    expect([hash("off"), hash("x")]).toEqual([hash(), hash()]);
    expect(key("off")).toBe(key());
    expect(hash("on")).not.toBe(hash());
    expect(key("on")).not.toBe(key());
  });
});

const MAIN_FINGERPRINTS = ["vJ7xr0eTML2O59RnXrHSClJcVrfVKt2eZP8wNYCP0NM", "JobyT6xkmlSOFfaNVp4Z4ggGv18tIlyaqnCD1GpVYVQ", "jAtcmRXjPr5kLy1cm0W-OJewFybT-K1kemyjoRh1rjQ"];
