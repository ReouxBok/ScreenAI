/** 30/11 (Ugo): SAV_INTAKE_IDENTIFY_AND_ROUTE on top of SAV_INTAKE_ZERO_TO_VALIDATE. The base rules of the sorting agent, flag on, and flag off
 * strictly as SAV-164. Fictional data only. */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import { decideIntakeRouting, intakeRoutingPlanFacts, SAV_INTAKE_ROUTING_RECIPIENTS, type SavIntakeRoutingAnalysis } from "./routing-rules";
import { savIntakeSafeArchiveFacts, savIntakeToValidatePolicy } from "./to-validate-rules";
import { intakeRuntimeConfigurationHash } from "./runtime-contract";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakePlan, MessageAnalysis, ReadResult } from "./engine-types";

const at = "2026-10-20T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000001";
const otherMid = "10000000-0000-4000-8000-000000000002";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
type Kind = MessageAnalysis["requests"][number]["kind"];
const zeroOff = { zeroToValidate: true as const, liveRouting: true as const, threadTicketId: null };
const zeroOn = { ...zeroOff, identifyAndRoute: true as const };

function fixture(kinds: Kind[] = ["support"], routing?: SavIntakeRoutingAnalysis) {
  const input: EngineInput = {
    message: { id: mid, threadId: "20000000-0000-4000-8000-000000000001", fromEmail: "auteur@exemple.invalid", toEmails: ["contact@exemple.invalid"],
      currentText: "Texte synthétique du message", contentComplete: true, direction: "inbound", receivedAt: at },
    conversation: read([]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "fixture-attempt",
  };
  input.conversation = read([input.message]);
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource }, toValidate: zeroOff };
  const contacts: Record<string, IntakeContact> = { "101": { id: "101", emails: ["auteur@exemple.invalid"] } };
  const analysis: MessageAnalysis = { messageId: mid, requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })),
    ticketSummary: { title: "Résumé synthétique", description: "Description synthétique", requestIds: kinds.map((_, i) => `r${i}`) }, ...(routing ? { routing } : {}) };
  if (!kinds.length) delete analysis.ticketSummary;
  const adapters: IntakeAdapters = {
    analyseMessage: async () => structuredClone(analysis),
    findContactsByEmail: async email => read(Object.values(contacts).filter(c => c.emails.includes(email))),
    directAssociations: async () => read([]),
    getContact: async id => read(contacts[id]),
    ticketsForContact: async () => ({ ...read([]), reconstructedAsOf: at }),
    ticketHistory: async () => read([]),
    assessIssues: async () => ({ investigationComplete: true, tickets: [] }),
  };
  return { input, policy, contacts, analysis, adapters, run: () => planSavIntake(input, adapters, policy) };
}
const route = (cls: SavIntakeRoutingAnalysis["class"], confidence: SavIntakeRoutingAnalysis["confidence"] = "high"): SavIntakeRoutingAnalysis =>
  ({ class: cls, confidence, justification: "Classe synthétique." });
/** The routing decision the runtime stores for this plan (live, zero, new contact). */
function routingOf(plan: IntakePlan, model: SavIntakeRoutingAnalysis, identifyAndRoute = true) {
  return decideIntakeRouting({ messageId: mid, zeroToValidate: true, ...(identifyAndRoute ? { identifyAndRoute: true } : {}), model, plan: intakeRoutingPlanFacts(plan),
    thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false } });
}
const noTicketWrite = (plan: IntakePlan) => {
  expect(plan.decision.disposition.kind).toBe("no_ticket");
  expect(plan.steps).toEqual([]);
  expect(plan.newTicket).toBeUndefined();
  expect(plan.noteText).toBeNull();
};

describe("SAV_INTAKE_IDENTIFY_AND_ROUTE switch", () => {
  it("exists only with exactly on and zero on", () => {
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" })?.identifyAndRoute).toBe(true);
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_IDENTIFY_AND_ROUTE: "ON" })?.identifyAndRoute).toBeUndefined();
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on" })?.identifyAndRoute).toBeUndefined();
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" })).toBeUndefined();
  });
});

