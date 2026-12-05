import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { intakeSelectableTicketIds, planSavIntake } from "./engine";
import { prepareSavIntakeMessage } from "./message";
import { projectSavIntakeProgress } from "./progress";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakePlan, IntakeTicket, MessageAnalysis, ReadResult } from "./engine-types";
import type { SavIntakeStepReceipt } from "./contract";
import { savIntakeSpecificationCases } from "../../../../test/sav-intake-specification";

const at = "2026-10-20T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000001";
const otherMid = "10000000-0000-4000-8000-000000000002";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const warning = "SYNTHETIC MULTIPLE OPEN TICKETS WARNING";
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
const contact = (id = "101", email = "sender@example.test"): IntakeContact => ({ id, emails: [email] });
const ticket = (id = "201", properties: Partial<IntakeTicket> = {}): IntakeTicket => ({
  id, contactIds: ["101"], stage: "open", createdAt: "2026-10-01T00:00:00.000Z", ownerId: null,
  subject: "Synthetic request", content: "Synthetic complete request content", ...properties,
});
function fixture(kinds: MessageAnalysis["requests"][number]["kind"][] = ["support"]) {
  const input: EngineInput = {
    message: { id: mid, threadId: "20000000-0000-4000-8000-000000000001", fromEmail: "sender@example.test", toEmails: ["support@example.test"],
      currentText: "Synthetic current authored request", contentComplete: true, direction: "inbound", receivedAt: at },
    conversation: read([]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "fixture-attempt",
  };
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [{ typeId: 449, category: "HUBSPOT_DEFINED" }],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource,
      multiTicketWarning: { ...resource, text: warning, sha256: createHash("sha256").update(warning).digest("hex") } },
    qualifiedOther: { resource, evidenceSource: "private_rule" },
  };
  const calls: string[] = [];
  const contacts: Record<string, IntakeContact> = { "101": contact(), "102": contact("102", "linked@example.test") };
  const tickets: IntakeTicket[] = [];
  const matches: Record<string, "same" | "different" | "unknown" | "partial"> = {};
  const analysis: MessageAnalysis = { messageId: mid, requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })), ticketSummary: { title: "Synthetic current request", description: "Synthetic description covering all declared requests", requestIds: kinds.map((_, i) => `r${i}`) } };
  const adapters: IntakeAdapters = {
    analyseMessage: async () => { calls.push("analyse"); return analysis; },
    findContactsByEmail: async email => { calls.push(`lookup:${email}`); return read(Object.values(contacts).filter(c => c.emails.includes(email))); },
    directAssociations: async id => { calls.push(`associations:${id}`); return read([]); },
    getContact: async id => { calls.push(`contact:${id}`); return read(contacts[id]); },
    ticketsForContact: async id => { calls.push(`tickets:${id}`); return { ...read(tickets.filter(t => t.contactIds.includes(id))), reconstructedAsOf: at }; },
    ticketHistory: async id => { calls.push(`history:${id}`); return read([{ id: `note-${id}`, kind: "note", text: "Synthetic full history", at }]); },
    assessIdentity: async ({ evidence }) => ({ kind: "unknown", investigationComplete: false, contactIds: [], evidenceIds: evidence.map(e => e.id) }),
    assessIssues: async ({ tickets: found, requests }) => { calls.push("assess"); return { investigationComplete: true, tickets: found.map(({ ticket: t }) => ({
      ticketId: t.id, relation: matches[t.id] ?? "same", requestIds: requests.map(r => r.id), evidenceIds: ["current", `ticket-${t.id}`, `history-${t.id}`],
    })) }; },
  };
  const run = () => planSavIntake(input, adapters, policy);
  const link = () => { adapters.directAssociations = async () => read([{ fromContactId: "101", toContactId: "102", typeId: 449, category: "HUBSPOT_DEFINED" }]); };
  return { input, policy, calls, contacts, tickets, matches, analysis, adapters, run, link };
}
function target(plan: IntakePlan) { expect(plan.decision.disposition.kind).toBe("ticket"); if (plan.decision.disposition.kind !== "ticket") throw Error("fixture"); return plan.decision.disposition; }
function reason(plan: IntakePlan, code: string) { expect(plan.decision.disposition).toMatchObject({ kind: "collect_context", reasons: expect.arrayContaining([code]) }); expect(plan.steps).toEqual([]); }
function receipts(plan: IntakePlan, outcome: "queued" | "acknowledged" | "confirmed" = "confirmed"): SavIntakeStepReceipt[] {
  return plan.steps.map(s => ({ stepId: s.id, attemptId: "attempt", messageId: mid, mutation: s.mutation,
    targetTicketId: s.mutation === "send_identity_template" ? null : s.ticketId ?? "999",
    outcome: outcome === "queued" ? { kind: "queued" } : outcome === "acknowledged" ? { kind: "acknowledged", providerReceiptId: "receipt", acknowledgedAt: at }
      : { kind: "confirmed", providerReceiptId: "receipt", verifiedAt: at, verificationEvidenceIds: ["synthetic-server-verification"] },
  }));
}

// Every specification has either a real engine/projection assertion below or an explicit
// unevaluated runtime criterion. A catalogue parse never counts as an executed scenario.
export const unevaluatedSpecifications: Record<string, string> = {
  C06: "Persistent operator override storage/reload belongs to runtime/UI integration.",
  D01: "F8 race, authoritative dispatch permissions and worker not connected.",
  D02: "Durable provider dispatch/ACK-loss reconciliation not implemented in this lot.",
  D03: "Partial real effects and durable journal not implemented; projection tested separately.",
  D04: "Distributed occupation shared by human action/worker not implemented.",
  D05: "Planner suppresses a known prior send, but durable exactly-once delivery is not implemented.",
  V05: "Dashboard query/counters/search/pagination integration intentionally absent.",
};
const scenarios: Record<string, () => Promise<void>> = {};
for (const id of ["C01", "C04", "C05", "C10"]) scenarios[id] = async () => {
  const f = fixture(); f.input.message.currentText = "Please investigate my upload. A vendor mentioned investing.";
  f.input.conversation = read([{ ...f.input.message, id: otherMid, currentText: "Quoted campaign and commercial pitch", receivedAt: "2026-10-19T10:00:00.000Z" }]);
  f.adapters.analyseMessage = async ({ message, conversation }) => { expect(message.currentText).not.toContain("Quoted campaign"); expect(conversation).toHaveLength(1); return f.analysis; };
  expect(target(await f.run()).target.operation).toBe("create");
};
scenarios.C02 = async () => { const f = fixture(["acknowledgement"]); expect((await f.run()).decision.disposition.kind).toBe("no_ticket"); expect(f.calls).toEqual(["analyse"]); };
scenarios.C03 = async () => { const f = fixture(["other"]); const p = await f.run(); expect(p.progress.view).toBe("other"); expect(p.steps).toEqual([]); };
for (const [id, kind] of [["C07", "partnership"], ["C08", "commercial"], ["C09", "investor"], ["C12", "commercial"]] as const) scenarios[id] = async () => {
  const f = fixture([kind]); const p = await f.run(); expect(p.decision.disposition).toMatchObject({ kind: "no_ticket", nextAction: `supervised_${kind}` });
  expect(p.supervisedResource).toEqual(resource); expect(p.progress).toMatchObject({ view: "to_validate", approval: "human_confirmation_required" }); expect(p.steps).toEqual([]);
};
scenarios.C11 = async () => { const f = fixture(["finance"]); const p = await f.run(); expect(p.decision.classification).toBe("finance"); expect(target(p).learning).toBe("excluded"); };
scenarios.C13 = async () => { const f = fixture(["support", "commercial"]); const t = target(await f.run()); expect(t.requestIds).toHaveLength(2); };
scenarios.C14 = async () => { const f = fixture([]); reason(await f.run(), "classification_incomplete"); };
scenarios.C15 = async () => { const f = fixture(["partnership", "investor"]); reason(await f.run(), "classification_incomplete"); };
scenarios.C16 = async () => { const f = fixture(["finance", "unknown"]); const p = await f.run(); reason(p, "classification_incomplete"); expect(p.decision.classification).toBe("finance"); };
scenarios.I01 = async () => { const f = fixture(); delete f.contacts["101"]; const p = await f.run(); expect(p.decision.disposition).toMatchObject({ kind: "request_identification", template: { variant: "initial_registration_request", additionalFooter: false } }); expect(p.originalRecipientEmails).toEqual([f.input.message.fromEmail]); expect(p.steps.map(s => s.mutation)).toEqual(["send_identity_template"]); };
scenarios.I02 = async () => { const f = fixture(); f.adapters.findContactsByEmail = async () => ({ ...read([]), status: "failed" }); reason(await f.run(), "contact_lookup_failed"); };
function declared() { const f = fixture(); f.input.message.currentText = "My registration email is registered@example.test"; f.analysis.registration = { address: "registered@example.test", sourceMessageId: mid, quote: f.input.message.currentText }; f.contacts["103"] = contact("103", "registered@example.test"); return f; }
scenarios.I03 = async () => { const f = declared(); const p = await f.run(); expect(target(p).target.contactId).toBe("103"); expect(target(p).identity).toMatchObject({ scope: "intake_only", addressOrigin: "customer_declared_registration" }); expect(p.originalRecipientEmails).toEqual(["sender@example.test"]); };
scenarios.I04 = async () => { const f = declared(); delete f.contacts["103"]; expect((await f.run()).decision.disposition).toMatchObject({ kind: "request_identification", template: { variant: "registration_address_not_found" } }); };
scenarios.I05 = async () => { const f = fixture(); f.link(); f.tickets.push(ticket("202", { contactIds: ["102"] })); const t = target(await f.run()); expect(t.target).toMatchObject({ ticketId: "202", contactId: "102" }); expect(t.contactScope.contacts).toHaveLength(2); };
scenarios.I06 = async () => { const f = fixture(); f.tickets.push(ticket("202", { contactIds: ["102"] })); expect(target(await f.run()).target.operation).toBe("create"); expect(f.calls).not.toContain("tickets:102"); };
scenarios.I07 = async () => { const f = fixture(); f.contacts["102"] = contact("102"); const p = await f.run(); reason(p, "contact_ambiguous"); expect(p.progress.kind).toBe("processing"); expect(p.candidateContactIds).toEqual(["101", "102"]); };
scenarios.I08 = async () => { const f = declared(); f.analysis.registration!.sourceMessageId = otherMid; f.input.conversation = read([{ ...f.input.message, id: otherMid, fromEmail: "thirdparty@example.test" }]); reason(await f.run(), "contact_lookup_incomplete"); };
scenarios.R01 = async () => { const p = await fixture().run(); expect(target(p).target).toMatchObject({ operation: "create", contactId: "101", selection: { kind: "retained_email_match" } }); expect(p.newTicket).toMatchObject({ pipeline: "support", stage: "new", source: "email", owner: "leave_unassigned", requestIds: ["r0"] }); expect(p.effects).toBe("not_connected"); };
scenarios.R02 = async () => { const f = fixture(); f.tickets.push(ticket()); const p = await f.run(); expect(target(p).target).toMatchObject({ operation: "link", alreadyNew: false }); expect(p.steps.map(s => s.mutation)).toEqual(["link_ticket", "associate_email", "append_ticket_note", "set_ticket_new"]); };
scenarios.R03 = async () => { const f = fixture(); f.tickets.push(ticket("201", { stage: "new" })); const p = await f.run(); expect(target(p).note).toBeNull(); expect(p.steps.map(s => s.mutation)).toEqual(["link_ticket", "associate_email"]); };
scenarios.R04 = async () => { const f = fixture(); f.tickets.push(ticket(), ticket("202", { createdAt: "2026-10-02T00:00:00.000Z" })); expect(target(await f.run()).target).toMatchObject({ ticketId: "202" }); };
function closed(days: number) { const f = fixture(); f.input.now = "2026-11-10T10:00:00.000Z"; f.tickets.push(ticket("201", { stage: "closed", closedAt: new Date(Date.parse(at) - days * 86_400_000).toISOString() })); return f; }
scenarios.R05 = async () => { expect(target(await closed(14).run()).target).toMatchObject({ operation: "reopen", preserveOwnerId: null }); };
scenarios.R06 = async () => { expect(target(await closed(15).run()).target.operation).toBe("reopen"); };
scenarios.R07 = async () => { expect(target(await closed(16).run()).target).toMatchObject({ operation: "create", predecessor: { ticketId: "201", contactId: "101" } }); };
scenarios.R08 = async () => { const f = closed(-1); reason(await f.run(), "ticket_closure_date_unknown"); };
scenarios.R09 = scenarios.I05;
scenarios.R10 = async () => { const f = fixture(); f.link(); f.tickets.push(ticket("201", { contactIds: ["102", "101"] })); await f.run(); expect(f.calls.filter(c => c === "history:201")).toHaveLength(1); };
scenarios.R11 = async () => { const f = fixture(); f.tickets.push(ticket(), ticket("202")); f.matches["202"] = "different"; const p = await f.run(); expect(target(p).target).toMatchObject({ ticketId: "201" }); expect(p.noteText?.startsWith(warning)).toBe(true); expect(p.steps.every(s => s.ticketId === "201")).toBe(true); };
scenarios.R12 = async () => { const f = fixture(); f.link(); f.tickets.push(ticket(), ticket("202", { contactIds: ["102"] })); f.matches["202"] = "different"; expect(target(await f.run()).note).toMatchObject({ warningPrefix: null }); };
scenarios.R13 = async () => { const f = fixture(); f.adapters.ticketsForContact = async () => ({ ...read([]), status: "partial" }); reason(await f.run(), "ticket_search_incomplete"); };
scenarios.R14 = async () => { const p = await fixture().run(); expect(target(p).target.operation).toBe("create"); expect(Object.keys(p)).not.toContain("replyDraft"); };
scenarios.R15 = async () => { const f = fixture(["support", "support"]); expect(target(await f.run()).requestIds).toEqual(["r0", "r1"]); };
scenarios.R16 = async () => { const f = fixture(); f.tickets.push(ticket()); f.matches["201"] = "different"; const p = await f.run(); expect(target(p).target.operation).toBe("create"); expect(target(p).note?.kind).toBe("multi_ticket_warning_only"); };
scenarios.R17 = async () => { const f = fixture(["support", "support"]); f.tickets.push(ticket(), ticket("202")); f.matches["201"] = "partial"; f.matches["202"] = "partial"; const p = await f.run(); reason(p, "same_issue_unresolved"); expect(p.progress.kind).toBe("human_choice"); };
scenarios.R18 = scenarios.R05;
scenarios.R19 = async () => { const f = closed(1); delete f.tickets[0].ownerId; reason(await f.run(), "ticket_owner_unknown"); };
scenarios.R20 = async () => { const f = fixture(); f.tickets.push(ticket("201", { stage: "new" }), ticket("202", { createdAt: "2026-09-01T00:00:00.000Z" })); f.matches["202"] = "different"; const p = await f.run(); expect(target(p).note?.kind).toBe("multi_ticket_warning_only"); expect(p.steps.map(s => s.mutation)).not.toContain("set_ticket_new"); };
scenarios.R21 = async () => { const f = fixture(); f.link(); expect(target(await f.run()).target.contactId).toBe("101"); };
scenarios.R22 = async () => { const f = fixture(); f.contacts["102"] = contact("102"); f.adapters.assessIdentity = async ({ candidates, evidence }) => {
  expect(candidates).toHaveLength(2); expect(f.calls).toContain("tickets:101"); expect(f.calls).toContain("tickets:102");
  return { kind: "equivalent", investigationComplete: true, contactIds: ["101", "102"], evidenceIds: evidence.map(e => e.id) };
}; const p = await f.run(); reason(p, "contact_ambiguous"); expect(p.progress.kind).toBe("human_choice"); expect(p.candidateContactIds).toEqual(["101", "102"]); expect(p.progress).toMatchObject({ evidenceIds: expect.arrayContaining(["contact-101", "contact-102"]) }); };
scenarios.R23 = async () => { const f = fixture(); f.adapters.ticketsForContact = async () => read([ticket("201", { contactIds: ["102"] })]); reason(await f.run(), "ticket_search_incomplete"); };
scenarios.R24 = async () => { const f = fixture(); f.tickets.push(ticket()); f.adapters.assessIssues = async () => ({ investigationComplete: true, tickets: [{ ticketId: "201", relation: "same", requestIds: ["r0"], evidenceIds: ["current", "ticket-201"] }] }); reason(await f.run(), "same_issue_unresolved"); };
scenarios.R25 = async () => { const f = closed(16); f.link(); f.tickets[0].contactIds = ["102"]; const t = target(await f.run()); expect(t.target).toMatchObject({ operation: "create", contactId: "101", predecessor: { contactId: "102", contactAssociationEvidenceId: "membership-201-102" } }); };
for (const [id, kinds] of Object.entries({ L01: ["finance"], L02: ["cancellation"], L03: ["support", "finance"], L05: ["support", "finance"], L06: ["finance"], L07: ["support", "cancellation"] } as const)) scenarios[id] = async () => {
  const f = fixture([...kinds]); const p = await f.run(); expect(target(p).learning).toBe("excluded"); expect(target(p).requestIds).toHaveLength(kinds.length);
  expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p) }).view).toBe("sensitive");
};
scenarios.L04 = async () => { const f = fixture(); f.input.message.currentText = "How do I add calling credits?"; const p = await f.run(); expect(p.decision.classification).toBe("support"); expect(target(p).learning).toBe("eligible_after_confirmed_effect"); };
for (const id of ["D06", "D07"]) scenarios[id] = async () => { const p = await fixture().run(); const rs = receipts(p); if (id === "D06") rs[0].messageId = otherMid; else rs[0].attemptId = "old"; expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: rs, learningObservationId: "observation" }).view).toBeNull(); };
scenarios.D08 = async () => { const f = fixture(); f.tickets.push(ticket()); const p = await f.run(); f.input.identificationAttemptId = "retry"; const q = await f.run(); expect(target(p).note).toEqual(target(q).note); expect(target(p).note).toMatchObject({ deduplication: "source_message_and_final_ticket", sourceMessageId: mid }); };
scenarios.D09 = async () => { const f = closed(1); f.tickets.push(ticket("202")); f.matches["202"] = "different"; const p = await f.run(); expect(target(p).note).toMatchObject({ kind: "existing_return_summary", warningPrefix: { placement: "before_summary" } }); expect(p.noteText?.split("\n\n")[0]).toBe(warning); expect(p.steps.filter(s => s.mutation === "append_ticket_note")).toHaveLength(1); };
scenarios.V01 = async () => { const p = await fixture().run(); for (const state of ["queued", "acknowledged"] as const) expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p, state), learningObservationId: "observation" }).view).toBeNull(); };
scenarios.V02 = async () => { const f = fixture(); delete f.contacts["101"]; const p = await f.run(); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p, "queued") }).view).toBeNull(); };
scenarios.V03 = async () => { const f = fixture(); f.adapters.findContactsByEmail = async () => { throw Error("synthetic failure"); }; const p = await f.run(); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: [], retry: { retryAt: "2026-10-20T10:01:00.000Z", reasonCode: "retry-contact" } })).toMatchObject({ kind: "retry_scheduled", view: null }); };
scenarios.V04 = async () => { const p = await fixture().run(); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p), completion: { ticketId: "999", closureEvidenceIds: ["closed"], balance: "complete", balanceEvidenceIds: [] } }).view).not.toBe("completed"); };
scenarios.V06 = scenarios.C09;
scenarios.V07 = async () => { const p = await fixture().run(); expect(p.progress.kind).toBe("processing"); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p), learningObservationId: "observation" }).view).toBe("learning"); };
scenarios.V08 = async () => { const p = await fixture().run(); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p), completion: { ticketId: "999", closureEvidenceIds: ["closed"], balance: "complete", balanceEvidenceIds: ["balance"], knowledgeCandidateStatus: "awaiting_validation" } }).view).toBe("completed"); };
scenarios.V09 = async () => { const p = await fixture(["finance"]).run(); expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: receipts(p), completion: { ticketId: "999", closureEvidenceIds: ["closed"], balance: "not_applicable_sensitive", balanceEvidenceIds: [] } }).view).toBe("completed"); };

