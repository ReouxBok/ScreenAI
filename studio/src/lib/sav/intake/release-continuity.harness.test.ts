/**
 * SAV-195 (PR 195-0) — harnais « ancien stock → nouveau code, deux versions, retours ». Test seul, aucun code de production.
 *
 * Oracle : une release ne change rien à ce que fait un dossier. Pour chaque type de stock écrit sous la release N, on joue
 * le même passage deux fois sur une base remise à zéro : une fois sous N (témoin, pas de release), une fois avec la suite
 * de releases du scénario (candidat). Le déroulé observé (versions, tentatives, états, marqueurs du journal, appels au
 * modèle, décisions humaines) doit être identique. Seul le code change d'une release à l'autre (`SAV_CODE_REVISION`),
 * comme à chaque livraison en production.
 *
 * Sur le code actuel (74aa794f), une release crée une nouvelle version du dossier : le candidat diffère du témoin.
 * Ces cas sont donc « en échec attendu » (`ECHEC_ATTENDU`) avec le nom de la PR qui les corrige ; chaque PR de SAV-195
 * retire ses lignes. Un cas en échec attendu qui se met à passer fait échouer la suite (il faut retirer la ligne).
 * Données fictives uniquement (`@exemple.invalid`), modèle et CRM simulés, aucun réseau.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { createSavTestDb } from "../../../../test/sav-db";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { savMailboxes, savMessages, savThreads, savIntakeRuns, savIntakeJournal, savIntakeHumanEvents, savIntakeModelCalls, savSyncState, staffUsers } from "@/db/schema";
const state = vi.hoisted(() => ({ db: null as unknown, user: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DATABASE_ALLOWED"); return state.db; } }));
vi.mock("@clerk/nextjs/server", () => ({ currentUser: async () => state.user }));
import { encryptSavPayload, decryptSavPayload } from "../crypto";
import { intakeRuntimeHash, savIntakeRuntimeConfig, type IntakeRuntimeConfig, type IntakeRuntimePayload } from "./runtime-contract";
import { catchupSavIntake, claimSavIntakeRun, enqueueSavIntakeMessage, pendingSavIntakeRuns, readSavIntakeCurrent } from "./runtime-store";
import { analyseSavIntakeRuntime } from "./runtime";
import { recordIntakeHumanCommand } from "./human-commands";
import { consumeIntakeHumanEvent } from "./human-worker";
import { requestIntakeReinvestigation } from "./operator-recovery";
import { readIntakeRoutingKey } from "./run-binding";
import { dispatchPendingReadRecoveryWakes } from "./read-recovery-wake";
import { createSavIntakeHubspotReaders } from "./hubspot-readers";
import { SAV_INTAKE_OPERATIONAL_PROFILE } from "./budget-profile";

/** Cas encore rouges sur le code actuel, et la PR qui doit les rendre verts. Chaque PR 195 retire ses lignes. */
const ECHEC_ATTENDU: Record<string, string> = {
  "décision humaine en attente": "195-3", "décision humaine qui exige une nouvelle analyse": "195-3",
};

const KEY = "synthetic-release-continuity-encryption-key";
const CUSTOMER = "client@exemple.invalid", SUPPORT = "support@exemple.invalid", ADMIN = "ugo@limova.ai";
const T0 = Date.now();
let f: Awaited<ReturnType<typeof createSavTestDb>>, mailboxId: string, threadId: string;

/** Release n : mêmes réglages, mêmes ressources, même autorité ; seul le code change. Bornes fixées à T0 pour que deux
 * passages du même scénario donnent exactement la même configuration. `options.maxCalls` sert au seul cas « budget ». */