describe("rule 1: a real typed support request gets its HubSpot ticket", () => {
  it("known sender: the same ticket plan on and off; a candidature routing never takes a typed support request", async () => {
    const f = fixture(["support"], route("candidature"));
    const off = await f.run();
    f.policy.toValidate = zeroOn;
    const on = await f.run();
    expect(on.decision.disposition).toMatchObject({ kind: "ticket", target: { operation: "create", contactId: "101" } });
    expect(on.fingerprint).toBe(off.fingerprint);
    expect(routingOf(on, route("candidature"))).toMatchObject({ action: "keep", reason: "support_request" });
  });
});

describe("rule 2: a sender without a HubSpot contact gets the identification email, no ticket", () => {
  it("support from an unknown sender: identification template (flag on), SAV-164 sender ticket (flag off)", async () => {
    const f = fixture(["support"]); delete f.contacts["101"];
    expect((await f.run()).decision.disposition.kind).toBe("sender_ticket");
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent", permissionRequired: "send_identity_template",
      template: { variant: "initial_registration_request" } });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
    expect(plan.newTicket).toBeUndefined();
    expect(plan.progress).toMatchObject({ kind: "processing", phase: "dispatch" });
  });
  it("a default support (unknown request) from an unknown sender also gets the identification email", async () => {
    const f = fixture(["unknown"], route("support")); delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    expect((await f.run()).decision.disposition.kind).toBe("request_identification");
  });
  it("keeps every guard: a no-reply sender, an absent template resource keep the sender ticket, never « À valider »", async () => {
    const noReply = fixture(["support"]); delete noReply.contacts["101"]; noReply.input.message.fromEmail = "no-reply@exemple.invalid";
    noReply.input.conversation = read([noReply.input.message]); noReply.policy.toValidate = zeroOn;
    expect((await noReply.run()).decision.disposition.kind).toBe("sender_ticket");
    const missing = fixture(["support"]); delete missing.contacts["101"]; delete missing.policy.resources.identification; missing.policy.toValidate = zeroOn;
    expect((await missing.run()).decision.disposition.kind).toBe("sender_ticket");
  });
  it("the customer's reply with their registration address is read as without zero (no second template)", async () => {
    const f = fixture(["support"]); delete f.contacts["101"];
    f.contacts["102"] = { id: "102", emails: ["compte@exemple.invalid"] };
    const initial = { ...f.input.message, id: otherMid, receivedAt: "2026-10-19T10:00:00.000Z" };
    f.input.message.currentText = "Mon compte Limova est compte@exemple.invalid";
    f.input.conversation = read([initial, f.input.message]);
    f.input.previousIdentification = { messageId: otherMid, address: f.input.message.fromEmail, state: "confirmed" };
    f.input.identificationContinuation = { initialMessageId: otherMid, confirmedEffectId: "30000000-0000-4000-8000-000000000001" };
    f.analysis.registration = { address: "compte@exemple.invalid", sourceMessageId: mid, quote: f.input.message.currentText };
    f.analysis.requests[0].originMessageId = otherMid;
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "ticket", target: { operation: "create", contactId: "102" } });
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
  });
  it("an empty body from an unknown sender waits without a ticket or an identification email", async () => {
    const f = fixture([]); delete f.contacts["101"]; f.policy.toValidate = zeroOn;
    f.input.message.currentText = ""; f.input.conversation = read([f.input.message]);
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "collect_context", reasons: ["classification_incomplete"] });
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
  });
  it("the model down for an unknown sender waits without a ticket or an identification email", async () => {
    const f = fixture(["support"]); delete f.contacts["101"]; f.policy.toValidate = zeroOn;
    f.adapters.analyseMessage = async () => { throw Error("SAV_AI_TIMEOUT"); };
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "collect_context", reasons: ["classification_incomplete"] });
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
  });
  it("a thanks from an unknown sender: no ticket or identification email", async () => {
    const f = fixture(["acknowledgement"], route("acknowledgement")); delete f.contacts["101"]; f.policy.toValidate = zeroOn;
    f.input.message.currentText = "Merci beaucoup !";
    const plan = await f.run();
    noTicketWrite(plan);
    expect(plan.decision.disposition).toMatchObject({ reason: "acknowledgement_only" });
  });
  it.each(["unknown", "mixed"] as const)("an unknown sender with non-sensitive %s routing receives only the template", async routingClass => {
    const f = fixture([routingClass === "unknown" ? "unknown" : "support"], route(routingClass));
    delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent" });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
    expect(plan.newTicket).toBeUndefined();
  });
  it("a reply to the identification email without an address: sender ticket, never a second identification email", async () => {
    const f = fixture(["support"], route("support")); delete f.contacts["101"];
    const initial = { ...f.input.message, id: otherMid, receivedAt: "2026-10-19T10:00:00.000Z" };
    f.input.message.currentText = "C'est bien cette adresse, merci de regarder";
    f.input.conversation = read([initial, f.input.message]);
    f.input.previousIdentification = { messageId: otherMid, address: f.input.message.fromEmail, state: "confirmed" };
    f.input.identificationContinuation = { initialMessageId: otherMid, confirmedEffectId: "30000000-0000-4000-8000-000000000001" };
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
  });
});