describe("SAV87 specification coverage using the executed local planner", () => {
  it("accounts for all 74 unique specifications without inventing a result", () => {
    expect(savIntakeSpecificationCases).toHaveLength(74);
    expect(Object.keys(scenarios).sort()).toEqual(savIntakeSpecificationCases.map(c => c.id).filter(id => !unevaluatedSpecifications[id]).sort());
  });
  for (const spec of savIntakeSpecificationCases) {
    if (unevaluatedSpecifications[spec.id]) it.todo(`${spec.id} — NON ÉVALUÉ: ${unevaluatedSpecifications[spec.id]}`);
    else it(`${spec.id}: ${spec.facts[0]} (planning/projection only)`, scenarios[spec.id]);
  }
});

describe("synthetic regressions derived from the reliability study, no client corpus", () => {
  it("08: participant coordination does not inherit the financial quotation or old thread contact", async () => {
    const f = fixture(["acknowledgement"]); f.input.message.toEmails = ["peer@example.test"];
    const p = await f.run(); expect(p.steps).toEqual([]); expect(f.calls).not.toContain("lookup:sender@example.test");
  });
  it("24: positive resolution acknowledgement does not reopen a now-closed ticket", async () => {
    const f = fixture(["acknowledgement"]); f.tickets.push(ticket("201", { stage: "closed", closedAt: "2026-10-20T10:06:00.000Z" }));
    expect((await f.run()).decision.disposition.kind).toBe("no_ticket");
  });
  it("34: use an account already declared in a past customer message, even when sender has a different contact", async () => {
    const f = declared(); f.analysis.registration!.sourceMessageId = otherMid;
    f.input.conversation = read([{ ...f.input.message, id: otherMid, receivedAt: "2026-10-19T10:00:00.000Z" }]);
    f.input.message.currentText = "Please confirm that the subscription was stopped.";
    f.tickets.push(ticket("203", { contactIds: ["103"] }));
    const p = await f.run(); expect(target(p).target).toMatchObject({ operation: "link", ticketId: "203", contactId: "103" });
    expect(f.calls).not.toContain("tickets:101"); expect(p.originalRecipientEmails).toEqual(["sender@example.test"]);
  });
  it("37: a secondary email resolves the existing record without a redundant template", async () => {
    const f = fixture(); f.contacts["101"].emails = ["primary@example.test", "sender@example.test"];
    expect(target(await f.run()).contactScope.primaryContactId).toBe("101");
  });
  it("37: exclude the second hop even when returned in the association payload", async () => {
    const f = fixture(); f.adapters.directAssociations = async () => read([
      { fromContactId: "101", toContactId: "102", typeId: 449, category: "HUBSPOT_DEFINED" },
      { fromContactId: "102", toContactId: "103", typeId: 449, category: "HUBSPOT_DEFINED" },
    ]); f.contacts["103"] = contact("103", "secondhop@example.test");
    expect(target(await f.run()).contactScope.contacts.map(c => c.contactId)).toEqual(["101", "102"]);
    expect(f.calls).not.toContain("contact:103"); expect(f.calls).not.toContain("associations:102");
  });
  it("does not turn seven absent bodies or image-only messages into classified references", async () => {
    const f = fixture(); f.input.message.contentComplete = false; reason(await f.run(), "classification_incomplete"); expect(f.calls).toEqual([]);
    f.input.message.contentComplete = true; f.input.message.currentText = ""; reason(await f.run(), "classification_incomplete");
  });
});

