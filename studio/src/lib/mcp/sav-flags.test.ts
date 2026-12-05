import { describe, expect, it } from "vitest";
import { readSavFlags } from "./sav-flags";

describe("SAV-165 get_sav_flags", () => {
  it("reads the 63 unique allowlisted settings, including names reserved for upcoming lots", () => {
    const reads: string[] = [];
    const env = new Proxy({}, {
      get(_target, name: string) {
        expect(name).toMatch(/^SAV_/);
        reads.push(name);
        return undefined;
      },
      ownKeys() { throw Error("ENV_ENUMERATION_FORBIDDEN"); },
    });
    const flags = readSavFlags(env, "preview");
    expect(flags.map(flag => flag.name)).toEqual(reads);
    expect(new Set(reads).size).toBe(63);
    expect(flags.filter(flag => flag.value !== "off")).toEqual([
      { name: "SAV_INTAKE_TICKET_SAFETY_NET", value: "observe", lot: "Agent de tri" },
      { name: "SAV_INTAKE_PIPELINE", value: "autre valeur", lot: "Agent de tri" },
      { name: "SAV_V2_SMART_MAX_EXCHANGES", value: 5, lot: "Agent SAV, smart" },
    ]);
    expect(flags.reduce<Record<string, number>>((counts, { lot }) => ({ ...counts, [lot]: (counts[lot] ?? 0) + 1 }), {}))
      .toEqual({ "Agent de tri": 22, "Agent SAV, socle et effets": 24, "Agent SAV, smart": 15, "Alertes": 2 });
    expect(flags).toContainEqual({ name: "SAV_V2_SMART_DIAGNOSIS_SKILL", value: "off", lot: "Agent SAV, smart" });
  });

  it("reports the production-only wake default through its runtime reader", () => {
    expect(readSavFlags({}, "production").find(flag => flag.name === "SAV_V2_WAKE_WORKFLOWS")?.value).toBe("on");
    expect(readSavFlags({ SAV_V2_WAKE_WORKFLOWS: "off" }, "production").find(flag => flag.name === "SAV_V2_WAKE_WORKFLOWS")?.value).toBe("off");
  });

  it.each(["on", "off", "shadow", "live", "auto", "draft", "supervised", "observe", "access", "qualification", "images", "images_pdf", "low", "medium", "high"])(
    "keeps an exact allowed mode (%s)", value => {
      expect(readSavFlags({ SAV_INTAKE_ROUTING_MODE: value })[8]).toMatchObject({ name: "SAV_INTAKE_ROUTING_MODE", value });
    },
  );

  it.each(["4", "5"])("returns the recognized exchange limit %s as a number", value => {
    expect(readSavFlags({ SAV_V2_SMART_MAX_EXCHANGES: value }).find(flag => flag.name === "SAV_V2_SMART_MAX_EXCHANGES")?.value)
      .toBe(Number(value));
  });

  it("redacts keys, tokens, numeric IDs, URLs, JSON and disallowed literals even if stored under an allowlisted name", () => {
    const rejected = {
      SAV_INTAKE_SAFE_ARCHIVE: "synthetic-key-40812",
      SAV_CASE_RECORDING: "synthetic-bearer-08991",
      SAV_V2_SMART_MAX_EXCHANGES: "778899001122334455",
      SAV_V2_SMART_SUPPORT_MODE: "https://example.invalid",
      SAV_V2_SMART_VALIDATOR: "true",
      SAV_HANDOFF_NOTICE: '{"policy":"synthetic"}',
      SAV_V2_ENTRY: " on",
    };
    const flags = readSavFlags({ ...rejected, SAV_ENCRYPTION_KEY_V1: "synthetic-outside-allowlist", HUBSPOT_ACCESS_TOKEN: "synthetic-outside-token" });
    for (const name of Object.keys(rejected)) expect(flags.find(flag => flag.name === name)?.value).toBe("autre valeur");
    const serialized = JSON.stringify(flags);
    for (const name of ["SAV_ENCRYPTION_KEY_V1", "HUBSPOT_ACCESS_TOKEN"]) expect(serialized).not.toContain(name);
    expect(serialized).not.toMatch(/synthetic-|778899001122334455|https:\/\//);
  });
});