describe("rule 3: notification, noise and advertising keep the existing safe archive", () => {
  it("a newsletter without request from an unknown sender: the same plan on and off (no ticket, no template), then archived", async () => {
    const model = { ...route("demarchage"), customerSignal: false, customerSignalQuote: "Texte synthétique" };
    const f = fixture([], model); delete f.contacts["101"];
    f.analysis.nature = "newsletter";
    const off = await f.run();
    f.policy.toValidate = zeroOn;
    const on = await f.run();
    expect(on.fingerprint).toBe(off.fingerprint);
    expect(on.steps).toEqual([]);
    expect(on.decision.disposition.kind).not.toBe("request_identification");
    const safeArchive = savIntakeSafeArchiveFacts({ plan: on, message: f.input.message, routing: model });
    expect(decideIntakeRouting({ messageId: mid, zeroToValidate: true, identifyAndRoute: true, model, plan: intakeRoutingPlanFacts(on), ...(safeArchive ? { safeArchive } : {}),
      thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false } })).toMatchObject({ action: "archive" });
  });
});

describe("rule 3 bis: a high-confidence archive class whose support only came from V1's default is archived, never a ticket", () => {
  const notification = { ...route("notification_auto"), customerSignal: false, customerSignalQuote: "Texte synthétique" };
  /** The stored plan's routing decision, with the same safe-archive facts as the runtime. */
  const archiveRouting = (plan: IntakePlan, message: EngineInput["message"], model: SavIntakeRoutingAnalysis) => {
    const safeArchive = savIntakeSafeArchiveFacts({ plan, message, routing: model });
    return decideIntakeRouting({ messageId: mid, analysisWaiting: plan.decision.disposition.kind === "collect_context" && plan.progress.kind !== "human_choice",
      zeroToValidate: true, identifyAndRoute: true, model, plan: intakeRoutingPlanFacts(plan), ...(safeArchive ? { safeArchive } : {}),
      thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false } });
  };
  it.each([[["unknown"]], [["other"]], [["acknowledgement"]], [[]]] as const)("notification_auto high, typed %j, nature request: archived (flag on), ticket (flag off)", async kinds => {
    const f = fixture([...kinds], notification); delete f.contacts["101"];
    f.analysis.nature = "request";
    const off = await f.run();
    expect(off.decision.disposition.kind).toBe("sender_ticket");
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("collect_context");
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
    expect(plan.noteText).toBeNull();
    expect(plan.decision.requests.every(request => request.kind === "other")).toBe(true);
    expect(archiveRouting(plan, f.input.message, notification)).toMatchObject({ action: "archive", class: "notification_auto" });
  });
  it("keeps every safe-archive guard: a customer signal or a known sender keeps the mail as a ticket", async () => {
    const signal = fixture(["unknown"], { ...notification, customerSignal: true }); delete signal.contacts["101"]; signal.policy.toValidate = zeroOn;
    expect((await signal.run()).decision.disposition.kind).toBe("sender_ticket");
    const known = fixture(["unknown"], notification); known.policy.toValidate = zeroOn;
    expect((await known.run()).decision.disposition.kind).toBe("ticket");
  });
  it("a real typed support request keeps its ticket whatever the archive class", async () => {
    const f = fixture(["support"], notification);
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("ticket");
    expect(routingOf(plan, notification)).toMatchObject({ action: "keep", reason: "support_request" });
  });
});

