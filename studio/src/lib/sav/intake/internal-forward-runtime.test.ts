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
async function run(mode: string | undefined) {
  const m = await relay(), environment = env(mailboxId, mode), config = savIntakeRuntimeConfig(environment)!, searched: string[] = [];
  const id = await enqueueSavIntakeMessage(m.id, config);
  await analyseSavIntakeRuntime(id!, config, { env: () => environment, network: network(m.id, searched) });
  const current = await readSavIntakeCurrent(m.threadId, config);
  const traces = (current?.payload.traces ?? []).filter(t => (t as { phase?: string }).phase === "internal_forward_origin");
  return { plan: current?.payload.plan, traces, searched };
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
  expect(observe.traces).toEqual([{ phase: "internal_forward_origin", mode: "observe", outcome: "single" }]);
  expect(JSON.stringify(observe.traces)).not.toContain(CUSTOMER);
  expect(observe.searched).toEqual(off.searched);
  expect(observe.plan?.decision.disposition).toEqual(off.plan?.decision.disposition);
  expect(on.traces).toEqual([{ phase: "internal_forward_origin", mode: "on", outcome: "single" }]);
  expect(on.searched).toContain(CUSTOMER);
  expect(on.searched).not.toContain(COLLEAGUE);
  // The fake CRM has no ticket endpoint: both stop at the ticket search, after the contact was chosen.
  expect(off.plan?.decision.evidence.map(e => e.id)).toContain("contact-201");
  expect(on.plan?.decision.evidence.map(e => e.id)).toEqual(expect.arrayContaining(["contact-101", "forwarded-origin"]));
  expect(on.plan?.decision.evidence.map(e => e.id)).not.toContain("contact-201");
});
