import { expect, it } from "vitest";
import { SAV_CASE_OWNERS, SAV_CASE_PHASES } from "./case-types";
import { operationalCase } from "./case-operational-state";

const expected = {
  queued: "processing", acting: "processing", awaiting_customer: "waiting", closed_no_reply: "treated", resolved: "treated",
  handoff_pending: "processing", human_owned: "team", deferred_budget: "processing", technical_wait: "processing",
  reconciling: "processing", needs_review: "failed", blocked_technical: "failed", blocked_reconcile: "failed",
};
it.each(SAV_CASE_PHASES.flatMap(phase => SAV_CASE_OWNERS.map(owner => ({ phase, owner }))))("reads historical $phase / $owner", ({ phase, owner }) => {
  const humanPhase = phase === "handoff_pending" || phase === "human_owned";
  const valid = owner === "system_hold" || humanPhase === (owner === "human");
  expect(operationalCase({ owner, phase, endedBy: phase, handoffConfirmed: false })).toMatchObject({
    state: valid ? expected[phase] : "failed", paused: owner === "system_hold", ...(!valid ? { reason: "invalid_owner_phase" } : {}),
  });
});
it("requires a receipt for the handoff and a proven end of the current cycle for closure", () => {
  const old = { owner: "human", phase: "handoff_pending", reason: "decision_refused" };
  expect(operationalCase({ ...old, handoffConfirmed: false }).state).toBe("processing");
  expect(operationalCase({ ...old, handoffConfirmed: true })).toMatchObject({ state: "team", reason: "decision_refused" });
  expect(operationalCase({ phase: "resolved", owner: "agent", handoffConfirmed: true }).reason).toBe("closure_unconfirmed");
});
