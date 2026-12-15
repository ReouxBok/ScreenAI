import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { savMailboxes, savMessages, savThreads } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig } from "./runtime-contract";
import { enqueueSavIntakeMessage, readSavIntakeCurrent } from "./runtime-store";
import { analyseSavIntakeRuntime } from "./runtime";
import { readIntakeRunDiagnostics } from "./run-diagnostics";
import type { SavRelayAuthenticationCause } from "../other-auth";

// SAV-235 on the real intake chain (local database, model and CRM mocked at the network boundary): SAV_INTAKE_INTERNAL_FORWARD_ORIGIN off computes
// nothing, observe traces the outcome only (main's decision), on searches the relayed customer. Synthetic data only.
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string;
const COLLEAGUE = "collegue@example.invalid", CUSTOMER = "client@other.invalid";
const BODY = "Peux-tu regarder ?\n\n---------- Forwarded message ---------\nFrom: Client Fictif <client@other.invalid>\nDate: lun.\nSubject: Souci\nTo: <collegue@example.invalid>\n\nBonjour, mon agent ne répond plus.";
function env(mailbox: string, mode?: string) {
  const policy = { relationRevision: "synthetic-no-associations", admittedRelations: [], resources: {} };
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: "a".repeat(40), SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model", HUBSPOT_ACCESS_TOKEN: "fake-crm",
    SAV_ENCRYPTION_KEY_V1: "synthetic-intake-runtime-encryption-key", SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: "[]",
    ...(mode === undefined ? {} : { SAV_INTAKE_INTERNAL_FORWARD_ORIGIN: mode }),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId: mailbox, receivedAfter: new Date(Date.now() - 3600_000).toISOString(), createdAfter: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), codeRevision: "a".repeat(40), policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash([]), maxNanoUsd: 3_000_000_000, maxCalls: 30 }) } as Record<string, string | undefined>;
}
async function relay() {
  const [thread] = await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: COLLEAGUE }).returning();
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId: thread.id, direction: "inbound", fromEmail: COLLEAGUE, toEmails: ["support@example.invalid"],
    subject: "Tr: Souci", gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text: BODY, attachments: [], headers: {} }), receivedAt: new Date(), createdAt: new Date() }).returning();
  return m;
}
const contacts: Record<string, { id: string; email: string }> = { [COLLEAGUE]: { id: "201", email: COLLEAGUE }, [CUSTOMER]: { id: "101", email: CUSTOMER } };
const network = (messageId: string, searched: string[]) => vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.origin === "https://generativelanguage.googleapis.com") {
    const body = JSON.parse(String(init?.body)), data = JSON.parse(body.contents[0].parts[0].text);
    const answer = { messageId, requests: [{ id: "support-1", kind: "support", currentMessageId: messageId, quoteId: data.citationCatalogue.find((x: { sourceId: string }) => x.sourceId === "current").id }],
      ticketSummary: { title: "Sujet fictif", description: "Description fictive.", requestIds: ["support-1"] } };
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 } });
  }
  if (u.pathname === "/crm/v3/objects/contacts/search") {
    const email = String(JSON.stringify(JSON.parse(String(init?.body))).match(/[a-z.]+@[a-z.]+invalid/)?.[0]);
    searched.push(email);
    const c = contacts[email];
    return Response.json({ total: c ? 1 : 0, results: c ? [{ id: c.id, properties: { email: c.email, hs_additional_emails: "" } }] : [] });
  }
  return Response.json({ total: 0, results: [] });
});
// Gmail's DKIM+DMARC proof of the team sender (other-auth.ts, threaded), mocked at its reader: null is « not authenticated ».
const authentication = (cause: SavRelayAuthenticationCause | null) => vi.fn(async (input: { mailboxEmail: string; messageId: string; threadId: string; sender: string; signal: AbortSignal }) =>
  cause === null ? { cause: null, proof: { mailboxEmail: input.mailboxEmail, messageId: input.messageId, threadId: input.threadId, sender: input.sender.toLowerCase(),
    observedAt: new Date().toISOString(), headerHash: "h", bulk: false } } : { cause, proof: null });