describe("bounds, source bindings and fail-closed behavior", () => {
  it("ignores an old linked ticket when the latest proven equivalent is newer", scenarios.R04);
  it("refuses an alias lookup whose complete email list was not supplied", async () => { const f = fixture(); f.adapters.findContactsByEmail = async () => read([contact("101", "primary@example.test")]); reason(await f.run(), "contact_lookup_incomplete"); });
  it("fails closed on incomplete notes even with matching title", async () => { const f = fixture(); f.tickets.push(ticket()); f.adapters.ticketHistory = async () => ({ ...read([]), status: "partial" }); reason(await f.run(), "history_incomplete"); });
  it("does not use current snapshots as historical truth", async () => { const f = fixture(); f.input.mode = "at_receipt"; f.adapters.ticketsForContact = async () => ({ ...read([]), reconstructedAsOf: undefined }); reason(await f.run(), "history_incomplete"); });
  it("includes a ticket created after reception in a current reprise, avoiding a duplicate", async () => { const f = fixture(); f.input.now = "2026-10-21T10:00:00.000Z"; f.tickets.push(ticket("201", { createdAt: "2026-10-20T10:03:00.000Z" })); expect(target(await f.run()).target.operation).toBe("link"); });
  it("does not choose a ticket created after reception for a reconstructed historical decision", async () => { const f = fixture(); f.input.mode = "at_receipt"; f.input.now = "2026-10-21T10:00:00.000Z"; f.tickets.push(ticket("201", { createdAt: "2026-10-20T10:03:00.000Z" })); expect(target(await f.run()).target.operation).toBe("create"); });
  it("does not break a tie between equivalent closed tickets arbitrarily", async () => { const f = closed(1); f.tickets.push(ticket("202", { stage: "closed", closedAt: "2026-10-19T12:00:00.000Z" })); reason(await f.run(), "same_issue_unresolved"); });
  it("offers only the newest same-issue open ties, and links the ticket that the operator selected", async () => {
    const f = fixture();
    f.tickets.push(ticket("201"), ticket("202"), ticket("203", { createdAt: "2026-09-01T00:00:00Z" }), ticket("204"));
    f.matches["204"] = "different";
    expect(intakeSelectableTicketIds(await f.run(), [])).toEqual(["201", "202"]);
    f.input.humanResolution = { choiceId: "open-tie", at, ticketId: "202" };
    expect(target(await f.run()).target).toMatchObject({ operation: "link", ticketId: "202" });
  });
  it("offers recent matching closed tickets only and reopens the selected recent ticket", async () => {
    const f = closed(1);
    f.tickets.push(ticket("202", { stage: "closed", closedAt: "2026-10-19T12:00:00Z" }),
      ticket("203", { stage: "closed", closedAt: "2026-10-02T00:00:00Z" }), ticket("204"));
    f.matches["204"] = "different";
    expect(intakeSelectableTicketIds(await f.run(), [])).toEqual(["201", "202"]);
    f.input.humanResolution = { choiceId: "recent-tie", at, ticketId: "202" };
    expect(target(await f.run()).target).toMatchObject({ operation: "reopen", ticketId: "202", preserveOwnerId: null });
  });
  it("offers only old matching predecessors and creates the new ticket with the chosen predecessor", async () => {
    const f = closed(16);
    f.tickets.push(ticket("202", { stage: "closed", closedAt: "2026-10-02T00:00:00Z" }), ticket("204"));
    f.matches["204"] = "different";
    expect(intakeSelectableTicketIds(await f.run(), [])).toEqual(["201", "202"]);
    f.input.humanResolution = { choiceId: "old-tie", at, ticketId: "202" };
    expect(target(await f.run()).target).toMatchObject({ operation: "create", predecessor: { ticketId: "202" } });
  });
  it("declines an unrelated old ticket as a predecessor even if a direct operator override names it", async () => {
    const f = closed(16);
    f.tickets.push(ticket("202", { stage: "closed", closedAt: "2026-10-02T00:00:00Z" }));
    f.matches["202"] = "different";
    f.input.humanResolution = { choiceId: "unrelated-old-ticket", at, ticketId: "202" };
    reason(await f.run(), "same_issue_unresolved");
  });
  it("limits unresponsive injected readers and propagates AbortSignal", async () => { const f = fixture(); let signal: AbortSignal | undefined; f.adapters.findContactsByEmail = async (_, s) => { signal = s; return new Promise(() => {}); }; const p = await planSavIntake(f.input, f.adapters, f.policy, { timeoutMs: 5 }); reason(p, "contact_lookup_failed"); expect(signal?.aborted).toBe(true); });
  it("caps reads rather than manufacture complete absence", async () => { const f = fixture(); reason(await planSavIntake(f.input, f.adapters, f.policy, { readCalls: 1 }), "contact_lookup_failed"); });
  it("does not dispatch a second template when the supplied journal says it is uncertain", async () => { const f = fixture(); delete f.contacts["101"]; f.input.previousIdentification = { messageId: mid, address: "sender@example.test", state: "uncertain" }; expect((await f.run()).steps).toEqual([]); });
  it("retains sensitive precedence despite a matching noise rule", scenarios.C11);
  it("rejects requests attributed only to another message", async () => { const f = fixture(); f.analysis.requests[0].currentMessageId = otherMid; reason(await f.run(), "classification_incomplete"); });
  it("rejects stale/superseded current input before any provider call", async () => { const f = fixture(); f.input.latestInboundMessageId = otherMid; reason(await f.run(), "history_incomplete"); expect(f.calls).toEqual([]); });
  it("requires a private warning resource with the exact approved content hash", async () => { const f = fixture(); f.tickets.push(ticket(), ticket("202")); f.matches["202"] = "different"; f.policy.resources.multiTicketWarning!.sha256 = "0".repeat(64); reason(await f.run(), "private_resource_unavailable"); });
  it("is stable under order changes and deduplicates identical ticket snapshots", async () => { const f = fixture(); f.link(); f.tickets.push(ticket("202", { createdAt: "2026-10-02T00:00:00.000Z" }), ticket()); const a = await f.run(); f.tickets.reverse(); const b = await f.run(); expect(a).toEqual(b); });
  it("rejects a false matching result covering only one of two requests", async () => { const f = fixture(["support", "support"]); f.tickets.push(ticket()); f.adapters.assessIssues = async () => ({ investigationComplete: true, tickets: [{ ticketId: "201", relation: "same", requestIds: ["r0"], evidenceIds: ["current", "ticket-201", "history-201"] }] }); reason(await f.run(), "same_issue_unresolved"); });
  it("rejects mutation substitution in otherwise confirmed receipts", async () => { const p = await fixture().run(); const rs = receipts(p); rs[0].mutation = "link_ticket"; expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: rs, learningObservationId: "observation" }).view).toBeNull(); });
  it.each([
    { state: "omitted", requestIds: undefined },
    { state: "empty", requestIds: [] },
    { state: "incomplete", requestIds: ["r0"] },
  ])("keeps the title and binds every request when summary request IDs are $state", async ({ requestIds }) => {
    const f = fixture(["support", "support"]);
    f.analysis.ticketSummary!.requestIds = requestIds;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.newTicket).toMatchObject({ title: "Synthetic current request", requestIds: ["r0", "r1"] });
  });

  it("keeps a nine-word model title and puts the triage reason in the note", async () => {
    const f = fixture(["unknown"]);
    f.policy.toValidate = { zeroToValidate: true };
    const title = "Agenda bloqué quand le client ajoute un nouveau compte";
    f.analysis.ticketSummary!.title = `  ${title}  `;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.newTicket?.title).toBe(title);
    expect(plan.noteText).toContain("Demande à qualifier.");
  });

  it("cuts a 200-character model title at the last whole word within 80 characters", async () => {
    const f = fixture();
    const prefix = "La synchronisation du calendrier échoue malgré une nouvelle configuration";
    const suffix = " supplémentaire pour plusieurs agendas importés depuis le compte de l’entreprise et liés à ses différents collaborateurs externes.";
    f.analysis.ticketSummary!.title = (prefix + suffix).slice(0, 200);
    expect(f.analysis.ticketSummary!.title).toHaveLength(200);
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.newTicket?.title).toBe(prefix);
  });

  it.each([
    { subject: "La synchronisation du calendrier échoue malgré une nouvelle configuration supplémentaire", title: "La synchronisation du calendrier échoue malgré une nouvelle configuration" },
    { subject: "  ", title: "Le calendrier partagé disparaît dans le compte après chaque" },
  ])("uses the first whole words of the subject or message when the model gives no title", async ({ subject, title }) => {
    const f = fixture();
    f.input.sourceSubject = subject;
    f.input.message.currentText = "Le calendrier partagé disparaît dans le compte après chaque synchronisation complète.";
    f.analysis.ticketSummary!.title = "  ";
    expect((await f.run()).newTicket?.title).toBe(title);
  });
});

describe("independent review regressions F1-F7", () => {
  it("F1 rejects confirmed receipts from an older creation targeting a different contact", async () => {
    const f = fixture(); const old = await f.run(); const oldReceipts = receipts(old);
    delete f.contacts["101"]; f.contacts["103"] = contact("103"); const next = await f.run();
    expect(target(next).target.contactId).toBe("103"); expect(next.fingerprint).not.toBe(old.fingerprint);
    expect(projectSavIntakeProgress(next, { attemptId: "attempt", receipts: oldReceipts, learningObservationId: "observation" }).view).toBeNull();
  });
  it("F1 binds receipt step IDs to summary content and refuses a trimmed step list", async () => {
    const f = fixture(); const old = await f.run(); f.analysis.ticketSummary!.description += " Changed context.";
    const next = await f.run(); expect(projectSavIntakeProgress(next, { attemptId: "attempt", receipts: receipts(old), learningObservationId: "observation" }).view).toBeNull();
    const shortened = structuredClone(old); shortened.steps.pop(); expect(projectSavIntakeProgress(shortened, { attemptId: "attempt", receipts: receipts(shortened), learningObservationId: "observation" }).view).toBeNull();
  });
  it("F1 rejects a modified plan and malformed receipt without throwing", async () => {
    const p = await fixture().run(); const modified = structuredClone(p); modified.newTicket!.description += " tampered";
    expect(projectSavIntakeProgress(modified, { attemptId: "attempt", receipts: receipts(p), learningObservationId: "observation" }).view).toBeNull();
    expect(projectSavIntakeProgress(p, { attemptId: "attempt", receipts: [null] as unknown as SavIntakeStepReceipt[] }).view).toBeNull();
  });
  it("F2 preserves actual observation dates including negative lookup evidence", async () => {
    const f = fixture(); const observedAt = "2026-10-18T10:00:00.000Z"; f.adapters.findContactsByEmail = async () => ({ ...read([contact()]), observedAt });
    f.adapters.ticketsForContact = async () => ({ ...read([]), observedAt }); f.adapters.directAssociations = async () => ({ ...read([]), observedAt });
    const p = await f.run(); for (const id of ["email-lookup", "contact-101", "ticket-search-101", "association-search"]) expect(p.decision.evidence.find(e => e.id === id)?.observedAt).toBe(observedAt);
    f.adapters.findContactsByEmail = async () => ({ ...read([]), observedAt }); const missing = await f.run(); expect(missing.decision.evidence.find(e => e.id === "email-lookup")?.observedAt).toBe(observedAt);
  });
  it("F3 requires historical reconstruction for lookup, associations, related contact and histories", async () => {
    for (const part of ["lookup", "associations", "contact", "history"]) {
      const f = fixture(); f.input.mode = "at_receipt"; f.link(); f.tickets.push(ticket());
      if (part === "lookup") f.adapters.findContactsByEmail = async () => ({ ...read([contact()]), reconstructedAsOf: undefined });
      if (part === "associations") f.adapters.directAssociations = async () => ({ ...read([]), reconstructedAsOf: undefined });
      if (part === "contact") f.adapters.getContact = async () => ({ ...read(contact("102", "linked@example.test")), reconstructedAsOf: undefined });
      if (part === "history") f.adapters.ticketHistory = async () => ({ ...read([]), reconstructedAsOf: undefined });
      reason(await f.run(), "history_incomplete");
    }
  });
  it("F4 stops at the evidence cap safely when tickets have dense multi-contact membership", async () => {
    const f = fixture(); const ids = Array.from({ length: 10 }, (_, i) => String(101 + i));
    for (const id of ids.slice(1)) f.contacts[id] = contact(id, `linked${id}@example.test`);
    f.adapters.directAssociations = async () => read(ids.slice(1).map(id => ({ fromContactId: "101", toContactId: id, category: "HUBSPOT_DEFINED", typeId: 449 })));
    for (let i = 0; i < 7; i++) f.tickets.push(ticket(String(201 + i), { contactIds: ids }));
    const p = await f.run(); reason(p, "history_incomplete"); expect(p.decision.evidence.length).toBeLessThanOrEqual(95);
  });
  it("F5 neutral request permutations preserve classification, view and plan", async () => {
    const f = fixture(["other", "acknowledgement"]); const a = await f.run(); f.analysis.requests.reverse(); const b = await f.run(); expect(a).toEqual(b);
  });
  it("F6 normalizes history and issue assessment order", async () => {
    const f = fixture(); f.tickets.push(ticket(), ticket("202", { createdAt: "2026-10-02T00:00:00.000Z" }));
    let reverse = false; f.adapters.ticketHistory = async () => { const h = [ { id: "a", kind: "note" as const, text: "first", at: "2026-10-19T10:00:00.000Z" }, { id: "b", kind: "email" as const, text: "second", at } ]; return read(reverse ? h.reverse() : h); };
    const assess = f.adapters.assessIssues; f.adapters.assessIssues = async (arg, signal) => { const r = await assess(arg, signal); if (reverse) { r.tickets.reverse(); for (const row of r.tickets) row.evidenceIds.reverse(); } return r; };
    const a = await f.run(); reverse = true; const b = await f.run(); expect(a).toEqual(b);
  });
  it("F6 rejects conflicting history records sharing one event ID", async () => { const f = fixture(); f.tickets.push(ticket()); f.adapters.ticketHistory = async () => read([{ id: "a", kind: "note", text: "first", at }, { id: "a", kind: "note", text: "contradiction", at }]); reason(await f.run(), "history_incomplete"); });
  it("F7 preserves unresolved contacts without claiming investigation complete", scenarios.I07);
  it("F7 permits only a targeted choice after complete candidate investigation and explicit equivalence", scenarios.R22);
  it("F7 resolves a uniquely qualified candidate after reading both candidate histories", async () => {
    const f = fixture(); f.contacts["102"] = contact("102"); f.tickets.push(ticket("202", { contactIds: ["102"] }));
    f.adapters.assessIdentity = async ({ candidates, evidence }) => { expect(candidates[1].tickets[0].history).toHaveLength(1); return { kind: "unique", investigationComplete: true, contactIds: ["102"], evidenceIds: evidence.map(e => e.id) }; };
    const p = await f.run(); expect(target(p).target).toMatchObject({ operation: "link", contactId: "102", ticketId: "202" });
  });
});

