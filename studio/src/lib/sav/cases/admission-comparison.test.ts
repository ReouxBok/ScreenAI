import { expect, it } from "vitest";
import { compareAdmissionProfiles, controlGroups } from "../../../../scripts/compare-sav-admission";

const profile = (rows: unknown[]) => ({ sha: "1".repeat(40), rows });
const row = (input: string, admitted: boolean) => ({
  input, factsHash: "a".repeat(64), controls: { qualification_unproven: admitted ? "passed" : "refused" },
  decision: { admitted, owner: admitted ? "setup" : "none", effect: admitted ? "investigate" : "team_note",
    next: admitted ? "continue" : "qualify", reason: admitted ? null : "qualification_unproven" },
});

it("retains both individual changes when the total refusals stay equal", () => {
  const result = compareAdmissionProfiles(profile([row("a", true), row("b", false)]), profile([row("a", false), row("b", true)]));
  expect(result.transitions.map(t => [t.status, t.baseline?.admitted, t.candidate?.admitted])).toEqual([["changed", true, false], ["changed", false, true]]);
  expect(result.controls.find(c => c.control === "qualification_unproven")).toMatchObject({
    baseline: { reached: 2, refused: 1, rate: 0.5 }, candidate: { reached: 2, refused: 1, rate: 0.5 },
  });
});
it("treats missing historical facts and unmatched inputs as unknown", () => {
  const old = row("archived", false);
  const result = compareAdmissionProfiles(profile([old, row("missing", true)]), profile([{ ...old, factsHash: null }]));
  expect(result.transitions.map(t => t.status)).toEqual(["non_evaluable", "non_evaluable"]);
  expect(result.controls.every(c => c.candidate.unknown === 2 && c.candidate.rate === null)).toBe(true);
});
it("keeps a family exclusion and an old mixed admission distinct from retired policy reasons", () => {
  expect(controlGroups.family_not_admitted).toBe("a_qualifier");
  expect(controlGroups.admitted_smart_mixed).toBe("sensible");
  expect(controlGroups.policy_missing).toBe("ancienne_politique");
});
it("exposes a change of owner or follow-up even when admission is identical", () => {
  const before = row("one", false);
  const result = compareAdmissionProfiles(profile([before]), profile([{ ...before, decision: { ...before.decision, owner: "human", next: "hold" } }]));
  expect(result.transitions[0]).toMatchObject({ status: "changed", differences: ["owner", "next"] });
});

it("marks an unproven retry and a refusal whose handoff was only proposed", () => {
  const before = row("missing-proof", false);
  const observed = (recovery: string) => compareAdmissionProfiles(profile([before]),
    profile([{ ...before, decision: { ...before.decision, recovery } }])).transitions[0];
  expect(observed("unknown")).toMatchObject({ recoveryUnverified: true });
  expect(observed("team_note")).toMatchObject({ recoveryUnverified: false });
});
