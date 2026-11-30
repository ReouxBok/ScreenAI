import "server-only";
import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savIntakeRuns, savSyncState } from "@/db/schema";

/*
 * SAV-169 (3), `SAV_V2_SMART_REQUALIFY=on` only (`smart-requalify.ts`): the relay's catch-up re-reads every case waiting for its V2 owner at each pass. When the
 * admission decided again for that mail refuses it, nothing is stored and the same mail was read (smart entry, logs) forever. The refusal is now remembered in
 * `sav.sync_state` (no migration) for this mail and revision: the case, its version, V1's latest run of the mail and the settings the decision reads. Any change
 * of one of them (a new input, a new V1 run, a setting) reads the mail again, and so does the expiry. A failed read or write of the memo never blocks: the mail
 * is then read as before.
 */

type Env = Readonly<Record<string, string | undefined>>;
const KEY_PREFIX = "v2-smart-refusal:";
const STATUS = "refused";
/** Bounded: even with nothing changed, a refused mail is read again after this delay. */
export const SAV_SMART_REFUSAL_TTL_MS = 6 * 60 * 60_000;
const DECISION_SETTINGS = ["SAV_V2_ENTRY_SMART", "SAV_V2_SMART_AUTONOMY", "SAV_V2_SMART_REQUALIFY", "SAV_V2_ADMISSION_POLICY_JSON", "SAV_V2_ADAPTER_POLICY_JSON",
  "SAV_V2_ADMISSION_RULES_JSON", "SAV_V2_ACCESS_SKILL", "SAV_V2_HUBSPOT_OWNER_ID"] as const;

export type SmartRefusalSubject = { messageId: string; caseId: string; caseVersion: number };

async function revision(subject: SmartRefusalSubject, env: Env) {
  const [run] = await requireDb().select({ version: savIntakeRuns.version }).from(savIntakeRuns).where(eq(savIntakeRuns.messageId, subject.messageId))
    .orderBy(desc(savIntakeRuns.version)).limit(1);
  const settings = DECISION_SETTINGS.map(name => [name, env[name] ?? null]);
  return createHash("sha256").update(JSON.stringify([subject.caseId, subject.caseVersion, run?.version ?? null, settings])).digest("hex");
}

/** Whether this very mail, at this revision, was refused less than the TTL ago. */
export async function smartRefusalRemembered(subject: SmartRefusalSubject, env: Env, now = new Date()): Promise<boolean> {
  try {
    const [row] = await requireDb().select().from(savSyncState).where(eq(savSyncState.key, KEY_PREFIX + subject.messageId));
    if (!row || row.status !== STATUS || !row.cursor) return false;
    if (now.getTime() - row.updatedAt.getTime() >= SAV_SMART_REFUSAL_TTL_MS) return false;
    return row.cursor === await revision(subject, env);
  } catch {
    console.error("sav_v2_smart_refusal_memo", { messageId: subject.messageId, step: "read" });
    return false;
  }
}

/** Records the refusal (one row per mail, replaced by the latest revision). Ids and a hash only, never a customer value. */
export async function rememberSmartRefusal(subject: SmartRefusalSubject, env: Env, reason: string, now = new Date()): Promise<void> {
  try {
    const values = { cursor: await revision(subject, env), status: STATUS, lastError: reason.slice(0, 80), updatedAt: now, completedAt: now };
    await requireDb().insert(savSyncState).values({ key: KEY_PREFIX + subject.messageId, ...values })
      .onConflictDoUpdate({ target: savSyncState.key, set: values });
    console.info("sav_v2_smart_refusal_remembered", { messageId: subject.messageId, caseId: subject.caseId, caseVersion: subject.caseVersion, reason });
  } catch {
    console.error("sav_v2_smart_refusal_memo", { messageId: subject.messageId, step: "write" });
  }
}
