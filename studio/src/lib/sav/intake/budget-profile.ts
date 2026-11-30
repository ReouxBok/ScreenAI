import { savDerivedCostQuote } from "../derived-budget";
export const SAV_INTAKE_OPERATIONAL_PROFILE = "operational_utc_v1" as const;
export const SAV_INTAKE_DAY_MS = 86_400_000;
/** Hard ceilings accepted by the runtime pins, per profile. Raising a ceiling never resets
 * the shared ledger: spent and uncertain reservations keep counting against the new cap. */
export const SAV_INTAKE_BUDGET_BOUNDS = {
  // SAV-92 (Ugo, 14/11): rolling ceiling 200 USD, aligned with the shared 30-day cap. The pinned value is still read from the runtime config.
  // Ugo (23/11): up to 500 V1 calls per UTC day; dollar ceilings unchanged. The execution policy does not pin maxCalls.
  // Ugo (30/11): up to 1500 V1 calls per UTC day (300 dossiers at ~4.5 calls each); the pinned value is still read from the runtime config.
  operational: { maxNanoUsd: 5_000_000_000, maxRollingNanoUsd: 200_000_000_000, maxCalls: 1500 },
  qualification: { maxNanoUsd: 3_000_000_000, maxCalls: 30 },
  /** Ceiling of the daily cap the budget owner may set from the Studio, without a deployment. */
  studio: { maxNanoUsd: 20_000_000_000 },
} as const;
export type IntakeBudgetPins = { budgetProfile?: typeof SAV_INTAKE_OPERATIONAL_PROFILE; maxNanoUsd: number; maxCalls: number; maxRollingNanoUsd?: number };
export type IntakeBudgetRow = { state: string; chargedNanoUsd: number; createdAt: Date };
/** All ledger rows participate, regardless of configuration, policy or mailbox.
 * Operational dispatches count on their UTC commitment day, whatever their final
 * state. All unsettled calls continue to count in the rolling ceiling until
 * verified settlement, including calls older than its thirty-day window. */
export function intakeBudgetUsage(rows: IntakeBudgetRow[], config: IntakeBudgetPins, now = new Date()) {
  if (!Number.isFinite(now.getTime()) || now.getTime() > Date.now()
    || rows.some(row => !Number.isFinite(row.createdAt.getTime()) || row.createdAt > now)) throw Error("SAV_INTAKE_RUNTIME_LEDGER_CLOCK_REJECTED");
  const day = Date.parse(now.toISOString().slice(0,10) + "T00:00:00.000Z"), rolling = now.getTime() - 30 * SAV_INTAKE_DAY_MS;
  const operational = config.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE;
  const dailyRows = operational ? rows.filter(row => row.createdAt.getTime() >= day) : rows;
  const rollingRows = operational ? rows.filter(row => row.state !== "settled" || row.createdAt.getTime() >= rolling) : rows;
  const sum = (items: IntakeBudgetRow[]) => items.reduce((total,row) => total + row.chargedNanoUsd,0);
  const chargedNanoUsd = sum(dailyRows), rollingChargedNanoUsd = sum(rollingRows);
  const unsettled = rows.filter(row => row.state !== "settled"), inFlight = unsettled.filter(row => row.state === "dispatched"), uncertain = unsettled.filter(row => row.state !== "dispatched");
  const dailyUnsettled = dailyRows.filter(row => row.state !== "settled");
  return { profile: operational ? SAV_INTAKE_OPERATIONAL_PROFILE : "qualification_lifetime", maxNanoUsd:config.maxNanoUsd, maxCalls:config.maxCalls,
    chargedNanoUsd, callCount:dailyRows.length, remainingNanoUsd:Math.max(0,config.maxNanoUsd-chargedNanoUsd), remainingCalls:Math.max(0,config.maxCalls-dailyRows.length),
    maxRollingNanoUsd:operational ? config.maxRollingNanoUsd! : config.maxNanoUsd, rollingChargedNanoUsd,
    remainingRollingNanoUsd:Math.max(0,(operational ? config.maxRollingNanoUsd! : config.maxNanoUsd)-rollingChargedNanoUsd),
    lifetimeChargedNanoUsd:sum(rows), lifetimeCallCount:rows.length, uncertain:rows.some(row=>row.state!=="settled"),
    // Breakdown for operators: confirmed cost, reservations of calls in flight, unknown costs kept.
    dailyUnsettledNanoUsd:sum(dailyUnsettled), dailyUnsettledCallCount:dailyUnsettled.length,
    settledNanoUsd:sum(dailyRows.filter(row=>row.state==="settled")), settledCallCount:dailyRows.filter(row=>row.state==="settled").length,
    inFlightNanoUsd:sum(inFlight), inFlightCallCount:inFlight.length, uncertainNanoUsd:sum(uncertain), uncertainCallCount:uncertain.length,
    oldestUnsettledAt:unsettled.length ? new Date(Math.min(...unsettled.map(row=>row.createdAt.getTime()))).toISOString() : null };
}
/** True when unsettled reservations alone stop the next call: without them both margins would admit it.
 * Subtract only the reservations included in each corresponding margin. */
export function intakeBlockedByUnsettled(usage: ReturnType<typeof intakeBudgetUsage>, requiredNanoUsd: number) {
  const unsettled = usage.inFlightNanoUsd + usage.uncertainNanoUsd;
  return unsettled > 0 && (usage.remainingNanoUsd < requiredNanoUsd || usage.remainingRollingNanoUsd < requiredNanoUsd)
    && usage.maxNanoUsd - (usage.chargedNanoUsd - usage.dailyUnsettledNanoUsd) >= requiredNanoUsd && usage.maxRollingNanoUsd - (usage.rollingChargedNanoUsd - unsettled) >= requiredNanoUsd;
}
/** Initial ingestion frontier is independent from this explicitly approved term.
 * Pricing validity can shorten the maximum30day authority; it cannot extend it. */
export function intakeOperationalTermValid(expiresAt: string, now = new Date()) {
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(now.getTime()) || now.getTime()>Date.now() || expiry<=now.getTime() || expiry-now.getTime()>30*SAV_INTAKE_DAY_MS) return false;
  try { return expiry<=Date.parse(savDerivedCostQuote("gemini-3.6-flash",8192,now).priceExpiresAt); } catch { return false; }
}
export function intakeAdmissionUsage(rows: Array<{createdAt:Date}>, operational: boolean, now = new Date()) {
  if (!Number.isFinite(now.getTime()) || now.getTime()>Date.now() || rows.some(row=>!Number.isFinite(row.createdAt.getTime())||row.createdAt>now)) throw Error("SAV_INTAKE_EXECUTION_LEDGER_CLOCK_REJECTED");
  const day=Date.parse(now.toISOString().slice(0,10)+"T00:00:00.000Z");
  return operational ? rows.filter(row=>row.createdAt.getTime()>=day).length : rows.length;
}
