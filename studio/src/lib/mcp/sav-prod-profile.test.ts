import { describe, expect, it } from "vitest";
import { readSavFlags } from "./sav-flags";
import { SAV_PROD_PROFILE, prodProfileEnv, prodProfileUnknownFlags, prodProfileVariants } from "../../../test/sav-prod-profile";

/** SAV-185: the production profile must list exactly the catalogue `get_sav_flags` reads, with values it reports as they are. */
describe("production settings profile", () => {
  it("lists exactly the settings of the get_sav_flags catalogue", () => {
    const catalogue = readSavFlags({}, "production").map(flag => flag.name).sort();
    expect(Object.keys(SAV_PROD_PROFILE.flags).sort()).toEqual(catalogue);
  });

  it("keeps out of the catalogue section only settings get_sav_flags does not report (once reported, move them to flags)", () => {
    const catalogue = new Set<string>(readSavFlags({}, "production").map(flag => flag.name));
    const outside = Object.keys(SAV_PROD_PROFILE.outOfCatalogue).filter(name => !name.startsWith("_"));
    // 05/12 : tous les réglages lus par le code sont désormais dans get_sav_flags ; la section peut être vide.
    for (const name of outside) expect(catalogue.has(name)).toBe(false);
  });

  it("gives the production source of every known out-of-catalogue value (get_sav_flags cannot vouch for it)", () => {
    const section = SAV_PROD_PROFILE.outOfCatalogue;
    const known = Object.entries(section).filter(([name, entry]) => !name.startsWith("_") && typeof entry === "string").map(([name]) => name);
    for (const name of known) expect(section[`_source_${name}`], name).toEqual(expect.stringMatching(/\d{4}-\d{2}-\d{2}/));
  });

  it("records each known value as get_sav_flags reports it", () => {
    const env = prodProfileEnv();
    const unknown = new Set(prodProfileUnknownFlags().map(flag => flag.name));
    const reported = readSavFlags(env, "production").filter(flag => !unknown.has(flag.name));
    for (const flag of reported) expect({ name: flag.name, value: String(flag.value) }).toEqual({ name: flag.name, value: env[flag.name] });
  });

  it("plays every possible value of every masked setting", () => {
    const variants = prodProfileVariants();
    for (const { name, values } of prodProfileUnknownFlags()) {
      expect(values.length).toBeGreaterThan(1);
      for (const value of values) expect(variants.some(variant => (variant.env[name] ?? "unset") === value)).toBe(true);
    }
  });

  it("records the revision it was read from", () => {
    expect(SAV_PROD_PROFILE.servedRevision).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isNaN(Date.parse(SAV_PROD_PROFILE.readAt))).toBe(false);
  });
});
