/** SAV-139: the safe-archive facts through the real runtime and routing store (shadow): the sender's HubSpot answer is kept in the plan, the mail's
 * subject reaches the product veto, and the live re-read finds the same facts. Fictional data only. */
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";
import { savIntakeConsole, savIntakeRuns, savMailboxes, savMessages, savThreads } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
import { encryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig } from "./runtime-contract";
import { enqueueSavIntakeMessage, pendingSavIntakeRuns, readSavIntakeCurrent } from "./runtime-store";
import { analyseSavIntakeRuntime } from "./runtime";
import { createIntakeRoutingGmail, intakeRoutingAuditStore, readIntakeRoutingFacts } from "./routing-store";
import { INTAKE_ROUTING_MAX_ORIGINAL_BYTES, intakeRoutingRfcMessageId, routeIntakeMessage } from "./routing-effect";
import { decideIntakeRouting } from "./routing-rules";
import { projectIntakeThread } from "./console-store";
import type { GmailRequest } from "./execution-adapters";

const KEY = "synthetic-intake-runtime-encryption-key";
const TEXT = "Black Friday : -40 % sur nos formations. Pour ne plus recevoir nos offres, cliquez ici.";
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string, threadId: string;
function env(mailbox: string, extra: Record<string, string> = {}) {
  const text = "Pouvez-vous indiquer votre adresse d’inscription ?";
  const identification = { resourceId: "synthetic-identification", revisionId: "v1", sha256: createHash("sha256").update(text).digest("hex") };
  const resources = extra.SAV_INTAKE_IDENTIFY_AND_ROUTE === "on"
    ? [{ resource: identification, text, approvalId: "synthetic-approval", approvedBy: "fixture", approvedAt: new Date(Date.now() - 1000).toISOString(), status: "approved" }] : [];
  const policy = { relationRevision: "synthetic-no-associations", admittedRelations: [], resources: resources.length ? { identification } : {} };
  return { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: "a".repeat(40), SAV_AI_MODEL: "gemini-3.6-flash", SAV_GEMINI_API_KEY: "fake-model", HUBSPOT_ACCESS_TOKEN: "fake-crm",
    SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(resources), ...extra,
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId: mailbox, receivedAfter: new Date(Date.now() - 3600_000).toISOString(), createdAfter: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), codeRevision: "a".repeat(40), policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash(resources), maxNanoUsd: 3_000_000_000, maxCalls: 30 }) };
}
async function stored(subject: string, text = TEXT) {
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId, direction: "inbound", fromEmail: "offres@exemple.invalid", toEmails: ["support@exemple.invalid"],
    subject, gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text, attachments: [], headers: {} }),
    receivedAt: new Date(), createdAt: new Date(), analysisStatus: "pending" }).returning();
  return m;
}
/** Synthetic Gemini (a promotional newsletter by default) and a HubSpot without any contact. */
function provider(messageId: string, options: { summaryTitle?: string; analysis?: Record<string, unknown> } = {}) {
  const crm = vi.fn();
  const network = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
    if (String(url).startsWith("https://generativelanguage.googleapis.com/")) {
      const analysis = options.analysis ?? { nature: "newsletter", requests: [],
        routing: { class: "demarchage", confidence: "high", justification: "Offre promotionnelle.", customerSignal: false, customerSignalQuote: "Pour ne plus recevoir nos offres" } };
      const answer = { messageId, ...analysis,
        ...(options.summaryTitle ? { ticketSummary: { title: options.summaryTitle, description: TEXT } } : {}) };
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 60, thoughtsTokenCount: 0, totalTokenCount: 360 } });
    }
    if (String(url).startsWith("https://api.hubapi.com/")) { crm(String(url)); return Response.json({ total: 0, results: [] }); }
    throw Error("EXTERNAL_NETWORK_FORBIDDEN");
  });
  return { network, crm };
}

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(async () => {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY);
  await f.client.exec("TRUNCATE sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs");
  mailboxId = (await f.db.insert(savMailboxes).values({ email: "support@exemple.invalid" }).returning())[0].id;
  threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "offres@exemple.invalid" }).returning())[0].id;
});
afterEach(() => vi.unstubAllEnvs());

