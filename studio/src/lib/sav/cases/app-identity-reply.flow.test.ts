import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../../test/sav-db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));

import { savCaseEffectExecutions, savCaseReplyValidations, savCases, savIntakeRuns, savMailboxes, savMessages, savSyncState, savThreads, staffUsers } from "@/db/schema";
import { decryptSavPayload, encryptSavPayload } from "../crypto";
import { SAV_AGENT_PAUSE_REVISION, savAgentPauseKey } from "../intake/agent-pause";
import { ingestInboundMessage } from "../service";
import { createIntakeExecutorAdapters, type GmailRequest } from "../intake/execution-adapters";
import { approveIntakeExecutionPolicy, type ExecutionPolicy } from "../intake/execution-policy";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { APP_TICKET_CONTACT_PERMISSION, APP_TICKET_IDENTITY_PERMISSION } from "./app-tickets-config";
import { appTicketRowKey, reconcileSavAppTickets, type AppTicketRead, type AppTicketsDeps } from "./app-tickets";
import { sendAppIdentityReminder, sendAppIdentity } from "./app-ticket-identity";
import { savReplyFooter } from "../reply-format";
import type { CaseReplyProposal } from "./case-effects";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { nextJ2Slot } from "./j2-calendar";
import { runCaseEffectsPass } from "./case-runtime-effects";
import { listCaseEvents, readCase } from "./case-store";
import { SAV_APP_IDENTITY_PURPOSE, type KnowledgeRef } from "./case-types";
import { caseCustomerContextReader } from "./investigation-customer-context-reader";
import { caseInvestigationReturnAwareQualify } from "./investigation-return-qualify";
import { caseCallLedgerOnStore, type CaseInvestigationRuntimeDeps } from "./investigation-runtime";
import { runCaseInvestigationToReplyPlan } from "./investigation-reply-passage";
import { caseCustomerTextsReader } from "./investigation-v2-providers";
import type { CaseEmbeddingSpendPort, CaseEmbeddingTransport, CaseKnowledgeVectorSearch } from "./investigation-budgeted-retrieval";
import { pilotProvenanceGate, type PilotProvenanceDeps } from "./pilot-passage-provenance";
import { smartCaseDecisionProvider } from "./smart/smart-case-provider";
import { SMART_CONFORME, smartGoodDecision, smartReading, smartScriptedModel } from "./smart/smart-test-doubles";
import { THREADLESS_ADMIT_PERMISSION, THREADLESS_CRM_PERMISSION, THREADLESS_SEND_PERMISSION } from "./threadless-config";
import { createThreadlessTransport, THREADLESS_MAILBOX } from "./threadless-transport";
import { customerReturnGate } from "./v2-entry";
import type { SavRetrievalCandidate } from "../request-retrieval";

/*
 * SAV-233 point 3 (Ugo 15/12), on the real stores (PGlite here, native Postgres in CI's sav-native job): an app ticket whose ONE address has no HubSpot contact →
 * Setup, « En attente de contact », ONE identification email on a new thread → the collaborator answers with the account owner's address → that EXISTING contact
 * is associated to the EXISTING ticket (no contact created, no new ticket) → the case is born admitted on the identification thread → the Agent SAV reads the
 * ticket's request and answers THE COLLABORATOR in that thread. Counter-tests: no or several addresses, another sender, unknown owner, a HubSpot error, a mixed
 * reply with a cancellation (the existing sensitive path: team, nothing sent), setting off. Doubles only for HubSpot, Gmail and the models. All data fictional.
 */

const COLLAB = "collaborateur.fictif@example.invalid";
const OWNER_MAIL = "proprietaire.fictif@example.invalid";
const OTHER = "autre.personne@example.invalid";
const SETUP = "810233";
const OWNER_CONTACT = "610233";
const APPROVER = "30000000-0000-4000-8000-000000000233";
const CODE_REVISION = "d".repeat(40);
const SUBJECT = "Agent téléphonique muet";
const QUESTION = "Bonjour, notre agent téléphonique ne répond plus aux appels depuis ce matin. Que faire ?";
const TEMPLATE = "Bonjour,\n\nPour traiter votre demande, pouvez-vous nous indiquer l'adresse e-mail du propriétaire du compte Limova ?";
const ANSWER = "Bonjour,\n\nQuel message entendez-vous quand vous appelez votre agent téléphonique ? Vérifiez aussi qu'il est activé dans l'onglet Téléphonie.";
const card: SavRetrievalCandidate = { id: "fixture-knowledge-233", contentVersionId: "fixture-version-233", title: "Fiche téléphonie fictive", content: "Procédure fictive.",
  source: "fixture", verifiedAt: new Date(Date.now() - 864_000_000).toISOString(), semanticScore: null, resolution: { steps: ["Activer l'agent dans l'onglet Téléphonie."] },
  availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: "fr-FR", audience: "support" } };
const ref: KnowledgeRef = { knowledgeId: card.id, contentVersionId: card.contentVersionId };

let f: Awaited<ReturnType<typeof createSavTestDb>>;
let mailboxId: string;
let grant: Awaited<ReturnType<typeof approveIntakeExecutionPolicy>>;
let executionPolicy: ExecutionPolicy;
let seq = 980_000;

beforeAll(async () => {
  f = await createSavTestDb();
  state.db = f.db;
  // Native CI shares one database across files: the mailbox and staff rows may already be there (same fictional values), never duplicated.
  await f.db.insert(staffUsers).values({ clerkId: "app-identity-fixture", name: "Relecteur fictif", role: "admin", email: THREADLESS_MAILBOX, active: true }).onConflictDoNothing();
  const [staff] = await f.db.select().from(staffUsers).where(eq(staffUsers.email, THREADLESS_MAILBOX));
  state.user = { id: staff!.clerkId, primaryEmailAddress: { emailAddress: staff!.email, verification: { status: "verified" } } };
  const [mailbox] = await f.db.insert(savMailboxes).values({ email: THREADLESS_MAILBOX, active: true }).onConflictDoNothing().returning();
  mailboxId = mailbox?.id ?? (await f.db.select().from(savMailboxes).where(eq(savMailboxes.email, THREADLESS_MAILBOX)))[0]!.id;
}, 60_000);
afterAll(async () => { state.db = null; await f?.client.close(); });