function release(n: number, options: { maxCalls?: number; binding?: "on" } = {}) {
  const text = "Modèle fictif d'identification.";
  const identification = { resourceId: "identification-fictive", revisionId: "v1", sha256: createHash("sha256").update(text).digest("hex") };
  const resources = [{ resource: identification, text, approvalId: "accord-fictif", approvedBy: "relecteur-fictif", approvedAt: new Date(T0 - 600_000).toISOString(), status: "approved" }];
  const policy = { relationRevision: "relations-fictives", admittedRelations: [], resources: { identification } };
  const codeRevision = String(n % 10).repeat(39) + "e";
  const env: Record<string, string | undefined> = { SAV_INTAKE_RUNTIME_MODE: "observe", SAV_CODE_REVISION: codeRevision, SAV_AI_MODEL: "gemini-3.6-flash",
    SAV_GEMINI_API_KEY: "fake-model", HUBSPOT_ACCESS_TOKEN: "fake-crm", SAV_ENCRYPTION_KEY_V1: KEY, SAV_INTAKE_EVENT_DISPATCH: "on",
    ...(options.binding ? { SAV_INTAKE_RELEASE_BINDING: options.binding } : {}),
    SAV_INTAKE_RUNTIME_POLICY: JSON.stringify(policy), SAV_INTAKE_RUNTIME_RESOURCES: JSON.stringify(resources),
    SAV_INTAKE_RUNTIME_CONFIG: JSON.stringify({ mailboxId, receivedAfter: new Date(T0 - 3_600_000).toISOString(), createdAfter: new Date(T0 - 600_000).toISOString(),
      expiresAt: new Date(T0 + 3 * 86_400_000).toISOString(), codeRevision, policyHash: intakeRuntimeHash(policy), resourcesHash: intakeRuntimeHash(resources),
      maxNanoUsd: 3_000_000_000, maxCalls: options.maxCalls ?? 300, budgetProfile: SAV_INTAKE_OPERATIONAL_PROFILE, maxRollingNanoUsd: 100_000_000_000 }) };
  return { n, env, config: savIntakeRuntimeConfig(env)! as IntakeRuntimeConfig };
}
type Release = ReturnType<typeof release>;

/** Modèle et CRM simulés : une demande de support rattachée au ticket fictif 201. `failHistory` coupe la lecture de
 * l'historique du ticket (reprise de lecture), `failModel` rend un statut 500 au premier appel (coût incertain). */
function provider() {
  const crm = executionProvider(CUSTOMER); crm.seedTicket({ ownerId: "301" });
  crm.objects.notes["401"] = { id: "401", properties: { hs_note_body: "Historique fictif", hs_timestamp: new Date(T0 - 86_400_000).toISOString() } };
  crm.links.set("tickets:201:notes", ["401"]);
  const s = { failHistory: false, failModel: 0, modelCalls: 0, messageId: "" };
  const network: typeof fetch = async (url, init) => {
    if (String(url).startsWith("https://generativelanguage.googleapis.com/")) {
      s.modelCalls++;
      // Réponse perdue en cours de lecture : le fournisseur a pu facturer, le coût reste incertain.
      if (s.failModel > 0) { s.failModel--; return new Response(new ReadableStream({ start(c) { c.error(TypeError("Coupure fictive de la réponse")); } }), { status: 200 }); }
      const data = JSON.parse(JSON.parse(String(init?.body)).contents[0].parts[0].text), catalogue = data.citationCatalogue as { id: string; sourceId: string }[];
      const messageId = s.messageId;
      const quote = (sourceId: string) => catalogue.find(c => c.sourceId === sourceId)!.id;
      const answer = !data.tickets
        ? { messageId, requests: [{ id: "r1", kind: "support", currentMessageId: messageId, quoteId: quote("current") }],
          ticketSummary: { title: "Connexion fictive", description: "La connexion fictive échoue.", requestIds: ["r1"] } }
        : { investigationComplete: true, tickets: [{ ticketId: "201", relation: "same", requestIds: ["r1"], evidenceIds: ["current", "ticket-201", "history-201"],
          rationale: "Preuve fictive", grounding: ["current", "ticket-201", "history-201"].map(sourceId => ({ quoteId: quote(sourceId) })) }] };
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 150 } });
    }
    if (new URL(String(url)).pathname.endsWith("/notes/batch/read") && s.failHistory) throw TypeError("Coupure fictive de la lecture CRM");
    return crm.network(url, init);
  };
  return { network, s };
}
type Provider = ReturnType<typeof provider>;