describe("SAV-139 safe archive through the runtime (shadow)", () => {
  const on = { SAV_INTAKE_ROUTING_MODE: "shadow", SAV_INTAKE_SAFE_ARCHIVE: "on" };
  it("records the sender's HubSpot answer and archives (shadow) a first newsletter without any customer signal; the live re-read agrees", async () => {
    vi.stubEnv("SAV_INTAKE_SAFE_ARCHIVE", "on");
    const environment = env(mailboxId, on), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Black Friday : nos formations"), id = (await enqueueSavIntakeMessage(m.id, config))!, p = provider(m.id);
    await analyseSavIntakeRuntime(id, config, { env: () => environment, network: p.network });
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.plan?.senderContact).toBe("none");
    expect(payload.routing).toMatchObject({ action: "archive", class: "demarchage", mode: "shadow", performed: false });
    expect((await readIntakeRoutingFacts(m.id))?.facts.safeArchive).toEqual({ noRequest: true, sender: "none", productMention: false, customerSignalAbsenceVerified: true });
  });
  it("an inherited reply subject (not in the authored text) reaches the product veto when the model does not call it noise, in the analysis and in the live re-read", async () => {
    vi.stubEnv("SAV_INTAKE_SAFE_ARCHIVE", "on");
    const environment = env(mailboxId, on), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Re: Offre spéciale clients Limova"), id = (await enqueueSavIntakeMessage(m.id, config))!;
    const p = provider(m.id, { analysis: { nature: "indeterminate", requests: [],
      routing: { class: "demarchage", confidence: "high", justification: "Offre promotionnelle.", customerSignal: false, customerSignalQuote: "Pour ne plus recevoir nos offres" } } });
    await analyseSavIntakeRuntime(id, config, { env: () => environment, network: p.network });
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.routing).toMatchObject({ action: "keep", reason: "safe_archive_product_mention" });
    expect((await readIntakeRoutingFacts(m.id))?.facts.safeArchive?.productMention).toBe(true);
  });
  it("SAV-222 (SAV_INTAKE_NOISE_ARCHIVE_ZERO=on): the same inherited product subject on what the model calls a newsletter is archived (shadow); the live re-read agrees", async () => {
    const noise = { ...on, SAV_INTAKE_NOISE_ARCHIVE_ZERO: "on" };
    for (const [name, value] of Object.entries(noise)) vi.stubEnv(name, value);
    const environment = env(mailboxId, noise), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Re: Offre spéciale clients Limova"), id = (await enqueueSavIntakeMessage(m.id, config))!, p = provider(m.id);
    await analyseSavIntakeRuntime(id, config, { env: () => environment, network: p.network });
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.routing).toMatchObject({ action: "archive" });
    const facts = (await readIntakeRoutingFacts(m.id))?.facts.safeArchive;
    expect(facts).toMatchObject({ noiseArchive: true, modelNoise: true, productMention: true });
  });
  it.each(["off", "observe"])("SAV-222 (SAV_INTAKE_NOISE_ARCHIVE_ZERO=%s): the same mail keeps main's path; the live re-read has main's facts", async value => {
    const noise = { ...on, SAV_INTAKE_NOISE_ARCHIVE_ZERO: value };
    for (const [name, v] of Object.entries(noise)) vi.stubEnv(name, v);
    const environment = env(mailboxId, noise), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Re: Offre spéciale clients Limova"), id = (await enqueueSavIntakeMessage(m.id, config))!, p = provider(m.id);
    await analyseSavIntakeRuntime(id, config, { env: () => environment, network: p.network });
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.routing).toMatchObject({ action: "keep", reason: "safe_archive_product_mention" });
    const facts = (await readIntakeRoutingFacts(m.id))?.facts.safeArchive;
    expect(facts?.modelNoise).toBeUndefined();
    expect(facts?.noiseArchive).toBeUndefined();
  });
  it("switch off: no sender lookup, no senderContact, today's routing reason", async () => {
    const environment = env(mailboxId, { SAV_INTAKE_ROUTING_MODE: "shadow" }), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Black Friday : nos formations"), id = (await enqueueSavIntakeMessage(m.id, config))!, p = provider(m.id);
    await analyseSavIntakeRuntime(id, config, { env: () => environment, network: p.network });
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.plan?.senderContact).toBeUndefined();
    expect(payload.routing).toMatchObject({ action: "keep", reason: "v1_collect_context" });
    expect((await readIntakeRoutingFacts(m.id))?.facts.safeArchive).toBeUndefined();
  });
});