describe("launch configuration", () => {
  it("the switch does not change the runtime configuration hash (V1 continuity unaffected)", () => {
    const pins = { mailboxId: "30000000-0000-4000-8000-000000000001", receivedAfter: "2026-11-30T00:00:00.000Z", createdAfter: "2026-11-30T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z", codeRevision: "a".repeat(40), policyHash: "b".repeat(64), resourcesHash: "c".repeat(64), maxNanoUsd: 1, maxCalls: 1 };
    const env = { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ROUTING_MODE: "live" };
    expect(intakeRuntimeConfigurationHash(pins, { ...env, SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" })).toBe(intakeRuntimeConfigurationHash(pins, env));
  });
});

describe("rule 4: candidature, prospect, investor to Sacha; partnership to Nathan; no ticket, no note", () => {
  it.each([
    ["candidature", ["other"], "sacha@limova.ai"],
    ["candidature", [], "sacha@limova.ai"],
    ["lead_commercial", ["unknown"], "sacha@limova.ai"],
    ["investisseur", ["other"], "sacha@limova.ai"],
    ["partenariat", ["commercial"], "nathan@limova.ai"],
  ] as const)("%s typed %j: forwarded to %s (flag on), support ticket (flag off)", async (cls, kinds, recipient) => {
    const f = fixture([...kinds], route(cls));
    const off = await f.run();
    expect(off.decision.disposition.kind).toBe("ticket");
    expect(routingOf(off, route(cls), false)).toMatchObject({ action: "keep" });
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    noTicketWrite(plan);
    expect(plan.progress).toMatchObject({ kind: "supervised_action" });
    expect(routingOf(plan, route(cls))).toMatchObject({ action: "forward", recipient, class: cls });
    expect(SAV_INTAKE_ROUTING_RECIPIENTS[cls]).toBe(recipient);
  });
  it("an unknown sender is forwarded, never sent the identification email", async () => {
    const f = fixture(["other"], route("candidature")); delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    noTicketWrite(plan);
    expect(routingOf(plan, route("candidature"))).toMatchObject({ action: "forward", recipient: "sacha@limova.ai" });
  });
  it("an unread attachment (a CV) does not turn a candidature into support", async () => {
    const f = fixture(["other"], route("candidature"));
    f.input.message.unreadAttachments = [{ sourceId: "attachment-1", reason: "unsupported_type" }];
    f.input.conversation = read([f.input.message]);
    f.policy.toValidate = zeroOn;
    noTicketWrite(await f.run());
  });
  it("keeps today's support path below high confidence, in an existing exchange, or without live routing", async () => {
    const medium = fixture(["other"], route("candidature", "medium")); medium.policy.toValidate = zeroOn;
    expect((await medium.run()).decision.disposition.kind).toBe("ticket");
    const reply = fixture(["other"], route("candidature")); reply.policy.toValidate = zeroOn; reply.policy.quotedMailboxReply = true;
    expect((await reply.run()).decision.disposition.kind).toBe("ticket");
    const shadow = fixture(["other"], route("candidature")); shadow.policy.toValidate = { zeroToValidate: true, identifyAndRoute: true, threadTicketId: null };
    expect((await shadow.run()).decision.disposition.kind).toBe("ticket");
  });
});

describe("an unknown sender whose mail is kept instead of forwarded or archived", () => {
  it.each([
    ["candidature", "other", "medium", zeroOn, "Candidature pour un stage"],
    ["lead_commercial", "unknown", "medium", zeroOn, "Demande de démonstration"],
    ["investisseur", "other", "medium", zeroOn, "Proposition d’investissement"],
    ["partenariat", "commercial", "medium", zeroOn, "Proposition de partenariat"],
    ["notification_auto", "unknown", "medium", zeroOn, "Alerte de connexion"],
    ["demarchage", "other", "medium", zeroOn, "Offre de prestation"],
    ["candidature", "other", "high", { ...zeroOn, liveRouting: undefined }, "Candidature spontanée"],
    ["phishing", "support", "low", zeroOn, "Demande suspecte à examiner"],
  ] as const)("%s typed %s with %s confidence creates an unassigned ticket with the model title", async (cls, kind, confidence, toValidate, title) => {
    const model = { ...route(cls, confidence), customerSignal: false, customerSignalQuote: "Texte synthétique" };
    const f = fixture([kind], model);
    delete f.contacts["101"];
    f.policy.toValidate = toValidate;
    f.analysis.ticketSummary!.title = title;

    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.newTicket).toMatchObject({ title, contactId: null, stage: "new", owner: "leave_unassigned" });
    expect(plan.steps.map(step => step.mutation)).toEqual(["create_ticket", "associate_email", "append_ticket_note"]);
    expect(routingOf(plan, model).action).toBe("keep");
  });
});

describe("an unknown sender whose request the model typed for Sacha or Nathan, with an undecided routing", () => {
  it.each(["commercial", "investor", "partnership"] as const)("%s request, routing unknown: ticket for the team, never the identification email", async kind => {
    const f = fixture([kind], route("unknown", "medium"));
    delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.steps.map(step => step.mutation)).toEqual(["create_ticket", "associate_email", "append_ticket_note"]);
    expect(plan.newTicket).toMatchObject({ contactId: null, stage: "new", owner: "leave_unassigned" });
  });
});

describe("rule 5: finance and cancellation go to the team without any autonomous send", () => {
  it.each(["finance", "cancellation"] as const)("%s with a candidature routing: ticket for the team, routing kept", async kind => {
    const f = fixture([kind], route("candidature"));
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.classification).toBe(kind);
    expect(plan.decision.disposition.kind).toBe("ticket");
    expect(routingOf(plan, route("candidature"))).toMatchObject({ action: "keep", reason: "sensitive_request" });
  });
  it.each(["finance", "cancellation"] as const)("%s from an unknown sender: sender ticket, never the identification email", async kind => {
    const f = fixture([kind]); delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
  });
  it.each(["finance", "cancellation"] as const)("%s mixed with support for an unknown sender: team ticket, no email", async kind => {
    const f = fixture(["support", kind], route("mixed"));
    delete f.contacts["101"];
    f.policy.toValidate = zeroOn;
    const plan = await f.run();
    expect(plan.decision.classification).toBe(kind);
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.newTicket?.owner).toBe("leave_unassigned");
    expect(plan.steps.map(step => step.mutation)).toEqual(["create_ticket", "associate_email", "append_ticket_note"]);
  });
});

