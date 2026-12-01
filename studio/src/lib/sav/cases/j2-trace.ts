/**
 * SAV J2 trace (30/11): the J2 step logged only `status: ok`, so 5 days of `skipped: j2_batch_unconfigured` and the refusal of every fired
 * reminder (30/11 17:49 Paris) left no trace. Under `SAV_V2_J2_TRACE=on` the step also logs WHY: the skip code, or each reminder's status code.
 * Codes and shortened timer ids only (no case id, address, subject or text). Any other value: null, nothing logged, behaviour unchanged.
 */
const MAX_LISTED = 20;

type J2StepResult = Readonly<{ skipped?: unknown; outcomes?: unknown; deadlineReached?: unknown; sentNow?: unknown }>;

export type J2TraceLine = Readonly<{
  skipped: string | null;
  counts: Readonly<Record<string, number>>;
  listed: readonly Readonly<{ timer: string; status: string }>[];
  more: number;
  deadlineReached: boolean;
  sentNow: number;
}>;

const code = (value: unknown) => typeof value === "string" && /^[a-z0-9_:.-]{1,80}$/i.test(value) ? value : "unreadable";

export function j2TraceLine(env: Readonly<Record<string, string | undefined>>, result: J2StepResult | null | undefined): J2TraceLine | null {
  if (env.SAV_V2_J2_TRACE !== "on" || !result || typeof result !== "object") return null;
  const outcomes = Array.isArray(result.outcomes) ? result.outcomes : [];
  const rows = outcomes.map(outcome => {
    const row = outcome as { timerId?: unknown; status?: unknown };
    return { timer: typeof row.timerId === "string" ? row.timerId.slice(0, 8) : "unknown", status: code(row.status) };
  });
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return {
    skipped: result.skipped === undefined ? null : code(result.skipped),
    counts, listed: rows.slice(0, MAX_LISTED), more: Math.max(0, rows.length - MAX_LISTED),
    deadlineReached: result.deadlineReached === true,
    sentNow: Array.isArray(result.sentNow) ? result.sentNow.length : 0,
  };
}
