import { describe, expect, it } from "vitest";
import { replayTriageObservedOutcome, replayTriageSnapshots, type TriageReplaySnapshot } from "../../../../scripts/replay-sav-intake-triage";

const messageId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const threadId = "10000000-0000-4000-8000-000000000003";
const at = "2026-11-29T10:00:00.000Z";
const run = { id: runId, messageId, version: 2, state: "observed",
  requests: [{ id: "refund", kind: "finance" }, { id: "cancel", kind: "cancellation" }] };
const execution = { messageId, runId, version: 2, state: "waiting", confirmed: false, ticketId: null,
  effects: [{ kind: "ticket_create", state: "confirmed", ack: { id: "123" } }] };
const projection = { messageId, runId, version: 2, view: "sensitive", status: "sensitive_team", epoch: 3, projectedEpoch: 3 };
const labels = { sensitive: ["finance", "cancellation"] } as const;

function snapshot(kind: "commercial" | "acknowledgement" | "support"): TriageReplaySnapshot {
  const message = { id: messageId, threadId, receivedAt: at, fromEmail: "client@exemple.invalid", toEmails: ["support@exemple.invalid"],
    direction: "inbound" as const, currentText: { acknowledgement: "Merci.", commercial: "Proposition commerciale synthétique.", support: "Demande de support synthétique." }[kind], contentComplete: true };
  return { input: { message, latestInboundMessageId: messageId, now: at, mode: "current", identificationAttemptId: "synthetic",
    conversation: { status: "complete", data: [message], observedAt: at } },
  policy: { relationRevision: "synthetic", admittedRelations: [], resources: { commercial: { resourceId: "fixture", revisionId: "v1", sha256: "a".repeat(64) } } },
  lookup: { [message.fromEmail]: { status: "complete", data: [], observedAt: at } }, contacts: {}, associations: {}, tickets: {}, histories: {},
  threadTicketId: null, threadV2Case: false, analysis: { messageId, requests: [{ id: "r1", kind, currentMessageId: messageId }],
    ...(kind === "commercial" ? { routing: { class: "lead_commercial", confidence: "medium", justification: "Commercial synthétique." } } : {}) },
  labels: { customer: kind !== "commercial", sensitive: [] } };
}

