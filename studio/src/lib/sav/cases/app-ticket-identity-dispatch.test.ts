import { describe, expect, it } from "vitest";
import type { GmailRequest } from "../intake/execution-adapters";
import { savReplyFooter } from "../reply-format";
import { appIdentityIntent, sendOnceProven } from "./app-ticket-identity";
import { createThreadlessTransport, THREADLESS_MAILBOX } from "./threadless-transport";

/*
 * Astra review 15/12 (P1-A): the transport proves a sent message only within 10 minutes of the time it is given. A fictional Gmail that keeps the real
 * send time (`internalDate`) and finds a message by its Message-ID only, like Gmail; a clock the test moves.
 */
const T = new Date("2026-12-16T09:00:00.000Z");
const plus = (minutes: number) => new Date(T.getTime() + minutes * 60_000);
const COLLAB = "collaborateur.fictif@example.invalid";

function world() {
  let clock = T;
  const sent: { id: string; threadId: string; raw: string; rfcId: string; at: number }[] = [];
  const failures = { readAfterSend: false };
  const gmailRequest: GmailRequest = async <R>(mailbox: string, path: string, init?: RequestInit) => {
    expect(mailbox).toBe(THREADLESS_MAILBOX);
    if (path === "messages/send" && init?.method === "POST") {
      const raw = Buffer.from((JSON.parse(String(init.body)) as { raw: string }).raw, "base64url").toString("utf8");
      const mail = { id: `sent-${sent.length + 1}`, threadId: `thread-${sent.length + 1}`, raw, rfcId: /\r\nMessage-ID: (\S+)/.exec(raw)![1]!, at: clock.getTime() };
      sent.push(mail);
      return { id: mail.id, threadId: mail.threadId } as R;
    }
    if (path.startsWith("messages?")) {
      const wanted = /rfc822msgid:(\S+)/.exec(new URLSearchParams(path.slice("messages?".length)).get("q") ?? "")![1];
      return { messages: sent.filter(mail => mail.rfcId === wanted).map(mail => ({ id: mail.id, threadId: mail.threadId })) } as R;
    }
    const read = /^messages\/([^?]+)\?format=full$/.exec(path);
    const mail = read && sent.find(row => row.id === read[1]);
    if (mail) {
      if (failures.readAfterSend) { failures.readAfterSend = false; throw Error("synthetic crash before the send is recorded"); }
      const [head, body] = mail.raw.split("\r\n\r\n");
      const headers = head!.split("\r\n").map(line => ({ name: line.slice(0, line.indexOf(":")), value: line.slice(line.indexOf(":") + 2) }));
      return { id: mail.id, threadId: mail.threadId, internalDate: String(mail.at), labelIds: ["SENT"],
        payload: { mimeType: "text/plain", body: { data: Buffer.from(Buffer.from(body!.replace(/\r\n/g, ""), "base64").toString("utf8")).toString("base64url") }, headers } } as R;
    }
    throw Error(`UNEXPECTED_SYNTHETIC_GMAIL_PATH ${path}`);
  };
  const transport = createThreadlessTransport({ gmailRequest, env: () => ({ SAV_V2_NEW_THREAD: "on" }) });
  const dispatch = new Map<string, Date>();
  const deps = { now: () => clock, readDispatch: async (key: string) => dispatch.get(key) ?? null, writeDispatch: async (key: string, at: Date) => { dispatch.set(key, at); } };
  const intent = appIdentityIntent("980001", COLLAB, `Bonjour,\n\nModèle fictif.\n\n${savReplyFooter("fr", "automated")}`);
  return { sent, failures, transport, deps, intent, dispatch, at: (instant: Date) => { clock = instant; } };
}

describe("email d'identification : une reprise tardive ne renvoie jamais l'email (Astra 15/12, P1-A)", () => {
  it("l'email PART puis le processus tombe avant de l'enregistrer ; reprise à +30 min → l'email déjà parti est reconnu, 0 nouvel email, aucune nouvelle heure écrite", async () => {
    const w = world();
    w.failures.readAfterSend = true;
    await expect(sendOnceProven(w.transport, w.intent, T, w.deps)).rejects.toThrow("synthetic crash");
    expect(w.sent).toHaveLength(1);
    w.at(plus(30));
    const receipt = await sendOnceProven(w.transport, w.intent, T, w.deps);
    expect(receipt).toMatchObject({ id: "sent-1", sentAt: T.toISOString() });
    expect(w.sent).toHaveLength(1);
    expect(w.dispatch.get(w.intent.key)).toEqual(T);
    w.at(plus(90));
    expect(await sendOnceProven(w.transport, w.intent, T, w.deps)).toMatchObject({ id: "sent-1" });
    expect(w.sent).toHaveLength(1);
  });
  it("échec AVANT l'envoi (HubSpot, pause, Gmail) ; reprise à +30 min → 1 seul email, prouvé ; les reprises suivantes ne renvoient rien", async () => {
    const w = world();
    // The claim at T; nothing sent then. The resumed attempt, 30 minutes later, with the claim time of the row.
    w.at(plus(30));
    expect(await sendOnceProven(w.transport, w.intent, T, w.deps)).toMatchObject({ id: "sent-1", sentAt: plus(30).toISOString() });
    w.at(plus(75));
    expect(await sendOnceProven(w.transport, w.intent, T, w.deps)).toMatchObject({ id: "sent-1" });
    expect(w.sent).toHaveLength(1);
  });
  it("aucune heure enregistrée (prise juste avant) : l'heure de la prise sert, comme avant", async () => {
    const w = world();
    w.at(plus(1));
    expect(await sendOnceProven(w.transport, w.intent, T, w.deps)).toMatchObject({ id: "sent-1" });
    expect(w.sent).toHaveLength(1);
  });
});