let lastProvider: Provider | null = null;
async function stored(text: string, thread = threadId) {
  // Horloge figée : chaque mail reçoit son propre instant, l'ordre des mails ne dépend jamais d'un identifiant aléatoire.
  vi.setSystemTime(Date.now() + 1000);
  const [m] = await f.db.insert(savMessages).values({ mailboxId, threadId: thread, direction: "inbound", fromEmail: CUSTOMER, toEmails: [SUPPORT], subject: "Connexion fictive",
    gmailMessageId: randomUUID(), bodyCiphertext: encryptSavPayload({ text, attachments: [], headers: {} }), receivedAt: new Date(), createdAt: new Date(), analysisStatus: "pending" }).returning();
  if (lastProvider) lastProvider.s.messageId = m.id;
  return m;
}
const admin = async () => {
  const [row] = await f.db.insert(staffUsers).values({ clerkId: `fictif-${randomUUID()}`, email: ADMIN, name: "Fictif", role: "admin", active: true }).returning();
  state.user = { id: row.clerkId, primaryEmailAddress: { emailAddress: row.email, verification: { status: "verified" } } };
};

/** Un passage du planificateur sous la release `r` : rattrapage, analyses dues, puis décisions humaines en attente.
 * C'est ce que font `reconcileSavIntakeRuntime` et `reconcileIntakeHumanChoices`, sans leurs lectures de `process.env`. */
async function pass(r: Release, p: Provider) {
  for (const [k, v] of Object.entries(r.env)) vi.stubEnv(k, v);
  await catchupSavIntake(r.config);
  for (const { id } of await pendingSavIntakeRuns(r.config)) await analyseSavIntakeRuntime(id, r.config, { env: () => r.env, network: p.network, startReadRecovery: async () => ({ runId: "workflow-fictif" }) });
  const events = await f.db.select().from(savIntakeHumanEvents).where(eq(savIntakeHumanEvents.threadId, threadId));
  for (const e of events.filter(e => e.state === "pending")) await consumeIntakeHumanEvent(e.id, r.config, createSavIntakeHubspotReaders({ network: p.network }));
}

/** Ce que le dossier a fait, sans identifiants aléatoires ni empreinte de configuration. */
async function trace(messageId: string, p: Provider) {
  const runs = await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.messageId, messageId)).orderBy(asc(savIntakeRuns.version));
  const journal = await Promise.all(runs.map(async r => (await f.db.select({ kind: savIntakeJournal.kind }).from(savIntakeJournal)
    .where(eq(savIntakeJournal.runId, r.id))).map(j => j.kind).sort()));
  const human = await f.db.select().from(savIntakeHumanEvents).where(eq(savIntakeHumanEvents.messageId, messageId)).orderBy(asc(savIntakeHumanEvents.createdAt));
  const calls = await f.db.select({ state: savIntakeModelCalls.state }).from(savIntakeModelCalls);
  const current = runs.find(r => r.isCurrent);
  const plan = current ? decryptSavPayload<IntakeRuntimePayload>(current.payloadCiphertext).plan : undefined;
  return { versions: runs.map((r, i) => ({ version: r.version, attempts: r.attempts, state: r.state, current: r.isCurrent, journal: journal[i] })),
    human: human.map(h => ({ state: h.state, readAttempts: h.readAttempts })), ledger: calls.map(c => c.state).sort(), modelCalls: p.s.modelCalls,
    decision: plan?.decision.disposition.kind ?? null };
}