describe("SAV-164 replay outcomes", () => {
  it("counts the confirmed creation receipt even while execution waits for later effects", () => {
    const sensitive = { sensitive: [...labels.sensitive] };
    expect(replayTriageObservedOutcome({ run, execution, projection }, messageId, sensitive)).toMatchObject({
      missing: false, creationReceipts: ["123"], sensitive: 2,
    });
    expect(replayTriageObservedOutcome({ run, execution: { ...execution, effects: [{ kind: "ticket_create", state: "planned" }] },
      projection: { ...projection, view: "to_validate" } }, messageId, sensitive)).toMatchObject({ missing: false, creationReceipts: [], sensitive: 0 });
    expect(replayTriageObservedOutcome({ run, execution: { ...execution, effects: [{ kind: "ticket_create", state: "confirmed" }] },
      projection }, messageId, sensitive)).toMatchObject({ missing: true, creationReceipts: [] });
    expect(replayTriageObservedOutcome({ run, execution: null, projection: { ...projection, projectedEpoch: 2 } }, messageId, sensitive))
      .toMatchObject({ missing: true, currentProjection: false, sensitive: 0 });
    expect(replayTriageObservedOutcome(undefined, messageId, sensitive)).toMatchObject({ missing: true, creationReceipts: [], sensitive: 0 });
  });

  it("counts the current routing blocker once even when the replay would forward, and deduplicates the creation receipt", async () => {
    const row = snapshot("commercial");
    expect(await replayTriageSnapshots([row])).toMatchObject({ toValidate: {}, missingEvidence: 0 });
    row.observed = { run, execution, projection: { ...projection, view: "to_validate", status: "routing_not_applied" } };
    expect(await replayTriageSnapshots([row, row])).toMatchObject({ supportDossiersCreated: 1,
      toValidate: { routing_not_applied: 1 }, missingEvidence: 0, missingOutcomeEvidence: 0 });
    row.labels.hold = "routing_uncertain";
    row.observed.projection!.status = "routing_uncertain";
    expect(await replayTriageSnapshots([row, row])).toMatchObject({ routingUncertain: 1, toValidate: {} });
  });

  it("counts a simulated thread link separately and reports the missing association while execution waits", async () => {
    const row = snapshot("support");
    const contact = { id: "101", emails: [row.input.message.fromEmail] };
    row.threadTicketId = "123";
    row.labels.expectedThreadTicketId = "123";
    row.lookup[row.input.message.fromEmail].data = [contact];
    row.tickets["101"] = { status: "complete", data: [{ id: "123", contactIds: ["101"], stage: "open", ownerId: null, createdAt: at,
      subject: "Dossier synthétique", content: "Dossier synthétique" }], observedAt: at, reconstructedAsOf: at };
    row.histories["123"] = { status: "complete", data: [], observedAt: at, reconstructedAsOf: at };
    row.observed = { run, execution: { ...execution, ticketId: "123", effects: [] },
      projection: { ...projection, view: null, status: "waiting" } };
    expect(await replayTriageSnapshots([row])).toMatchObject({ expectedThreadLinks: 1, linkedToExpectedThread: 0,
      missingOutcomeEvidence: 1, missingEvidence: 0, simulated: { linkedToExpectedThread: 1 } });
  });

  it("counts the confirmed association on the expected sender-only fallback and requires proof of the message and target", async () => {
    const row = snapshot("support");
    row.labels.expectedThreadTicketId = "123";
    const association = { kind: "email_associate", state: "confirmed", ack: { id: "456" } };
    row.observed = { run, execution: { ...execution, ticketId: "123", effects: [association] },
      projection: { ...projection, view: null, status: "waiting" } };
    for (const businessKey of [undefined, `email-association:${threadId}:123`, `email-association:${messageId}:999`]) {
      row.observed.execution!.effects = [{ ...association, businessKey }];
      expect(await replayTriageSnapshots([row])).toMatchObject({ expectedThreadLinks: 1, linkedToExpectedThread: 0, missingOutcomeEvidence: 1 });
    }
    row.observed.execution!.effects = [{ ...association, businessKey: `email-association:${messageId}:123` }];
    expect(await replayTriageSnapshots([row])).toMatchObject({ expectedThreadLinks: 1, linkedToExpectedThread: 1,
      missingOutcomeEvidence: 0, supportDossiersCreated: 0, simulated: { linkedToExpectedThread: 0 } });
  });

  it("counts a confirmed customer archive against the current projection even when replay would open support", async () => {
    const row = snapshot("support");
    row.observed = { run, execution: null, projection: { ...projection, view: "other", status: "routed_archived" } };
    expect(await replayTriageSnapshots([row])).toMatchObject({ archives: 1, customerMailArchived: 1, missingOutcomeEvidence: 0,
      simulated: { archives: 0, customerMailArchived: 0, supportDossiersPlanned: 1 } });
    row.observed.execution = { ...execution, messageId: threadId };
    expect(await replayTriageSnapshots([row])).toMatchObject({ archives: 1, customerMailArchived: 1, missingOutcomeEvidence: 1 });
    row.observed.projection!.projectedEpoch--;
    expect(await replayTriageSnapshots([row])).toMatchObject({ archives: 0, customerMailArchived: 0, missingOutcomeEvidence: 1 });
  });

  it("passes the runtime's acknowledgement proof through and reports its omission separately", async () => {
    const row = snapshot("acknowledgement");
    row.threadV2Case = true;
    row.threadTicketId = "123";
    row.observed = { run, execution: null, projection: { ...projection, view: "completed", status: "acknowledgement_only" } };
    row.verifiedAcknowledgementCase = { caseId: threadId, ticketId: "123", via: "ticket" };
    delete row.lookup[row.input.message.fromEmail];
    expect(await replayTriageSnapshots([row])).toMatchObject({ missingEvidence: 0, missingOutcomeEvidence: 0, simulated: { customerMailLost: 0 } });
    row.observed.projection!.status = "observed";
    expect(await replayTriageSnapshots([row])).toMatchObject({ missingEvidence: 0, missingOutcomeEvidence: 1 });
    row.observed.projection!.status = "acknowledgement_only";
    row.verifiedAcknowledgementCase = null;
    expect(await replayTriageSnapshots([row])).toMatchObject({ missingEvidence: 1 }); // Runtime would now do the sender lookup.
    row.lookup[row.input.message.fromEmail] = { status: "complete", data: [], observedAt: at };
    expect(await replayTriageSnapshots([row])).toMatchObject({ missingEvidence: 0, simulated: { customerMailLost: 0 } });
    delete row.verifiedAcknowledgementCase;
    expect(await replayTriageSnapshots([row])).toMatchObject({ missingEvidence: 1 });
  });
});
