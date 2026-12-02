/**
 * SAV-185 — invariants of the sorting agent (V1) at the production settings profile (test/sav-prod-profile.json), every possible value of the
 * unknown settings played: unknown sender → identification email; candidature, prospect, investor → Sacha; partnership → Nathan; noise → archived;
 * finance and cancellation → a ticket for the team, never a forward nor an identification send. The planner policy and the routing decision are
 * derived from the profile exactly as runtime.ts derives them (`savIntakeToValidatePolicy`). Every variant asserts the business behaviour: no variant
 * accepts the opposite. The recipients are read from the routing configuration of the code, never copied here. Fictional data only (`@exemple.invalid`).
 */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import { decideIntakeRouting, intakeRoutingPlanFacts, SAV_INTAKE_ROUTING_RECIPIENTS, type SavIntakeRoutingAnalysis } from "./routing-rules";
import { savIntakeSafeArchiveFacts, savIntakeToValidatePolicy } from "./to-validate-rules";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, IntakePlan, MessageAnalysis, ReadResult } from "./engine-types";
import { prodProfileVariants } from "../../../../test/sav-prod-profile";

const at = "2026-10-20T10:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000001";
const resource = { resourceId: "ressource-fictive", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
type Kind = MessageAnalysis["requests"][number]["kind"];
type Env = Record<string, string | undefined>;
const route = (cls: SavIntakeRoutingAnalysis["class"]): SavIntakeRoutingAnalysis => ({ class: cls, confidence: "high", justification: "Classe fictive." });

function fixture(env: Env, kinds: Kind[], routing?: SavIntakeRoutingAnalysis, options: { knownSender?: boolean; nature?: MessageAnalysis["nature"] } = {}) {
  const input: EngineInput = {
    message: { id: mid, threadId: "20000000-0000-4000-8000-000000000001", fromEmail: "auteur@exemple.invalid", toEmails: ["contact@exemple.invalid"],
      currentText: "Texte fictif du message", contentComplete: true, direction: "inbound", receivedAt: at },
    conversation: read([]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "tentative-fictive",
  };
  input.conversation = read([input.message]);
  // As runtime.ts: the « À valider » switches of this environment, for a first mail on a thread without ticket nor V2 case.
  const toValidate = savIntakeToValidatePolicy(env) && savIntakeToValidatePolicy(env, { threadTicketId: null, threadV2Case: false });
  const policy: EnginePolicy = { relationRevision: "relations-fictives", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource }, ...(toValidate ? { toValidate } : {}) };
  const contacts: Record<string, IntakeContact> = options.knownSender ? { "101": { id: "101", emails: ["auteur@exemple.invalid"] } } : {};
  const analysis: MessageAnalysis = { messageId: mid, requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })),
    ticketSummary: { title: "Résumé fictif", description: "Description fictive", requestIds: kinds.map((_, i) => `r${i}`) }, ...(routing ? { routing } : {}),
    ...(options.nature ? { nature: options.nature } : {}) };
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
  return { input, toValidate, run: () => planSavIntake(input, adapters, policy) };
}

/** The routing decision the runtime stores for this plan, from the same profile. */
function routingOf(f: ReturnType<typeof fixture>, plan: IntakePlan, model: SavIntakeRoutingAnalysis) {
  const safeArchive = savIntakeSafeArchiveFacts({ plan, message: f.input.message, routing: model });
  return decideIntakeRouting({ messageId: mid, analysisWaiting: plan.decision.disposition.kind === "collect_context" && plan.progress.kind !== "human_choice",
    zeroToValidate: f.toValidate?.zeroToValidate === true, ...(f.toValidate?.identifyAndRoute ? { identifyAndRoute: true } : {}), model, plan: intakeRoutingPlanFacts(plan),
    ...(safeArchive ? { safeArchive } : {}), thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false, supportReply: false } });
}

/** The routing configuration of the code: Sacha receives the commercial classes, Nathan the partnerships. */
const SACHA = SAV_INTAKE_ROUTING_RECIPIENTS.lead_commercial, NATHAN = SAV_INTAKE_ROUTING_RECIPIENTS.partenariat;

describe.each(prodProfileVariants())("invariants de l'Agent de tri au profil de production ($label)", ({ env }) => {
  it("the profile gives the live routing, the « zéro à valider » mode and the identification-and-routing switch", () => {
    const f = fixture(env, ["support"]);
    expect(env.SAV_INTAKE_ROUTING_MODE).toBe("live");
    expect(env.SAV_INTAKE_IDENTIFY_AND_ROUTE).toBe("on");
    expect(f.toValidate).toMatchObject({ zeroToValidate: true, liveRouting: true, identifyAndRoute: true });
  });

  it("the routing configuration names two distinct recipients: Sacha for candidature, prospect and investor, Nathan for partnership", () => {
    expect(SACHA).toEqual(expect.any(String));
    expect(NATHAN).toEqual(expect.any(String));
    expect(NATHAN).not.toBe(SACHA);
    expect([SAV_INTAKE_ROUTING_RECIPIENTS.candidature, SAV_INTAKE_ROUTING_RECIPIENTS.investisseur]).toEqual([SACHA, SACHA]);
  });

  it("invariant 1 — expéditeur sans fiche HubSpot : email modèle d'identification, aucun ticket", async () => {
    const f = fixture(env, ["support"]);
    const plan = await f.run();
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent", permissionRequired: "send_identity_template" });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
    expect(plan.newTicket).toBeUndefined();
  });

  it.each([
    ["candidature", "Sacha"],
    ["lead_commercial", "Sacha"],
    ["investisseur", "Sacha"],
    ["partenariat", "Nathan"],
  ] as const)("invariants 2 et 3 — %s : transmis à %s, sans ticket ni email d'identification", async (cls, who) => {
    const recipient = who === "Sacha" ? SACHA : NATHAN;
    const f = fixture(env, ["other"], route(cls), { knownSender: true });
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("no_ticket");
    expect(plan.steps).toEqual([]);
    expect(routingOf(f, plan, route(cls))).toMatchObject({ action: "forward", recipient, class: cls });
  });

  it("invariant 4 — bruit (lettre d'information sans demande, expéditeur inconnu) : archivé, aucun ticket ni email", async () => {
    const model = { ...route("demarchage"), customerSignal: false, customerSignalQuote: "Texte fictif" };
    const f = fixture(env, [], model, { nature: "newsletter" });
    const plan = await f.run();
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
    expect(plan.decision.disposition.kind).not.toBe("request_identification");
    expect(routingOf(f, plan, model)).toMatchObject({ action: "archive" });
  });

  it("invariant 4 — bruit (notification automatique que V1 classe en support par défaut) : archivé, aucun ticket ni email", async () => {
    const model = { ...route("notification_auto"), customerSignal: false, customerSignalQuote: "Texte fictif" };
    const f = fixture(env, ["unknown"], model, { nature: "request" });
    const plan = await f.run();
    expect(plan.steps).toEqual([]);
    expect(plan.newTicket).toBeUndefined();
    expect(routingOf(f, plan, model)).toMatchObject({ action: "archive" });
  });

  it.each(["finance", "cancellation"] as const)("invariant 5 (tri) — %s : un ticket pour l'équipe, jamais transmis ni archivé, même avec une classe commerciale", async kind => {
    const f = fixture(env, [kind], route("candidature"), { knownSender: true });
    const plan = await f.run();
    expect(plan.decision.disposition.kind).toBe("ticket");
    expect(plan.steps.map(step => step.mutation)).not.toContain("send_identity_template");
    expect(routingOf(f, plan, route("candidature"))).toMatchObject({ action: "keep" });
  });
});
