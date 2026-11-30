// approvals.js — The person's yes or no on this device, for « Limova » (DEL-2348).
//
// The Chrome analogue of the Mac app's approval card. « Limova » asks here, in a small window of the extension (never in the
// page, which a site can script), before an action its level and the action's risk
// require (team-controller.js decides when). The window only carries an opaque id in
// its URL and reads the details from the service worker by message, so element names
// and domains never land in Chrome's history. Details stay in memory and are dropped
// once decided.
//
// « Autoriser » counts only once the window has shown the request for
// `minDisplayMs` (a click that was meant for the page never approves), counted again
// each time the window gets the focus back, and only while the window has the focus.
// One window at a time: the next request waits for the one on screen (no window ever
// hides another one that is already armed). With no answer, the request is refused at
// `timeoutMs`, below the server's own wait; the window never closes itself on expiry.
//
// Outcomes: `approve`, `deny` (« Refuser », Escape, the window closed or could not
// open), `timeout`, `cancelled` (« Tout arrêter » or the connection went away).
// « Autoriser pour ce site pendant cette tâche » (`approve_site`, offered only when the
// request says `site_grant`) answers `approve` with `scope: 'site'`; the controller then
// keeps the grant (site-grants.js).

export const APPROVAL_PAGE = 'src/team/approval.html';
// Advertised in the hello when this window is how the device asks (the server then
// leaves the yes to the device instead of refusing risky actions itself).
export const APPROVALS_CAPABILITY = 'browser.approvals.v1';
export const APPROVAL_TIMING = Object.freeze({
  minDisplayMs: 600,
  // The server waits 120 s for an answer; the device always answers before.
  timeoutMs: 90_000,
  // A window closed in its last second has expired, it was not refused.
  closeGraceMs: 1_000
});
const DECISIONS = Object.freeze(['approve', 'approve_site', 'deny']);
// The decisions that approve, each under the same minimum display time and focus rules.
const APPROVING = Object.freeze(['approve', 'approve_site']);
const APPROVAL_WINDOW = Object.freeze({ width: 440, height: 500 });
// A higher level (DEL-2348) shows what Limova may then do, what stays protected and the risks.
const CONSENT_WINDOW = Object.freeze({ width: 460, height: 600 });

