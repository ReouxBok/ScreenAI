/** SAV-235 (Ugo 15/12): a team member relays a customer's mail to the support mailbox. With SAV_INTAKE_INTERNAL_FORWARD_ORIGIN=on the sorting
 * agent searches the one customer the quote headers name, never the colleague; any doubt is a ticket without contact for the team, never an
 * identification email. Off: main exactly. Fictional data only (`@exemple.invalid`, `@equipe.invalid`). */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import { savIntakeDecisionSchema } from "./contract";
import { intakeForwardedOrigin, prepareSavIntakeMessage } from "./message";
import { collectExecutionCrm, intakeIdentificationRecipient } from "./execution-context";
import { qualifyTicketIdentity } from "../cases/admission-runtime";
import { savIntakeInternalForwardLogLine, savIntakeInternalForwardOrigin, savIntakeInternalForwardOutcome, savIntakeToValidatePolicy, summarizeSavIntakeInternalForward } from "./to-validate-rules";
import { intakeRuntimeConfigurationHash, intakeRuntimeRoutingKey, savIntakeRuntimePins } from "./runtime-contract";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakePlan, MessageAnalysis, ReadResult } from "./engine-types";
import type { IntakeRuntimeConfig } from "./runtime-contract";

const at = "2026-12-15T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000235";
const MAILBOX = "contact@equipe.invalid", COLLEAGUE = "collegue@equipe.invalid", CUSTOMER = "client@exemple.invalid";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
type Kind = MessageAnalysis["requests"][number]["kind"];
/** The production profile's « À valider » switches (zero, identify and route, thread link), first mail of a thread without ticket. */
const PROD = { zeroToValidate: true as const, liveRouting: true as const, identifyAndRoute: true as const, threadAlwaysLink: true as const, threadTicketId: null };
const GMAIL_FORWARD = "Peux-tu regarder ?\n\n---------- Forwarded message ---------\nFrom: Client Fictif <client@exemple.invalid>\n"
  + "Date: lun. 14 déc. 2026 à 09:00\nSubject: Mon agent ne répond plus\nTo: <collegue@equipe.invalid>\n\nBonjour, mon agent ne répond plus.";
const provenance = (body: string) => prepareSavIntakeMessage({ id: mid, threadId: "20000000-0000-4000-8000-000000000235", fromEmail: COLLEAGUE,
  toEmails: [MAILBOX], direction: "inbound", receivedAt: at, subject: "Tr: Mon agent ne répond plus", body, bodyComplete: true, unresolvedAttachments: false }).provenance;
const origin = (body: string, from = COLLEAGUE, to: string[] = [MAILBOX], mailbox = MAILBOX) => intakeForwardedOrigin(provenance(body), from, mailbox, to);

