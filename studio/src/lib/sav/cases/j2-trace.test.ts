import { describe, expect, it } from "vitest";
import { j2TraceLine } from "./j2-trace";

const ON = { SAV_V2_J2_TRACE: "on" };

describe("J2 trace (SAV_V2_J2_TRACE)", () => {
  it("off (absent or any other value): nothing, whatever the result", () => {
    for (const env of [{}, { SAV_V2_J2_TRACE: "off" }, { SAV_V2_J2_TRACE: "ON" }]) {
      expect(j2TraceLine(env, { skipped: "j2_batch_unconfigured" })).toBeNull();
      expect(j2TraceLine(env, { outcomes: [{ timerId: "a", status: "owner_not_v2" }] })).toBeNull();
    }
  });

  it("names the skip that made the step a silent no-op (5 days of j2_batch_unconfigured, 25-30/11)", () => {
    expect(j2TraceLine(ON, { skipped: "j2_batch_unconfigured" })).toEqual({
      skipped: "j2_batch_unconfigured", counts: {}, listed: [], more: 0, deadlineReached: false, sentNow: 0,
    });
  });

  it("gives each fired reminder's refusal code, counted, with shortened timer ids only", () => {
    const line = j2TraceLine(ON, { deadlineReached: false, sentNow: ["exec-1"], outcomes: [
      { timerId: "11111111-2222-4333-8444-555555555555", status: "reminder_origin_unproven" },
      { timerId: "66666666-2222-4333-8444-555555555555", status: "reminder_origin_unproven" },
      { timerId: "77777777-2222-4333-8444-555555555555", status: "queued" },
    ] });
    expect(line).toEqual({
      skipped: null, counts: { reminder_origin_unproven: 2, queued: 1 },
      listed: [{ timer: "11111111", status: "reminder_origin_unproven" }, { timer: "66666666", status: "reminder_origin_unproven" }, { timer: "77777777", status: "queued" }],
      more: 0, deadlineReached: false, sentNow: 1,
    });
    expect(JSON.stringify(line)).not.toContain("2222-4333");
  });

  it("caps the list at 20 and counts the rest; free text never passes as a code", () => {
    const outcomes = Array.from({ length: 23 }, (_, i) => ({ timerId: `${String(i).padStart(8, "0")}-x`, status: i === 0 ? "Bonjour Marie, voici votre mot de passe" : "deferred" }));
    const line = j2TraceLine(ON, { outcomes, deadlineReached: true })!;
    expect(line.listed).toHaveLength(20);
    expect(line.more).toBe(3);
    expect(line.counts).toEqual({ unreadable: 1, deferred: 22 });
    expect(line.deadlineReached).toBe(true);
    expect(JSON.stringify(line)).not.toContain("Marie");
  });
});