export function createApprovalManager({
  windowsApi = globalThis.chrome?.windows,
  getUrl = path => globalThis.chrome.runtime.getURL(path),
  timers = globalThis,
  now = () => Date.now(),
  randomId = () => globalThis.crypto.randomUUID(),
  timing = APPROVAL_TIMING
} = {}) {
  // In request order: the first one is on screen, the others wait for it.
  const pending = new Map();
  let shownId = null;

  function finish(id, decision) {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    timers.clearTimeout(entry.timer);
    entry.signal?.removeEventListener?.('abort', entry.onAbort);
    if (entry.windowId !== null && !entry.windowGone) Promise.resolve(windowsApi?.remove(entry.windowId)).catch(() => {});
    entry.resolve(decision === 'approve_site' ? { decision: 'approve', scope: 'site' } : { decision });
    if (shownId === id) {
      shownId = null;
      showNext();
    }
    return true;
  }

  function openWindow(id) {
    const size = pending.get(id)?.details?.kind === 'autonomy' ? CONSENT_WINDOW : APPROVAL_WINDOW;
    Promise.resolve(windowsApi?.create({
      type: 'popup',
      url: getUrl(`${APPROVAL_PAGE}?id=${encodeURIComponent(id)}`),
      width: size.width,
      height: size.height,
      focused: true
    })).then(window => {
      if (!Number.isInteger(window?.id)) {
        finish(id, 'deny');
        return;
      }
      const current = pending.get(id);
      if (!current) {
        Promise.resolve(windowsApi?.remove(window.id)).catch(() => {});
        return;
      }
      current.windowId = window.id;
      // DEL-2348: Chrome may be behind the Limova app; bring the window (and Chrome)
      // to the front, and flag it in the Dock if macOS keeps another app in front.
      Promise.resolve(windowsApi?.update?.(window.id, { focused: true, drawAttention: true })).catch(() => {});
    }).catch(() => {
      // No window, no way to ask: refuse rather than act.
      finish(id, 'deny');
    });
  }

  function showNext() {
    if (shownId !== null) return;
    const [next] = pending.keys();
    if (next === undefined) return;
    shownId = next;
    openWindow(next);
  }

  /**
   * @param {object} details what the window shows (product, domain, steps; text only)
   * @param {{deadlineMs?: number, signal?: AbortSignal}} options
   * @returns {Promise<{decision: 'approve'|'deny'|'timeout'|'cancelled', scope?: 'site'}>}
   */
  function request(details, { deadlineMs, signal } = {}) {
    const id = randomId();
    const expiresAt = Math.min(Number.isFinite(deadlineMs) ? deadlineMs : Infinity, now() + timing.timeoutMs);
    return new Promise(resolve => {
      const entry = { details: { ...details, expires_at: expiresAt }, resolve, windowId: null, windowGone: false, shownAt: null, timer: null, signal, onAbort: null };
      pending.set(id, entry);
      entry.timer = timers.setTimeout(() => finish(id, 'timeout'), Math.max(0, expiresAt - now()));
      if (signal) {
        entry.onAbort = () => finish(id, 'cancelled');
        if (signal.aborted) {
          entry.onAbort();
          return;
        }
        signal.addEventListener?.('abort', entry.onAbort, { once: true });
      }
      showNext();
    });
  }

  return {
    request,
    // The window reads its request; the first read starts the minimum display time.
    get(id) {
      const entry = pending.get(id);
      if (!entry) return null;
      if (entry.shownAt === null) entry.shownAt = now();
      return { id, ...entry.details, allow_after: entry.shownAt + timing.minDisplayMs, min_display_ms: timing.minDisplayMs };
    },
    /**
     * The person's answer. « Autoriser » counts only after the minimum display time and
     * while the window has the focus (Chrome says so, not the page). Only the window
     * opened for this request answers it (`windowId` is the sender's window).
     * @returns {Promise<{ok: boolean, error?: 'unknown'|'too_early'|'not_focused'}>}
     */
    async decide(id, decision, { windowId } = {}) {
      const entry = pending.get(id);
      if (!entry || !DECISIONS.includes(decision)) return { ok: false, error: 'unknown' };
      if (entry.windowId !== null && windowId !== entry.windowId) return { ok: false, error: 'unknown' };
      // A site grant only where the window offered it.
      if (decision === 'approve_site' && entry.details.site_grant !== true) return { ok: false, error: 'unknown' };
      if (APPROVING.includes(decision)) {
        if (entry.shownAt === null || now() - entry.shownAt < timing.minDisplayMs) return { ok: false, error: 'too_early' };
        const window = entry.windowId === null ? null : await Promise.resolve(windowsApi?.get?.(entry.windowId)).catch(() => null);
        if (pending.get(id) !== entry) return { ok: false, error: 'unknown' };
        if (window?.focused !== true) return { ok: false, error: 'not_focused' };
      }
      return finish(id, decision) ? { ok: true } : { ok: false, error: 'unknown' };
    },
    // The window got the focus back: the minimum display time starts again.
    windowFocused(windowId) {
      for (const entry of pending.values()) {
        if (entry.windowId === windowId && entry.shownAt !== null) entry.shownAt = now();
      }
    },
    // The person closed the window: same as « Refuser », unless it had already expired.
    windowClosed(windowId) {
      for (const [id, entry] of [...pending]) {
        if (entry.windowId === windowId) {
          entry.windowGone = true;
          finish(id, now() >= entry.details.expires_at - timing.closeGraceMs ? 'timeout' : 'deny');
        }
      }
    },
    size: () => pending.size
  };
}