describe("intakeForwardedOrigin: what the quote headers say about the relayed customer", () => {
  it("Gmail « Forwarded message / From: » names one outside customer", () => {
    expect(origin(GMAIL_FORWARD)).toEqual({ state: "single", address: CUSTOMER, relayedBy: COLLEAGUE });
  });
  it("Outlook « De : » with its « À : » and a team address in « Cc : » (recipient lines are never headers)", () => {
    expect(origin("Pour toi.\n\nDe : Client Fictif <Client@Exemple.invalid>\nEnvoyé : lundi 14 décembre 2026 09:00\nÀ : collegue@equipe.invalid\n"
      + "Cc : direction@equipe.invalid; autre.client@exemple.invalid\nObjet : Souci\n\nBonjour")).toEqual({ state: "single", address: CUSTOMER, relayedBy: COLLEAGUE });
  });
  it("a Gmail « Nom <\\nadresse> a écrit : » header wrapped on two lines, and « wrote: » alone on its line", () => {
    expect(origin("Vu.\n\nLe lun. 14 déc. 2026 à 09:00, Client Fictif <\nclient@exemple.invalid> a écrit :\n> Bonjour")).toMatchObject({ state: "single", address: CUSTOMER });
    expect(origin("Seen.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Client Fictif <client@exemple.invalid>\nwrote:\n> Hello")).toMatchObject({ state: "single", address: CUSTOMER });
  });
  it("a chain of transfers through colleagues keeps the one outside customer", () => {
    expect(origin("Pour le support.\n\n---------- Forwarded message ---------\nFrom: Autre Collègue <autre@equipe.invalid>\nDate: lun.\nSubject: Tr: Souci\n\n"
      + "---------- Forwarded message ---------\nFrom: Client Fictif <client@exemple.invalid>\nDate: lun.\nSubject: Souci\n\nBonjour")).toMatchObject({ state: "single", address: CUSTOMER });
  });
  it("two outside addresses, no address at all, or an outside direct recipient: a doubt for the team", () => {
    expect(origin("Re.\n\nDe : Fournisseur <vente@autre.invalid>\nEnvoyé : lundi\n\nDe : Client Fictif <client@exemple.invalid>\nEnvoyé : dimanche")).toEqual({ state: "multiple", relayedBy: COLLEAGUE });
    expect(origin("Pour toi.\n\nDe : Client Fictif\nEnvoyé : lundi 14 décembre 2026\nObjet : Souci\n\nBonjour")).toEqual({ state: "none", relayedBy: COLLEAGUE });
    expect(origin(GMAIL_FORWARD, COLLEAGUE, [MAILBOX, CUSTOMER])).toEqual({ state: "direct_recipient", relayedBy: COLLEAGUE });
  });
  it("a sub-domain of the team (a bot on mail.<domain>) is the team, never the customer; a sub-domain sender keeps main's path", () => {
    const BOT = "From: Robot <bot@mail.equipe.invalid>\nDate: lun.\nSubject: Alerte\n\nNotification";
    expect(origin(`Pour info.\n\n---------- Forwarded message ---------\n${BOT}`)).toEqual({ state: "none", relayedBy: COLLEAGUE });
    expect(origin(`Pour info.\n\n---------- Forwarded message ---------\n${BOT}\n\n---------- Forwarded message ---------\nFrom: Client Fictif <client@exemple.invalid>\nDate: lun.\nSubject: Souci\n\nBonjour`))
      .toMatchObject({ state: "single", address: CUSTOMER });
    expect(origin(GMAIL_FORWARD, COLLEAGUE, [MAILBOX, "bot@mail.equipe.invalid"])).toMatchObject({ state: "single", address: CUSTOMER });
    expect(origin(GMAIL_FORWARD, "bot@mail.equipe.invalid")).toEqual({ state: "not_internal" });
  });
  it("an outside sender, a look-alike domain or a public webmail mailbox is never a team relay", () => {
    expect(origin(GMAIL_FORWARD, CUSTOMER)).toEqual({ state: "not_internal" });
    expect(origin(GMAIL_FORWARD, "collegue@equipe.invalid.evil")).toEqual({ state: "not_internal" });
    expect(origin(GMAIL_FORWARD, "ami@gmail.com", [MAILBOX], "support@gmail.com")).toEqual({ state: "not_internal" });
  });
});

