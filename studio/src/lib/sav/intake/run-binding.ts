import "server-only";
import { eq, sql, type SQL } from "drizzle-orm";
import type { requireDb } from "@/db";
import { savSyncState } from "@/db/schema";
import type { IntakeRuntimeConfig } from "./runtime-contract";

/**
 * SAV-195 — release without blocking: one binding question for every reader of an analysis.
 * « Is this run, created under configuration `runConfigHash`, still the same dossier for today's configuration? »
 * - Same configuration hash: yes (today's rule, unchanged).
 * - Switch SAV_INTAKE_RELEASE_BINDING absent or off: no. Strictly today's behaviour.
 * - Switch on: yes only if the run's configuration was registered with today's routing key, i.e. only the code, the authority
 *   or an access key changed. A routing change (rules, resources, mailbox, model, routing settings) answers no: the dossier then
 *   follows today's path for a changed configuration (a new decision without a counted attempt), never a refusal.
 * Nothing is rewritten: a run keeps its configuration hash; the registry only maps a configuration hash to its routing key.
 */
type Reader = Pick<Parameters<Parameters<ReturnType<typeof requireDb>["transaction"]>[0]>[0], "select">;
type Writer = Pick<Parameters<Parameters<ReturnType<typeof requireDb>["transaction"]>[0]>[0], "insert">;
export const SAV_INTAKE_ROUTING_KEY_PREFIX = "sav-intake-routing-key.v1:";
const HASH = /^[a-f0-9]{64}$/;
const registryKey = (configHash: string) => `${SAV_INTAKE_ROUTING_KEY_PREFIX}${configHash}`;

/** Registers the routing key of a configuration hash. Idempotent; a hash keeps its first key (a hash never changes meaning). */
export async function recordIntakeRoutingKey(db: Writer, configHash: string, routingKey: string) {
  if (!HASH.test(configHash) || !HASH.test(routingKey)) throw Error("SAV_INTAKE_ROUTING_KEY_INVALID");
  await db.insert(savSyncState).values({ key: registryKey(configHash), status: "active", cursor: routingKey }).onConflictDoNothing({ target: savSyncState.key });
}
export async function readIntakeRoutingKey(db: Reader, configHash: string) {
  if (!HASH.test(configHash)) return null;
  const [row] = await db.select({ cursor: savSyncState.cursor, status: savSyncState.status }).from(savSyncState).where(eq(savSyncState.key, registryKey(configHash)));
  return row?.status === "active" && typeof row.cursor === "string" && HASH.test(row.cursor) ? row.cursor : null;
}
export async function intakeRunBound(db: Reader, run: { configHash: string }, config: Pick<IntakeRuntimeConfig, "configHash" | "releaseBinding">) {
  if (run.configHash === config.configHash) return true;
  if (!config.releaseBinding) return false;
  return await readIntakeRoutingKey(db, run.configHash) === config.releaseBinding.routingKey;
}
/** The configuration a bound run is worked under: today's settings and code, the run's own configuration hash. Everything the
 * analysis compares or writes against the hash (lease, resume proof, read retry, journal) stays that of the run, so a rollback to
 * the release that created it finds it unchanged. Not bound: today's configuration, and today's path for a changed configuration. */
export async function intakeConfigForRun<C extends Pick<IntakeRuntimeConfig, "configHash" | "releaseBinding">>(db: Reader, run: { configHash: string }, config: C): Promise<C> {
  return run.configHash !== config.configHash && await intakeRunBound(db, run, config) ? { ...config, configHash: run.configHash } : config;
}
/** The SQL twin, for selectors that cannot decrypt: the same answer as `intakeRunBound` for the configuration hash column given.
 * Switch off: exactly the equality used today. */
export function intakeRunBoundSql(configHash: SQL, config: Pick<IntakeRuntimeConfig, "configHash" | "releaseBinding">): SQL {
  if (!config.releaseBinding) return sql`${configHash} = ${config.configHash}`;
  return sql`(${configHash} = ${config.configHash} or exists(select 1 from sav.sync_state routing_key where routing_key.key = ${SAV_INTAKE_ROUTING_KEY_PREFIX} || ${configHash}
    and routing_key.status = 'active' and routing_key.cursor = ${config.releaseBinding.routingKey}))`;
}