async function run(mode: string | undefined, cause: SavRelayAuthenticationCause | null = null) {
  const m = await relay(), environment = env(mailboxId, mode), config = savIntakeRuntimeConfig(environment)!, searched: string[] = [];
  const id = await enqueueSavIntakeMessage(m.id, config), authenticateRelay = authentication(cause);
  const info = vi.mocked(console.info); info.mockClear();
  await analyseSavIntakeRuntime(id!, config, { env: () => environment, network: network(m.id, searched), authenticateRelay });
  const current = await readSavIntakeCurrent(m.threadId, config);
  const traces = (current?.payload.traces ?? []).filter(t => (t as { phase?: string }).phase === "internal_forward_origin");
  const logs = info.mock.calls.map(c => String(c[0])).filter(line => line.includes("sav_intake_internal_forward"));
  return { plan: current?.payload.plan, traces, searched, logs, stored: current?.payload.internalForward, authenticateRelay, message: m };
}
beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-intake-runtime-encryption-key");
  vi.spyOn(console, "info").mockImplementation(() => {});
  await f.client.exec("TRUNCATE sav.intake_effect_journal, sav.intake_effects, sav.intake_occupations, sav.intake_executions, sav.intake_execution_policies, sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs");
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: "support@example.invalid" }).returning(); mailboxId = mailbox.id;
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("off computes nothing, observe traces the outcome only (no address) with main's decision, on searches the relayed customer", async () => {
  const off = await run(undefined), observe = await run("observe"), on = await run("on");
  expect(off.traces).toEqual([]);
  // The reader's own CRM context reads the sender (as main); the engine's identity search is the last one.
  expect(new Set(off.searched)).toEqual(new Set([COLLEAGUE]));
  expect(off.authenticateRelay).not.toHaveBeenCalled();
  expect(off.logs).toEqual([]);
  expect(observe.traces).toEqual([{ phase: "internal_forward_origin", mode: "observe", outcome: "single", headerOutcome: "single", authenticated: true }]);
  expect(observe.stored).toEqual({ mode: "observe", outcome: "single", headerOutcome: "single", authenticated: true });
  expect(observe.logs.map(line => JSON.parse(line))).toEqual([expect.objectContaining({ event: "sav_intake_internal_forward", mode: "observe", outcome: "single", authenticated: true })]);
  expect(JSON.stringify([observe.traces, observe.logs, observe.stored])).not.toContain(CUSTOMER);
  expect(JSON.stringify([observe.traces, observe.logs, observe.stored])).not.toContain(COLLEAGUE);
  expect(observe.authenticateRelay).toHaveBeenCalledWith(expect.objectContaining({ mailboxEmail: "support@example.invalid", messageId: observe.message.gmailMessageId,
    sender: COLLEAGUE }));
  expect(observe.searched).toEqual(off.searched);
  expect(observe.plan?.decision.disposition).toEqual(off.plan?.decision.disposition);
  expect(on.traces).toEqual([{ phase: "internal_forward_origin", mode: "on", outcome: "single", headerOutcome: "single", authenticated: true }]);
  expect(on.searched).toContain(CUSTOMER);
  expect(on.searched).not.toContain(COLLEAGUE);
  // The fake CRM has no ticket endpoint: both stop at the ticket search, after the contact was chosen.
  expect(off.plan?.decision.evidence.map(e => e.id)).toContain("contact-201");
  expect(on.plan?.decision.evidence.map(e => e.id)).toEqual(expect.arrayContaining(["contact-101", "forwarded-origin"]));
  expect(on.plan?.decision.evidence.map(e => e.id)).not.toContain("contact-201");
});

it("a team sender Gmail did not authenticate (no dkim=pass and dmarc=pass) keeps main's path in on, and observe counts it as auth_failed", async () => {
  const off = await run(undefined), observe = await run("observe", "no_auth_results"), on = await run("on", "dkim_missing_or_other_domain");
  expect(observe.traces).toEqual([{ phase: "internal_forward_origin", mode: "observe", outcome: "auth_failed", headerOutcome: "single", authenticated: false, authCause: "no_auth_results" }]);
  expect(on.traces).toEqual([{ phase: "internal_forward_origin", mode: "on", outcome: "auth_failed", headerOutcome: "single", authenticated: false, authCause: "dkim_missing_or_other_domain" }]);
  expect(on.logs.map(line => JSON.parse(line))).toEqual([expect.objectContaining({ outcome: "auth_failed", authCause: "dkim_missing_or_other_domain" })]);
  expect(observe.logs.map(line => JSON.parse(line))).toEqual([expect.objectContaining({ outcome: "auth_failed", authCause: "no_auth_results" })]);
  expect(on.searched).toEqual(off.searched);
  expect(on.searched).not.toContain(CUSTOMER);
  expect(on.plan?.decision.disposition).toEqual(off.plan?.decision.disposition);
  expect(on.plan?.decision.evidence.map(e => e.id)).toContain("contact-201");
  expect(on.plan?.decision.evidence.map(e => e.id)).not.toContain("forwarded-origin");
  expect(on.plan?.forwardedOrigin).toBeUndefined();
  // The read-only diagnostics expose the outcome, closed codes only.
  const diagnostic = (await readIntakeRunDiagnostics(observe.message.threadId))?.runs[0].diagnostic;
  expect(diagnostic).toMatchObject({ internalForward: { mode: "observe", outcome: "auth_failed", headerOutcome: "single", authenticated: false, authCause: "no_auth_results" } });
  expect(JSON.stringify(diagnostic?.internalForward)).not.toMatch(/@/);
});