function fixture(kinds: Kind[] = ["support"], body = GMAIL_FORWARD, routing?: MessageAnalysis["routing"]) {
  const input: EngineInput = {
    message: { id: mid, threadId: "20000000-0000-4000-8000-000000000235", fromEmail: COLLEAGUE, toEmails: [MAILBOX],
      currentText: "Peux-tu regarder ?", contentComplete: true, direction: "inbound", receivedAt: at },
    conversation: read([]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "fixture-attempt",
  };
  input.conversation = read([input.message]);
  const relayed = origin(body);
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource }, toValidate: PROD,
    ...(relayed.state !== "not_internal" ? { forwardedOrigin: relayed } : {}) };
  const contacts: Record<string, IntakeContact> = { "101": { id: "101", emails: [CUSTOMER] }, "201": { id: "201", emails: [COLLEAGUE] } };
  const analysis: MessageAnalysis = { messageId: mid, requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })),
    ticketSummary: { title: "Agent muet", description: "Le client signale un agent muet", requestIds: kinds.map((_, i) => `r${i}`) }, ...(routing ? { routing } : {}) };
  const lookups: string[] = [];
  const adapters: IntakeAdapters = {
    analyseMessage: async () => structuredClone(analysis),
    findContactsByEmail: async email => { lookups.push(email); return read(Object.values(contacts).filter(c => c.emails.includes(email))); },
    directAssociations: async () => read([]),
    getContact: async id => read(contacts[id]),
    ticketsForContact: async () => ({ ...read([]), reconstructedAsOf: at }),
    ticketHistory: async () => read([]),
    assessIssues: async () => ({ investigationComplete: true, tickets: [] }),
  };
  return { input, policy, contacts, lookups, adapters, run: () => planSavIntake(input, adapters, policy) };
}
const ticketOf = (plan: IntakePlan) => { const d = plan.decision.disposition; if (d.kind !== "ticket") throw Error(`not a ticket: ${d.kind}`); return d; };

