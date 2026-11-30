/** 30/11 (Ugo): SAV_INTAKE_AUTO_REPLY_STRICT on top of SAV_INTAKE_ZERO_TO_VALIDATE. An automatic reply in a support thread ends as an acknowledgement
 * without a ticket; off, today's « Demande à qualifier » exactly. Fictional data only. */
import { describe, expect, it } from "vitest";
import { planSavIntake } from "./engine";
import type { SavIntakeRoutingAnalysis } from "./routing-rules";
import { savIntakeAutoReplyMarker, savIntakeToValidatePolicy } from "./to-validate-rules";
import type { EngineInput, EnginePolicy, IntakeAdapters, IntakeContact, MessageAnalysis, ReadResult } from "./engine-types";

const at = "2026-10-20T10:00:00.000Z";
const before = "2026-10-20T09:00:00.000Z";
const mid = "10000000-0000-4000-8000-000000000011";
const supportMid = "10000000-0000-4000-8000-000000000012";
const thread = "20000000-0000-4000-8000-000000000011";
const resource = { resourceId: "synthetic-private-resource", revisionId: "fixture-v1", sha256: "0".repeat(64) };
const read = <T>(data: T): ReadResult<T> => ({ status: "complete", data, observedAt: at, reconstructedAsOf: at });
type Kind = MessageAnalysis["requests"][number]["kind"];
const zero = { zeroToValidate: true as const, liveRouting: true as const, threadTicketId: null };
const strict = { ...zero, autoReplyStrict: true as const };
const marked = { ...strict, autoReplyMarker: true as const };
const route = (cls: SavIntakeRoutingAnalysis["class"], confidence: SavIntakeRoutingAnalysis["confidence"] = "high"): SavIntakeRoutingAnalysis =>
  ({ class: cls, confidence, justification: "Classe synthétique." });

function fixture(options: { kinds?: Kind[]; routing?: SavIntakeRoutingAnalysis; nature?: MessageAnalysis["nature"]; text?: string } = {}) {
  const kinds = options.kinds ?? [];
  const input: EngineInput = {
    message: { id: mid, threadId: thread, fromEmail: "auteur@exemple.invalid", toEmails: ["contact@exemple.invalid"],
      currentText: options.text ?? "Je suis absent jusqu'au 4 décembre, je lirai votre message à mon retour.", contentComplete: true, direction: "inbound", receivedAt: at },
    conversation: read([]), latestInboundMessageId: mid, now: at, mode: "current", identificationAttemptId: "fixture-attempt",
  };
  const support = { id: supportMid, threadId: thread, fromEmail: "contact@exemple.invalid", toEmails: ["auteur@exemple.invalid"],
    currentText: "Réponse synthétique du support.", contentComplete: true, direction: "outbound" as const, receivedAt: before };
  input.conversation = read([support, input.message]);
  const policy: EnginePolicy = { relationRevision: "synthetic-relation-v1", admittedRelations: [],
    resources: { identification: resource, registrationNotFound: resource, partnership: resource, commercial: resource, investor: resource }, toValidate: zero };
  const contacts: Record<string, IntakeContact> = { "101": { id: "101", emails: ["auteur@exemple.invalid"] } };
  const analysis: MessageAnalysis = { messageId: mid, nature: options.nature ?? "information", requests: kinds.map((kind, i) => ({ id: `r${i}`, kind, currentMessageId: mid })),
    ...(kinds.length ? { ticketSummary: { title: "Résumé synthétique", description: "Description synthétique", requestIds: kinds.map((_, i) => `r${i}`) } } : {}),
    routing: options.routing ?? route("acknowledgement") };
  const adapters: IntakeAdapters = {
    analyseMessage: async () => structuredClone(analysis),
    findContactsByEmail: async email => read(Object.values(contacts).filter(c => c.emails.includes(email))),
    directAssociations: async () => read([]),
    getContact: async id => read(contacts[id]),
    ticketsForContact: async () => ({ ...read([]), reconstructedAsOf: at }),
    ticketHistory: async () => read([]),
    assessIssues: async () => ({ investigationComplete: true, tickets: [] }),
  };
  return { policy, run: () => planSavIntake(input, adapters, policy) };
}