describe("counter-review regressions C1-C4", () => {
  it("C1 returns a valid context plan for non-ISO source observations", async () => {
    const f = fixture();
    f.adapters.findContactsByEmail = async () => ({ ...read([contact()]), observedAt: "October 20, 2026 10:00:00 UTC" });
    reason(await f.run(), "contact_lookup_incomplete");
  });
  it("C1 preserves the source instant while normalizing ISO offsets to UTC", async () => {
    const f = fixture();
    f.adapters.findContactsByEmail = async () => ({ ...read([contact()]), observedAt: "2026-10-20T11:30:00+02:00" });
    const p = await f.run();
    expect(target(p).target.operation).toBe("create");
    expect(p.decision.evidence.find(e => e.id === "contact-101")?.observedAt).toBe("2026-10-20T09:30:00.000Z");
  });
  it("C1 rejects a non-ISO input clock at the input boundary", async () => {
    const f = fixture(); f.input.now = "October 21, 2026 10:00:00 UTC";
    await expect(f.run()).rejects.toThrow("SAV_INTAKE_INPUT_INVALID");
    expect(f.calls).toEqual([]);
  });
  function ambiguous() {
    const f = fixture(); f.input.now = "2026-10-20T10:01:00.000Z";
    f.contacts["102"] = contact("102");
    f.adapters.assessIdentity = async ({ evidence }) => ({ kind: "unique", investigationComplete: true, contactIds: ["102"], evidenceIds: evidence.map(e => e.id) });
    f.adapters.directAssociations = async () => read([{ fromContactId: "102", toContactId: "101", typeId: 449, category: "HUBSPOT_DEFINED" }]);
    return f;
  }
  it("C2 accepts identical contact content re-read later and preserves the earliest observation", async () => {
    const f = ambiguous();
    f.adapters.getContact = async () => ({ ...read(contact()), observedAt: "2026-10-20T10:00:01.000Z" });
    const p = await f.run();
    expect(target(p).target.contactId).toBe("102");
    expect(target(p).contactScope.contacts.map(c => c.contactId)).toEqual(["102", "101"]);
    expect(p.decision.evidence.find(e => e.id === "contact-101")?.observedAt).toBe(at);
  });
  it("C2 still refuses contradictory content for a previously observed contact", async () => {
    const f = ambiguous(); f.adapters.getContact = async () => read(contact("101", "changed@example.test"));
    reason(await f.run(), "history_incomplete");
  });
  it("C3 normalizes ticket contact membership before hashing both search paths", async () => {
    for (const identity of [false, true]) {
      const f = identity ? ambiguous() : fixture();
      if (!identity) f.link();
      f.tickets.push(ticket("201", { contactIds: ["101", "102"] }));
      const a = await f.run(); expect(target(a).target.operation).toBe("link");
      f.tickets[0].contactIds = ["102", "101", "102"];
      const b = await f.run(); expect(b).toEqual(a);
    }
  });
  it("C4 excludes post-reception tickets before identity investigation and evidence", async () => {
    const f = ambiguous(); f.input.mode = "at_receipt";
    f.tickets.push(ticket("202", { contactIds: ["102"], createdAt: "2026-10-20T10:00:30.000Z" }));
    let investigated: string[] | undefined;
    const qualify = f.adapters.assessIdentity!;
    f.adapters.assessIdentity = async (args, signal) => {
      investigated = args.candidates.flatMap(c => c.tickets.map(row => row.ticket.id));
      return qualify(args, signal);
    };
    const p = await f.run();
    expect(investigated).toEqual([]);
    expect(target(p).target.operation).toBe("create");
    expect(f.calls).not.toContain("history:202");
    expect(p.decision.evidence.some(e => e.sourceId === "202")).toBe(false);
  });
  it("C4 requires known creation dates during identity investigation", async () => {
    const f = ambiguous(); f.tickets.push(ticket("202", { contactIds: ["102"], createdAt: undefined }));
    reason(await f.run(), "ticket_creation_date_unknown");
  });
});

it("keeps three grouped images, ambiguous identity and full ticket comparison within three model calls",async()=>{
  const {syntheticImage,attachmentMetadata}=await import("../../../../test/sav-attachments");
  const {prepareSavAttachmentSelection}=await import("../attachment-reader");
  const {createSavIntakeSemanticReaders}=await import("./model-readers");
  const bytes=await Promise.all([syntheticImage("png"),syntheticImage("jpeg"),syntheticImage("webp")]);
  const items=bytes.map((b,i)=>({...attachmentMetadata(b.length,String(i+1)),mimeType:["image/png","image/jpeg","image/webp"][i]}));
  const prepared=await prepareSavAttachmentSelection({metadata:items,expected:{mailboxEmail:items[0].reference!.mailboxEmail,gmailMessageId:items[0].reference!.gmailMessageId,gmailThreadId:items[0].reference!.gmailThreadId}},
    {download:async(ref)=>bytes[Number(ref.partId)-1]});
  const f=fixture();f.contacts["102"].emails=[f.input.message.fromEmail];
  f.tickets.push(ticket("201"),ticket("202",{contactIds:["102"]}));
  f.input.message.attachmentInputs=prepared.observations.map(o=>({sourceId:o.sourceId,fileHash:o.fileHash!}));
  const calls:Parameters<import("./model-readers").IntakeGeminiCall>[0][]=[],stored:unknown[]=[];
  const readers=createSavIntakeSemanticReaders({model:"gemini-3.6-flash",attachments:{prepared,onRead:observations=>stored.push(structuredClone(observations))},call:async arg=>{
    calls.push(arg);const data=JSON.parse(arg.body.contents[0].parts[0].text),grounding=data.citationCatalogue.map((entry:{id:string})=>({quoteId:entry.id}));
    let json:unknown;
    if(arg.phase==="understanding"){
      expect(arg.media).toHaveLength(3);
      json={messageId:mid,requests:[{id:"r1",kind:"support",currentMessageId:mid,quoteId:data.citationCatalogue.find((e:{sourceId:string})=>e.sourceId==="current").id}],ticketSummary:{title:"Synthetic application failure",description:"Synthetic current authored request",requestIds:["r1"]},images:bytes.map((_,index)=>({index,readability:"readable",text:`Error E${index}`,uncertainties:[],regions:[]}))};
    }else if(data.candidates){
      json={kind:"unique",investigationComplete:true,contactIds:["101"],evidenceIds:data.evidence.map((e:{id:string})=>e.id),grounding,rationale:"Synthetic complete comparison"};
    }else{
      expect(data.citationCatalogue.some((e:{sourceId:string})=>e.sourceId.startsWith("attachment:"))).toBe(true);
      json={investigationComplete:true,tickets:data.tickets.map((t:{ticket:{id:string}})=>({ticketId:t.ticket.id,relation:"different",requestIds:["r1"],evidenceIds:["current",`ticket-${t.ticket.id}`,`history-${t.ticket.id}`],grounding,rationale:"Synthetic distinct request"}))};
    }
    return {json:arg.sanitizeResponse?arg.sanitizeResponse(json):json,metadata:{inputTokens:100,outputTokens:100,thoughtTokens:0,totalTokens:200}};
  }});
  const result=await planSavIntake(f.input,{...f.adapters,...readers},f.policy);
  expect(result.decision.disposition).toMatchObject({kind:"ticket",target:{operation:"create",contactId:"101"}});
  expect(calls.map(c=>c.phase)).toEqual(["understanding","ticket_matching","ticket_matching"]);
  expect(result.decision.evidence.filter(e=>e.source==="current_attachment")).toHaveLength(3);
  expect(stored).toHaveLength(1);expect(result.steps.every(step=>step.status==="not_dispatched")).toBe(true);
});

it("registration continuation preserves the initial request as a separate source and the original recipient",async()=>{
 const f=fixture();const initial={...f.input.message,id:otherMid,receivedAt:"2026-10-19T10:00:00.000Z",currentText:"My connection is failing."};
 f.input.message.currentText="My registration email is linked@example.test";
 f.input.conversation=read([initial,f.input.message]);
 f.input.previousIdentification={messageId:otherMid,address:f.input.message.fromEmail,state:"confirmed"};
 f.input.identificationContinuation={initialMessageId:otherMid,confirmedEffectId:"30000000-0000-4000-8000-000000000001"};
 f.analysis.registration={address:"linked@example.test",sourceMessageId:mid,quote:"My registration email is linked@example.test"};
 f.analysis.requests[0].originMessageId=otherMid;
 const plan=await f.run();expect(target(plan).target.contactId).toBe("102");
 expect(plan.decision.evidence.find(e=>e.id==="initial-request")).toMatchObject({source:"customer_history",sourceId:otherMid});
 expect(plan.originalRecipientEmails).toEqual(["sender@example.test"]);
 expect(f.calls).toContain("lookup:linked@example.test");
});
it.each(["no-episode","unconfirmed","different-sender","no-declaration","wrong-source"])("rejects unsupported registration continuation: %s",async kind=>{
 const f=fixture();const initial={...f.input.message,id:otherMid,receivedAt:"2026-10-19T10:00:00.000Z"};
 f.input.conversation=read([initial,f.input.message]);f.input.message.currentText="Use linked@example.test";
 f.input.previousIdentification={messageId:otherMid,address:f.input.message.fromEmail,state:kind==="unconfirmed"?"uncertain":"confirmed"};
 if(kind!=="no-episode")f.input.identificationContinuation={initialMessageId:otherMid,confirmedEffectId:"30000000-0000-4000-8000-000000000001"};
 if(kind==="different-sender")initial.fromEmail="different@example.test";
 f.analysis.requests[0].originMessageId=kind==="wrong-source"?mid:otherMid;
 if(kind!=="no-declaration")f.analysis.registration={address:"linked@example.test",sourceMessageId:mid,quote:"Use linked@example.test"};
 reason(await f.run(),"history_incomplete");expect(f.calls.some(c=>c.startsWith("lookup:"))).toBe(false);
});

it("keeps an accepted Other with a missing approved rule in technical processing", async () => {
  const f = fixture(["other"]);
  delete f.policy.qualifiedOther;
  const plan = await f.run();
  expect(plan.decision.classification).toBe("other");
  expect(plan.decision.disposition).toMatchObject({ kind: "collect_context", reasons: ["private_resource_unavailable"] });
  expect(plan.progress).toMatchObject({ kind: "processing", phase: "context", view: null });
  expect(plan.steps).toHaveLength(0);
});

// Synthetic regressions from the five-waiting recovery brief; no real message data.
it("preserves an original subject-only malfunction even if the producer emits Other", async () => {
  const f=fixture(["other"]);
  f.input.message = prepareSavIntakeMessage({...f.input.message, subject:"ça ne fonctionne pas",body:"",bodyComplete:true,unresolvedAttachments:false}).message;
  const p=await f.run(); expect(target(p).target.operation).toBe("create");
 expect(p.newTicket).toMatchObject({ description: "ça ne fonctionne pas", owner: "leave_unassigned" });
 f.tickets.push(ticket()); expect(target(await f.run()).target).toMatchObject({ operation: "link", ticketId: "201" });
 f.adapters.ticketHistory=async()=>({...read([]),status:"partial"});reason(await f.run(),"history_incomplete");
 f.input.message.currentText += "\nDemande secondaire à conserver";expect((await f.run()).progress.kind).toBe("human_choice");
});
it.each(["Fwd: Demande client", "Re: Question", ""])("never promotes a malfunction annotation when another party supplied the original (%s)", async subject => {
  const f = fixture(["unknown"]);
  const body = "ça ne marche pas\n---------- Forwarded message ---------\nDe : Client <other@example.invalid>\n\nJe demande le remboursement.";
  const prepared = prepareSavIntakeMessage({ ...f.input.message, subject, body, bodyComplete: true, unresolvedAttachments: false });
  expect(prepared.provenance.quotedText).toContain("remboursement");expect(prepared.message.standaloneAuthoredLine).toBeUndefined();
  f.input.message = prepared.message;
  const result = await f.run(); expect(result.decision.classification).toBe("unknown");expect(result.steps).toEqual([]);
  expect(f.calls.some(x => x.startsWith("lookup:"))).toBe(false);
});
it("an inherited reply subject alone is not proof of a standalone original", async () => {
  const f = fixture(["unknown"]);
  f.input.message = prepareSavIntakeMessage({...f.input.message, subject:"Re: Demande",body:"ça ne marche pas",bodyComplete:true,unresolvedAttachments:false}).message;
  expect(f.input.message.standaloneAuthoredLine).toBeUndefined();expect((await f.run()).steps).toEqual([]);
});
it("asks a precise question on an empty reply while retaining conversation evidence",async()=>{
 const f=fixture([]);f.input.message.currentText="";f.input.conversation=read([{...f.input.message,id:otherMid,currentText:"Ancien problème synthétique",receivedAt:"2026-10-19T10:00:00.000Z"}]);
 const p=await f.run();expect(p.progress.kind).toBe("human_choice");expect(p.decision.evidence.some(e=>e.source==="customer_history")).toBe(true);expect(f.calls).not.toContain("analyse");
});
it("distinguishes a qualified newsletter from an empty or uncertain customer request",async()=>{
 const f=fixture([]);delete f.analysis.ticketSummary;f.analysis.nature="newsletter";expect((await f.run()).progress.kind).toBe("human_choice");f.policy.qualifiedOther!.family="authenticated_newsletter";expect((await f.run()).progress.view).toBe("other");
 delete f.policy.qualifiedOther;expect((await f.run()).progress.kind).toBe("human_choice");
 f.analysis.nature="indeterminate";expect((await f.run()).progress.view).not.toBe("other");
});
it("never lets newsletter nature override a real financial request",async()=>{
 const f=fixture(["support","finance"]);f.analysis.nature="newsletter";const p=await f.run();expect(p.decision.classification).toBe("finance");expect(target(p).learning).toBe("excluded");
});
it.each(["accessory","required","multiple","explicit_dependency"])("keeps unreadable image status while qualifying its %s role",async mode=>{
 const f=fixture();f.input.message.currentText=mode==="explicit_dependency"?"Voir la capture pour le problème.":"La connexion échoue à chaque ouverture.";
 const image=(n:number)=>({sourceId:`image-${n}`,fileHash:String(n).repeat(64)});
 f.input.message.attachmentInputs=mode==="multiple"?[image(1),image(2)]:[image(1)];
 f.analysis.attachmentObservations=f.input.message.attachmentInputs.map(i=>({...i,filename:"synthetic.png",mimeType:"image/png",referenceHash:"r",width:1,height:1,status:"unreadable",reason:"unreadable_content",text:"",uncertainties:[],regions:[]}));
 f.analysis.imageRequirements=f.input.message.attachmentInputs.map((i,n)=>({...i,role:mode==="required"||mode==="multiple"&&n===1?"required":"accessory",textQuote:f.input.message.currentText}));
 const p=await f.run();if(mode==="accessory")expect(p.decision.disposition.kind).toBe("ticket");else reason(p,"classification_incomplete");
 expect(f.analysis.attachmentObservations.every(o=>o.status==="unreadable")).toBe(true);expect(p.decision.evidence.filter(e=>e.source==="current_attachment")).toHaveLength(mode==="accessory"?f.input.message.attachmentInputs.length:0);
});