describe("the safety ticket when HubSpot is down", () => {
  it("takes the model title with identification on or off", async () => {
    const f = fixture(["support"]);
    f.adapters.findContactsByEmail = async () => ({ ...read([]), status: "failed", failureCode: "HUBSPOT_HTTP_503" });
    f.policy.toValidate = { ...zeroOff, crmRetriesExhausted: true };
    const off = await f.run();
    expect(off.decision.disposition.kind).toBe("sender_ticket");
    expect(off.newTicket?.title).toBe("Résumé synthétique");
    f.policy.toValidate = { ...zeroOn, crmRetriesExhausted: true };
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("sender_ticket");
    expect(plan.newTicket?.title).toBe("Résumé synthétique");
  });
});

describe("SAV-222: in zero mode, advertising, notifications and phishing without any request are archived (« Autre »), never a ticket", () => {
  // The footer every mailing tool adds: our own address is the only « limova » in the mail.
  const footerText = "Invitation au petit-déjeuner des partenaires de l'école. Merci de confirmer votre présence via le lien. Cet email a été envoyé à contact@limova.ai. Se désinscrire.";
  const quote = "Cet email a été envoyé à contact@limova.ai";
  const archiveModel = (cls: SavIntakeRoutingAnalysis["class"], over: Partial<SavIntakeRoutingAnalysis> = {}): SavIntakeRoutingAnalysis =>
    ({ ...route(cls), customerSignal: false, customerSignalQuote: quote, ...over });
  /** A first mail from a sender HubSpot does not know, read in zero mode with live routing (prod profile). */
  function zeroMail(kinds: Kind[], model: SavIntakeRoutingAnalysis, text = footerText) {
    const f = fixture(kinds, model); delete f.contacts["101"];
    f.input.message.fromEmail = "relations@exemple.invalid"; f.input.message.currentText = text;
    f.input.conversation = read([f.input.message]);
    f.analysis.nature = "newsletter";
    f.policy.toValidate = zeroOn;
    return f;
  }
  /** The routing decision the runtime stores, with the same server facts (`savIntakeSafeArchiveFacts`) and thread facts. */
  const decide = (plan: IntakePlan, message: EngineInput["message"], model: SavIntakeRoutingAnalysis, thread: Partial<{ conversationLength: number; ticketId: string | null }> = {}) => {
    const safeArchive = savIntakeSafeArchiveFacts({ plan, message, routing: model });
    return decideIntakeRouting({ messageId: mid, analysisWaiting: plan.decision.disposition.kind === "collect_context" && plan.progress.kind !== "human_choice",
      zeroToValidate: true, identifyAndRoute: true, model, plan: intakeRoutingPlanFacts(plan), ...(safeArchive ? { safeArchive } : {}),
      thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false, ...thread } });
  };
  const archivedWithoutWrite = (plan: IntakePlan) => {
    expect(plan.decision.disposition.kind).toBe("collect_context");
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
    expect(plan.noteText).toBeNull();
    expect(plan.senderContact).toBe("none");
  };

  it.each(["demarchage", "notification_auto", "phishing"] as const)("%s high, no request, unknown sender, our address in the footer: archived, no ticket, no HubSpot write", async cls => {
    const f = zeroMail([], archiveModel(cls));
    const plan = await f.run();
    archivedWithoutWrite(plan);
    expect(plan.steps.map(step => step.mutation)).not.toContain("create_ticket");
    expect(decide(plan, f.input.message, archiveModel(cls))).toMatchObject({ action: "archive", class: cls, recipient: null });
  });

  it("every other server check still keeps today's « Demande à qualifier » ticket", async () => {
    const ticketed = async (f: ReturnType<typeof zeroMail>) => {
      const plan = await f.run();
      expect(["sender_ticket", "ticket"]).toContain(plan.decision.disposition.kind);
      return plan;
    };
    // A known HubSpot contact is never archived.
    const known = zeroMail([], archiveModel("demarchage")); known.contacts["101"] = { id: "101", emails: ["relations@exemple.invalid"] };
    expect((await ticketed(known)).decision.disposition.kind).toBe("ticket");
    // The model sees a customer signal.
    await ticketed(zeroMail([], archiveModel("demarchage", { customerSignal: true, customerSignalQuote: undefined })));
    // A real mention of the product (text or subject), beyond our address.
    const named = await ticketed(zeroMail([], archiveModel("phishing"), `Votre compte Limova sera suspendu. ${footerText}`));
    expect(named.noteText).toContain("Demande à qualifier.");
    // Confidence below high.
    await ticketed(zeroMail([], archiveModel("demarchage", { confidence: "medium" })));
    // A file V1 could not read.
    const unread = zeroMail([], archiveModel("demarchage"));
    unread.input.message.unreadAttachments = [{ sourceId: "attachment-1", reason: "unsupported_type" }]; unread.input.conversation = read([unread.input.message]);
    await ticketed(unread);
    // A sender of our own domain (a colleague's forward) never counts as « our address only ».
    const colleague = zeroMail([], archiveModel("demarchage")); colleague.input.message.fromEmail = "collegue@limova.ai"; colleague.input.conversation = read([colleague.input.message]);
    await ticketed(colleague);
  });

  it("a thread with a ticket, an earlier message or a reply to the mailbox keeps today's path, and the routing never archives it", async () => {
    const withTicket = zeroMail([], archiveModel("demarchage")); withTicket.policy.toValidate = { ...zeroOn, threadTicketId: "301" };
    const ticketPlan = await withTicket.run();
    expect(ticketPlan.decision.disposition.kind).not.toBe("collect_context");
    expect(decide(ticketPlan, withTicket.input.message, archiveModel("demarchage"), { ticketId: "301" }).action).toBe("keep");
    const history = zeroMail([], archiveModel("demarchage"));
    const earlier = { ...history.input.message, id: otherMid, receivedAt: "2026-10-19T10:00:00.000Z" };
    history.input.conversation = read([earlier, history.input.message]);
    const historyPlan = await history.run();
    expect(historyPlan.decision.disposition.kind).not.toBe("collect_context");
    expect(decide(historyPlan, history.input.message, archiveModel("demarchage"), { conversationLength: 2 }).action).toBe("keep");
    const reply = zeroMail([], archiveModel("demarchage")); reply.policy.quotedMailboxReply = true;
    expect((await reply.run()).decision.disposition.kind).not.toBe("collect_context");
  });

  it.each(["finance", "cancellation"] as const)("%s, alone or mixed with an archive class and our footer: team ticket, never archived", async kind => {
    for (const kinds of [[kind], [kind, "other"], [kind, "support"]] as Kind[][]) {
      const f = zeroMail(kinds, archiveModel("demarchage"));
      const plan = await f.run();
      expect(plan.decision.classification).toBe(kind);
      expect(plan.decision.disposition.kind).toBe("sender_ticket");
      expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
      expect(decide(plan, f.input.message, archiveModel("demarchage"))).toMatchObject({ action: "keep", reason: "sensitive_request" });
    }
    // The model's routing class alone (no typed request) is enough to keep it for the team.
    const routed = zeroMail([], archiveModel(kind));
    const plan = await routed.run();
    expect(plan.decision.classification).toBe(kind);
    expect(decide(plan, routed.input.message, archiveModel(kind)).action).toBe("keep");
  });

  it.each([["candidature", "sacha@limova.ai"], ["lead_commercial", "sacha@limova.ai"], ["partenariat", "nathan@limova.ai"]] as const)(
    "%s with our footer: still forwarded to %s, no ticket", async (cls, recipient) => {
      const f = zeroMail([], archiveModel(cls));
      const plan = await f.run();
      noTicketWrite(plan);
      expect(decide(plan, f.input.message, archiveModel(cls))).toMatchObject({ action: "forward", recipient });
    });

  it("old stock: a mail already planned as a « Demande à qualifier » sender ticket by the previous code is never archived", async () => {
    // The plan the previous code stored for such a mail (same facts, product veto on our footer): a sender ticket for support.
    const f = zeroMail([], archiveModel("demarchage"));
    const stored = await f.run();
    const oldPlan: IntakePlan = { ...stored, decision: { ...stored.decision, classification: "support",
      requests: [{ id: "triage-support", kind: "support", evidenceIds: stored.decision.evidence.map(e => e.id).slice(0, 1) }],
      disposition: { kind: "sender_ticket", requestIds: ["triage-support"], requiredPermissions: ["create_ticket", "associate_email", "append_ticket_note"],
        renderedNoteHash: "0".repeat(64), evidenceIds: stored.decision.evidence.map(e => e.id).slice(0, 1) } } };
    // The routing re-read of a ticketed plan keeps it (its HubSpot effects stay confirmed, nothing is archived afterwards).
    expect(decide(oldPlan, f.input.message, archiveModel("demarchage"))).toMatchObject({ action: "keep", reason: "support_request" });
  });

});