it.each([[500, 500], [503, 503], [500, 401], [500, 403]])("SAV-164 retries HubSpot HTTP %s twice then distinguishes HTTP %s on the third call", async (firstStatus, finalStatus) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const environment = env(mailboxId, { SAV_INTAKE_ZERO_TO_VALIDATE: "on" }), config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Demande synthétique");
    const runId = (await enqueueSavIntakeMessage(m.id, config))!;
    const title = "Incident lors de la synchronisation avec le nouvel agenda";
    const semantic = provider(m.id, { summaryTitle: title });
    let reads = 0;
    const network: typeof fetch = url => String(url).startsWith("https://api.hubapi.com/")
      ? Promise.resolve(new Response("", { status: ++reads < 3 ? firstStatus : finalStatus })) : semantic.network(url);
    const first = await analyseSavIntakeRuntime(runId, config, { env: () => environment, network });
    expect(first).toMatchObject({ state: "waiting", retryAt: expect.any(String) });
    if (!("retryAt" in first) || !first.retryAt) throw Error("MISSING_FIRST_RETRY");
    vi.setSystemTime(new Date(first.retryAt).getTime() + 1000);
    expect(await pendingSavIntakeRuns(config)).toContainEqual({ id: runId });
    const second = await analyseSavIntakeRuntime(runId, config, { env: () => environment, network });
    expect(second).toMatchObject({ state: "waiting", retryAt: expect.any(String) });
    if (!("retryAt" in second) || !second.retryAt) throw Error("MISSING_SECOND_RETRY");
    vi.setSystemTime(new Date(second.retryAt).getTime() + 1000);
    expect(await pendingSavIntakeRuns(config)).toContainEqual({ id: runId });
    const third = await analyseSavIntakeRuntime(runId, config, { env: () => environment, network });
    expect(reads).toBe(firstStatus === 503 ? 6 : 3);
    const payload = (await readSavIntakeCurrent(threadId, config))!.payload;
    expect(payload.reason).toBe(`HUBSPOT_HTTP_${finalStatus}`);
    if (finalStatus >= 500) {
      expect(third).toMatchObject({ state: "observed", retryAt: undefined });
      expect(payload.plan?.decision.disposition).toMatchObject({ kind: "sender_ticket" });
      expect(payload.plan?.newTicket?.title).toBe(title);
      expect(payload.plan?.noteText).toContain("après trois échecs");
    } else {
      expect(third).toMatchObject({ state: "waiting", retryAt: undefined });
      expect(payload.plan?.decision.disposition).toMatchObject({ kind: "collect_context", reasons: expect.arrayContaining(["contact_lookup_failed"]) });
    }
  } finally { vi.useRealTimers(); }
});