it("keeps CRM deadlines separate from the comparison semantic allowance", async () => {
  const f = fixture(["acknowledgement"]);
  f.adapters.analyseMessage = async () => { await new Promise(resolve => setTimeout(resolve, 12_000)); return f.analysis; };
  vi.useFakeTimers();
  try {
    const work = planSavIntake(f.input, f.adapters, f.policy, { timeoutMs: 10_000, modelTimeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(12_000);
    expect((await work).decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
    // Existing callers retain the previous deadline; only the comparison opts in.
    const unchanged = planSavIntake(f.input, f.adapters, f.policy, { timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000); reason(await unchanged, "classification_incomplete");
  } finally { vi.useRealTimers(); }
});
it("does not extend CRM reads when a comparison allows longer model work", async () => {
  const f = fixture(); let lookupSignal: AbortSignal | undefined;
  f.adapters.findContactsByEmail = async (_email, signal) => { lookupSignal = signal; await new Promise(resolve => setTimeout(resolve, 12_000)); return read([]); };
  vi.useFakeTimers();
  try {
    const work = planSavIntake(f.input, f.adapters, f.policy, { timeoutMs: 10_000, modelTimeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(10_000); reason(await work, "contact_lookup_failed");
    expect(lookupSignal?.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});
it.each([0, -1, 60_001, NaN, Infinity])("rejects an invalid semantic deadline %s", async modelTimeoutMs => {
  const f = fixture();
  await expect(planSavIntake(f.input, f.adapters, f.policy, { modelTimeoutMs })).rejects.toThrow("SAV_INTAKE_LIMITS_INVALID");
  expect(f.calls).toEqual([]);
});

describe("SAV-42 B: complete text with unread attachments", () => {
  const pdf = { sourceId: "attachment:pdf-1", reason: "unsupported_type" as const };
  const text = "Je souhaite mettre fin au contrat et ne pas le renouveler. Vous trouverez la facture en pièce jointe pour référence.";
  const setup = (kinds: MessageAnalysis["requests"][number]["kind"][] = ["cancellation"]) => {
    const f = fixture(kinds); f.input.message.currentText = text; f.input.message.unreadAttachments = [pdf]; return f;
  };
  it("qualifies and handles the written request when the unread file is cited as accessory", async () => {
    const f = setup();
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: "accessory", textQuote: "Je souhaite mettre fin au contrat et ne pas le renouveler." }];
    const p = await f.run();
    expect(p.decision.classification).toBe("cancellation");
    expect(target(p).target.operation).toBe("create");
    expect(p.decision.evidence.filter(e => e.source === "current_attachment").map(e => e.id)).toEqual([pdf.sourceId]);
  });
  it.each(["required", "unknown"] as const)("a %s unread file keeps the dossier for the team, with its classification", async role => {
    const f = setup();
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role, textQuote: "Je souhaite mettre fin au contrat et ne pas le renouveler." }];
    const p = await f.run();
    reason(p, "history_incomplete");
    expect(p.decision.classification).toBe("cancellation");
  });
  it("no requirement for the unread file is never treated as accessory", async () => {
    const p = await setup().run();
    reason(p, "history_incomplete");
  });
  it("an accessory claim without a quote from the current text is refused", async () => {
    const f = setup();
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: "accessory", textQuote: "Texte absent du message." }];
    reason(await f.run(), "history_incomplete");
  });
  it("two requirements for the same unread file are never accessory", async () => {
    const f = setup();
    const quote = "Je souhaite mettre fin au contrat et ne pas le renouveler.";
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: "accessory", textQuote: quote }, { sourceId: pdf.sourceId, role: "accessory", textQuote: quote }];
    reason(await f.run(), "history_incomplete");
  });
  it("requirements for an unknown file, or without unread files, are rejected", async () => {
    const f = setup();
    f.analysis.unreadAttachmentRequirements = [{ sourceId: "attachment:other", role: "accessory", textQuote: "Je souhaite mettre fin au contrat et ne pas le renouveler." }];
    reason(await f.run(), "classification_incomplete");
    const g = fixture();
    g.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: "accessory", textQuote: "Synthetic current authored request" }];
    reason(await g.run(), "classification_incomplete");
  });
  it("an acknowledgement with a required unread file is not silently completed", async () => {
    const f = setup(["acknowledgement"]);
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: "required" }];
    reason(await f.run(), "history_incomplete");
  });
});

describe("SAV-42 B: mixed readable image and unread PDF", () => {
  const image = { sourceId: "image-1", fileHash: "1".repeat(64) }, pdf = { sourceId: "attachment:pdf-1", reason: "unsupported_type" as const };
  const mixed = (pdfRole: "accessory" | "required") => {
    const f = fixture(); f.input.message.currentText = "La connexion échoue à chaque ouverture de l’application depuis hier.";
    f.input.message.attachmentInputs = [image]; f.input.message.unreadAttachments = [pdf];
    f.analysis.attachmentObservations = [{ ...image, filename: "synthetic.png", mimeType: "image/png", referenceHash: "r", width: 1, height: 1, status: "analyzed", reason: "observed", text: "Erreur 500", uncertainties: [], regions: [] }];
    f.analysis.imageRequirements = [{ ...image, role: "accessory", textQuote: f.input.message.currentText }];
    f.analysis.unreadAttachmentRequirements = [{ sourceId: pdf.sourceId, role: pdfRole, textQuote: f.input.message.currentText }];
    return f;
  };
  it("handles the request with the read image and an accessory unread PDF, keeping both distinct in the evidence", async () => {
    const p = await mixed("accessory").run();
    expect(target(p).target.operation).toBe("create");
    expect(p.decision.evidence.filter(e => e.source === "current_attachment").map(e => e.id).sort()).toEqual([pdf.sourceId, image.sourceId].sort());
  });
  it("keeps the dossier for the team when the unread PDF is required", async () => {
    reason(await mixed("required").run(), "history_incomplete");
  });
});

describe("SAV-42 B contract: the reader judges the role, the engine checks only what it can verify", () => {
  // The wording is not parsed by the engine: the same sentences, including the ones earlier
  // reviews used against the grammar guard, follow the reader's role in both directions.
  const sentences = [
    "Voir PJ.",
    "Le problème est décrit dans le PDF joint.",
    "Le problème, comme dit, est décrit dans le PDF joint.",
    "Je vous envoie la capture et la page reste blanche.",
    "Je vous transmets le document et mon compte ne fonctionne plus.",
    "Je vous joins la facture et le relevé.",
    "Je souhaite résilier mon abonnement, facture en PJ pour information.",
    "Connexion impossible.",
  ];
  const run = async (text: string, role: "accessory" | "required" | "unknown", count = 1) => {
    const f = fixture(); f.input.message.currentText = text;
    const files = Array.from({ length: count }, (_, n) => ({ sourceId: `attachment:pdf-${n}`, reason: "unsupported_type" as const }));
    f.input.message.unreadAttachments = files;
    f.analysis.unreadAttachmentRequirements = files.map(u => ({ sourceId: u.sourceId, role, textQuote: text }));
    return f.run();
  };
  it.each(sentences)("an accessory file with an exact quote is handled and flagged on the ticket: %j", async text => {
    const p = await run(text, "accessory");
    expect(target(p).target.operation).toBe("create");
    expect(p.newTicket?.description).toBe("Synthetic description covering all declared requests\n\n1 pièce jointe non lue par l'agent, à vérifier.");
    expect(p.decision.evidence.filter(e => e.source === "current_attachment").map(e => e.id)).toEqual(["attachment:pdf-0"]);
  });
  it.each(sentences.flatMap(text => (["required", "unknown"] as const).map(role => [text, role] as const)))("a %s file keeps the dossier for the team: %j", async (text, role) => {
    const p = await run(text, role);
    expect(p.decision.disposition.kind).toBe("collect_context"); expect(p.steps).toEqual([]);
  });
  it("counts several unread files in the ticket notice", async () => {
    expect((await run("Connexion impossible.", "accessory", 2)).newTicket?.description).toMatch(/\n\n2 pièces jointes non lues par l'agent, à vérifier\.$/u);
  });
  it("a ticket without unread files keeps the reader's description unchanged", async () => {
    const f = fixture(); f.input.message.currentText = "Connexion impossible.";
    expect((await f.run()).newTicket?.description).toBe("Synthetic description covering all declared requests");
  });
  it("an existing ticket is linked without rewriting it; the email carries the file", async () => {
    const f = fixture(); f.input.message.currentText = "Connexion impossible."; f.tickets.push(ticket());
    f.input.message.unreadAttachments = [{ sourceId: "attachment:pdf-0", reason: "unsupported_type" }];
    f.analysis.unreadAttachmentRequirements = [{ sourceId: "attachment:pdf-0", role: "accessory", textQuote: "Connexion impossible." }];
    const p = await f.run();
    expect(target(p).target.operation).toBe("link"); expect(p.newTicket).toBeUndefined();
    expect(target(p).requiredPermissions).toContain("associate_email");
  });
  it("an accessory quote absent from the current text is refused whatever its wording", async () => {
    const f = fixture(); f.input.message.currentText = "Connexion impossible.";
    f.input.message.unreadAttachments = [{ sourceId: "attachment:pdf-0", reason: "unsupported_type" }];
    f.analysis.unreadAttachmentRequirements = [{ sourceId: "attachment:pdf-0", role: "accessory", textQuote: "La connexion échoue depuis hier." }];
    reason(await f.run(), "history_incomplete");
  });
});

describe("SAV-43: a PDF sent to the reader follows the same role contract", () => {
  const pdf = { sourceId: "attachment:pdf-read", fileHash: "f".repeat(64) };
  const run = async (status: "analyzed" | "partial" | "unreadable", role: "accessory" | "required" | "unknown", kinds?: Parameters<typeof fixture>[0]) => {
    const f = fixture(kinds); f.input.message.currentText = "La connexion échoue à chaque ouverture, facture jointe.";
    f.input.message.attachmentInputs = [pdf];
    f.analysis.attachmentObservations = [{ ...pdf, filename: "document-fictif.pdf", mimeType: "application/pdf", referenceHash: "r", width: null, height: null, status,
      reason: status === "analyzed" ? "observed" : status === "partial" ? "partial_content" : "unreadable_content", text: status === "unreadable" ? "" : "Facture F-001. Erreur E42.", uncertainties: [], regions: [] }];
    f.analysis.imageRequirements = [{ ...pdf, role, textQuote: f.input.message.currentText }];
    return f.run();
  };
  it("a read PDF is cited as evidence and the ticket carries no unread notice", async () => {
    const p = await run("analyzed", "required");
    expect(target(p).target.operation).toBe("create");
    expect(p.newTicket?.description).toBe("Synthetic description covering all declared requests");
    expect(p.decision.evidence.filter(e => e.source === "current_attachment").map(e => e.id)).toEqual([pdf.sourceId]);
  });
  it("an unreadable accessory PDF is handled and flagged as not read on the created ticket", async () => {
    const p = await run("unreadable", "accessory");
    expect(target(p).target.operation).toBe("create");
    expect(p.newTicket?.description).toMatch(/\n\n1 pièce jointe non lue par l'agent, à vérifier\.$/u);
  });
  it("a partial accessory PDF is handled without being called unread", async () => {
    const p = await run("partial", "accessory");
    expect(p.newTicket?.description).toBe("Synthetic description covering all declared requests");
  });
  it.each([["unreadable", "required"], ["unreadable", "unknown"], ["partial", "required"], ["partial", "unknown"]] as const)("a %s PDF whose role is %s stays with the team", async (status, role) => {
    const p = await run(status, role);
    expect(p.decision.disposition.kind).toBe("collect_context"); expect(p.steps).toEqual([]);
  });
  it("finance read from the request keeps its supervised, non-learning route with a read PDF", async () => {
    const p = await run("analyzed", "required", ["finance"]);
    expect(p.decision.classification).toBe("finance"); expect(target(p).learning).toBe("excluded");
  });
});

// SAV-45 C / SAV-73: a reader may still judge a relapse or a callback request an acknowledgement.
// The engine no longer completes it silently: it goes to a person, without forcing support.
describe("SAV-73 an active request is never completed as a bare acknowledgement", () => {
  const humanQuestion = (p: IntakePlan) => {
    expect(p.decision.disposition).toMatchObject({ kind: "collect_context", reasons: expect.arrayContaining(["classification_incomplete"]) });
    expect(p.progress).toMatchObject({ kind: "human_choice", classification: "unknown", questionCode: "request_scope_uncertain", view: "to_validate" });
    expect(p.decision.classification).not.toBe("acknowledgement"); expect(p.steps).toEqual([]);
  };
  const ack = (p: IntakePlan) => expect(p.decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
  it.each([
    ["merci mais problème persistant", "Merci pour votre aide, mais ça ne fonctionne toujours pas."],
    ["rappel demandé", "Merci de me rappeler cet après-midi, j'ai manqué votre appel."],
    ["court message, demande dans l'objet", "Rappel svp\n\nMerci"],
    ["relance courte", "Ça recommence."],
    ["question", "Merci. Et pour les factures, comment faire ?"],
    ["demande explicite", "Merci beaucoup ! Pourriez-vous aussi activer la seconde ligne"],
  ])("%s goes to a person, one model call only", async (_name, text) => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = text;
    humanQuestion(await f.run()); expect(f.calls).toEqual(["analyse"]);
  });
  it.each([
    ["merci ça fonctionne", "Merci, ça fonctionne parfaitement maintenant !"],
    ["merci pour un transfert", "Merci pour le transfert à l'équipe."],
    ["résolution avec lien", "Merci, c'est réglé. Le guide https://example.test/aide?id=1 m'a servi."],
    ["rappel reçu, résolu", "Merci beaucoup pour votre rappel, c'est réglé."],
    ["rappel refusé", "Inutile de me rappeler, tout est rentré dans l'ordre."],
  ])("%s stays a completed acknowledgement", async (_name, text) => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = text;
    ack(await f.run()); expect(f.calls).toEqual(["analyse"]);
  });
  // Review F1: a received or declined callback is neutralized, never the rest of the text.
  it.each([
    ["rappel reçu mais rechute", "Merci pour votre rappel, mais le problème persiste."],
    ["rappel refusé mais question", "Pas besoin de me rappeler. Pouvez-vous m'envoyer la facture ?"],
    ["rappel reçu puis nouveau rappel", "Merci pour votre appel. Merci de me rappeler demain pour la suite."],
  ])("%s still goes to a person", async (_name, text) => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = text;
    humanQuestion(await f.run()); expect(f.calls).toEqual(["analyse"]);
  });
  it("a declined callback with nature 'request' still goes to a person", async () => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = "Plus besoin de me rappeler."; f.analysis.nature = "request";
    humanQuestion(await f.run());
  });
  it("the reader's own nature 'request' outweighs an acknowledgement label", async () => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = "Merci."; f.analysis.nature = "request";
    humanQuestion(await f.run());
  });
  it("several subjects, one unresolved: the open request keeps its ticket path", async () => {
    const f = fixture(["acknowledgement", "support"]); f.input.message.currentText = "Merci pour la facture. Par contre l'export échoue.";
    const p = await f.run(); expect(p.decision.classification).toBe("support"); expect(target(p).target.operation).toBe("create");
  });
  it("replaying the same incoming message gives the same decision, without another call or step", async () => {
    const f = fixture(["acknowledgement"]); f.input.message.currentText = "Merci de me rappeler.";
    const a = await f.run(), b = await f.run();
    expect(b).toEqual(a); expect(f.calls).toEqual(["analyse", "analyse"]);
  });
  it("a person who chose acknowledgement is not asked again", async () => {
    const f = fixture(["support"]); f.input.message.currentText = "Merci de me rappeler.";
    f.input.humanResolution = { choiceId: "synthetic-choice", at, classification: "acknowledgement" };
    ack(await f.run());
  });
});