describe("engine, setting on: the ticket goes on the relayed customer's contact", () => {
  it("customer found: ticket on the customer's contact, relayed origin proven by the quote header, note « relayé par », colleague never searched", async () => {
    const f = fixture();
    const plan = await f.run();
    const d = ticketOf(plan);
    expect(d.target).toMatchObject({ operation: "create", contactId: "101" });
    expect(d.identity.addressOrigin).toBe("forwarded_original");
    expect(plan.forwardedOrigin).toEqual({ address: CUSTOMER, relayedBy: COLLEAGUE });
    expect(plan.decision.evidence.find(e => e.id === "forwarded-origin")).toMatchObject({ source: "forwarded_header", sourceId: mid });
    expect(plan.noteText).toContain(`Mail relayé par ${COLLEAGUE}`);
    expect(plan.newTicket).toMatchObject({ contactId: "101" });
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
    expect(f.lookups).toEqual([CUSTOMER]);
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
  });
  it("customer without contact: the identification email (the unknown sender's approved template, no special opening) goes to the relayed customer, never the colleague", async () => {
    const f = fixture(); delete f.contacts["101"];
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "forwarded_customer_contact_absent",
      template: { ...resource, variant: "initial_registration_request", language: "fr", additionalFooter: false }, permissionRequired: "send_identity_template" });
    expect(plan.originalRecipientEmails).toEqual([CUSTOMER]);
    expect(plan.forwardedOrigin).toEqual({ address: CUSTOMER, relayedBy: COLLEAGUE });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
    expect(plan.newTicket).toBeUndefined();
    expect(savIntakeDecisionSchema.safeParse(plan.decision).success).toBe(true);
    // The send is addressed only to the proven customer, never to the colleague nor to the mailbox's domain.
    expect(intakeIdentificationRecipient(plan, COLLEAGUE, MAILBOX)).toBe(CUSTOMER);
    expect(intakeIdentificationRecipient(plan, "intrus@equipe.invalid", MAILBOX)).toBeNull();
    const team = structuredClone(plan); team.forwardedOrigin = { address: "autre@equipe.invalid", relayedBy: COLLEAGUE };
    expect(intakeIdentificationRecipient(team, COLLEAGUE, MAILBOX)).toBeNull();
  });
  it("even a plan whose proven address is of the mailbox's domain never sends to it (executor guard, independent of the helper)", async () => {
    const f = fixture(); delete f.contacts["101"];
    f.policy.forwardedOrigin = { state: "single", address: "direction@equipe.invalid", relayedBy: COLLEAGUE };
    const plan = await f.run();
    expect(plan.originalRecipientEmails).toEqual(["direction@equipe.invalid"]);
    expect(intakeIdentificationRecipient(plan, COLLEAGUE, MAILBOX)).toBeNull();
    // Contract: the relayed identification needs its quote-header proof.
    const stripped = structuredClone(plan.decision);
    stripped.evidence = stripped.evidence.filter(e => e.id !== "forwarded-origin");
    if (stripped.disposition.kind !== "request_identification") throw Error("fixture");
    stripped.disposition.evidenceIds = stripped.disposition.evidenceIds.filter(id => id !== "forwarded-origin");
    expect(savIntakeDecisionSchema.safeParse(stripped).error?.issues.map(i => i.message)).toContain("SAV_INTAKE_FORWARDED_HEADER_REQUIRED");
  });
  it("a plan whose proven address is a sub-domain of the team (bot@mail.<domain>) sends nothing (executor guard)", async () => {
    const f = fixture(); delete f.contacts["101"];
    f.policy.forwardedOrigin = { state: "single", address: "bot@mail.equipe.invalid", relayedBy: COLLEAGUE };
    const plan = await f.run();
    expect(plan.originalRecipientEmails).toEqual(["bot@mail.equipe.invalid"]);
    expect(intakeIdentificationRecipient(plan, COLLEAGUE, MAILBOX)).toBeNull();
    expect(intakeIdentificationRecipient(plan, COLLEAGUE, "contact@autre.invalid")).toBeNull();
  });
  it("same template as an unknown sender writing directly; only a missing identification resource (configuration fault) sends the relay to the team", async () => {
    const IDENTIFICATION = { resourceId: "synthetic-unknown-sender-identification", revisionId: "fixture-v2", sha256: "2".repeat(64) };
    const direct = fixture(); delete direct.contacts["101"]; delete direct.contacts["201"]; delete direct.policy.forwardedOrigin;
    const relayed = fixture(); delete relayed.contacts["101"];
    direct.policy.resources.identification = IDENTIFICATION; relayed.policy.resources.identification = IDENTIFICATION;
    const directPlan = await direct.run(), relayedPlan = await relayed.run();
    if (directPlan.decision.disposition.kind !== "request_identification" || relayedPlan.decision.disposition.kind !== "request_identification") throw Error("fixture");
    expect(relayedPlan.decision.disposition.template).toEqual({ ...IDENTIFICATION, variant: "initial_registration_request", language: "fr", additionalFooter: false });
    expect(relayedPlan.decision.disposition.template).toEqual(directPlan.decision.disposition.template);
    expect(relayedPlan.originalRecipientEmails).toEqual([CUSTOMER]);
    const f = fixture(); delete f.contacts["101"]; delete f.policy.resources.identification;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.newTicket).toMatchObject({ contactId: null });
    expect(plan.steps.map(step => step.mutation)).toEqual(["create_ticket", "associate_email", "append_ticket_note"]);
    expect(plan.noteText).toContain("Aucune fiche HubSpot avec l’adresse exacte du client cité.");
    expect(plan.noteText).toContain(`Mail relayé par ${COLLEAGUE}`);
    expect(plan.forwardedOrigin).toBeUndefined();
  });
  it("two outside addresses quoted: ticket without contact for the team, no HubSpot search at all", async () => {
    const f = fixture(["support"], "Re.\n\nDe : Fournisseur <vente@autre.invalid>\nEnvoyé : lundi\n\nDe : Client Fictif <client@exemple.invalid>\nEnvoyé : dimanche");
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.noteText).toContain("plusieurs adresses de client dans les en-têtes cités");
    expect(f.lookups).toEqual([]);
  });
  it("finance stays with the team: on the customer's contact when found, without contact otherwise, never an identification email", async () => {
    const found = await fixture(["finance"]).run();
    expect(found.decision.classification).toBe("finance");
    expect(ticketOf(found).target).toMatchObject({ contactId: "101" });
    expect(ticketOf(found).learning).toBe("excluded");
    const absent = fixture(["finance"]); delete absent.contacts["101"];
    const plan = await absent.run();
    expect(plan.decision).toMatchObject({ classification: "finance", disposition: { kind: "sender_ticket" } });
  });
  it("the identity V2 reads is « unknown »: no automatic V2 reply to the colleague nor to the customer", async () => {
    const plan = await fixture().run();
    expect(qualifyTicketIdentity(plan.decision, { revision: "synthetic-adapter-r1", decidedBy: "synthetic-decision", identity: "sender_unique_crm_match" }, true))
      .toMatchObject({ qualification: { identity: { status: "unknown" } } });
  });
});