/**
 * The J2 tests' send time: the next Tuesday 09:00 UTC (10:00 or 11:00 Paris, inside the slot), whatever the machine's clock (16:30, 20:00, a Saturday).
 * In the future, as the fixture's authority only covers what is observed after its creation.
 */
const J2_SENT_AT = (() => {
  const at = new Date(Date.now() + 86_400_000);
  at.setUTCHours(9, 0, 0, 0);
  while (at.getUTCDay() !== 2) at.setUTCDate(at.getUTCDate() + 1);
  return at;
})();

async function configure() {
  vi.stubEnv("SAV_ENCRYPTION_KEY_V1", "synthetic-app-identity-fixture-key-32c");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const before = new Date(Date.now() - 60 * 60_000).toISOString(), after = new Date(Date.now() + 60 * 60_000).toISOString();
  executionPolicy = {
    revision: "sav-intake-execution-2026-10-21.v1", mailboxId, codeRevision: CODE_REVISION, enginePolicyHash: "b".repeat(64), resourcesHash: "c".repeat(64),
    receivedAfter: before, createdAfter: before, expiresAt: after, maxDossiers: 40,
    mutations: [THREADLESS_ADMIT_PERMISSION, THREADLESS_SEND_PERMISSION, THREADLESS_CRM_PERMISSION, APP_TICKET_CONTACT_PERMISSION, APP_TICKET_IDENTITY_PERMISSION,
      SAV_CASE_EFFECT_PERMISSIONS.reply, SAV_CASE_EFFECT_PERMISSIONS.stage, SAV_CASE_EFFECT_PERMISSIONS.note, SAV_CASE_EFFECT_PERMISSIONS.handoff],
    admission: { kind: "automatic" },
  };
  grant = await approveIntakeExecutionPolicy(executionPolicy);
  for (const [key, value] of Object.entries({
    VERCEL_ENV: "production", SAV_APP_TICKETS_MODE: "live", SAV_APP_TICKETS_UNIFIED: "on", SAV_APP_TICKETS_IDENTIFY: "on", SAV_APP_TICKETS_SOURCE_TYPES: "FORM",
    SAV_V2_ENTRY_SMART: "on", SAV_V2_SMART_SUPPORT_MODE: "auto", SAV_V2_SMART_AUTONOMY: "on",
    SAV_V2_NEW_THREAD: "on", SAV_V2_NEW_THREAD_AUTO: "on", SAV_V2_ACCESS_SKILL: "off",
    SAV_CASE_RECORDING: "on", SAV_V2_ENTRY: "on", SAV_CASE_EFFECTS: "supervised",
    SAV_V2_AUTO_REPLY: "access", SAV_V2_AUTO_APPROVER_ID: APPROVER,
    SAV_V2_HUBSPOT_OWNER_ID: SETUP, HUBSPOT_ACCESS_TOKEN: "synthetic",
    SAV_V2_ADMISSION_RULES_JSON: "[]", SAV_V2_ADMISSION_POLICY_JSON: undefined, SAV_V2_ACCESS_SCOPE_JSON: undefined,
    SAV_INTAKE_EXECUTION_MODE: "execute", SAV_INTAKE_EXECUTION_POLICY_ID: grant.id, SAV_INTAKE_EXECUTION_POLICY_SHA256: grant.policyHash,
    SAV_CODE_REVISION: CODE_REVISION, VERCEL_GIT_COMMIT_SHA: undefined, SAV_V2_SCOPE_MODE: undefined, SAV_V2_QUALIFICATION_SCOPE_JSON: undefined,
    SAV_TEST_MODE: "false", SAV_WRITES_DISABLED: "false", SAV_INTAKE_EXECUTION_KILL_SWITCH: "0",
  })) vi.stubEnv(key, value);
}
beforeEach(async () => { await configure(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const provenanceDeps: PilotProvenanceDeps = {
  accessScope: async () => null, currentPolicyRevision: async () => "no-policy", now: () => new Date(), env: () => process.env,
  readActiveSource: async () => ({ active: true, title: card.title, content: card.content, verifiedAt: card.verifiedAt! }),
};

type Options = Readonly<{ contacts?: Record<string, string[]>; categories?: string; failSearch?: boolean }>;
/** One fictional app ticket: its HubSpot (ticket, contacts, search, association) and contact@'s Gmail (sends and their reads), all in memory. */
function world(options: Options = {}) {
  const ticketId = String(++seq);
  const props = { subject: SUBJECT, content: QUESTION, hubspot_owner_id: null as string | null, hs_pipeline: SAV_HUBSPOT_SUPPORT.pipelineId,
    hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new as string, hs_ticket_category: options.categories ?? null, source_type: "FORM" };
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  const directory: Record<string, string[]> = options.contacts ?? { [OWNER_MAIL]: [OWNER_CONTACT] };
  const associated: string[] = [];
  const counts = { associations: 0, contactCreates: 0, ticketCreates: 0, searches: 0, calls: 0 };
  const controls = { failSearch: options.failSearch ?? false, failNote: false, failGmailSend: false, failGmailRead: false };
  /** Gmail's clock (the real send time it reports), moved by the J2 tests with the pass. */
  const gmailClock = { now: () => new Date() };
  const notes: { body: string; ticket: string }[] = [];
  const hubspot: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
    counts.calls++;
    const base = `/crm/v4/objects/tickets/${ticketId}/associations`;
    if (path === `/crm/v3/objects/tickets/${ticketId}` && method === "GET") return Response.json({ id: ticketId, updatedAt, properties: { ...props } });
    if (path === `/crm/v3/objects/tickets` && method === "POST") { counts.ticketCreates++; return Response.json({ id: "1" }); }
    if (path === `/crm/v3/objects/tickets/${ticketId}` && method === "PATCH") {
      Object.assign(props, (JSON.parse(String(init!.body)) as { properties: Record<string, string> }).properties); return Response.json({ id: ticketId });
    }
    if (path === `${base}/contacts`) return Response.json({ results: associated.map(toObjectId => ({ toObjectId })) });
    if (path === `${base}/notes` || path === `${base}/emails`) return Response.json({ results: [] });
    if (path.startsWith(`/crm/v4/objects/tickets/${ticketId}/associations/default/contacts/`) && method === "PUT") {
      counts.associations++; associated.splice(0, associated.length, path.split("/").at(-1)!); return Response.json({});
    }
    if (path === "/crm/v3/objects/contacts/search" && method === "POST") {
      counts.searches++;
      if (controls.failSearch) return Response.json({}, { status: 503 });
      const email = (JSON.parse(String(init!.body)) as { filterGroups: { filters: { value: string }[] }[] }).filterGroups[0]!.filters[0]!.value;
      const ids = directory[email] ?? [];
      return Response.json({ total: ids.length, results: ids.map(id => ({ id, properties: { email } })) });
    }
    if (path === "/crm/v3/objects/contacts" && method === "POST") { counts.contactCreates++; return Response.json({ id: "1" }); }
    if (path === "/crm/v3/objects/notes" && method === "POST") {
      if (controls.failNote) return Response.json({}, { status: 503 });
      const note = JSON.parse(String(init!.body)) as { properties: { hs_note_body: string }; associations: { to: { id: string } }[] };
      notes.push({ body: note.properties.hs_note_body, ticket: note.associations[0]!.to.id });
      return Response.json({ id: String(700_000 + notes.length) });
    }
    if (/^\/crm\/v3\/objects\/contacts\/\d+$/.test(path)) return Response.json({ id: path.split("/").at(-1), properties: { email: OWNER_MAIL } });
    throw Error(`UNEXPECTED_SYNTHETIC_HUBSPOT_PATH ${method} ${path}`);
  };
  vi.stubGlobal("fetch", hubspot);
  type Sent = { id: string; threadId: string; to: string; subject: string; rfcId: string; inReplyTo?: string; body: string; at: string };
  const sent: Sent[] = [];
  const gmailThread = `gmail-thread-${ticketId}`;
  const gmailRequest: GmailRequest = async <T>(mailbox: string, path: string, init?: RequestInit) => {
    expect(mailbox).toBe(THREADLESS_MAILBOX);
    if (path === "messages/send" && init?.method === "POST") {
      if (controls.failGmailSend) { controls.failGmailSend = false; throw Error("synthetic Gmail outage before the send"); }
      const payload = JSON.parse(String(init.body)) as { raw: string; threadId?: string };
      const [head, ...rest] = Buffer.from(payload.raw, "base64url").toString("utf8").split("\r\n\r\n");
      const headers = head!.replace(/\r\n /g, " ").split("\r\n"), header = (name: string) => headers.find(line => line.toLowerCase().startsWith(`${name.toLowerCase()}: `))?.slice(name.length + 2);
      const raw = rest.join("\r\n\r\n");
      const body = /^[A-Za-z0-9+/=\r\n]+$/.test(raw.trim()) ? Buffer.from(raw, "base64").toString("utf8") : raw;
      const mail = { id: `sent-${ticketId}-${sent.length + 1}`, threadId: payload.threadId ?? gmailThread, to: header("To")!, subject: header("Subject")!,
        rfcId: header("Message-ID")!, ...(header("In-Reply-To") ? { inReplyTo: header("In-Reply-To") } : {}), body, at: String(gmailClock.now().getTime()) };
      sent.push(mail);
      return { id: mail.id, threadId: mail.threadId } as T;
    }
    if (path.startsWith("messages?")) {
      // Like Gmail: `rfc822msgid:` finds the one message with that Message-ID.
      const wanted = /rfc822msgid:(\S+)/.exec(new URLSearchParams(path.slice("messages?".length)).get("q") ?? "")?.[1];
      return { messages: sent.filter(mail => !wanted || mail.rfcId === wanted).map(mail => ({ id: mail.id, threadId: mail.threadId })) } as T;
    }
    const read = /^messages\/([^?]+)\?format=(full|metadata)/.exec(path);
    const mail = read && sent.find(row => row.id === read[1]);
    if (mail && controls.failGmailRead) { controls.failGmailRead = false; throw Error("synthetic crash before the send is recorded"); }
    if (mail) return { id: mail.id, threadId: mail.threadId, internalDate: mail.at, labelIds: ["SENT"], payload: { mimeType: "text/plain",
      body: { data: Buffer.from(mail.body).toString("base64url") }, headers: [{ name: "From", value: THREADLESS_MAILBOX }, { name: "To", value: mail.to },
        { name: "Subject", value: mail.subject }, { name: "Message-ID", value: mail.rfcId }, ...(mail.inReplyTo ? [{ name: "In-Reply-To", value: mail.inReplyTo }] : [])] } } as T;
    throw Error(`UNEXPECTED_SYNTHETIC_GMAIL_PATH ${path}`);
  };
  const gmailPermissions = async () => undefined;
  const transport = createThreadlessTransport({ env: () => process.env, gmailRequest, network: hubspot });

  /** The app-tickets pass (real), its HubSpot ports in memory; the identification email by the real send, on this fictional Gmail. */
  const order: string[] = [];
  const read: AppTicketRead = { id: ticketId, archived: false, ownerId: null, pipeline: SAV_HUBSPOT_SUPPORT.pipelineId, stage: SAV_HUBSPOT_SUPPORT.stages.new,
    categories: options.categories ?? SAV_HUBSPOT_SUPPORT.categories.technical, sourceType: "FORM", hasEmail: false };
  const pass: AppTicketsDeps = {
    deadlineMs: Date.now() + 240_000,
    search: async () => ({ results: props.hubspot_owner_id ? [] : [{ id: ticketId, properties: { hubspot_owner_id: null, hs_pipeline: "0", hs_pipeline_stage: "1", createdate: new Date(Date.now() - 11 * 60_000).toISOString() } }] }),
    readTicket: async () => ({ ...read, ownerId: props.hubspot_owner_id, stage: props.hs_pipeline_stage }),
    entryAvailable: async () => true,
    assign: async (_id, owner) => { order.push("assign"); props.hubspot_owner_id = owner; },
    enter: async () => { throw Error("RULE_C_NEVER_ENTERS"); },
    handBack: async () => { throw Error("NO_HAND_BACK_EXPECTED"); },
    findContact: async () => ({ outcome: "contact_not_found", property: "content", email: COLLAB }),
    contactAllowed: async () => true,
    associateContact: async () => { throw Error("RULE_C_NEVER_ASSOCIATES"); },
    identityReady: async () => true,
    setWaiting: async () => { order.push("waiting"); props.hs_pipeline_stage = SAV_HUBSPOT_SUPPORT.stages.awaitingContact; },
    identify: async input => { order.push("identify"); return sendAppIdentity({ ...input, claimedAt: new Date(Date.now() - 1_000) }, { env: process.env, transport,
      template: async () => `${TEMPLATE}\n\n${savReplyFooter("fr", "automated")}`, mailboxId: async () => mailboxId }); },
    // The real claim time (the pass's), the real send times (Gmail's clock): the 10-minute proof window applies as in production.
    remind: async input => sendAppIdentityReminder(input, { env: process.env, transport, now: () => gmailClock.now(),
      template: async () => `${TEMPLATE}\n\n${savReplyFooter("fr", "automated")}`, mailboxId: async () => mailboxId }),
  };

  async function reply(from: string, text: string) {
    const identity = sent[0]!;
    const inbound = await ingestInboundMessage({
      mailboxEmail: THREADLESS_MAILBOX, gmailThreadId: identity.threadId, gmailMessageId: `inbound-${ticketId}-${Math.random().toString(36).slice(2)}`,
      from, to: [THREADLESS_MAILBOX], subject: `Re: ${identity.subject}`, bodyText: text,
      headers: { "message-id": `<inbound-${ticketId}-${Date.now()}@example.invalid>`, "in-reply-to": identity.rfcId }, receivedAt: new Date(),
    }, "gmail_full");
    const [run] = await f.db.insert(savIntakeRuns).values({ threadId: inbound.message.threadId, messageId: inbound.message.id, version: 1 + (await f.db.select().from(savIntakeRuns)
      .where(eq(savIntakeRuns.threadId, inbound.message.threadId))).length, isCurrent: true, state: "pending", attempts: 0, configHash: "syn", policyHash: "syn",
      payloadCiphertext: encryptSavPayload({ revision: "syn", effects: "not_connected" }) }).returning();
    return { message: inbound.message, run: run! };
  }
  const continued: string[] = [];
  const gate = (runId: string) => customerReturnGate(runId, { env: process.env, network: hubspot,
    continuation: async ({ caseId }) => { continued.push(caseId); return { status: "skipped", reason: "fixture" } as never; } });
  const effects = (executionId?: string) => runCaseEffectsPass({
    env: () => process.env, readTicketOwner: async () => "v2" as const, currentPolicyRevision: async () => "no-policy",
    executionId, deadlineMs: Date.now() + 30_000, context: { runtime: {} as never, policy: executionPolicy },
    adapters: createIntakeExecutorAdapters({ env: () => process.env, gmailRequest, network: hubspot, gmailPermissions }),
    threadless: { transport, gmailPermissions }, pilotProvenance: pilotProvenanceGate(provenanceDeps),
  });
  const row = async () => (await f.db.select().from(savSyncState).where(eq(savSyncState.key, appTicketRowKey("live", ticketId))))[0];
  /** The J2 tests' send time, fixed (never the machine's clock): the J2 slots are the same at 16:30, 20:00 or on a Saturday. */
  const pinSentAt = async (sentAt: Date) => {
    const key = appTicketRowKey("live", ticketId), cursor = JSON.parse((await row())!.cursor!);
    await f.db.update(savSyncState).set({ cursor: JSON.stringify({ ...cursor, identity: { ...cursor.identity, sentAt: sentAt.toISOString() } }) }).where(eq(savSyncState.key, key));
    return sentAt;
  };
  const caseOf = async () => (await f.db.select().from(savCases).where(eq(savCases.ticketId, ticketId)))[0];
  const runOf = async (id: string) => (await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.id, id)))[0]!;
  return { pinSentAt, gmailClock, ticketId, props, associated, counts, controls, notes, sent, order, pass, reply, gate, effects, row, caseOf, runOf, continued };
}

