/**
 * SAV-185 — invariant « extension intacte », côté Studio. The Chrome extension (src/, proxy/, manifest.json: never touched nor fingerprinted here)
 * calls these Studio routes. The contract: each route still exists with the methods the extension calls; for each route, a VALID request carrying a
 * wrong fictional token at the place this route reads it gets the refusal of THIS route (status and body of its authorization branch), and, where the
 * session can be created locally, the same request with the right token is no longer refused that way (so the refusal is the token check, not the
 * body); the CORS preflight still answers a chrome-extension origin. No route is modified by this test; no network.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavTestDb } from "../../../test/sav-db";
import { contentItems, contentVersions, evaluationCases, evaluationEvents, evaluationRuns, trainingSessions, type OnboardingMetadata } from "@/db/schema";

// A migrated database: session tokens are looked up for real.
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db", () => ({ requireDb: () => { if (!state.db) throw Error("NO_DB_ALLOWED"); return state.db; }, get db() { return state.db; } }));
let f: Awaited<ReturnType<typeof createSavTestDb>>;
beforeAll(async () => { f = await createSavTestDb(); state.db = f.db; }, 60_000);
afterAll(async () => { state.db = null; await f?.client.close(); });

const EXTENSION_ROUTES = {
  "training/sessions/connect": ["POST"],
  "training/sessions/events": ["POST"],
  "training/sessions/complete": ["POST"],
  "training/sessions/cancel": ["POST"],
  "training/sessions/recording-token": ["OPTIONS", "POST"],
  "training/sessions/recording-upload": ["OPTIONS", "POST"],
  "training/sessions/recording-confirm": ["OPTIONS", "POST"],
  "evaluations/runs/connect": ["OPTIONS", "POST"],
  "evaluations/runs/events": ["OPTIONS", "POST"],
  "evaluations/runs/complete": ["OPTIONS", "POST"],
  "internal/knowledge/search": ["POST"],
  "internal/onboarding/template": ["GET"],
  "internal/memory/bootstrap": ["POST"],
  "internal/memory/data": ["DELETE"],
  "internal/memory/export": ["POST"],
  "internal/memory/forget": ["POST"],
  "internal/memory/preferences": ["POST"],
  "internal/memory/profile": ["POST"],
  "internal/memory/runs": ["POST"],
  "internal/memory/sessions": ["POST"],
  "internal/memory/turns": ["POST"],
} as const;
type Path = keyof typeof EXTENSION_ROUTES;
type Method = "GET" | "POST" | "DELETE" | "OPTIONS";
type Handler = (request: Request) => Promise<Response> | Response;
const EXTENSION_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const routes = Object.entries(EXTENSION_ROUTES) as [Path, readonly Method[]][];
const load = async (path: string) => await import(`./${path}/route`) as Partial<Record<Method, Handler>>;
const send = async (path: Path, method: Method, options: { body?: unknown; bearer?: string; origin?: string } = {}) => (await load(path))[method]!(
  new Request(`https://studio.exemple.invalid/api/${path}`, { method, headers: { "content-type": "application/json", origin: options.origin ?? EXTENSION_ORIGIN,
    ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }) }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }));

// Service tokens configured (32+ characters); each wrong token has exactly the right length, so the refusal is the comparison, not a length check.
const SERVICE = "jeton-service-fictif-0000000000000000", MEMORY = "jeton-memoire-fictif-0000000000000000";
const wrongOf = (token: string) => token.replace(/.$/, last => last === "x" ? "y" : "x");
const SESSION_WRONG = "jeton-session-fictif-errone-000000000000";
const USER_KEY = `v1:${"u".repeat(43)}`;

beforeEach(() => {
  vi.stubEnv("STUDIO_SERVICE_TOKEN", SERVICE);
  vi.stubEnv("MEMORY_SERVICE_TOKEN", MEMORY);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("NETWORK_FORBIDDEN"); }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A training session as the Studio creates it, already connected by the extension (status `recording`), with its real token. */
async function recordingSession() {
  const { createTraining } = await import("@/lib/training");
  const { session, token } = await createTraining({ title: "Démonstration fictive", goal: "But fictif", agentKey: "sav", startPath: "/" }, "admin@exemple.invalid");
  await f.db.update(trainingSessions).set({ status: "recording" }).where(eq(trainingSessions.id, session.id));
  return { id: session.id, token, pathname: `training-recordings/${session.id}/film.webm` };
}
const loggedCodes = () => vi.mocked(console.error).mock.calls.map(([, detail]) => (detail as { code?: string } | undefined)?.code);

