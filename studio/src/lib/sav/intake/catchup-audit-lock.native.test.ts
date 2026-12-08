/**
 * SAV-217 (Astra, 7c9edf37b) — sur Postgres natif, deux sessions indépendantes qui enregistrent en même temps l'échec de rattrapage
 * du même mail n'écrivent qu'UNE ligne d'audit : la seconde attend le verrou consultatif du mail, puis voit la ligne de la première.
 * Après le délai de 15 min (ligne vieillie), une nouvelle ligne peut être écrite. Sans le verrou, les deux sessions écrivent chacune
 * leur ligne : ce test échoue. Données fictives uniquement, aucune troncature de la base partagée de la CI.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSavNativeTestDb, validateSavNativeTestTarget } from "../../../../test/sav-native-db";
import { finishNativeHandle, openNativeHandle, openNativeObserver, waitingOnLock } from "../../../../test/sav-native-locks";

const state = vi.hoisted(() => ({ db: (() => { throw Error("NO_DB_ALLOWED"); }) as () => unknown }));
vi.mock("@/db", () => ({ requireDb: () => state.db() }));
import { auditLogs, savMailboxes, savMessages, savThreads } from "@/db/schema";
import { encryptSavPayload } from "../crypto";
import { recordSavIntakeCatchupFailure } from "./runtime-store";

const URL_ = process.env.SAV_TEST_POSTGRES_URL, TOKEN = process.env.SAV_TEST_POSTGRES_TOKEN;
type Store = Awaited<ReturnType<typeof createSavNativeTestDb>>;
const context = new AsyncLocalStorage<Store["db"]>();
const settled = <T>(promise: Promise<T>) => promise.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

describe.skipIf(!URL_)("SAV-217 natif : une seule ligne d'audit par mail et par délai, même avec deux sessions concurrentes", () => {
  let a: Store, b: Store, observer: postgres.Sql, holders: postgres.Sql, pidA: number, pidB: number, mailboxId: string;
  const created: { messages: string[]; threads: string[] } = { messages: [], threads: [] };
  const on = <T>(store: Store, work: () => Promise<T>) => context.run(store.db, work);
  const rowsOf = (messageId: string) => a.db.select().from(auditLogs).where(and(eq(auditLogs.action, "sav_intake_catchup_failed"), eq(auditLogs.entityId, messageId)));
  async function mail() {
    const [thread] = await a.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "client@exemple.invalid" }).returning();
    const [m] = await a.db.insert(savMessages).values({ mailboxId, threadId: thread.id, direction: "inbound", fromEmail: "client@exemple.invalid",
      toEmails: ["support@exemple.invalid"], subject: "Demande fictive", gmailMessageId: randomUUID(),
      bodyCiphertext: encryptSavPayload({ text: "Demande fictive.", attachments: [], headers: {} }), receivedAt: new Date(), createdAt: new Date(), analysisStatus: "pending" }).returning();
    created.threads.push(thread.id); created.messages.push(m.id);
    return m;
  }

  beforeAll(async () => {
    validateSavNativeTestTarget(URL_!, TOKEN);
    vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-native-catchup-audit-key-32-chars");
    a = await createSavNativeTestDb(URL_!, TOKEN, { poolMax: 1 });
    b = await createSavNativeTestDb(URL_!, TOKEN, { poolMax: 1 });
    state.db = () => context.getStore() ?? a.db;
    observer = openNativeObserver(URL_!);
    holders = postgres(URL_!, { max: 1, prepare: false, connect_timeout: 5, onnotice: () => {}, connection: { statement_timeout: 10000, lock_timeout: 5000 } });
    pidA = (await a.client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    pidB = (await b.client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    expect(pidA).not.toBe(pidB);
    mailboxId = (await a.db.insert(savMailboxes).values({ email: `catchup-audit-${randomUUID()}@exemple.invalid` }).returning())[0].id;
  }, 30_000);

  afterAll(async () => {
    if (a) {
      for (const id of created.messages) await a.db.delete(auditLogs).where(and(eq(auditLogs.action, "sav_intake_catchup_failed"), eq(auditLogs.entityId, id)));
      for (const id of created.messages) await a.db.delete(savMessages).where(eq(savMessages.id, id));
      for (const id of created.threads) await a.db.delete(savThreads).where(eq(savThreads.id, id));
      if (mailboxId) await a.db.delete(savMailboxes).where(eq(savMailboxes.id, mailboxId));
    }
    await Promise.all([a?.client.close(), b?.client.close(), observer?.end({ timeout: 2 }), holders?.end({ timeout: 2 })]);
    vi.unstubAllEnvs();
  });

  it("deux sessions sur le même mail en échec : la seconde attend le verrou, une seule ligne ; après le délai, une nouvelle ligne", async () => {
    const m = await mail(), failure = { messageId: m.id, sqlState: "23514", constraint: "contrainte_fictive", errorCode: "QUERY_FAILED" };
    // A third connection holds audit_logs against inserts (reads stay free): each session stops at its INSERT, after its own check.
    const holder = await openNativeHandle(holders);
    let first: Promise<{ value: boolean | undefined; error: unknown }> | undefined, second: typeof first, waitOfSecond: unknown;
    try {
      await holder.conn.unsafe("BEGIN");
      await holder.conn.unsafe("LOCK TABLE public.audit_logs IN SHARE ROW EXCLUSIVE MODE");
      first = settled(on(a, () => recordSavIntakeCatchupFailure(m.id, failure)));
      await waitingOnLock(observer, pidA); // A has the mail lock, found no row, and waits on the table for its INSERT.
      second = settled(on(b, () => recordSavIntakeCatchupFailure(m.id, failure)));
      await waitingOnLock(observer, pidB); // B waits too: on the mail lock with the code, on the table without it.
      [{ wait_event: waitOfSecond }] = await observer.unsafe("select wait_event from pg_stat_activity where pid = $1", [pidB]);
      await holder.conn.unsafe("COMMIT");
    } finally { await finishNativeHandle(observer, holder); }
    const results = await Promise.all([first!, second!]);
    expect(results.map(r => r.error)).toEqual([undefined, undefined]);
    // Both transactions are committed: exactly one row.
    expect(await rowsOf(m.id)).toHaveLength(1);
    expect(results.map(r => r.value)).toEqual([true, false]);
    expect(waitOfSecond).toBe("advisory");

    // Within the delay: nothing more, from either session.
    expect(await on(b, () => recordSavIntakeCatchupFailure(m.id, failure))).toBe(false);
    expect(await rowsOf(m.id)).toHaveLength(1);
    // After the delay (row aged by 16 min): a new row can be written, once.
    await a.db.update(auditLogs).set({ createdAt: sql`now() - interval '16 minutes'` }).where(and(eq(auditLogs.action, "sav_intake_catchup_failed"), eq(auditLogs.entityId, m.id)));
    expect(await on(b, () => recordSavIntakeCatchupFailure(m.id, failure))).toBe(true);
    expect(await on(a, () => recordSavIntakeCatchupFailure(m.id, failure))).toBe(false);
    expect(await rowsOf(m.id)).toHaveLength(2);
  }, 30_000);
});