/** The Agent SAV's investigation of the case, on the real stores and readers, the smart brain scripted. */
function agent(script: Parameters<typeof smartScriptedModel>[0]) {
  const model = smartScriptedModel(script);
  const transport = smartCaseDecisionProvider({ model: model.model, env: () => process.env, now: () => new Date(), maxInputBytes: () => 200_000 });
  const DIM = 8;
  const vectors: CaseKnowledgeVectorSearch = { dimension: DIM, readRevision: async () => "kb-syn-r1", available: async () => true, search: async queries => queries.map(() => [card]) };
  const embed: CaseEmbeddingTransport = async ({ texts }) => ({ vectors: texts.map((_, i) => Array.from({ length: DIM }, (__, j) => (i + 1) / (j + 3))), usage: null });
  const spend: CaseEmbeddingSpendPort = { reserve: async () => ({ status: "allowed", reservationId: `res-${Date.now()}` }), settle: async () => undefined, release: async () => undefined };
  const investigation: CaseInvestigationRuntimeDeps = {
    mode: "observe", holder: "sav-v2-investigation", scope: { locale: "fr-FR", audience: "support" }, now: () => new Date(Date.now() + 6 * 60_000), leaseSeconds: 60,
    pauseState: async () => "running", readTicketOwner: async () => "v2", smartSupport: () => true, smartAutonomy: () => true,
    accessScope: (async () => null) as CaseInvestigationRuntimeDeps["accessScope"], admissionPolicyRevision: async () => "no-policy",
    qualify: caseInvestigationReturnAwareQualify(async () => { throw Error("V1_FALLBACK_FORBIDDEN"); }, { readPolicyRecord: async () => null, now: () => new Date(), smartSupport: () => true }),
    customerTexts: caseCustomerTextsReader(), customerContext: caseCustomerContextReader({ env: () => process.env }),
    revisions: async () => ({ rules: "rules-r1", playbookId: "playbook-1", model: "model-fixture", prompt: "prompt-r1" }),
    ledger: caseCallLedgerOnStore, knowledge: { vectors, embed, spend },
    model: { money: async () => ({ status: "allowed" }), provider: async request => (await transport(request)).result },
  };
  const run = (caseId: string) => runCaseInvestigationToReplyPlan(caseId, { investigation, reply: {
    store: { env: () => process.env, currentPolicyRevision: async () => "no-policy", readTicketOwner: async () => "v2", pilotProvenance: pilotProvenanceGate(provenanceDeps) },
    provenance: provenanceDeps, policy: { id: grant.id, hash: grant.policyHash } } });
  return { run, calls: model.calls };
}
const answering = () => agent({
  understand: { output: smartReading({ needs: [{ id: "n1", ask: "Réparer l'agent téléphonique", alreadyDone: [], theme: null, search: null }] }) },
  decide: { output: smartGoodDecision({ outcome: "ask", reply: ANSWER, facts: [], coverage: [{ needId: "n1", status: "asked" }] }) },
  verify: { output: SMART_CONFORME },
});

