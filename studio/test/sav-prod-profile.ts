import { readFileSync } from "node:fs";
import { vi } from "vitest";

/**
 * Production settings profile (SAV-185): the non-secret values `get_sav_flags` reported for the served revision.
 * A value `get_sav_flags` masks ("autre valeur") is never asked for: it is recorded as `{ unknown: [...] }` with every value its reader accepts,
 * and tests run once per possible value (`prodProfileVariants`). `"unset"` means the variable is absent.
 */
type Entry = string | { unknown: string[] };
type Profile = { readAt: string; servedRevision: string; flags: Record<string, Entry>; outOfCatalogue: Record<string, Entry | string> };

export const SAV_PROD_PROFILE: Profile = JSON.parse(readFileSync(new URL("./sav-prod-profile.json", import.meta.url), "utf8"));
const UNSET = "unset";

/** Catalogue settings, then the settings the code reads outside `get_sav_flags` (always unknown: never asked for, every value played). */
const entries = () => [...Object.entries(SAV_PROD_PROFILE.flags), ...Object.entries(SAV_PROD_PROFILE.outOfCatalogue).filter(([name]) => !name.startsWith("_"))] as [string, Entry][];

export const prodProfileUnknownFlags = () =>
  entries().flatMap(([name, entry]) => typeof entry === "string" ? [] : [{ name, values: entry.unknown }]);

/** The profile as an environment: known values, each unknown at its first possible value unless `choices` picks another. */
export function prodProfileEnv(choices: Record<string, string> = {}): Record<string, string | undefined> {
  return Object.fromEntries(entries().map(([name, entry]) => {
    const value = typeof entry === "string" ? entry : choices[name] ?? entry.unknown[0];
    return [name, value === UNSET ? undefined : value];
  }));
}

/** One variant per possible value of each unknown setting, the others at their first value: every value is played at least once. */
export function prodProfileVariants(): { label: string; env: Record<string, string | undefined> }[] {
  const base = { label: "profil de prod (inconnus à leur première valeur)", env: prodProfileEnv() };
  return [base, ...prodProfileUnknownFlags().flatMap(({ name, values }) =>
    values.slice(1).map(value => ({ label: `profil de prod, ${name}=${value}`, env: prodProfileEnv({ [name]: value }) })))];
}

/** Applies an environment to `process.env` for the current test (restore with `vi.unstubAllEnvs()`). */
export function stubProdProfile(env: Record<string, string | undefined> = prodProfileEnv(), extra: Record<string, string | undefined> = {}) {
  for (const [name, value] of Object.entries({ ...env, ...extra })) vi.stubEnv(name, value);
}