// Independent review probes, synthetic only. No change to application code.
describe('Independent SAV-73 resolved acknowledgements',()=>{
 it.each([
  ['Merci pour votre rappel, tout fonctionne maintenant.'],
  ['Plus besoin de me rappeler, mon problème est résolu.'],
 ])('keeps a resolved acknowledgement: %s',async text=>{
  const f=fixture(['acknowledgement']);f.input.message.currentText=text;f.analysis.nature='information';
  const p=await f.run();
  expect(p.decision.disposition).toMatchObject({kind:'no_ticket',reason:'acknowledgement_only'});
  expect(f.calls).toEqual(['analyse']);
 });
 it('still sends an active callback request to a person',async()=>{
  const f=fixture(['acknowledgement']);f.input.message.currentText='Merci de me rappeler : mon problème persiste.';f.analysis.nature='information';
  expect((await f.run()).decision.disposition).toMatchObject({kind:'collect_context'});expect(f.calls).toEqual(['analyse']);
 });
});

describe("choosing between plausible tickets after a complete CRM read", () => {
  const setup = (investigationComplete = false) => {
    const f = fixture();
    f.tickets.push(ticket("201"), ticket("202"));
    f.matches["201"] = "partial";
    f.matches["202"] = "partial";
    const assess = f.adapters.assessIssues;
    f.adapters.assessIssues = async (...args) => ({ ...await assess(...args), investigationComplete });
    return f;
  };
  it("offers the two evidenced tickets without an effect, then accepts an explicit selection of the second ticket", async () => {
    const f = setup(), undecided = await f.run();
    reason(undecided, "same_issue_unresolved");
    expect(undecided.progress).toMatchObject({ kind: "human_choice", questionCode: "equivalent_ticket_choice", view: "to_validate" });
    expect(intakeSelectableTicketIds(undecided, [])).toEqual(["201", "202"]);
    f.input.humanResolution = { choiceId: "operator-ticket", at, ticketId: "202" };
    expect(target(await f.run()).target).toMatchObject({ operation: "link", ticketId: "202" });
  });
  it.each([false, true])("excludes a different ticket from the choices and direct overrides (investigation complete: %s)", async complete => {
    const f = setup(complete);
    f.tickets.push(ticket("203", { stage: "closed", closedAt: "2026-10-02T00:00:00.000Z" }));
    f.matches["203"] = "different";
    const undecided = await f.run();
    expect(undecided.candidateTicketIds).toEqual(["201", "202"]);
    expect(intakeSelectableTicketIds(undecided, ["203"])).toEqual(["201", "202"]);
    expect(intakeSelectableTicketIds({ ...undecided, candidateTicketIds: ["201", "203"] }, [])).toEqual([]);
    f.input.humanResolution = { choiceId: "wrong-destination", at, ticketId: "203" };
    const rejected = await f.run();
    reason(rejected, "same_issue_unresolved");
    expect(rejected.candidateTicketIds).toEqual(["201", "202"]);
  });
  it("exposes no tickets when a persisted restricted plan is missing its choice progress", async () => {
    const plan = await setup().run();
    expect(plan.candidateTicketIds).toEqual(["201", "202"]);
    Reflect.deleteProperty(plan, "progress");
    expect(intakeSelectableTicketIds(plan, ["203"])).toEqual([]);
  });
  it("resolves a unique email match as identity evidence, so the human choice lists tickets only and no contact candidates", async () => {
    const f = setup(), undecided = await f.run();
    expect(undecided.progress).toMatchObject({ kind: "human_choice", questionCode: "equivalent_ticket_choice" });
    expect(undecided.candidateContactIds).toBeUndefined();
    expect(undecided.decision.evidence.filter(e => e.source === "crm_contact").map(e => e.sourceId)).toContain("101");
    expect(intakeSelectableTicketIds(undecided, [])).toEqual(["201", "202"]);
  });
  it("keeps an incomplete history out of the choice list", async () => {
    const f = setup();
    f.adapters.ticketHistory = async () => ({ ...read([]), status: "partial" });
    const result = await f.run();
    reason(result, "history_incomplete");
    expect(result.progress.kind).toBe("processing");
  });
  it("keeps invalid assessments and unrelated tickets out of the choice list", async () => {
    const f = setup();
    f.matches["201"] = "different";
    expect((await f.run()).progress.kind).toBe("processing");
    f.adapters.assessIssues = async () => ({ investigationComplete: false, tickets: ["201", "202"].map(ticketId => ({
      ticketId, relation: "same", requestIds: ["r0"], evidenceIds: ["current", "ticket-" + ticketId] })) });
    expect((await f.run()).progress.kind).toBe("processing");
  });
});