describe("SAV-233 point 3 : un ticket de l'app sans fiche, identifié par la réponse du collaborateur", () => {
  it("parcours complet : UN email d'identification → réponse avec l'adresse du propriétaire → fiche existante rattachée au ticket existant → dossier de l'Agent SAV qui lit la demande du ticket et répond AU COLLABORATEUR dans le fil", async () => {
    const w = world();
    // 1. The app-tickets pass: Setup, « En attente de contact », then ONE identification email, never again.
    expect(await reconcileSavAppTickets(w.pass)).toMatchObject({ decided: { identity_sent: 1 } });
    await reconcileSavAppTickets(w.pass);
    expect(w.order).toEqual(["assign", "waiting", "identify"]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ to: COLLAB, body: expect.stringContaining("propriétaire du compte") });
    expect(w.props).toMatchObject({ hubspot_owner_id: SETUP, hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.awaitingContact });
    expect(await w.row()).toMatchObject({ status: "identity_sent" });
    expect(await w.caseOf()).toBeUndefined();

    // 2. The collaborator answers on that thread with the owner's address: consumed by the Agent SAV, never by the Agent de tri.
    const answer = await w.reply(COLLAB, `Bonjour,\nLe propriétaire du compte est ${OWNER_MAIL}.\nMerci`);
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(await w.runOf(answer.run.id)).toMatchObject({ isCurrent: false, state: "superseded" });
    expect(w.associated).toEqual([OWNER_CONTACT]);
    expect(w.counts).toMatchObject({ associations: 1, contactCreates: 0, ticketCreates: 0 });
    const opened = await w.caseOf();
    expect(opened).toMatchObject({ owner: "agent" });
    expect(w.continued).toEqual([opened!.id]);
    expect(await w.row()).toMatchObject({ status: "identified" });
    expect(w.notes).toEqual([]);
    const snapshot = (await readCase(opened!.id))!;
    const [thread] = await f.db.select().from(savThreads).where(eq(savThreads.id, answer.message.threadId));
    expect(snapshot).toMatchObject({ threadIds: [thread!.id], admission: { admission: "smart_support", qualification: { identity: { status: "confirmed" } } } });
    const events = await listCaseEvents(opened!.id);
    expect(events.filter(event => event.kind === "outbound_observed")).toMatchObject([{ direction: "agent_outbound", detail: { purpose: SAV_APP_IDENTITY_PURPOSE } }]);
    expect(events.filter(event => event.kind === "inbound_confirmed")).toMatchObject([{ direction: "customer_inbound", detail: { relay: { kind: "v2_customer_return", route: "continue" } } }]);

    // 3. The Agent SAV takes it: the brain reads the ticket's own request (never only « here is the address »), and its reply goes to the collaborator.
    const sav = answering();
    const planned = await sav.run(opened!.id);
    expect(planned.reply).toMatchObject({ status: "queued" });
    const understand = sav.calls.find(call => call.kind === "understand")!;
    expect(JSON.stringify(understand.payload)).toContain(QUESTION);
    expect(JSON.stringify(understand.payload)).toContain(OWNER_MAIL.split("@")[0]!.slice(0, 5));
    const [validation] = await f.db.select().from(savCaseReplyValidations).where(eq(savCaseReplyValidations.caseId, opened!.id));
    const proposal = decryptSavPayload<CaseReplyProposal>(validation!.proposalCiphertext);
    expect(proposal).toMatchObject({ recipient: COLLAB, inboundMessageId: answer.message.id });
    if (planned.reply?.status !== "queued") throw Error("NOT_QUEUED");
    await w.effects(planned.reply.executionId);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toMatchObject({ to: COLLAB, threadId: w.sent[0]!.threadId, body: expect.stringContaining("onglet Téléphonie") });
    expect(w.sent.every(mail => mail.to !== OWNER_MAIL)).toBe(true);
    expect(w.counts).toMatchObject({ contactCreates: 0, ticketCreates: 0 });
  });

  /** The identification email is out (the pass above), then one answer on its thread, entered by the Agent SAV's gate. */
  async function answered(from: string, text: string, options: Options = {}) {
    const w = world(options);
    await reconcileSavAppTickets(w.pass);
    expect(w.sent).toHaveLength(1);
    const before = { ...w.counts };
    const answer = await w.reply(from, text);
    return { w, answer, before, result: await w.gate(answer.run.id) };
  }
  /** The team: the mail is consumed (the Agent de tri never sees it), nothing associated, nothing sent, the ticket handed back, the row final. */
  async function expectTeam(made: Awaited<ReturnType<typeof answered>>) {
    expect(made.result).toEqual({ skipped: "v2_customer_return" });
    expect(await made.w.runOf(made.answer.run.id)).toMatchObject({ isCurrent: false, state: "superseded" });
    expect(made.w.counts).toMatchObject({ associations: 0, contactCreates: 0, ticketCreates: 0 });
    expect(made.w.sent).toHaveLength(1);
    expect(await made.w.row()).toMatchObject({ status: "identity_team" });
    expect(await made.w.caseOf()).toMatchObject({ owner: "human" });
    expect(made.w.continued).toEqual([]);
    // Astra 15/12: the team sees where the answer is (contact@, its Gmail thread), never its words.
    expect(made.w.notes).toEqual([{ ticket: made.w.ticketId, body: expect.stringContaining(`fil Gmail ${made.w.sent[0]!.threadId}`) }]);
    expect(made.w.notes[0]!.body).not.toContain(OWNER_MAIL);
  }

  it("aucune adresse dans la réponse → équipe, rien envoyé, rien rattaché", async () => {
    const made = await answered(COLLAB, "Bonjour,\nJe ne connais pas l'adresse du propriétaire.\nMerci");
    await expectTeam(made);
    expect(made.w.counts.searches).toBe(made.before.searches);
  });
  it("deux adresses dans la réponse → équipe (jamais de choix au hasard)", async () => {
    const made = await answered(COLLAB, `Bonjour,\nC'est ${OWNER_MAIL} ou ${OTHER}.\nMerci`, { contacts: { [OWNER_MAIL]: [OWNER_CONTACT], [OTHER]: ["610234"] } });
    await expectTeam(made);
    expect(made.w.counts.searches).toBe(made.before.searches);
  });
  it("la réponse vient d'une autre personne que le collaborateur → équipe", async () => {
    await expectTeam(await answered(OTHER, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`));
  });
  it("l'adresse donnée n'a aucune fiche HubSpot → équipe, aucune fiche créée", async () => {
    const made = await answered(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`, { contacts: {} });
    await expectTeam(made);
    expect(made.w.counts.searches).toBe(made.before.searches + 1);
  });
  it("erreur HubSpot à la recherche de la fiche → le mail attend la passe suivante (rien consommé, rien envoyé), puis aboutit", async () => {
    const made = await answered(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`, { failSearch: true });
    expect(made.result).toEqual({ skipped: "v2_customer_return_hold" });
    expect(await made.w.runOf(made.answer.run.id)).toMatchObject({ isCurrent: true });
    expect(await made.w.row()).toMatchObject({ status: "identity_sent" });
    expect(await made.w.caseOf()).toBeUndefined();
    expect(made.w.counts.associations).toBe(0);
    expect(made.w.sent).toHaveLength(1);
    made.w.controls.failSearch = false;
    expect(await made.w.gate(made.answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(made.w.associated).toEqual([OWNER_CONTACT]);
    expect(await made.w.caseOf()).toMatchObject({ owner: "agent" });
    expect(await made.w.row()).toMatchObject({ status: "identified" });
  });
  it("une personne a pris le ticket entre-temps → on n'y touche pas (rien écrit, rien envoyé)", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    w.props.hubspot_owner_id = "799999";
    const answer = await w.reply(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`);
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(await w.row()).toMatchObject({ status: "identity_owned" });
    expect(await w.caseOf()).toBeUndefined();
    expect(w.counts).toMatchObject({ associations: 0, searches: 0 });
    expect(w.props.hubspot_owner_id).toBe("799999");
    expect(w.sent).toHaveLength(1);
    // Astra 15/12: the person who took it is told where the answer is.
    expect(w.notes).toEqual([{ ticket: w.ticketId, body: expect.stringContaining(`fil Gmail ${w.sent[0]!.threadId}`) }]);
  });

  it("réponse mixte « voici l'adresse du propriétaire + je veux résilier » → le contrôle sensible EXISTANT de l'Agent SAV l'envoie à l'équipe, rien envoyé", async () => {
    const mixed = `Bonjour,\nLe propriétaire du compte est ${OWNER_MAIL}.\nEt je veux résilier notre abonnement à la fin du mois.\nMerci`;
    const made = await answered(COLLAB, mixed);
    // No word list at the gate: the reply enters like any customer mail of an admitted case.
    expect(made.result).toEqual({ skipped: "v2_customer_return" });
    const opened = (await made.w.caseOf())!;
    expect(opened).toMatchObject({ owner: "agent" });
    const sav = agent({ understand: { output: smartReading({ sensitive: "yes", sensitiveFamilies: ["cancellation"], sensible: { famille: "resiliation", preuve: "je veux résilier notre abonnement" } }) } });
    const planned = await sav.run(opened.id);
    // The brain read the whole reply (the cancellation included) and the ticket's request; it stopped at reading: no search, no decision, no text.
    expect(sav.calls.map(call => call.kind)).toEqual(["understand"]);
    expect(JSON.stringify(sav.calls[0]!.payload)).toContain("je veux résilier notre abonnement");
    expect(planned.reply?.status).not.toBe("queued");
    expect(await f.db.select().from(savCaseReplyValidations).where(eq(savCaseReplyValidations.caseId, opened.id))).toEqual([]);
    expect((await readCase(opened.id))!.owner).not.toBe("agent");
    expect(await f.db.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.caseId, opened.id))).toEqual([]);
    expect(made.w.sent).toHaveLength(1);
  });

  it("réglage coupé (SAV_APP_TICKETS_IDENTIFY ≠ on) au moment de la réponse → comportement d'avant : pas une lecture HubSpot, l'Agent de tri prend le mail", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    vi.stubEnv("SAV_APP_TICKETS_IDENTIFY", "off");
    const calls = w.counts.calls;
    const answer = await w.reply(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`);
    expect(await w.gate(answer.run.id)).toBeNull();
    expect(w.counts.calls).toBe(calls);
    expect(await w.caseOf()).toBeUndefined();
    expect(await w.row()).toMatchObject({ status: "identity_sent" });
    expect(await w.runOf(answer.run.id)).toMatchObject({ isCurrent: true });
  });

  it("ancien stock → nouveau code : un ticket de l'app laissé à l'équipe par la version d'avant (sans email d'identification) et un fil déjà lié à ce ticket : la réponse suit le chemin d'avant", async () => {
    const w = world();
    // What the previous release left: rule c handed to the team, a final row with no identification email, and a V1 thread already linked to the ticket.
    await f.db.insert(savSyncState).values({ key: appTicketRowKey("live", w.ticketId), status: "handed_back", cursor: JSON.stringify({ contact: "contact_not_found" }), processedCount: 0,
      startedAt: new Date(Date.now() - 86_400_000), completedAt: new Date(Date.now() - 86_400_000), updatedAt: new Date(Date.now() - 86_400_000) });
    const [thread] = await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: `old-thread-${w.ticketId}`, hubspotTicketId: w.ticketId, subject: SUBJECT, customerEmail: COLLAB,
      status: "awaiting_customer", lastMessageAt: new Date(Date.now() - 86_400_000) }).returning();
    const inbound = await ingestInboundMessage({ mailboxEmail: THREADLESS_MAILBOX, gmailThreadId: thread!.gmailThreadId, gmailMessageId: `old-inbound-${w.ticketId}`, from: COLLAB,
      to: [THREADLESS_MAILBOX], subject: `Re: ${SUBJECT}`, bodyText: `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`, headers: {}, receivedAt: new Date() }, "gmail_full");
    const [run] = await f.db.insert(savIntakeRuns).values({ threadId: inbound.message.threadId, messageId: inbound.message.id, version: 1, isCurrent: true, state: "pending", attempts: 0,
      configHash: "syn", policyHash: "syn", payloadCiphertext: encryptSavPayload({ revision: "syn", effects: "not_connected" }) }).returning();
    expect(await w.gate(run!.id)).toBeNull();
    expect(w.counts.calls).toBe(0);
    expect(await w.row()).toMatchObject({ status: "handed_back" });
    expect(await w.caseOf()).toBeUndefined();
  });

  it("Astra 15/12 : après un passage à l'équipe, un 2e mail du collaborateur sur ce fil → équipe (une note), aucun email, aucun ticket, jamais l'Agent de tri", async () => {
    const made = await answered(COLLAB, "Bonjour,\nJe ne connais pas l'adresse du propriétaire.");
    await expectTeam(made);
    const second = await made.w.reply(COLLAB, `Re-bonjour,\nFinalement c'est ${OWNER_MAIL}.`);
    expect(await made.w.gate(second.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(await made.w.runOf(second.run.id)).toMatchObject({ isCurrent: false, state: "superseded" });
    expect(made.w.sent).toHaveLength(1);
    expect(made.w.counts).toMatchObject({ associations: 0, contactCreates: 0, ticketCreates: 0 });
    expect(made.w.notes).toHaveLength(2);
    expect(await made.w.row()).toMatchObject({ status: "identity_team" });
    expect(await f.db.select().from(savCases).where(eq(savCases.ticketId, made.w.ticketId))).toHaveLength(1);
  });
  it("Astra 15/12 : après qu'une personne a pris le ticket, un 2e mail sur le fil → une note pour elle, rien d'autre", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    w.props.hubspot_owner_id = "799999";
    await w.gate((await w.reply(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`)).run.id);
    const second = await w.reply(COLLAB, "Vous avez bien reçu ?");
    expect(await w.gate(second.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.notes).toHaveLength(2);
    expect(w.sent).toHaveLength(1);
    expect(w.counts.associations).toBe(0);
    expect(await w.caseOf()).toBeUndefined();
  });
  it("Astra 15/12 : la note HubSpot est refusée → le mail attend (pas consommé), puis la note est écrite et le mail fermé", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    w.controls.failNote = true;
    const answer = await w.reply(COLLAB, "Bonjour,\nJe ne sais pas.");
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return_hold" });
    expect(await w.runOf(answer.run.id)).toMatchObject({ isCurrent: true });
    expect(await w.row()).toMatchObject({ status: "identity_sent" });
    w.controls.failNote = false;
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.notes).toHaveLength(1);
    expect(await w.row()).toMatchObject({ status: "identity_team" });
  });
  it("16/12 (Ugo) : pas de réponse → UNE relance dans le même fil (réponse à l'email d'identification), puis fermeture à la J2 suivante avec une note ; Setup reste propriétaire", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const sentAt = await w.pinSentAt(J2_SENT_AT), first = nextJ2Slot(sentAt);
    const at = (instant: Date) => { w.gmailClock.now = () => instant; return reconcileSavAppTickets({ ...w.pass, now: () => instant, deadlineMs: Date.now() + 240_000 }); };
    await at(new Date(first.getTime() - 60_000));
    expect(w.sent).toHaveLength(1);
    await at(first);
    expect(w.sent).toHaveLength(2);
    const [identity, reminder] = w.sent;
    expect(reminder).toMatchObject({ threadId: identity!.threadId, to: COLLAB, subject: `Re: ${identity!.subject}`, inReplyTo: identity!.rfcId });
    // Ugo 16/12: the same approved identification template as the mails, sent again as is.
    expect(reminder!.body).toBe(identity!.body);
    await at(new Date(first.getTime() + 3_600_000));
    expect(w.sent).toHaveLength(2);
    await at(nextJ2Slot(first));
    expect(w.props).toMatchObject({ hubspot_owner_id: SETUP, hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.closed });
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]!.body).toContain(identity!.threadId);
    expect(w.notes[0]!.body).not.toContain(COLLAB);
    expect(await w.row()).toMatchObject({ status: "identity_closed" });
    expect(w.sent).toHaveLength(2);
    // Astra 16/12 (P1-B): a late answer on the closed thread reopens the ticket for the team (« Nouveau », no owner) with a note; nothing sent, never the
    // Agent de tri; a further mail is a note only.
    const late = await w.reply(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`);
    expect(await w.gate(late.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.props).toMatchObject({ hubspot_owner_id: "", hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new });
    expect(w.notes).toHaveLength(2);
    expect(w.counts.associations).toBe(0);
    expect(w.sent).toHaveLength(2);
    expect(await w.row()).toMatchObject({ status: "identity_team" });
    const again = await w.reply(COLLAB, "Vous avez bien reçu ?");
    expect(await w.gate(again.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.notes).toHaveLength(3);
    expect(w.props).toMatchObject({ hubspot_owner_id: "", hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new });
    expect(w.sent).toHaveLength(2);
  });
  it.each([
    ["la relance PART puis le processus tombe avant de l'enregistrer", "failGmailRead"],
    ["Gmail échoue AVANT l'envoi de la relance", "failGmailSend"],
  ] as const)("Astra 16/12 (P1-A) : %s ; reprise 30 min plus tard → une seule relance, jamais deux", async (_case, failure) => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const sentAt = await w.pinSentAt(J2_SENT_AT), first = nextJ2Slot(sentAt);
    const at = (instant: Date) => { w.gmailClock.now = () => instant; return reconcileSavAppTickets({ ...w.pass, now: () => instant, deadlineMs: Date.now() + 240_000 }); };
    w.controls[failure] = true;
    await at(first);
    await at(new Date(first.getTime() + 30 * 60_000));
    await at(new Date(first.getTime() + 60 * 60_000));
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toMatchObject({ inReplyTo: w.sent[0]!.rfcId });
  });
  it("Astra 16/12 (P1-B) : réponse tardive après la fermeture J2, mais une personne a repris le ticket → une note pour elle, propriétaire et étape inchangés", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const sentAt = await w.pinSentAt(J2_SENT_AT), first = nextJ2Slot(sentAt);
    const at = (instant: Date) => { w.gmailClock.now = () => instant; return reconcileSavAppTickets({ ...w.pass, now: () => instant, deadlineMs: Date.now() + 240_000 }); };
    await at(first); await at(nextJ2Slot(first));
    expect(await w.row()).toMatchObject({ status: "identity_closed" });
    w.props.hubspot_owner_id = "799999";
    const late = await w.reply(COLLAB, "Bonjour,\nJe reviens vers vous.");
    expect(await w.gate(late.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.props).toMatchObject({ hubspot_owner_id: "799999", hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.closed });
    expect(w.notes).toHaveLength(2);
    expect(w.sent).toHaveLength(2);
  });
  it("Astra 16/12 (P1-B, course) : une réponse pendant la fermeture J2 (ligne identity_closing) attend la fin, puis rouvre le ticket", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const key = appTicketRowKey("live", w.ticketId);
    await f.db.update(savSyncState).set({ status: "identity_closing" }).where(eq(savSyncState.key, key));
    const answer = await w.reply(COLLAB, "Bonjour,\nJe ne sais pas.");
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return_hold" });
    expect(w.notes).toHaveLength(0);
    w.props.hs_pipeline_stage = SAV_HUBSPOT_SUPPORT.stages.closed;
    await f.db.update(savSyncState).set({ status: "identity_closed" }).where(eq(savSyncState.key, key));
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.props).toMatchObject({ hubspot_owner_id: "", hs_pipeline_stage: SAV_HUBSPOT_SUPPORT.stages.new });
    expect(w.notes).toHaveLength(1);
  });
  it("16/12 : le droit d'écrire la note (append_case_note) manque → le mail attend (jamais fermé sans trace pour l'équipe), puis passe quand le droit revient", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const withoutNote = await approveIntakeExecutionPolicy({ ...executionPolicy, mutations: executionPolicy.mutations.filter(right => right !== SAV_CASE_EFFECT_PERMISSIONS.note) });
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", withoutNote.id); vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", withoutNote.policyHash);
    const answer = await w.reply(COLLAB, "Bonjour,\nJe ne sais pas.");
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return_hold" });
    expect(await w.runOf(answer.run.id)).toMatchObject({ isCurrent: true });
    expect(w.notes).toHaveLength(0);
    expect(await w.row()).toMatchObject({ status: "identity_sent" });
    vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_ID", grant.id); vi.stubEnv("SAV_INTAKE_EXECUTION_POLICY_SHA256", grant.policyHash);
    expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
    expect(w.notes).toHaveLength(1);
    expect(await w.row()).toMatchObject({ status: "identity_team" });
  });
  it("Astra 15/12 : agent en pause → la réponse attend (rien lu ni écrit dans HubSpot, rien envoyé, pas l'Agent de tri), puis aboutit après la pause", async () => {
    const w = world();
    await reconcileSavAppTickets(w.pass);
    const calls = w.counts.calls;
    const pause = { revision: SAV_AGENT_PAUSE_REVISION, agent: "v2", level: "actions_paused", setBy: "staff@example.invalid", setAt: new Date().toISOString(), reason: "Pause synthétique" };
    await f.db.insert(savSyncState).values({ key: savAgentPauseKey("v2"), cursor: encryptSavPayload(pause), status: "active", updatedAt: new Date() });
    try {
      const answer = await w.reply(COLLAB, `Bonjour,\nLe propriétaire est ${OWNER_MAIL}.`);
      expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return_hold" });
      expect(w.counts.calls).toBe(calls);
      expect(await w.runOf(answer.run.id)).toMatchObject({ isCurrent: true });
      await f.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("v2")));
      expect(await w.gate(answer.run.id)).toEqual({ skipped: "v2_customer_return" });
      expect(w.associated).toEqual([OWNER_CONTACT]);
      expect(await w.caseOf()).toMatchObject({ owner: "agent" });
    } finally { await f.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("v2"))); }
  });
  it("Astra 15/12 : agent en pause → l'email d'identification ne part pas (ni Setup ni étape écrits), il part après la pause", async () => {
    const w = world();
    const pause = { revision: SAV_AGENT_PAUSE_REVISION, agent: "intake", level: "actions_paused", setBy: "staff@example.invalid", setAt: new Date().toISOString(), reason: "Pause synthétique" };
    await f.db.insert(savSyncState).values({ key: savAgentPauseKey("intake"), cursor: encryptSavPayload(pause), status: "active", updatedAt: new Date() });
    try {
      // The pass's real pause check (deps.actionAllowed not overridden) and the send's own check.
      expect(await reconcileSavAppTickets(w.pass)).toMatchObject({ decided: { deferred: 1 } });
      expect(w.order).toEqual([]); expect(w.sent).toEqual([]);
      expect(await sendAppIdentity({ ticketId: w.ticketId, recipient: COLLAB, observedAt: new Date().toISOString(), claimedAt: new Date() }, { env: process.env,
        template: async () => TEMPLATE, mailboxId: async () => mailboxId })).toEqual({ status: "unavailable", reason: "paused" });
      expect(w.sent).toEqual([]);
    } finally { await f.db.delete(savSyncState).where(eq(savSyncState.key, savAgentPauseKey("intake"))); }
    expect(await reconcileSavAppTickets(w.pass)).toMatchObject({ decided: { identity_sent: 1 } });
    expect(w.order).toEqual(["assign", "waiting", "identify"]);
  });
  it("Astra 15/12 (P2) : une adresse seulement dans la signature n'est pas lue → équipe", async () => {
    const made = await answered(COLLAB, `Bonjour,\nJe vous transmets ça.\n\n--\nJean Fictif\n${OWNER_MAIL}`);
    await expectTeam(made);
  });
});
