import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { savCases } from "@/db/schema";
import { createSavTestDb } from "../../../../test/sav-db";

it("rolls 0056 back, restores both constraints, and preserves existing sensitive cases", async () => {
  const fixture = await createSavTestDb();
  const up = new URL("../../../../drizzle/0056_sav_case_smart_mixed_support.sql", import.meta.url);
  const down = new URL("../../../../drizzle/down/0056_sav_case_smart_mixed_support.sql", import.meta.url);
  const [forward, reverse] = await Promise.all([readFile(up, "utf8"), readFile(down, "utf8")]);
  const suffix = String(Date.now());
  const mixed = { contractRevision: "fixture", payloadCiphertext: "fixture-body", sensitivity: "cancellation", version: 5,
    admissionTarget: "agent", admissionPolicyRevision: "smart-entry.v1", admissionReason: "admitted_smart_mixed", admissionCiphertext: "fixture-admission" };
  try {
    await expect(fixture.db.transaction(async tx => {
      const migrate = async (migration: string) => {
        for (const statement of migration.split("--> statement-breakpoint")) await tx.execute(sql.raw(statement));
      };
      await migrate(reverse);
      await expect(tx.transaction(check => check.insert(savCases).values({ ...mixed, ticketId: `${suffix}0`, owner: "agent", phase: "queued" }))).rejects.toThrow();

      await migrate(forward);
      const activeClaim = { claimToken: randomUUID(), claimVersion: 5, claimHolder: "fixture", claimUntil: new Date(Date.now() + 60_000) };
      const [agent, human, hold, ordinary] = await tx.insert(savCases).values([
        { ...mixed, ...activeClaim, ticketId: `${suffix}1`, owner: "agent", phase: "queued" },
        { ...mixed, ticketId: `${suffix}2`, owner: "human", phase: "human_owned" },
        { ...mixed, ticketId: `${suffix}3`, owner: "system_hold", phase: "awaiting_customer" },
        { ...mixed, ticketId: `${suffix}4`, sensitivity: "none", owner: "agent", phase: "queued", admissionReason: "admitted" },
      ]).returning();
      await expect(tx.transaction(async check => {
        for (const statement of reverse.split("--> statement-breakpoint")) await check.execute(sql.raw(statement));
      })).rejects.toThrow();
      await tx.execute(sql`UPDATE sav.cases SET claim_until = now() - interval '1 minute' WHERE id = ${agent!.id}`);

      await migrate(reverse);
      const rows = await tx.select().from(savCases).where(inArray(savCases.id, [agent!.id, human!.id, hold!.id, ordinary!.id]));
      expect(rows).toHaveLength(4);
      for (const original of [agent!, human!, hold!]) {
        const recovered = rows.find(row => row.id === original.id);
        expect(recovered).toMatchObject({ owner: original.owner === "agent" ? "human" : original.owner,
          phase: original.owner === "agent" ? "human_owned" : original.phase, sensitivity: "cancellation",
          payloadCiphertext: "fixture-body", admissionTarget: null, admissionCiphertext: null, claimToken: null, version: 6 });
      }
      expect(rows.find(row => row.id === ordinary!.id)).toEqual(ordinary);
      for (const [owner, phase] of [["agent", "queued"], ["human", "human_owned"]] as const) {
        await expect(tx.transaction(check => check.insert(savCases).values({ ...mixed, ticketId: `${suffix}5`, owner, phase }))).rejects.toThrow();
      }
      await migrate(forward);
      await tx.insert(savCases).values({ ...mixed, ticketId: `${suffix}6`, owner: "agent", phase: "queued" });
      throw Error("fixture_rollback");
    })).rejects.toThrow("fixture_rollback");
  } finally {
    await fixture.client.close();
  }
}, 60_000);