// SAV-90 (13/11): an accepted « other » is never a silent block, and never hides a real request. Synthetic data only.
describe("SAV-90 Other without catalogue and real requests", () => {
  const humanChoice = (plan: IntakePlan, code: string) => {
    reason(plan, code);
    expect(plan.progress).toMatchObject({ kind: "human_choice", questionCode: "request_scope_uncertain", view: "to_validate" });
    expect(plan.decision.disposition).not.toMatchObject({ reasons: expect.arrayContaining(["private_resource_unavailable"]) });
  };
  it("an unavailable Other catalogue (absent, invalid or expired) gives a non-blocking human choice, never a hidden mail", async () => {
    const f = fixture(["other"]); delete f.policy.qualifiedOther; f.policy.otherRuleStatus = "catalogue_unavailable";
    const plan = await f.run();
    humanChoice(plan, "other_rule_not_applicable");
    expect(plan.decision.disposition.kind).not.toBe("no_ticket");
    expect(f.calls.some(c => c.startsWith("lookup:"))).toBe(false);
  });
  it("a request addressed to Limova (nature request) is never accepted as Other, even with a qualified rule", async () => {
    const f = fixture(["other"]); f.analysis.nature = "request"; f.input.message.currentText = "Pouvez-vous me rappeler au sujet de ma réclamation ?";
    const plan = await f.run();
    humanChoice(plan, "classification_incomplete");
    expect(plan.decision.classification).toBe("unknown");
    expect(plan.decision.requests.every(r => r.kind === "unknown")).toBe(true);
    expect(plan.steps).toEqual([]);
  });
  it("a reply in a support thread (an earlier mail sent by the mailbox) is never accepted as Other", async () => {
    const f = fixture(["other"]); f.analysis.nature = "information";
    f.input.conversation = read([{ ...f.input.message, id: otherMid, direction: "outbound", fromEmail: "support@example.test", toEmails: ["sender@example.test"],
      currentText: "Synthetic support answer", receivedAt: "2026-10-19T10:00:00.000Z" }, f.input.message]);
    humanChoice(await f.run(), "classification_incomplete");
  });
  it("a reply quoting a mail of the support mailbox (runtime evidence) is never accepted as Other", async () => {
    const f = fixture(["other"]); f.policy.quotedMailboxReply = true;
    humanChoice(await f.run(), "classification_incomplete");
  });
  it("leaves the existing Other rules unchanged: qualified Other, newsletter and a human's own Other choice", async () => {
    const f = fixture(["other"]);
    expect((await f.run()).progress.view).toBe("other");
    f.analysis.nature = "information"; expect((await f.run()).progress.view).toBe("other");
    const n = fixture([]); delete n.analysis.ticketSummary; n.analysis.nature = "newsletter"; n.policy.qualifiedOther!.family = "authenticated_newsletter";
    expect((await n.run()).progress.view).toBe("other");
    const h = fixture(["other"]); h.analysis.nature = "request"; h.policy.quotedMailboxReply = true;
    h.input.humanResolution = { choiceId: "synthetic-choice", at, classification: "other" };
    h.policy.qualifiedOther = { resource, evidenceSource: "human_override" };
    expect((await h.run()).progress.view).toBe("other");
    // Without any catalogue status (non-runtime callers) the historical technical wait is unchanged.
    const t = fixture(["other"]); delete t.policy.qualifiedOther;
    reason(await t.run(), "private_resource_unavailable");
  });
  it("does not touch acknowledgement or support classifications (commercial: see Orientation 17/11 below)", async () => {
    const a = fixture(["acknowledgement"]); a.input.message.currentText = "Merci."; a.analysis.nature = "information"; a.policy.quotedMailboxReply = true;
    expect((await a.run()).decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
    // Orientation (17/11): a « commercial » reply quoting the support mailbox now goes to the team's choice (was supervised_commercial).
    const c = fixture(["commercial"]); c.analysis.nature = "request"; c.policy.quotedMailboxReply = true;
    humanChoice(await c.run(), "classification_incomplete");
  });
});

// Orientation (17/11): request nature, relationship, follow-up owner and destination are separate. A « commercial »
// label inside an existing exchange (support thread, colleague's offer) is never an automatic new-lead hand-off;
// unknown never falls back to commercial; true prospects and explicit partnerships keep their path. Synthetic data only.
describe("Orientation commercial vs customer follow-up", () => {
  const followUp = (plan: IntakePlan, requestCount: number) => {
    reason(plan, "classification_incomplete");
    expect(plan.progress).toMatchObject({ kind: "human_choice", questionCode: "request_scope_uncertain", view: "to_validate" });
    expect(plan.decision.classification).toBe("unknown");
    // Every request is kept for the team (none dropped), none is a supervised commercial hand-off.
    expect(plan.decision.requests).toHaveLength(requestCount);
    expect(plan.decision.disposition).not.toMatchObject({ nextAction: "supervised_commercial" });
    expect(plan.supervisedResource).toBeUndefined();
    expect(plan.steps).toEqual([]);
  };
  const outbound = (f: ReturnType<typeof fixture>) => { f.input.conversation = read([{ ...f.input.message, id: otherMid, direction: "outbound", fromEmail: "support@example.test",
    toEmails: ["sender@example.test"], currentText: "Synthetic support answer about an option", receivedAt: "2026-10-19T10:00:00.000Z" }, f.input.message]); };
  it("scenario 1: an existing customer's API question with a price keeps both requests in one support follow-up, not a lead", async () => {
    const f = fixture(["support", "commercial"]);
    f.input.message.currentText = "Nous avons un abonnement annuel. Peut-on appeler notre agent par API, et à quel coût ?";
    const plan = await f.run();
    expect(plan.decision.classification).toBe("support");
    expect(target(plan).requestIds).toEqual(["r0", "r1"]);
    expect(plan.decision.disposition).not.toMatchObject({ nextAction: "supervised_commercial" });
    // Same in a support thread: still one ticket carrying both requests.
    const t = fixture(["support", "commercial"]); t.policy.quotedMailboxReply = true;
    expect(target(await t.run()).requestIds).toEqual(["r0", "r1"]);
  });
  it("scenario 2: the same API question without a price is support", async () => {
    const f = fixture(["support"]); f.input.message.currentText = "Peut-on appeler notre agent par API depuis notre outil interne ?";
    const plan = await f.run();
    expect(plan.decision.classification).toBe("support"); expect(target(plan).target.operation).toBe("create");
  });
  it("scenario 3: a reply to a colleague's offer (quote header of the team domain) is continuity, never a new lead", async () => {
    const f = fixture(["commercial"]); f.analysis.nature = "request"; f.policy.quotedTeamReply = true;
    f.input.message.currentText = "D'accord pour un rappel lundi au sujet de votre proposition.";
    followUp(await f.run(), 1);
    expect(f.calls).toEqual(["analyse"]);
  });
  it("scenario 5: an option price question in a support thread (stored outbound or quoted mailbox) goes to the team's choice, not no_ticket commercial", async () => {
    const quoted = fixture(["commercial"]); quoted.policy.quotedMailboxReply = true; quoted.input.message.currentText = "Merci. Quel est le coût en plus pour une option ?";
    followUp(await quoted.run(), 1);
    const stored = fixture(["commercial", "commercial"]); outbound(stored);
    followUp(await stored.run(), 2);
  });
  it("a person's explicit commercial choice in a thread is respected, not asked again", async () => {
    const f = fixture(["commercial"]); f.policy.quotedMailboxReply = true; f.policy.quotedTeamReply = true;
    f.input.humanResolution = { choiceId: "synthetic-choice", at, classification: "commercial" };
    expect((await f.run()).decision.disposition).toMatchObject({ kind: "no_ticket", nextAction: "supervised_commercial" });
  });
  it("scenario 6: a prospect without any exchange asking for a demo or a quote keeps the supervised commercial path", async () => {
    const f = fixture(["commercial"]); f.input.message.currentText = "Bonjour, pouvez-vous me proposer une démonstration et un devis ?";
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "no_ticket", nextAction: "supervised_commercial" });
    expect(plan.progress).toMatchObject({ kind: "supervised_action", classification: "commercial", approval: "human_confirmation_required" });
  });
  it("scenario 7: an explicit partnership keeps its supervised path, even in a thread", async () => {
    for (const thread of [false, true]) {
      const f = fixture(["partnership"]); if (thread) { f.policy.quotedMailboxReply = true; f.policy.quotedTeamReply = true; }
      expect((await f.run()).decision.disposition).toMatchObject({ kind: "no_ticket", nextAction: "supervised_partnership" });
    }
  });
  it("scenario 8: unknown or an unreadable history never becomes commercial", async () => {
    const u = fixture(["unknown"]); followUp(await u.run(), 1);
    const mixed = fixture(["commercial", "unknown"]); followUp(await mixed.run(), 2);
    const h = fixture(["commercial"]); h.input.conversation = { status: "failed", observedAt: at } as never;
    const plan = await h.run();
    reason(plan, "history_incomplete");
    expect(plan.decision.disposition).not.toMatchObject({ nextAction: "supervised_commercial" });
  });
  it("scenario 4: an old closed ticket on another subject is never the relevant dossier; an old closed same one is only a predecessor", async () => {
    const closedOld = { stage: "closed" as const, createdAt: "2026-06-01T00:00:00.000Z", closedAt: "2026-07-01T00:00:00.000Z", ownerId: "9" };
    const different = fixture(); different.tickets.push(ticket("205", closedOld)); different.matches["205"] = "different";
    const d = target(await different.run());
    expect(d.target).toMatchObject({ operation: "create", predecessor: null });
    const old = fixture(); old.tickets.push(ticket("206", closedOld)); old.matches["206"] = "same";
    const o = target(await old.run());
    expect(o.target).toMatchObject({ operation: "create", predecessor: { ticketId: "206" } });
    expect(o.target.operation).not.toBe("reopen");
  });
});