/** Les types de stock : chacun est écrit sous la release N (`old`) et rend le mail à suivre. */
type Stock = { name: string; maxCalls?: number; build: (old: Release, p: Provider) => Promise<{ messageId: string; before?: () => void }> };
const analysed = async (old: Release, p: Provider, text = "Bonjour, la connexion fictive échoue depuis ce matin.", thread = threadId) => {
  const m = await stored(text, thread), id = (await enqueueSavIntakeMessage(m.id, old.config))!;
  await analyseSavIntakeRuntime(id, old.config, { env: () => old.env, network: p.network, startReadRecovery: async () => ({ runId: "workflow-fictif" }) });
  return m;
};
const STOCK: Stock[] = [
  { name: "décidé", build: async (old, p) => {
    const m = await analysed(old, p);
    expect((await readSavIntakeCurrent(threadId, old.config))?.payload.plan).toBeTruthy();
    return { messageId: m.id };
  } },
  { name: "analyse en cours", build: async (old) => {
    const m = await stored("Bonjour, la connexion fictive échoue depuis ce matin."), id = (await enqueueSavIntakeMessage(m.id, old.config))!;
    // Le processus est coupé pendant l'analyse : la tentative est prise, le bail expire.
    expect(await claimSavIntakeRun(id, old.config)).toBeTruthy();
    await f.db.update(savIntakeRuns).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(savIntakeRuns.id, id));
    return { messageId: m.id };
  } },
  { name: "tout juste mis en file", build: async (old) => {
    const m = await stored("Bonjour, la connexion fictive échoue depuis ce matin.");
    expect(await enqueueSavIntakeMessage(m.id, old.config)).toBeTruthy();
    return { messageId: m.id };
  } },
  { name: "reprise de lecture à échéance", build: async (old, p) => {
    p.s.failHistory = true;
    const m = await analysed(old, p);
    expect((await readSavIntakeCurrent(threadId, old.config))?.payload.readRecovery?.state).toBe("scheduled");
    p.s.failHistory = false;
    // La reprise arrive à échéance (30 s plus tard).
    return { messageId: m.id, before: () => { vi.setSystemTime(Date.now() + 31_000); } };
  } },
  // La marge du jour (2 appels) est prise par un autre dossier : le mail attend sans tentative comptée. Elle se libère le lendemain (UTC).
  { name: "attente de budget", maxCalls: 2, build: async (old, p) => {
    const other = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: "autre@exemple.invalid" }).returning())[0].id;
    await analysed(old, p, "Bonjour, autre dossier fictif sur l'agenda.", other);
    expect((await f.db.select().from(savIntakeModelCalls)).length).toBe(2);
    const m = await stored("Bonjour, la connexion fictive échoue depuis ce matin."), id = (await enqueueSavIntakeMessage(m.id, old.config))!;
    expect(await claimSavIntakeRun(id, old.config)).toBeNull();
    return { messageId: m.id, before: () => { vi.setSystemTime(Date.now() + 86_400_000); } };
  } },
  { name: "appel au coût incertain", build: async (old, p) => {
    p.s.failModel = 1;
    const m = await analysed(old, p);
    expect((await f.db.select().from(savIntakeModelCalls)).some(c => c.state !== "settled")).toBe(true);
    return { messageId: m.id, before: () => { vi.setSystemTime(Date.now() + 2 * 3_600_000); } };
  } },
  { name: "décision humaine en attente", build: async (old, p) => {
    const m = await analysed(old, p);
    const run = (await readSavIntakeCurrent(threadId, old.config))!;
    await admin();
    await recordIntakeHumanCommand({ commandKey: randomUUID(), threadId, messageId: m.id, runId: run.id, version: run.version, sourceHash: run.sourceHash!,
      candidatesHash: intakeRuntimeHash([...(run.candidateContactIds ?? [])].sort()), kind: "classify", classification: "support", reason: "Preuve fictive de l'opérateur." });
    return { messageId: m.id };
  } },
  { name: "décision humaine qui exige une nouvelle analyse", build: async (old, p) => {
    const m = await analysed(old, p);
    await admin();
    for (const [k, v] of Object.entries(old.env)) vi.stubEnv(k, v);
    await requestIntakeReinvestigation({ commandKey: randomUUID(), threadId, messageId: m.id, reason: "Réanalyse fictive demandée par l'opérateur." });
    return { messageId: m.id };
  } },
];