describe("unchanged paths", () => {
  it("setting off (no runtime evidence): main's plan, the colleague's own contact as today", async () => {
    const f = fixture(); delete f.policy.forwardedOrigin;
    const plan = await f.run();
    expect(ticketOf(plan).target).toMatchObject({ contactId: "201" });
    expect(ticketOf(plan).identity.addressOrigin).toBe("sender");
    expect(plan.forwardedOrigin).toBeUndefined();
    expect(plan.decision.evidence.some(e => e.source === "forwarded_header")).toBe(false);
    // Fingerprint of this exact fixture computed with origin/main 8a646046b's engine (SAV-235 audit): off is main, byte for byte.
    expect(plan.fingerprint).toBe(MAIN_FINGERPRINT_OFF);
  });
  it("an outside sender keeps every invariant: identification email for an unknown sender, its own contact otherwise", async () => {
    const f = fixture(); f.input.message.fromEmail = "inconnu@exemple.invalid"; f.input.conversation = read([f.input.message]);
    const relayed = intakeForwardedOrigin(provenance(GMAIL_FORWARD), "inconnu@exemple.invalid", MAILBOX, [MAILBOX]);
    expect(relayed.state).toBe("not_internal");
    delete f.policy.forwardedOrigin;
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent" });
    expect(plan.originalRecipientEmails).toEqual(["inconnu@exemple.invalid"]);
    expect(intakeIdentificationRecipient(plan, "inconnu@exemple.invalid", MAILBOX)).toBe("inconnu@exemple.invalid");
  });
  it("a colleague's partnership relay is still routed (Nathan) as on main, never a ticket nor an identification email", async () => {
    const f = fixture(["partnership"], GMAIL_FORWARD, { class: "partenariat", confidence: "high", justification: "Classe synthétique." });
    const on = await f.run();
    delete f.policy.forwardedOrigin;
    const off = await f.run();
    expect(on.decision.disposition).toMatchObject({ kind: "no_ticket", nextAction: "supervised_partnership" });
    expect(on.fingerprint).toBe(off.fingerprint);
  });
});

