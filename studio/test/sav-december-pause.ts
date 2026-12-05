import { auditLogs, savSyncState } from "../src/db/schema";
import { encryptSavPayload } from "../src/lib/sav/crypto";
import type { createSavTestDb } from "./sav-db";

// Written by the previous binary. The current setting already belongs to the second transition.
export async function seedDecemberPause(db: Awaited<ReturnType<typeof createSavTestDb>>["db"]) {
  for (const [at, previousLevel, nextLevel] of [
    ["2026-12-04T07:19:17.968Z", "running", "actions_paused"],
    ["2026-12-04T12:41:26.113Z", "actions_paused", "fully_paused"],
  ]) await db.insert(auditLogs).values({ action: "sav_agent_pause_set", entityType: "sav_agent_pause", entityId: "intake",
    actorEmail: "fixture@example.invalid", technicalMetadata: { previousLevel, nextLevel }, createdAt: new Date(at) });
  const setAt = "2026-12-04T12:41:26.120Z";
  await db.insert(savSyncState).values({ key: "sav-agent-pause.v1:intake", status: "active", updatedAt: new Date(setAt),
    cursor: encryptSavPayload({ revision: "sav-agent-pause.v1", agent: "intake", level: "fully_paused", setBy: "fixture@example.invalid", setAt, reason: "Synthetic" }) });
}
