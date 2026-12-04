import { expect, it } from "vitest";
import { caseClock, waitActions } from "./case-active-clock";

const current = { state: "processing" as const, reason: null, paused: false };
const windows = [{ start: 5_000, end: 15_000 }, { start: 10_000, end: 20_000 }, { start: 25_000, end: 30_000 }];
it("subtracts two pauses plus overlapping scopes and changes state at precisely one active hour without a wake", () => {
  expect(caseClock(current, 0, 3_619_000, windows, true)).toMatchObject({ state: "processing", clock: { activeMs: 3_599_000, overdue: false } });
  expect(caseClock(current, 0, 3_620_000, windows, true)).toMatchObject({ state: "failed", reason: "no_progress", clock: { activeMs: 3_600_000, overdue: true } });
});
it.each(Object.keys(waitActions))("keeps the historic wait %s visible with its next step", reason => {
  expect(caseClock(current, 0, 3_600_000, [], true, reason)).toMatchObject({ state: "failed", reason, clock: { action: expect.any(String) } });
});
it("keeps J2 outside the active deadline and incomplete histories unknown", () => {
  expect(caseClock({ ...current, state: "waiting" }, 0, 86_400_000, [], true).state).toBe("waiting");
  expect(caseClock(current, 0, 86_400_000, [], false).clock).toMatchObject({ activeMs: null, overdue: false });
});
