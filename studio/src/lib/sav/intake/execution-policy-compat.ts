import "server-only";
import { eq } from "drizzle-orm";
import { staffUsers, savIntakeExecutionPolicies } from "@/db/schema";
import { canAccessSav } from "../access";
import { decryptSavPayload } from "../crypto";
import { intakeRuntimeHash } from "./runtime-contract";
import { executionPolicySchema, type ExecutionPolicy } from "./execution-policy";
import type { ExecutionTx } from "./execution-store";

type Env = Record<string, string | undefined>;
type Reader = Pick<ExecutionTx, "select">;

/** Ugo 30/11: a delivery that only ADDS rights (e.g. `route_intake_mail`) keeps what is already in flight. OFF unless exactly `on`:
 * off, a new policy must equal the old one except `codeRevision`, as before. */
export const continuityAddedRightsEnabled = (env: Env) => env.SAV_INTAKE_CONTINUITY_ADDED_RIGHTS === "on";

/** `same`: only `codeRevision` differs (the historical rule). `added`: also a strict superset of the mutations and/or a higher daily
 * `maxDossiers` (Ugo 30/11: 100 → 300), accepted only when `allowAdded`. Anything else (a right removed, a lower maxDossiers, a date,
 * the mailbox, resources, budget, admission) is `null`. */
export function policyContinuity(previous: ExecutionPolicy, next: ExecutionPolicy, allowAdded: boolean): "same" | "added" | null {
  const facts = (p: ExecutionPolicy) => { const { codeRevision, mutations, maxDossiers, ...rest } = executionPolicySchema.parse(p); void codeRevision; void mutations; void maxDossiers; return intakeRuntimeHash(rest); };
  if (facts(previous) !== facts(next) || next.maxDossiers < previous.maxDossiers) return null;
  const granted = new Set(next.mutations);
  if (previous.mutations.some(m => !granted.has(m))) return null;
  if (granted.size === previous.mutations.length && next.maxDossiers === previous.maxDossiers) return "same";
  return allowAdded ? "added" : null;
}

export const addedMutations = (previous: ExecutionPolicy, next: ExecutionPolicy) => next.mutations.filter(m => !previous.mutations.includes(m)).sort();

/** V2 adoption: the policy a queued case effect was written under is an approved, coherent, unexpired predecessor of `current`, signed by an
 * active administrator, and `current` only adds rights (flag on). Read-only; the caller rebinds under its own row lock. */
export async function adoptablePredecessorPolicy(db: Reader, policyId: string, policyHash: string, current: ExecutionPolicy, env: Env, now = new Date()) {
  if (!continuityAddedRightsEnabled(env)) return false;
  try {
    const [row] = await db.select().from(savIntakeExecutionPolicies).where(eq(savIntakeExecutionPolicies.id, policyId));
    if (!row || row.state !== "approved" || row.policyHash !== policyHash) return false;
    const previous = executionPolicySchema.parse(decryptSavPayload(row.payloadCiphertext));
    if (intakeRuntimeHash(previous) !== row.policyHash || Date.parse(previous.expiresAt) <= now.getTime()) return false;
    const [owner] = await db.select().from(staffUsers).where(eq(staffUsers.id, row.administratorId));
    if (!owner?.active || !["admin", "owner"].includes(owner.role) || !canAccessSav(owner.email, owner.role)) return false;
    return policyContinuity(previous, current, true) !== null;
  } catch (error) {
    console.warn("sav_intake_policy_adoption_unreadable", { code: error instanceof Error ? error.message.slice(0, 80) : "unknown" });
    return false;
  }
}