describe("contrat Studio de l'extension Chrome", () => {
  it.each(routes)("/api/%s exists with the methods the extension calls (%j)", async (path, methods) => {
    const route = await load(path);
    for (const method of methods) expect(typeof route[method], `${method} /api/${path}`).toBe("function");
  });

  describe("service routes: a valid request with a wrong service token gets 401 « unauthorized » from the token check", () => {
    const valid: Record<Extract<Path, `internal/${string}`>, { method: Method; token: string; body?: unknown }> = {
      "internal/knowledge/search": { method: "POST", token: SERVICE, body: { query: "connexion impossible", scope: "extension", locale: "fr-FR" } },
      "internal/onboarding/template": { method: "GET", token: SERVICE },
      "internal/memory/bootstrap": { method: "POST", token: MEMORY, body: { userKey: USER_KEY, query: "préférences", sessionId: randomUUID() } },
      "internal/memory/data": { method: "DELETE", token: MEMORY, body: { userKey: USER_KEY } },
      "internal/memory/export": { method: "POST", token: MEMORY, body: { userKey: USER_KEY } },
      "internal/memory/forget": { method: "POST", token: MEMORY, body: { userKey: USER_KEY, query: "ma ville" } },
      "internal/memory/preferences": { method: "POST", token: MEMORY, body: { userKey: USER_KEY, enabled: true } },
      "internal/memory/profile": { method: "POST", token: MEMORY, body: { userKey: USER_KEY, profile: { firstName: "Prénom fictif" } } },
      "internal/memory/runs": { method: "POST", token: MEMORY, body: { action: "get", userKey: USER_KEY, runId: randomUUID() } },
      "internal/memory/sessions": { method: "POST", token: MEMORY, body: { action: "get", userKey: USER_KEY, sessionId: randomUUID() } },
      "internal/memory/turns": { method: "POST", token: MEMORY, body: { userKey: USER_KEY, user: "Bonjour", source: "text", idempotencyKey: "tour-fictif-0001" } },
    };
    it.each(Object.entries(valid) as [Extract<Path, `internal/${string}`>, (typeof valid)[keyof typeof valid]][])("/api/%s", async (path, { method, token, body }) => {
      const wrong = wrongOf(token);
      expect(wrong).toHaveLength(token.length);
      const refused = await send(path, method, { bearer: wrong, body });
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 401, body: { error: "unauthorized" } });
    });
  });

  describe("training routes: a valid request with a wrong session token gets this route's refusal; the right token is not refused that way", () => {
    it("/api/training/sessions/connect reads the token in the body: 404 « Session introuvable »", async () => {
      const session = await recordingSession();
      const refused = await send("training/sessions/connect", "POST", { body: { token: SESSION_WRONG } });
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 404, body: { error: "Session introuvable ou expirée" } });
      expect((await send("training/sessions/connect", "POST", { body: { token: session.token } })).status).toBe(200);
    });

    it("/api/training/sessions/events: 401 « Enregistrement non autorisé », no event written", async () => {
      const session = await recordingSession();
      const event = { kind: "click", path: "/", label: "Bouton fictif" };
      const refused = await send("training/sessions/events", "POST", { bearer: SESSION_WRONG, body: event });
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 401, body: { error: "Enregistrement non autorisé" } });
      const accepted = await send("training/sessions/events", "POST", { bearer: session.token, body: event });
      expect({ status: accepted.status, body: await accepted.json() }).toEqual({ status: 200, body: { ok: true, ordinal: 1 } });
    });

    it.each(["complete", "cancel"] as const)("/api/training/sessions/%s: 401, the session untouched", async action => {
      const session = await recordingSession();
      const refused = await send(`training/sessions/${action}`, "POST", { bearer: SESSION_WRONG, body: {} });
      expect(refused.status).toBe(401);
      expect((await refused.json()).error).toEqual(expect.stringContaining("non autorisée"));
      expect((await f.db.select().from(trainingSessions).where(eq(trainingSessions.id, session.id)))[0]!.status).toBe("recording");
      expect((await send(`training/sessions/${action}`, "POST", { bearer: session.token, body: {} })).status).toBe(200);
    });

    it("/api/training/sessions/recording-token: a valid path and session with a wrong token get 403 « Envoi non autorisé. » with CORS", async () => {
      const session = await recordingSession();
      const body = { sessionId: session.id, pathname: session.pathname, contentType: "video/webm" };
      const refused = await send("training/sessions/recording-token", "POST", { bearer: SESSION_WRONG, body });
      expect({ status: refused.status, body: await refused.json(), cors: refused.headers.get("access-control-allow-origin") })
        .toEqual({ status: 403, body: { error: "Envoi non autorisé." }, cors: EXTENSION_ORIGIN });
      vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fictif00000000_jetonfictif000000000000000000");
      expect((await send("training/sessions/recording-token", "POST", { bearer: session.token, body })).status).not.toBe(403);
    });

    it("/api/training/sessions/recording-upload reads the token in the client payload: 400 with the authorization code", async () => {
      const session = await recordingSession();
      const upload = (token: string) => ({ type: "blob.generate-client-token",
        payload: { pathname: session.pathname, clientPayload: JSON.stringify({ token, sessionId: session.id, durationMs: 5_000 }), multipart: false } });
      vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fictif00000000_jetonfictif000000000000000000");
      const refused = await send("training/sessions/recording-upload", "POST", { body: upload(SESSION_WRONG) });
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 400, body: { error: "Envoi vidéo refusé." } });
      expect(loggedCodes()).toEqual(["TRAINING_RECORDING_UNAUTHORIZED"]);
      vi.mocked(console.error).mockClear();
      await send("training/sessions/recording-upload", "POST", { body: upload(session.token) });
      expect(loggedCodes()).not.toContain("TRAINING_RECORDING_UNAUTHORIZED");
    });

    it("/api/training/sessions/recording-confirm: 400 with the authorization code", async () => {
      const session = await recordingSession();
      const body = { sessionId: session.id, pathname: session.pathname, durationMs: 5_000 };
      const refused = await send("training/sessions/recording-confirm", "POST", { bearer: SESSION_WRONG, body });
      expect(refused.status).toBe(400);
      expect(loggedCodes()).toEqual(["TRAINING_RECORDING_UNAUTHORIZED"]);
      vi.mocked(console.error).mockClear();
      await send("training/sessions/recording-confirm", "POST", { bearer: session.token, body });
      expect(loggedCodes()).not.toContain("TRAINING_RECORDING_UNAUTHORIZED");
    });
  });

  describe("evaluation routes: a valid request with a wrong run token gets 404 with CORS, the same request with the right token is served", () => {
    const DRAFT_METADATA: OnboardingMetadata = { objective: "Créer un agent fictif", proposalSignals: [], qualificationQuestions: [], expectedPages: ["/agents"],
      successCriteria: ["L'agent fictif est visible"], branches: [], fallbacks: [],
      actionSteps: [{ order: 1, action: "click", path: "/agents", label: "Créer", confidence: "strong", preconditions: [], expected: { pageMarkers: [], network: [] } }] };
    // A fictional onboarding DRAFT (nothing published) is enough for the real createEvaluationRun to create the run and its token.
    async function evaluationRun() {
      const { createEvaluationRun, ensureEvaluationSuite } = await import("@/lib/evaluations");
      const author = "auteur@exemple.invalid";
      const [item] = await f.db.insert(contentItems).values({ slug: `onboarding-fictif-${randomUUID()}`, type: "onboarding", title: "Créer un agent fictif",
        ownerEmail: author }).returning();
      const [version] = await f.db.insert(contentVersions).values({ itemId: item!.id, version: 1, bodyMarkdown: "Étapes fictives.", changeNote: "brouillon fictif",
        authorEmail: author, metadata: DRAFT_METADATA }).returning();
      await f.db.update(contentItems).set({ currentDraftVersionId: version!.id }).where(eq(contentItems.id, item!.id));
      const suite = await ensureEvaluationSuite(item!.id, author);
      const [testCase] = await f.db.select().from(evaluationCases).where(eq(evaluationCases.suiteId, suite.id));
      return await createEvaluationRun(item!.id, testCase!.id, author);
    }
    const STEPS = [
      ["evaluations/runs/connect", { extensionVersion: "1.0.0" }, "Test introuvable ou expiré."],
      ["evaluations/runs/events", { kind: "tool", toolName: "click_element", status: "ok" }, "Test indisponible."],
      ["evaluations/runs/complete", { verdict: "correct", promptRevision: "r1", knowledgeRevision: "k1" }, "Test indisponible."],
    ] as const;

    it.each(STEPS)("/api/%s refuses a wrong token with 404 and CORS", async (path, body, error) => {
      const refused = await send(path, "POST", { bearer: SESSION_WRONG, body });
      expect({ status: refused.status, body: await refused.json(), cors: refused.headers.get("access-control-allow-origin") })
        .toEqual({ status: 404, body: { error }, cors: EXTENSION_ORIGIN });
    });

    it("positive control: on a real run, each route refuses the wrong token of the same length and serves the right one (connect → events → complete)", async () => {
      const { run, token } = await evaluationRun();
      const wrong = wrongOf(token);
      expect(wrong).toHaveLength(token.length);
      for (const [path, body, error] of STEPS) {
        const refused = await send(path, "POST", { bearer: wrong, body });
        expect({ path, status: refused.status, body: await refused.json() }).toEqual({ path, status: 404, body: { error } });
        const served = await send(path, "POST", { bearer: token, body });
        expect({ path, status: served.status, cors: served.headers.get("access-control-allow-origin") }).toEqual({ path, status: 200, cors: EXTENSION_ORIGIN });
      }
      const [stored] = await f.db.select().from(evaluationRuns).where(eq(evaluationRuns.id, run.id));
      expect(stored).toMatchObject({ extensionVersion: "1.0.0", contributorVerdict: "correct" });
      expect(await f.db.select().from(evaluationEvents).where(eq(evaluationEvents.runId, run.id))).toHaveLength(1);
    });
  });

  it.each(routes.filter(([, methods]) => methods.includes("OPTIONS")))("/api/%s answers the CORS preflight of a chrome-extension origin only", async path => {
    const allowed = await send(path, "OPTIONS");
    expect(allowed.status).toBeLessThan(300);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
    const other = await send(path, "OPTIONS", { origin: "https://autre.exemple.invalid" });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });
});