describe("contract, execution and setting", () => {
  it("contract: a relayed origin without its quote-header proof is refused; a main (sender) plan still parses", async () => {
    const plan = await fixture().run();
    const stripped = structuredClone(plan.decision);
    const d = stripped.disposition; if (d.kind !== "ticket") throw Error("fixture");
    d.identity.evidenceIds = d.identity.evidenceIds.filter(id => id !== "forwarded-origin");
    expect(savIntakeDecisionSchema.safeParse(stripped).error?.issues.map(i => i.message)).toContain("SAV_INTAKE_FORWARDED_HEADER_REQUIRED");
    const old = fixture(); delete old.policy.forwardedOrigin;
    expect(savIntakeDecisionSchema.safeParse((await old.run()).decision).success).toBe(true);
  });
  it("execution reads the customer's proven address; a tampered address or another sender is refused; an old sender plan keeps the sender", async () => {
    const plan = await fixture().run();
    const f = fixture();
    const readers = { findContactsByEmail: f.adapters.findContactsByEmail, directAssociations: f.adapters.directAssociations, getContact: f.adapters.getContact,
      ticketsForContact: f.adapters.ticketsForContact, ticketHistory: f.adapters.ticketHistory };
    const config = { policy: { admittedRelations: [] } } as unknown as IntakeRuntimeConfig;
    const signal = new AbortController().signal;
    expect((await collectExecutionCrm(plan, f.input, config, readers, signal, true)).address).toBe(CUSTOMER);
    const tampered = structuredClone(plan); tampered.forwardedOrigin = { address: "autre@exemple.invalid", relayedBy: COLLEAGUE };
    await expect(collectExecutionCrm(tampered, f.input, config, readers, signal, true)).rejects.toThrow("SAV_INTAKE_EXECUTION_ADDRESS_PROOF_UNRESOLVED");
    await expect(collectExecutionCrm(plan, { ...f.input, message: { ...f.input.message, fromEmail: "intrus@equipe.invalid" } }, config, readers, signal, true))
      .rejects.toThrow("SAV_INTAKE_EXECUTION_ADDRESS_PROOF_UNRESOLVED");
    // Old stock: a plan stored by main (sender origin, the colleague's contact) is resumed as it was, never retargeted.
    const old = fixture(); delete old.policy.forwardedOrigin;
    const stored = JSON.parse(JSON.stringify(await old.run())) as IntakePlan;
    const snapshot = await collectExecutionCrm(stored, f.input, config, readers, signal, true);
    expect(snapshot.address).toBe(COLLEAGUE);
    expect(Object.keys(snapshot.contacts)).toEqual(["201"]);
  });
  it("measurement: one closed outcome per team sender's mail, auth_failed without Gmail's proof, counted without any address", () => {
    expect(savIntakeInternalForwardOutcome({ state: "single", authenticated: true })).toBe("single");
    expect(savIntakeInternalForwardOutcome({ state: "single", authenticated: false })).toBe("auth_failed");
    expect(savIntakeInternalForwardOutcome({ state: "none", authenticated: false })).toBe("auth_failed");
    const line = JSON.parse(savIntakeInternalForwardLogLine("observe", mid, { state: "multiple", authenticated: true }));
    expect(line).toEqual({ event: "sav_intake_internal_forward", revision: "sav-intake-internal-forward-2026-12-15.v2", mode: "observe", messageId: mid,
      outcome: "multiple", headerOutcome: "multiple", authenticated: true });
    expect(summarizeSavIntakeInternalForward([{ outcome: "single", headerOutcome: "single" }, { outcome: "auth_failed", headerOutcome: "single" },
      { outcome: "auth_failed", headerOutcome: "none" }, { outcome: "direct_recipient", headerOutcome: "direct_recipient" }])).toEqual({
      total: 4, outcomes: { single: 1, none: 0, multiple: 0, direct_recipient: 1, auth_failed: 2 }, authFailedByHeader: { single: 1, none: 1 } });
  });
  it("setting: only « observe » and « on »; off and observe keep main's launch hash and routing key, on is a new configuration", () => {
    expect(savIntakeInternalForwardOrigin({})).toBe("off");
    expect(savIntakeInternalForwardOrigin({ SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "ON" })).toBe("off");
    expect(savIntakeInternalForwardOrigin({ SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "observe" })).toBe("observe");
    expect(savIntakeInternalForwardOrigin({ SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "on" })).toBe("on");
    const pins = savIntakeRuntimePins.parse(PINS);
    const env = (value?: string) => ({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", ...(value ? { SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: value } : {}) });
    const hash = (value?: string) => intakeRuntimeConfigurationHash(pins, env(value)), key = (value?: string) => intakeRuntimeRoutingKey(pins, env(value));
    expect([hash("off"), hash("observe"), hash("x")]).toEqual([hash(), hash(), hash()]);
    expect([key("off"), key("observe")]).toEqual([key(), key()]);
    expect(hash("on")).not.toBe(hash());
    expect(key("on")).not.toBe(key());
    // The engine's « À valider » switches do not carry it: the runtime passes the per-mail evidence only.
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "on" })).toBeUndefined();
  });
});

const PINS = { mailboxId: "30000000-0000-4000-8000-000000000235", createdAfter: at, receivedAfter: at, expiresAt: "2026-12-31T00:00:00.000Z",
  codeRevision: "c".repeat(40), resourcesHash: "a".repeat(64), policyHash: "b".repeat(64), maxNanoUsd: 1000, maxCalls: 10 };
const MAIN_FINGERPRINT_OFF = "o31zt-cyZqQ3xlqbKwOcgpamcIXLWb67rps5X-ryxkQ";
