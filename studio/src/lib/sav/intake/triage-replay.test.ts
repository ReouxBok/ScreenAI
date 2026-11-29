import { describe, expect, it } from "vitest";
import { replayTriageObservedOutcome } from "../../../../scripts/replay-sav-intake-triage";

const messageId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const previousRunId = "10000000-0000-4000-8000-000000000003";
const run = { id: runId, messageId, version: 2, state: "observed",
  requests: [{ id: "refund", kind: "finance" }, { id: "cancel", kind: "cancellation" }] };
const execution = { messageId, runId, version: 2, state: "confirmed", confirmed: true, ticketId: "123",
  effects: [{ kind: "ticket_create", state: "confirmed", ack: { id: "123" } }] };
const projection = { messageId, runId, version: 2, view: "sensitive", status: "sensitive_team", epoch: 3, projectedEpoch: 3 };
const labels = { sensitive: ["finance", "cancellation"] } as const;

describe("SAV-164 replay outcomes", () => {
  it("counts only a confirmed creation and the actual current sensitive projection", () => {
    const sensitive = { sensitive: [...labels.sensitive] };
    expect(replayTriageObservedOutcome({ run, execution, projection }, messageId, sensitive)).toEqual({
      missing: false, created: "123", sensitive: 2, executionStatus: null,
    });
    expect(replayTriageObservedOutcome({ run, execution: { ...execution, effects: [{ kind: "ticket_create", state: "planned" }] },
      projection: { ...projection, view: "to_validate" } }, messageId, sensitive)).toMatchObject({ missing: false, created: null, sensitive: 0 });
    expect(replayTriageObservedOutcome({ run, execution: null, projection: { ...projection, projectedEpoch: 2 } }, messageId, sensitive))
      .toMatchObject({ missing: true, created: null, sensitive: 0 });
    expect(replayTriageObservedOutcome(undefined, messageId, sensitive)).toMatchObject({ missing: true, created: null, sensitive: 0 });
  });

  it("passes through the observed effect list when a newer run supersedes an older execution", () => {
    const previous = { ...execution, runId: previousRunId, version: 1, state: "waiting", confirmed: false, ticketId: null, crmRecheck: { humanRequired: true } };
    const label = { sensitive: [], executionSuperseded: true };
    expect(replayTriageObservedOutcome({ run, execution: { ...previous, effects: [] }, projection }, messageId, label).executionStatus).toBeNull();
    expect(replayTriageObservedOutcome({ run, execution: { ...previous, effects: [{ kind: "ticket_create", state: "planned" }] }, projection },
      messageId, label).executionStatus).toBe("execution_superseded");
  });
});