/** Enchaînements de releases après l'écriture du stock sous N = 0 : numéro de release, et « on » quand le nouveau binaire tourne
 * avec l'interrupteur SAV_INTAKE_RELEASE_BINDING allumé. L'ancien binaire N ne connaît pas l'interrupteur. Le témoin joue le même
 * nombre de passages sous N, avec les mêmes réglages. */
type Step = number | [number, "on"];
const SCENARIOS: { name: string; releases: Step[]; control?: Step[] }[] = [
  { name: "release N+1", releases: [[1, "on"]] },
  { name: "deux versions qui alternent (N+1 puis l'ancien binaire N, retour R2)", releases: [[1, "on"], 0] },
  { name: "deux releases successives (N+1 puis N+2)", releases: [[1, "on"], [2, "on"]] },
  // R1 : couper l'interrupteur rend exactement le comportement d'aujourd'hui (témoin : un passage sous N, puis la release N+1
  // sans interrupteur), sans rien perdre de ce que N+1 allumé a fait entre-temps.
  { name: "interrupteur allumé puis coupé (retour R1)", releases: [[1, "on"], 1], control: [0, 1] },
];
const stepRelease = (step: Step, pins: { maxCalls?: number }, asControl = false) =>
  typeof step === "number" ? release(asControl ? 0 : step, pins) : release(asControl ? 0 : step[0], { ...pins, binding: step[1] });

async function play(stock: Stock, releases: Step[], asControl = false, writtenBy: "on" | "74aa794f" = "on") {
  await f.client.exec("TRUNCATE sav.intake_model_calls, sav.mailboxes CASCADE; TRUNCATE public.audit_logs; DELETE FROM public.staff_users; DELETE FROM sav.sync_state WHERE key NOT LIKE '%schema%'");
  // La console est installée en production : les décisions humaines en dépendent.
  await f.db.insert(savSyncState).values({ key: "sav-intake-console-schema-v1", status: "installed" }).onConflictDoUpdate({ target: savSyncState.key, set: { status: "installed" } });
  mailboxId = (await f.db.insert(savMailboxes).values({ email: SUPPORT }).returning())[0].id;
  threadId = (await f.db.insert(savThreads).values({ mailboxId, gmailThreadId: randomUUID(), customerEmail: CUSTOMER }).returning())[0].id;
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  const p = provider(); lastProvider = p;
  try {
    const pins = { maxCalls: stock.maxCalls };
    // Stock écrit par le nouveau code, interrupteur allumé (sa configuration est enregistrée avec sa clé de routage).
    const { messageId, before } = await stock.build(release(0, writtenBy === "on" ? { ...pins, binding: "on" } : pins), p);
    const written = await trace(messageId, p);
    before?.();
    for (const step of releases) await pass(stepRelease(step, pins, asControl), p);
    return { written, after: await trace(messageId, p) };
  } finally { vi.useRealTimers(); vi.unstubAllEnvs(); vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY); state.user = null; }
}

beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 30_000);
afterAll(async () => { await f?.client.close(); });
beforeEach(() => { vi.stubEnv("SAV_ENCRYPTION_KEY_V1", KEY); vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
vi.setConfig({ testTimeout: 60_000 });

describe.each(SCENARIOS)("ancien stock → nouveau code : $name", ({ releases, control: today }) => {
  it.each(STOCK.map(s => [s.name, s] as const))("%s : même déroulé qu'un passage sans release", async (name, stock) => {
    const control = today ? await play(stock, today) : await play(stock, releases, true);
    const candidate = await play(stock, releases);
    // Le stock est bien le même avant la release, et le témoin a fait quelque chose de vérifiable.
    expect(candidate.written).toEqual(control.written);
    expect(control.after.versions.length).toBeGreaterThan(0);
    const same = () => expect(candidate.after, `stock « ${name} »`).toEqual(control.after);
    if (ECHEC_ATTENDU[name]) {
      // Échec attendu sur le code actuel : la release change le déroulé. La PR indiquée inverse ce cas.
      expect(same, `« ${name} » passe déjà : retirer sa ligne de ECHEC_ATTENDU (${ECHEC_ATTENDU[name]})`).toThrow();
    } else same();
  });
});

describe("harnais : le témoin lui-même", () => {
  it("un stock décidé, sans release, n'appelle plus le modèle ni ne crée de version", async () => {
    const { written, after } = await play(STOCK[0]!, [0, 0], true);
    expect(after.versions).toEqual(written.versions);
    expect(after.modelCalls).toBe(written.modelCalls);
  });
  it("interrupteur absent : une release recrée la version d'un dossier décidé et le réanalyse, comme aujourd'hui, et n'enregistre rien", async () => {
    const { written, after } = await play(STOCK[0]!, [1]);
    expect(after.versions.length).toBe(written.versions.length + 1);
    expect(after.versions.at(-1)!.journal).toContain("release_reanalysis");
    expect(after.versions.at(-1)!.journal).toContain("observed");
    expect(await readIntakeRoutingKey(f.db, release(0).config.configHash)).not.toBeNull();
    expect(await readIntakeRoutingKey(f.db, release(1).config.configHash)).toBeNull();
  });
  it.each(STOCK.slice(0, 3).map(s => [s.name, s] as const))("stock écrit par 74aa794f (« %s », aucune clé enregistrée) : la release N+1 allumée suit le chemin d'aujourd'hui (repli b), sans blocage", async (_, stock) => {
    const today = await play(stock, [1], false, "74aa794f");
    const on = await play(stock, [[1, "on"]], false, "74aa794f");
    expect(on.after).toEqual(today.after);
    expect(on.after.versions.length).toBe(on.written.versions.length + 1);
    expect(on.after.versions.at(-1)!.state).toBe("observed");
  });
});

/** Revue Astra r1 (point 4) : deux chemins qui échappaient à la reprise, interrupteur allumé. Reproduits tels quels. */
describe("corrections r1 : version courante et réveil de lecture", () => {
  it("routage A, puis B, puis retour à A dans une nouvelle release : la version courante B aboutit à une décision", async () => {
    await play(STOCK[2]!, [], false);
    const [{ id: messageId }] = await f.db.select().from(savMessages);
    const p = provider(); p.s.messageId = messageId;
    // B : la lecture des PDF change la clé de routage, la mise en file crée une version B.
    const b = release(1, { binding: "on" });
    b.env.SAV_INTAKE_PDF_READING = "on"; b.config = savIntakeRuntimeConfig(b.env)! as IntakeRuntimeConfig;
    await enqueueSavIntakeMessage(messageId, b.config);
    // Retour à A (même routage que la version 1, déjà remplacée) : la version courante B doit être reprise.
    await pass(release(2, { binding: "on" }), p);
    const [current] = await f.db.select().from(savIntakeRuns).where(eq(savIntakeRuns.isCurrent, true));
    expect(current!.state).toBe("observed");
  });
  it("une reprise de lecture due sous N est réveillée après la release N+1, comme sous N", async () => {
    await play(STOCK[3]!, [], false);
    const opts = { now: new Date(T0 + 150_000), start: async () => ({}) };
    expect(await dispatchPendingReadRecoveryWakes({ env: release(1, { binding: "on" }).env, ...opts })).toEqual({ started: 1 });
  });
});