describe("SAV_INTAKE_AUTO_REPLY_STRICT switch", () => {
  it("exists only with exactly on and zero on; the marker is kept only under the switch", () => {
    const both = { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_AUTO_REPLY_STRICT: "on" };
    expect(savIntakeToValidatePolicy(both, { autoReplyMarker: true })).toMatchObject({ autoReplyStrict: true, autoReplyMarker: true });
    expect(savIntakeToValidatePolicy(both, { autoReplyMarker: false })?.autoReplyMarker).toBeUndefined();
    expect(savIntakeToValidatePolicy({ ...both, SAV_INTAKE_AUTO_REPLY_STRICT: "ON" }, { autoReplyMarker: true })).not.toHaveProperty("autoReplyStrict");
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_ZERO_TO_VALIDATE: "on" }, { autoReplyMarker: true })).not.toHaveProperty("autoReplyMarker");
    expect(savIntakeToValidatePolicy({ SAV_INTAKE_AUTO_REPLY_STRICT: "on" })).toBeUndefined();
  });
});

describe("savIntakeAutoReplyMarker: stored headers and subject only", () => {
  it.each([
    [{ "auto-submitted": "auto-replied" }, undefined, true],
    [{ "auto-submitted": "Auto-Generated; owner-email=x" }, undefined, true],
    [{ "auto-submitted": "no" }, undefined, false],
    [{ "x-autoreply": "yes" }, undefined, true],
    [{ "x-autorespond": "1" }, undefined, true],
    [{}, "Réponse automatique : Re: votre demande", true],
    [{}, "Absent du bureau : Re: votre demande", true],
    [{}, "Automatic reply: Re: your request", true],
    [{}, "Out of Office: Re: your request", true],
    [{}, "Re: ma facture", false],
    [{}, "Re: réponse automatique de votre outil", false],
    [null, "Re: question", false],
    [["auto-replied"], undefined, false],
  ])("%j / %s → %s", (headers, subject, expected) => {
    expect(savIntakeAutoReplyMarker(headers, subject)).toBe(expected);
  });
});

describe("an automatic reply in a support thread", () => {
  it("acknowledgement with a marker: no ticket, no step (on); today's support ticket (off and switch without marker)", async () => {
    const f = fixture();
    const off = await f.run();
    expect(off.decision.disposition.kind).not.toBe("no_ticket");
    expect(off.decision.classification).toBe("support");
    f.policy.toValidate = strict;
    const noMarker = await f.run();
    expect(noMarker.fingerprint).toBe(off.fingerprint);
    f.policy.toValidate = marked;
    const on = await f.run();
    expect(on.decision.classification).toBe("acknowledgement");
    expect(on.decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
    expect(on.decision.requests.map(r => r.kind)).toEqual(["acknowledgement"]);
    expect(on.steps).toEqual([]);
    expect(on.newTicket).toBeUndefined();
    expect(on.noteText).toBeNull();
  });

  it("notification_auto with high confidence needs no marker", async () => {
    const f = fixture({ routing: route("notification_auto"), kinds: ["other"] });
    f.policy.toValidate = strict;
    expect((await f.run()).decision.disposition).toMatchObject({ kind: "no_ticket", reason: "acknowledgement_only" });
  });

  it.each([
    ["a written question", { text: "Je suis absent jusqu'au 4 décembre. Pouvez-vous me rappeler ?" }],
    ["a typed support request", { kinds: ["support"] as Kind[] }],
    ["a typed finance request", { kinds: ["finance"] as Kind[] }],
    ["a medium confidence", { routing: route("acknowledgement", "medium") }],
    ["a request nature", { nature: "request" as const }],
    ["another routing class", { routing: route("support") }],
  ])("%s keeps today's path exactly", async (_, options) => {
    const f = fixture(options);
    const off = await f.run();
    f.policy.toValidate = marked;
    const on = await f.run();
    expect(on.fingerprint).toBe(off.fingerprint);
    expect(on.decision.disposition.kind).not.toBe("no_ticket");
  });
});