it("retries a provider outage for an unknown sender in zero mode before planning identification", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const environment = env(mailboxId, { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_IDENTIFY_AND_ROUTE: "on" });
    const config = savIntakeRuntimeConfig(environment)!;
    const m = await stored("Demande d’aide", "Bonjour, pouvez-vous m’aider ?");
    const runId = (await enqueueSavIntakeMessage(m.id, config))!;
    const recovered = provider(m.id, { analysis: { nature: "indeterminate", requests: [],
      routing: { class: "unknown", confidence: "medium", justification: "Le message ne précise pas la demande." } } });
    let failed = false;
    const network: typeof fetch = async url => {
      if (!failed && String(url).startsWith("https://generativelanguage.googleapis.com/")) {
        failed = true;
        return new Response("{}", { status: 429 });
      }
      return recovered.network(url);
    };
    const first = await analyseSavIntakeRuntime(runId, config, { env: () => environment, network });
    expect(first).toMatchObject({ state: "waiting", retryAt: expect.any(String) });
    const waiting = (await readSavIntakeCurrent(threadId, config))!.payload.plan!;
    expect(waiting.decision.disposition).toMatchObject({ kind: "collect_context", reasons: ["classification_incomplete"] });
    expect(waiting.steps).toEqual([]);
    expect(waiting.newTicket).toBeUndefined();
    expect(await pendingSavIntakeRuns(config)).not.toContainEqual({ id: runId });
    if (!("retryAt" in first) || !first.retryAt) throw Error("MISSING_MODEL_RETRY");
    vi.setSystemTime(new Date(first.retryAt).getTime() + 1000);
    expect(await pendingSavIntakeRuns(config)).toContainEqual({ id: runId });
    expect(await analyseSavIntakeRuntime(runId, config, { env: () => environment, network })).toMatchObject({ state: "observed" });
    const plan = (await readSavIntakeCurrent(threadId, config))!.payload.plan!;
    expect(plan.decision.disposition).toMatchObject({ kind: "request_identification", reason: "sender_contact_absent" });
    expect(plan.steps.map(step => step.mutation)).toEqual(["send_identity_template"]);
    expect(plan.newTicket).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

async function observedPartnership() {
  vi.stubEnv("SAV_INTAKE_ZERO_TO_VALIDATE", "on");
  const environment = env(mailboxId, { SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ROUTING_MODE: "live" });
  const m = await stored("Partenariat synthétique");
  await f.db.update(savMessages).set({ gmailMessageId: "abc123" }).where(eq(savMessages.id, m.id));
  await f.db.update(savMailboxes).set({ email: "contact@limova.ai" }).where(eq(savMailboxes.id, mailboxId));
  const runId = (await enqueueSavIntakeMessage(m.id, savIntakeRuntimeConfig(environment)!))!;
  const model = { class: "partenariat", confidence: "medium", justification: "Un partenariat synthétique." } as const;
  const plan = { decision: { classification: "partnership", requests: [{ kind: "partnership" }], disposition: { kind: "no_ticket" } }, progress: { kind: "supervised_action" } };
  const routing = decideIntakeRouting({ messageId: m.id, model, zeroToValidate: true,
    plan: { classification: "partnership", requestKinds: ["partnership"], disposition: "no_ticket", progress: "supervised_action" },
    thread: { conversationLength: 1, ticketId: null, humanContext: false, quotedReply: false } });
  expect(routing.action).toBe("forward");
  await f.db.update(savIntakeRuns).set({ state: "observed", payloadCiphertext: encryptSavPayload({
    plan, routing: { ...routing, mode: "live" }, semantics: { records: [{ method: "analyseMessage", result: { messageId: m.id, routing: model } }] },
  }) }).where(eq(savIntakeRuns.id, runId));
  return { m, environment };
}

it("SAV-164 never forwards after a team reply arrives between the first read and dispatch", async () => {
  const { m, environment } = await observedPartnership();
  const send = vi.fn();
  const gmail: GmailRequest = async () => { throw Error("UNEXPECTED_GMAIL_CALL"); };
  const readOriginal = vi.fn(async () => {
    await f.db.insert(savMessages).values({ mailboxId, threadId, direction: "outbound", fromEmail: "contact@limova.ai",
      toEmails: [m.fromEmail], subject: "Réponse de l’équipe", gmailMessageId: "abc124", bodyCiphertext: encryptSavPayload({ text: "Réponse synthétique" }), receivedAt: new Date() });
    return Buffer.from("Mail synthétique");
  });
  const deps = { env: () => environment, authority: async () => undefined, readFacts: readIntakeRoutingFacts,
    store: intakeRoutingAuditStore, gmail: { ...createIntakeRoutingGmail(gmail), send, readOriginal } };
  expect(await routeIntakeMessage(m.id, deps)).toEqual({ final: "not_applied", reason: "reply_to_team" });
  expect(readOriginal).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(await intakeRoutingAuditStore.steps(m.id)).not.toContain("forward_dispatched");
  expect((await readIntakeRoutingFacts(m.id))?.facts.thread).toMatchObject({ conversationLength: 2, supportReply: true, newerMessage: false });
});

it("SAV-164 projects an oversized forward as not applied with its reason", async () => {
  const { m, environment } = await observedPartnership();
  const send = vi.fn();
  const gmail: GmailRequest = async () => { throw Error("UNEXPECTED_GMAIL_CALL"); };
  const deps = { env: () => environment, authority: async () => undefined, readFacts: readIntakeRoutingFacts,
    store: intakeRoutingAuditStore, gmail: { ...createIntakeRoutingGmail(gmail), send,
      readOriginal: async () => Buffer.alloc(INTAKE_ROUTING_MAX_ORIGINAL_BYTES + 1) } };
  expect(await routeIntakeMessage(m.id, deps)).toEqual({ final: "not_applied", reason: "SAV_INTAKE_ROUTING_ORIGINAL_TOO_LARGE" });
  expect(send).not.toHaveBeenCalled();
  expect(await projectIntakeThread(threadId)).toBe(true);
  const [projection] = await f.db.select().from(savIntakeConsole).where(eq(savIntakeConsole.threadId, threadId));
  expect(projection).toMatchObject({ messageId: m.id, view: "to_validate", status: "routing_not_applied",
    reason: expect.stringContaining("Le message d’origine est trop volumineux") });
});

it("30/11 a confirmed forward ends in its own « Transféré » state (Terminés), never in « Autres »", async () => {
  const { m, environment } = await observedPartnership();
  const rfc = intakeRoutingRfcMessageId(m.id);
  const send = vi.fn(async () => ({ id: "abc999", threadId: "abc999" }));
  const gmail: GmailRequest = async () => { throw Error("UNEXPECTED_GMAIL_CALL"); };
  const deps = { env: () => environment, authority: async () => undefined, readFacts: readIntakeRoutingFacts, store: intakeRoutingAuditStore,
    gmail: { ...createIntakeRoutingGmail(gmail), send, readOriginal: async () => Buffer.from("Mail synthétique"), sentMessageId: async () => rfc, findSent: async () => null } };
  expect(await routeIntakeMessage(m.id, deps)).toMatchObject({ final: "confirmed" });
  expect(send).toHaveBeenCalledOnce();
  expect(await projectIntakeThread(threadId)).toBe(true);
  const [projection] = await f.db.select().from(savIntakeConsole).where(eq(savIntakeConsole.threadId, threadId));
  expect(projection).toMatchObject({ view: "completed", status: "routed_forwarded", reason: expect.stringContaining("Transféré automatiquement à nathan@limova.ai") });
});
