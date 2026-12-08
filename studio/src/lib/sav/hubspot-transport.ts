import "server-only";

export const SAV_CRM_TRANSPORT_REVISION = "sav-crm-read-2026-10-25.v4";
const localFailures = new Set(["SAV_INTAKE_RUNTIME_CONTEXT_CHANGED", "SAV_INTAKE_RUNTIME_REVALIDATION_FAILED", "SAV_INTAKE_RUNTIME_CONFIGURATION_REQUIRED", "SAV_INTAKE_OTHER_AUTHORITY_EXPIRED", "SAV_INTAKE_MUTATION_FORBIDDEN", "SAV_INTAKE_EXECUTION_DISABLED", "SAV_INTAKE_EXECUTION_PERMISSION_REVOKED", "SAV_INTAKE_EXECUTION_VERSION_INCOMPATIBLE"]);
export class SavCrmLocalReadError extends Error { constructor(readonly status:"partial"|"failed",readonly code:string){super(code);} }
/** `retryAt` (epoch ms): set on a final 429 when HubSpot gave Retry-After, the earliest time it accepts the next read. */
export type SavCrmReadDiagnostic = { origin: "local_guard" | "transport" | "http" | "response" | "deadline"; code: string; attempts: number; status: number; durationMs: number; retryAt?: number };
export class SavCrmReadError extends Error {
  constructor(readonly diagnostic: SavCrmReadDiagnostic, message = diagnostic.code) { super(message); }
}
/** All scheduling waits must release their timer/listener when the caller expires. */
async function waitForRead(delay: number, signal?: AbortSignal | null) {
  if (signal?.aborted) throw new Error("SAV_HUBSPOT_READ_CANCELLED");
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
    const cancel = () => { cleanup(); reject(new Error("SAV_HUBSPOT_READ_CANCELLED")); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, delay);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
/** POST is retryable only for these documented read operations. */
export function isSavHubspotRead(path: string, method = "GET") {
  if (method.toUpperCase() === "GET") return true;
  return method.toUpperCase() === "POST" && (/^\/crm\/v3\/objects\/(contacts|tickets|emails)\/(search|batch\/read)$/.test(path) || /^\/crm\/v3\/objects\/(notes|calls|meetings|tasks)\/batch\/read$/.test(path));
}

/** Tests may virtualize transport waits without changing the application clock or guards. */
export function createSavHubspotTransport(network: typeof fetch = fetch, timing: {
  now?: () => number;
  wait?: (delay: number, signal?: AbortSignal | null) => Promise<void>;
} = {}) {
  const now = timing.now ?? (() => Date.now()), wait = timing.wait ?? waitForRead;
  let active = 0, nextSearchAt = 0;
  const queue: Array<{ resolve: () => void }> = [];
  async function acquire(signal?: AbortSignal | null) {
    if (signal?.aborted) throw new Error("SAV_HUBSPOT_READ_CANCELLED");
    if (active < 3) { active++; return; }
    if (queue.length >= 64) throw new Error("SAV_HUBSPOT_READ_QUEUE_FULL");
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
      const fail = (code: string) => {
        const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1);
        cleanup(); reject(new Error(code));
      };
      const cancel = () => fail("SAV_HUBSPOT_READ_CANCELLED");
      const entry = { resolve: () => { cleanup(); resolve(); } };
      const timer = setTimeout(() => fail("SAV_HUBSPOT_READ_QUEUE_TIMEOUT"), 20_000);
      signal?.addEventListener("abort", cancel, { once: true });
      queue.push(entry);
    });
  }
  function release() { const entry = queue.shift(); if (entry) entry.resolve(); else active--; }
  return async function request<T>(path: string, init: RequestInit, summarize: (status: number, payload: unknown) => string): Promise<T> {
    const read = isSavHubspotRead(path, init.method), started = now(), deadline = started + 20_000;
    if (read) await acquire(init.signal);
    let attempts = 0, status = 0;
    try {
      for (;;) {
        if (init.signal?.aborted) throw new Error("SAV_HUBSPOT_READ_CANCELLED");
        if (path.endsWith("/search") && read) {
          const scheduled = Math.max(now(), nextSearchAt); nextSearchAt = scheduled + 250;
          if (scheduled >= deadline) throw new Error("SAV_HUBSPOT_READ_QUEUE_TIMEOUT");
          if (scheduled > now()) await wait(scheduled - now(), init.signal);
        }
        const remaining = deadline - now();
        if (remaining <= 0) throw new Error("SAV_HUBSPOT_READ_TIMEOUT");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(remaining, read ? 12_000 : 20_000));
        const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
        attempts++;
        status = 0;
        let retryAfter = 0;
        try {
          const response = await network(`https://api.hubapi.com${path}`, { ...init, signal });
          status = response.status;
          if (!response.ok) {
            const header = response.headers?.get("retry-after");
            if (header) retryAfter = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - now());
            if (!Number.isFinite(retryAfter)) retryAfter = 0;
            const payload = await response.json().catch(() => null);
            throw new Error(summarize(status, payload));
          }
          if (response.status === 204) return undefined as T;
          try { return await response.json() as T; }
          catch { throw new Error("SAV_HUBSPOT_INVALID_RESPONSE"); }
        } catch (error) {
          if(error instanceof SavCrmLocalReadError)throw error;
          const local = error instanceof Error && localFailures.has(error.message);
          const stepDeadline = controller.signal.aborted || init.signal?.aborted && init.signal.reason instanceof Error && init.signal.reason.message === "SAV_INTAKE_STEP_DEADLINE";
          // SAV-217: a 429 HubSpot already answered stays a 429 when the pass ends right after it (never « cancelled »).
          const answered429 = error instanceof Error && /^HUBSPOT_HTTP_429(?::|$)/.test(error.message) ? error.message : null;
          const code = local ? error.message : answered429 ?? (stepDeadline ? "SAV_HUBSPOT_READ_TIMEOUT" : init.signal?.aborted ? "SAV_HUBSPOT_READ_CANCELLED" : error instanceof Error && /^(?:HUBSPOT_HTTP_\d{3}(?::|$)|SAV_HUBSPOT_INVALID_RESPONSE$)/.test(error.message) ? error.message : "SAV_HUBSPOT_READ_UNAVAILABLE");
          const transient = /^(HUBSPOT_HTTP_(429|502|503|504)|SAV_HUBSPOT_READ_(TIMEOUT|UNAVAILABLE))/.test(code);
          const delay = Math.max(200, retryAfter) + Math.floor(Math.random() * 100);
          // SAV-217: a 429 keeps HubSpot's due time, also when the pass ends during the wait that follows it (never « unavailable »).
          const limited = /^HUBSPOT_HTTP_429/.test(code), retryAt = limited && retryAfter > 0 ? now() + retryAfter : undefined;
          const fail = (origin: SavCrmReadDiagnostic["origin"]) => new SavCrmReadError({ code: code.match(/^HUBSPOT_HTTP_\d{3}/)?.[0] ?? code, origin, attempts, status, durationMs: now() - started, ...(retryAt ? { retryAt } : {}) }, code);
          if (!read || !transient || attempts >= 2 || init.signal?.aborted || deadline - now() <= delay + 100) throw fail(local ? "local_guard" : stepDeadline ? "deadline" : code === "SAV_HUBSPOT_INVALID_RESPONSE" ? "response" : status ? "http" : "transport");
          clearTimeout(timer);
          if (limited) await wait(delay, init.signal).catch(() => { throw fail("http"); });
          else await wait(delay, init.signal);
        } finally { clearTimeout(timer); }
      }
    } finally {
      if (read) release();
      console.info("sav_hubspot_transport", { revision: SAV_CRM_TRANSPORT_REVISION, operation: read ? path.endsWith("/search") ? "search" : path.endsWith("/batch/read") ? "batch_read" : "get" : "mutation", attempts, status, durationMs: now() - started });
    }
  };
}

// Resolve fetch at call time so the same boundary can be exercised with fixtures.
export const requestSavHubspot = createSavHubspotTransport((...args) => fetch(...args));