describe("SAV-164 intake decisions", () => {
  function intake(kinds?: MessageAnalysis["requests"][number]["kind"][]) {
    const f = fixture(kinds);
    f.input.message.fromEmail = "auteur@exemple.invalid";
    f.input.message.toEmails = ["support@exemple.invalid"];
    f.contacts["101"].emails = [f.input.message.fromEmail];
    return f;
  }
  const zero = { zeroToValidate: true as const, threadTicketId: null };
  const always = { threadAlwaysLink: true as const, threadTicketId: "201" };

  it.each([
    { name: "open, different subject", props: { stage: "open" }, operation: "link" },
    { name: "new, different subject", props: { stage: "new" }, operation: "link" },
    { name: "closed for ten days", props: { stage: "closed", closedAt: "2026-10-10T10:00:00.000Z", ownerId: "91" }, operation: "reopen" },
    { name: "closed for twenty days", props: { stage: "closed", closedAt: "2026-09-30T10:00:00.000Z", createdAt: "2026-09-01T00:00:00.000Z" }, operation: "create" },
  ] as const)("always links only the Gmail ticket: $name", async ({ props, operation }) => {
    const f = intake();
    f.tickets.push(ticket("201", props)); f.matches["201"] = "different";
    expect(target(await f.run()).target).toMatchObject({ operation: "create", predecessor: null });
    f.policy.toValidate = always;
    const result = target(await f.run());
    expect(result.target).toMatchObject(operation === "create" ? { operation, predecessor: { ticketId: "201" } } : { operation, ticketId: "201" });
    if (operation === "reopen") expect(result.target).toMatchObject({ preserveOwnerId: "91" });
    if (props.stage === "open") expect(result.requiredPermissions).toContain("set_ticket_new");
  });

  it("keeps finance and support typed, attaches a sensitive note and never changes the human owner", async () => {
    const f = intake(["support", "finance"]); f.tickets.push(ticket("201", { ownerId: "91" }));
    f.matches["201"] = "different";
    expect(target(await f.run()).target.operation).toBe("create");
    f.policy.toValidate = always;
    const plan = await f.run();
    expect(plan.decision.classification).toBe("finance");
    expect(plan.decision.requests.map(request => request.kind)).toEqual(["support", "finance"]);
    expect(target(plan)).toMatchObject({ target: { operation: "link", ticketId: "201" }, learning: "excluded" });
    expect(plan.noteText).toContain("Nouveau message sensible (facturation/résiliation) dans ce fil");
    expect(plan.steps.map(step => step.mutation)).toEqual(["link_ticket", "associate_email", "append_ticket_note", "set_ticket_new"]);
  });

  it("never attaches the Gmail ticket across contacts, even for an admitted relationship", async () => {
    const f = intake(); f.link(); f.tickets.push(ticket("201", { contactIds: ["102"] }));
    f.policy.toValidate = { ...zero, ...always };
    expect(target(await f.run()).target).toMatchObject({ operation: "create", contactId: "101", predecessor: null });
  });

  it("never chooses a ticket of the declared contact during an identification continuation", async () => {
    const f = intake();
    delete f.contacts["101"];
    f.contacts["102"].emails = ["autre@exemple.invalid"];
    const initial = { ...f.input.message, id: otherMid, receivedAt: "2026-10-19T10:00:00.000Z" };
    f.input.message.currentText = "Mon adresse d'inscription est autre@exemple.invalid";
    f.input.conversation = read([initial, f.input.message]);
    f.input.previousIdentification = { messageId: otherMid, address: f.input.message.fromEmail, state: "confirmed" };
    f.input.identificationContinuation = { initialMessageId: otherMid, confirmedEffectId: "30000000-0000-4000-8000-000000000001" };
    f.analysis.registration = { address: "autre@exemple.invalid", sourceMessageId: mid, quote: f.input.message.currentText };
    f.analysis.requests[0].originMessageId = otherMid;
    f.tickets.push(ticket("201", { contactIds: ["102"] }), ticket("202", { contactIds: ["102"], createdAt: "2026-10-02T00:00:00Z" }));
    f.matches["201"] = f.matches["202"] = "partial";
    reason(await f.run(), "same_issue_unresolved");
    f.calls.length = 0;
    f.policy.toValidate = { ...zero, ...always };
    const safe = await f.run();
    expect(safe.decision.disposition.kind).toBe("sender_ticket");
    expect(safe.steps).not.toContainEqual(expect.objectContaining({ ticketId: expect.any(String) }));
    expect(f.calls.filter(call => call.startsWith("lookup:"))).toEqual(["lookup:auteur@exemple.invalid"]);
    expect(f.calls).not.toContain("tickets:102");
  });

  it("keeps acknowledgement_only for the existing V2 relay, even with a model nature of request", async () => {
    const f = intake(["acknowledgement"]); f.analysis.nature = "request";
    reason(await f.run(), "classification_incomplete");
    f.policy.toValidate = { ...always, threadV2Case: true };
    expect((await f.run()).decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
  });

  it.each([
    { name: "no requests", kinds: [], note: "Demande à qualifier." },
    { name: "unknown request", kinds: ["unknown"], note: "Demande à qualifier." },
    { name: "typed mixed directions", kinds: ["commercial", "partnership"], note: "Demande à qualifier." },
    { name: "unattached acknowledgement presented as a request", kinds: ["acknowledgement"], nature: "request", note: "Remerciement à qualifier." },
    { name: "other asking a question", kinds: ["other"], nature: "request", note: "Demande à qualifier." },
  ] as const)("creates a support ticket for $name", async scenario => {
    const { kinds, note } = scenario;
    const f = intake([...kinds]);
    if ("nature" in scenario) f.analysis.nature = scenario.nature;
    reason(await f.run(), "classification_incomplete");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.noteText).toContain(note);
    expect(plan.decision.requests.map(r => r.kind)).toEqual(expect.arrayContaining([...kinds]));
  });

  it.each(["empty", "rejected", "provider"])("falls back after understanding is unavailable (%s)", async mode => {
    const f = intake();
    if (mode === "empty") f.input.message.currentText = "";
    if (mode === "rejected") f.adapters.analyseMessage = async () => null as never;
    if (mode === "provider") f.adapters.analyseMessage = async () => { throw Error("SYNTHETIC_PROVIDER"); };
    f.input.sourceSubject = "  Erreur de synchronisation  ";
    reason(await f.run(), "classification_incomplete");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target).toMatchObject({ operation: "create", contactId: "101" });
    expect(plan.newTicket?.title).toBe("Erreur de synchronisation");
    expect(plan.noteText).toContain("Analyse indisponible.");
  });

  it("keeps a commercial request typed when it answers the team", async () => {
    const f = intake(["commercial"]); f.policy.quotedTeamReply = true;
    reason(await f.run(), "classification_incomplete");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.decision.requests.map(r => r.kind)).toContain("commercial");
  });

  it("links a commercial reply with THREAD_ALWAYS_LINK alone and keeps the commercial request", async () => {
    const f = intake(["commercial"]);
    f.policy.quotedMailboxReply = true;
    f.tickets.push(ticket());
    f.matches["201"] = "different";
    reason(await f.run(), "classification_incomplete");
    f.policy.toValidate = always;
    const plan = await f.run();
    expect(target(plan).target).toMatchObject({ operation: "link", ticketId: "201", contactId: "101" });
    expect(plan.steps.map(step => step.mutation)).toContain("set_ticket_new");
    expect(plan.decision.requests.map(request => request.kind)).toEqual(["commercial"]);
    expect(f.calls).not.toContain("assess");
  });

  it("retains the finance and cancellation parts of a mail with an unread attachment", async () => {
    const f = intake(["support", "finance", "cancellation"]);
    f.input.message.unreadAttachments = [{ sourceId: "attachment-1", reason: "unsupported_type" }];
    reason(await f.run(), "history_incomplete");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.decision.requests.map(r => r.kind)).toEqual(["support", "finance", "cancellation"]);
    expect(plan.noteText).toContain("Pièce jointe non lue.");
  });

  it.each([["finance", 1], ["finance", 15], ["cancellation", 1], ["cancellation", 15]] as const)(
    "compares every request when %s is added alongside %i support requests", async (kind, count) => {
      const f = intake(Array.from({ length: count }, () => "support"));
      f.tickets.push(ticket());
      f.matches["201"] = "different";
      f.analysis.routing = { class: kind, confidence: "high", justification: "Demande sensible." };
      const compare = vi.spyOn(f.adapters, "assessIssues");
      f.policy.toValidate = zero;
      const plan = await f.run();
      expect(target(plan).target.operation).toBe("create");
      const ids = plan.decision.requests.map(request => request.id);
      expect(ids).toHaveLength(count + 1);
      expect(compare.mock.calls[0][0].requests.map(request => request.id)).toEqual(ids);
      expect(plan.newTicket?.requestIds).toEqual([...ids].sort());
      expect(plan.decision.requests.at(-1)?.kind).toBe(kind);
    },
  );

  it("THREAD_ALWAYS_LINK alone selects an exact contact only through a unique proven thread ticket", async () => {
    const f = intake();
    f.contacts["103"] = { id: "103", emails: [f.input.message.fromEmail], createdAt: at };
    f.tickets.push(ticket("201"));
    reason(await f.run(), "contact_ambiguous");
    f.policy.toValidate = { ...always, threadTicketId: null };
    reason(await f.run(), "contact_ambiguous");
    f.policy.toValidate.threadTicketId = "202";
    reason(await f.run(), "contact_ambiguous");
    f.policy.toValidate = always;
    expect(target(await f.run()).target).toMatchObject({ operation: "link", contactId: "101", ticketId: "201" });
    f.tickets[0].contactIds.push("103");
    reason(await f.run(), "contact_ambiguous");
  });

  it("chooses among exact contacts by open ticket, then by contact creation date", async () => {
    const f = intake();
    const email = f.input.message.fromEmail;
    f.contacts["103"] = { id: "103", emails: [email], createdAt: at };
    f.tickets.push(ticket("201"));
    reason(await f.run(), "contact_ambiguous");
    f.policy.toValidate = zero;
    const first = await f.run();
    expect(target(first).target).toMatchObject({ operation: "link", contactId: "101", ticketId: "201" });
    expect(first.noteText).toContain("#103");
    f.tickets.length = 0;
    expect(target(await f.run()).target).toMatchObject({ operation: "create", contactId: "103" });
  });

  it("creates the sender-only ticket with no exact contact", async () => {
    const f = intake(); delete f.contacts["101"];
    expect((await f.run()).decision.disposition.kind).toBe("request_identification");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.newTicket?.contactId).toBeNull();
    expect(plan.originalRecipientEmails).toEqual([f.input.message.fromEmail]);
    expect(plan.noteText).toContain("adresse exacte de l’expéditeur");
  });

  it("chooses the newest plausible open ticket, or the thread ticket before it", async () => {
    const f = intake();
    f.tickets.push(ticket("201"), ticket("202", { createdAt: "2026-10-02T00:00:00Z" }));
    f.matches["202"] = "partial";
    reason(await f.run(), "same_issue_unresolved");
    f.policy.toValidate = zero;
    const newest = await f.run();
    expect(target(newest).target).toMatchObject({ operation: "link", ticketId: "202" });
    expect(newest.noteText).toContain("#201");
    f.policy.toValidate = { ...zero, threadTicketId: "201" };
    expect(target(await f.run()).target).toMatchObject({ operation: "link", ticketId: "201" });
  });

  it("comparison fallback links an open ticket when the relation is unknown", async () => {
    const f = intake(); f.tickets.push(ticket()); f.matches["201"] = "unknown";
    reason(await f.run(), "same_issue_unresolved");
    f.policy.toValidate = zero;
    const plan = await f.run();
    expectFallbackLink(plan, "201", "relation inconnue");
  });

  function expectFallbackLink(plan: IntakePlan, ticketId: string, reason: string) {
    expect(target(plan)).toMatchObject({
      target: { operation: "link", ticketId, contactId: "101", ticketEvidenceId: `ticket-${ticketId}`,
        contactAssociationEvidenceId: `membership-${ticketId}-101` },
      sameIssueEvidenceIds: ["current", `history-${ticketId}`, `ticket-${ticketId}`],
    });
    expect(plan.steps.filter(step => step.mutation === "link_ticket").map(step => step.ticketId)).toEqual([ticketId]);
    expect(plan.steps.some(step => step.mutation === "create_ticket")).toBe(false);
    expect(plan.newTicket).toBeUndefined();
    expect(plan.noteText).toContain(`Rattaché automatiquement, comparaison impossible : ${reason}, à vérifier.`);
  }

  it("comparison fallback links the newest open ticket after a deadline, regardless of ticket ID", async () => {
    const f = intake();
    f.tickets.push(ticket("202"), ticket("201", { stage: "new", createdAt: "2026-10-02T00:00:00Z" }),
      ticket("203", { stage: "closed", createdAt: "2026-10-03T00:00:00Z", closedAt: "2026-10-04T00:00:00Z" }));
    f.policy.toValidate = zero;
    let comparisonSignal: AbortSignal | undefined;
    f.adapters.assessIssues = async (_, signal) => {
      comparisonSignal = signal;
      return new Promise(() => {});
    };
    vi.useFakeTimers();
    try {
      const work = planSavIntake(f.input, f.adapters, f.policy, { modelTimeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      expect(comparisonSignal?.aborted).toBe(true);
      expectFallbackLink(await work, "201", "délai de comparaison dépassé");
    } finally { vi.useRealTimers(); }
  });

  it.each(["invalid shape", "reader rejection"] as const)("comparison fallback reports a malformed answer (%s)", async mode => {
    const f = intake();
    f.tickets.push(ticket());
    f.policy.toValidate = zero;
    f.adapters.assessIssues = async () => {
      if (mode === "reader rejection") throw Error("SAV_INTAKE_MODEL_OUTPUT_REJECTED");
      return { investigationComplete: true, tickets: null as never };
    };
    expectFallbackLink(await f.run(), "201", "réponse de comparaison mal formée");
  });

  it.each([
    ["SAV_AI_TIMEOUT", "délai de comparaison dépassé"],
    ["SAV_AI_INVALID_JSON", "réponse de comparaison mal formée"],
    ["SAV_AI_INVALID_SCHEMA", "réponse de comparaison mal formée"],
  ])("comparison fallback reports the provider failure %s", async (code, reason) => {
    const f = intake();
    f.tickets.push(ticket());
    f.policy.toValidate = zero;
    f.adapters.assessIssues = async () => { throw Error(code); };
    expectFallbackLink(await f.run(), "201", reason);
  });

  it("comparison fallback reports incomplete coverage of real requests", async () => {
    const f = intake(["support", "support"]);
    f.tickets.push(ticket());
    f.policy.toValidate = zero;
    const assess = f.adapters.assessIssues;
    f.adapters.assessIssues = async (input, signal) => assess({ ...input, requests: input.requests.slice(0, 1) }, signal);
    expectFallbackLink(await f.run(), "201", "le même sujet ne couvre pas toutes les demandes");
  });

  it("comparison fallback skips a newer ticket explicitly judged different", async () => {
    const f = intake();
    f.tickets.push(ticket("201"), ticket("202", { createdAt: "2026-10-02T00:00:00Z" }));
    f.matches["201"] = "partial";
    f.matches["202"] = "different";
    f.policy.toValidate = zero;
    expectFallbackLink(await f.run(), "201", "relation partielle");
  });

  it("comparison fallback keeps a well-proven different ticket out when another ticket's proofs are invalid", async () => {
    const f = intake();
    f.tickets.push(ticket("201"), ticket("202", { createdAt: "2026-10-02T00:00:00Z" }));
    f.matches["202"] = "different";
    f.policy.toValidate = zero;
    const assess = f.adapters.assessIssues;
    f.adapters.assessIssues = async (...args) => {
      const result = await assess(...args);
      return { ...result, tickets: result.tickets.map(match => match.ticketId === "201"
        ? { ...match, evidenceIds: match.evidenceIds.filter(id => id !== "history-201") } : match) };
    };
    expectFallbackLink(await f.run(), "201", "preuves ou références de comparaison invalides");
  });

  it("comparison fallback links the newest ticket when the investigation is incomplete", async () => {
    const f = intake();
    f.tickets.push(ticket("201"), ticket("202", { createdAt: "2026-10-02T00:00:00Z" }));
    f.policy.toValidate = zero;
    const assess = f.adapters.assessIssues;
    f.adapters.assessIssues = async (...args) => ({ ...await assess(...args), investigationComplete: false });
    expectFallbackLink(await f.run(), "202", "comparaison incomplète");
  });

  it("comparison fallback links without comparing when the mail analysis is unavailable", async () => {
    const f = intake();
    f.tickets.push(ticket());
    f.policy.toValidate = zero;
    f.adapters.analyseMessage = async () => { throw Error("SYNTHETIC_PROVIDER"); };
    expectFallbackLink(await f.run(), "201", "analyse du mail indisponible");
    expect(f.calls).not.toContain("assess");
  });

  it("comparison fallback still creates when only a closed ticket is available", async () => {
    const f = intake();
    f.tickets.push(ticket("201", { stage: "closed", closedAt: "2026-10-17T00:00:00Z" }));
    f.matches["201"] = "partial";
    f.policy.toValidate = zero;
    expect(target(await f.run()).target).toMatchObject({ operation: "create", predecessor: null });
  });

  it("comparison fallback still creates when every open ticket is explicitly different", async () => {
    const f = intake();
    f.tickets.push(ticket("201"), ticket("202", { stage: "new" }));
    f.matches["201"] = f.matches["202"] = "different";
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target.operation).toBe("create");
    expect(plan.steps.map(step => step.mutation)).not.toContain("link_ticket");
  });

  it.each([
    { syntheticId: "triage-support", kind: "unknown", classification: "support" },
    { syntheticId: "triage-sensitive", kind: "support", classification: "finance" },
    { syntheticId: "triage-sensitive", kind: "support", classification: "cancellation" },
  ] as const)("synthetic coverage ignores $syntheticId for $classification", async ({ syntheticId, kind, classification }) => {
    const f = intake([kind]);
    f.tickets.push(ticket());
    f.policy.toValidate = { ...zero, ticketDecide: true };
    if (classification !== "support") f.analysis.routing = { class: classification, confidence: "high", justification: "Demande sensible." };
    const assess = f.adapters.assessIssues;
    f.adapters.assessIssues = async (input, signal) => assess({ ...input, requests: input.requests.filter(r => r.id !== syntheticId) }, signal);
    const plan = await f.run();
    expect(plan.decision.classification).toBe(classification);
    expect(plan.decision.requests.map(r => r.id)).toEqual(["r0", syntheticId]);
    expect(target(plan).target).toMatchObject({ operation: "link", ticketId: "201" });
    expect(plan.noteText).not.toContain("comparaison impossible");
  });

  it("creates with a reference when an off-thread ticket's owner is unknown and both switches are on", async () => {
    const f = intake();
    f.tickets.push(ticket("202", { ownerId: undefined }));
    expect(target(await f.run()).target).toMatchObject({ operation: "link", ticketId: "202" });
    f.policy.toValidate = { ...zero, ...always };
    const plan = await f.run();
    expect(target(plan).target).toMatchObject({ operation: "create", predecessor: { ticketId: "202", contactId: "101" } });
    expect(plan.noteText).toContain("Propriétaire inconnu sur le ticket précédent #202.");
  });

  it.each([
    [{ stage: "unknown" }, "ticket_stage_unknown", "link", "Étape HubSpot inconnue"],
    [{ stage: "closed", closedAt: undefined }, "ticket_closure_date_unknown", "create", "Date de fermeture"],
    [{ stage: "closed", closedAt: "2026-10-10T10:00:00.000Z", ownerId: undefined }, "ticket_owner_unknown", "create", "Propriétaire inconnu"],
  ] as const)("handles incomplete ticket facts (%j)", async (facts, code, operation, note) => {
    const f = intake(); f.tickets.push(ticket("201", facts));
    reason(await f.run(), code);
    f.policy.toValidate = zero;
    const plan = await f.run();
    expect(target(plan).target).toMatchObject(operation === "create" ? { operation, predecessor: { ticketId: "201" } } : { operation, ticketId: "201" });
    expect(plan.noteText).toContain(note);
  });

  it("still waits on CRM failures before the bounded retry threshold", async () => {
    const f = intake(["finance"]); f.adapters.findContactsByEmail = async () => ({ ...read([]), status: "failed", failureCode: "HUBSPOT_HTTP_503" });
    reason(await f.run(), "contact_lookup_failed");
    f.policy.toValidate = zero;
    reason(await f.run(), "contact_lookup_failed");
    f.policy.toValidate = { ...zero, crmRetriesExhausted: true };
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.decision.requests.map(r => r.kind)).toEqual(["finance"]);
  });
});
