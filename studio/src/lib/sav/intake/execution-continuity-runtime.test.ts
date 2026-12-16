import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { intakeRuntimeConfigurationHash, intakeRuntimeHash, savIntakeRuntimeConfig, savIntakeRuntimePins } from "./runtime-contract";
import { continuitySourceRuntime } from "./execution-continuity";
import { SAV_INTAKE_NOISE_ARCHIVE_REVISION, SAV_INTAKE_SAFE_ARCHIVE_REVISION } from "./to-validate-rules";

/** Continuity rebuilds the previous runtime with the old code revision. Synthetic fixtures only. */
const OLD = "b".repeat(40), NEW = "a".repeat(40);
function env(extra: Record<string, string> = {}) {
  const policy = { relationRevision: "synthetic-no-associations", admittedRelations: [], resources: {} };
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: NEW, SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model", HUBSPOT_ACCESS_TOKEN: "fake-crm",
    SAV_ENCRYPTION_KEY_V1: "synthetic-intake-runtime-encryption-key", SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId: randomUUID(), receivedAfter: new Date(Date.now() - 3600_000).toISOString(), createdAfter: new Date(Date.now() - 3600_000).toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), codeRevision: NEW, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash([]), maxNanoUsd: 3_000_000_000, maxCalls: 30 }),
    ...extra };
}
function oldHashOf(environment: Record<string, string>, safeArchive?: string) {
  const runtime = savIntakeRuntimeConfig(environment)!;
  const pins = savIntakeRuntimePins.parse({ mailboxId: runtime.mailboxId, createdAfter: runtime.createdAfter, receivedAfter: runtime.receivedAfter, expiresAt: runtime.expiresAt,
    codeRevision: OLD, resourcesHash: runtime.resourcesHash, policyHash: runtime.policyHash, maxNanoUsd: runtime.maxNanoUsd, maxCalls: runtime.maxCalls });
  return { runtime, oldHash: intakeRuntimeConfigurationHash(pins, environment, undefined, safeArchive) };
}

describe("continuitySourceRuntime", () => {
  it("rebuilds the previous runtime when V1 routing is live", () => {
    const environment = env({ SAV_INTAKE_ROUTING_MODE: "live" });
    const { runtime, oldHash } = oldHashOf(environment);
    expect(runtime.routing).toBe("live");
    const source = continuitySourceRuntime(runtime, OLD, oldHash, environment);
    expect(source.codeRevision).toBe(OLD);
    expect(source.configHash).toBe(oldHash);
    expect(source.routing).toBe("live");
  });
  it("rebuilds the previous runtime when routing is off", () => {
    const environment = env();
    const { runtime, oldHash } = oldHashOf(environment);
    expect(continuitySourceRuntime(runtime, OLD, oldHash, environment).configHash).toBe(oldHash);
  });
  it.each<[string, Record<string, string>, string]>([
    ["off, an execution committed while the noise archive was on (v2 wording)", {}, SAV_INTAKE_NOISE_ARCHIVE_REVISION],
    ["on, an execution committed before it (v1 wording)", { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_NOISE_ARCHIVE_ZERO: "on" }, SAV_INTAKE_SAFE_ARCHIVE_REVISION],
  ])("SAV-222: resumes an execution committed under the other safe-archive wording (%s), and only a known one", (_label, extra, other) => {
    const environment = env({ SAV_INTAKE_ROUTING_MODE: "live", SAV_INTAKE_SAFE_ARCHIVE: "on", ...extra });
    const { runtime, oldHash } = oldHashOf(environment, other);
    expect(oldHash).not.toBe(oldHashOf(environment).oldHash);
    expect(continuitySourceRuntime(runtime, OLD, oldHash, environment).configHash).toBe(oldHash);
    const unknown = oldHashOf(environment, "sav-intake-safe-archive-fictive.v0").oldHash;
    expect(() => continuitySourceRuntime(runtime, OLD, unknown, environment)).toThrow("SAV_INTAKE_EXECUTION_CONTINUITY_REFUSED");
  });
  it.each([["on", {}], ["off", { SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "on" }]] as const)(
    "SAV-235: an execution committed before SAV_INTAKE_INTERNAL_FORWARD_ORIGIN was switched %s is resumed", (_label, before) => {
    const base: Record<string, string> = env();
    const now = { ...base, ...(_label === "on" ? { SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "on" } : {}) };
    const { oldHash } = oldHashOf({ ...base, ...before });
    const { runtime } = oldHashOf(now);
    expect(oldHash).not.toBe(oldHashOf(now).oldHash);
    expect(continuitySourceRuntime(runtime, OLD, oldHash, now).configHash).toBe(oldHash);
  });
  it.each([["on", false], ["off", false], ["on together with SAV-235", true]] as const)(
    "SAV-239: an execution committed before SAV_INTAKE_ONE_OPEN_TICKET was switched %s is resumed", (label, withForward) => {
    const base: Record<string, string> = env({ SAV_INTAKE_ZERO_TO_VALIDATE: "on" });
    const switchedOn = label !== "off";
    const before = { ...base, ...(switchedOn ? {} : { SAV_INTAKE_ONE_OPEN_TICKET: "on" }) };
    const now = { ...base, ...(switchedOn ? { SAV_INTAKE_ONE_OPEN_TICKET: "on" } : {}), ...(withForward ? { SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: "on" } : {}) };
    const { oldHash } = oldHashOf(before);
    const { runtime } = oldHashOf(now);
    expect(oldHash).not.toBe(oldHashOf(now).oldHash);
    expect(continuitySourceRuntime(runtime, OLD, oldHash, now).configHash).toBe(oldHash);
  });
  it("still refuses a runtime whose configuration changed", () => {
    const environment = env({ SAV_INTAKE_ROUTING_MODE: "live" });
    const { runtime } = oldHashOf(environment);
    expect(() => continuitySourceRuntime(runtime, OLD, "c".repeat(64), environment)).toThrow("SAV_INTAKE_EXECUTION_CONTINUITY_REFUSED");
  });
});
