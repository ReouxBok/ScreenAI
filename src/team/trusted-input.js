// trusted-input.js — A person's input for the agent, through Chrome's debugger (DEL-2348).
//
// Events a page script creates carry `isTrusted: false`, and anti-bot services (DataDome
// and the like) flag them: Leboncoin restricted Reouven's account after agent runs
// (2026-11-30). Input sent with the Chrome DevTools Protocol (`Input.*`) is what Chrome
// gets from the mouse and keyboard: `isTrusted: true`, default actions included.
//
// Reouven's choice (2026-11-30), as Claude in Chrome does: the `debugger` permission, in
// builds with the « Limova » product only, and Chrome's bar « … a commencé à déboguer ce
// navigateur » while the agent acts. The debugger is attached to the agent's own tab
// only when an action runs, and detached after IDLE_DETACH_MS without one, so the bar
// goes away. When Chrome refuses (another debugger, a chrome:// page, the person clicked
// « Annuler » on the bar), the engine falls back to page events and says so.
//
// Pacing is a person's: a short path to the target, a dwell before the press, a hold,
// and typing one character at a time with a little jitter.

export const TRUSTED_INPUT_TIMING = Object.freeze({
  idleDetachMs: 10_000,
  // After the person cancelled the bar, page events only for a while.
  refusedForMs: 10 * 60_000,
  pathSteps: 6,
  pathStepMs: 16,
  dwellMinMs: 60,
  dwellMaxMs: 160,
  holdMinMs: 40,
  holdMaxMs: 90,
  charMinMs: 25,
  charMaxMs: 70,
  wheelStepPx: 120,
  wheelStepMs: 40
});

export const PROTOCOL_VERSION = '1.3';

// A key the agent may press: the DOM key and code, Windows' virtual key code, the text
// it types (Enter and Space type into a field, the others do not).
export const TRUSTED_KEYS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
});

const SHIFT_MODIFIER = 8;
// The commands that act on the page (a mouse move alone does not).
const ACTING = new Set(['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText']);

function between(random, min, max) {
  return Math.round(min + (max - min) * random());
}

// The points a hand goes through from `from` to `to`: eased, with a slight bow.
export function pointerPath(from, to, steps = TRUSTED_INPUT_TIMING.pathSteps, random = Math.random) {
  const count = Math.max(1, steps);
  const bow = (random() - 0.5) * Math.min(40, Math.hypot(to.x - from.x, to.y - from.y) * 0.1);
  const points = [];
  for (let index = 1; index <= count; index += 1) {
    const t = index / count;
    const eased = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    const lift = Math.sin(Math.PI * t) * bow;
    points.push({
      x: Math.round(from.x + (to.x - from.x) * eased + lift),
      y: Math.round(from.y + (to.y - from.y) * eased - lift)
    });
  }
  points[points.length - 1] = { x: Math.round(to.x), y: Math.round(to.y) };
  return points;
}

/**
 * @param {object} deps
 * @param {object} deps.chromeApi chrome.* with `debugger`
 * @param {Function} deps.sleep
 * @param {Function} deps.now
 * @param {Function} deps.random
 * @param {Function} [deps.setTimer] setTimeout
 * @param {Function} [deps.clearTimer] clearTimeout
 */
export function createTrustedInput({
  chromeApi = globalThis.chrome,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  random = Math.random,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
  timing = TRUSTED_INPUT_TIMING
} = {}) {
  const debuggerApi = chromeApi?.debugger;
  // tabId -> { timer, pointer: {x, y} }
  const attached = new Map();
  // tabId -> time until which page events are used (the person cancelled the bar).
  const refused = new Map();
  // tabId -> acting inputs sent so far. Kept apart from `attached` so a detach (the
  // person cancelling the bar mid-action) never resets it: the engine compares it
  // before and after a step and must never replay a step that already acted.
  const acted = new Map();
  let listening = false;

  function listen() {
    if (listening || !debuggerApi?.onDetach?.addListener) return;
    listening = true;
    debuggerApi.onDetach.addListener((source, reason) => {
      const tabId = source?.tabId;
      if (!Number.isInteger(tabId)) return;
      const entry = attached.get(tabId);
      if (entry?.timer) clearTimer(entry.timer);
      attached.delete(tabId);
      if (reason === 'canceled_by_user') refused.set(tabId, now() + timing.refusedForMs);
    });
  }

  function available() {
    return typeof debuggerApi?.attach === 'function' && typeof debuggerApi?.sendCommand === 'function';
  }

  function scheduleDetach(tabId) {
    const entry = attached.get(tabId);
    if (!entry) return;
    if (entry.timer) clearTimer(entry.timer);
    entry.timer = setTimer(() => { void detach(tabId); }, timing.idleDetachMs);
  }

  async function detach(tabId) {
    const entry = attached.get(tabId);
    if (!entry) return;
    if (entry.timer) clearTimer(entry.timer);
    attached.delete(tabId);
    await Promise.resolve(debuggerApi.detach({ tabId })).catch(() => {});
  }

  // Attach to one tab (the caller checked it is the agent's). False when Chrome refuses.
  async function ensure(tabId) {
    if (!available() || !Number.isInteger(tabId)) return false;
    listen();
    const until = refused.get(tabId);
    if (until && until > now()) return false;
    if (until) refused.delete(tabId);
    if (attached.has(tabId)) {
      scheduleDetach(tabId);
      return true;
    }
    try {
      await debuggerApi.attach({ tabId }, PROTOCOL_VERSION);
    } catch {
      return false;
    }
    attached.set(tabId, { timer: null, pointer: null, fresh: true });
    scheduleDetach(tabId);
    return true;
  }

  // Each command pushes the idle detach back, so a long typing never loses the debugger
  // halfway (DEL-2348 review: the bar used to go at 10 s, mid-text). Input that acts on
  // the page (a press, a key, text, a wheel notch) is counted, so the engine knows
  // whether anything went out before a failure. It is counted before the command is
  // sent: an input that may have reached the page counts as acted.
  async function send(tabId, method, params) {
    scheduleDetach(tabId);
    if (ACTING.has(method) && params?.type !== 'mouseMoved') acted.set(tabId, (acted.get(tabId) ?? 0) + 1);
    return await debuggerApi.sendCommand({ tabId }, method, params);
  }

  // How many acting inputs went to this tab so far (compare before and after a step).
  function actedCount(tabId) {
    return acted.get(tabId) ?? 0;
  }

  // True once, right after a new attach: Chrome shows its bar then, and the page's
  // viewport may still be resizing.
  function takeFreshAttach(tabId) {
    const entry = attached.get(tabId);
    if (!entry?.fresh) return false;
    entry.fresh = false;
    return true;
  }

  async function mouse(tabId, type, point, extra = {}) {
    await send(tabId, 'Input.dispatchMouseEvent', { type, x: point.x, y: point.y, ...extra });
  }

  // A click where a person clicks: along a short path, a dwell, press, hold, release.
  async function click(tabId, point) {
    const entry = attached.get(tabId);
    const from = entry?.pointer || { x: point.x - 80 + between(random, 0, 40), y: point.y - 60 + between(random, 0, 30) };
    for (const step of pointerPath(from, point, timing.pathSteps, random)) {
      await mouse(tabId, 'mouseMoved', step, { button: 'none', buttons: 0 });
      await sleep(timing.pathStepMs);
    }
    await sleep(between(random, timing.dwellMinMs, timing.dwellMaxMs));
    await mouse(tabId, 'mousePressed', point, { button: 'left', buttons: 1, clickCount: 1 });
    await sleep(between(random, timing.holdMinMs, timing.holdMaxMs));
    await mouse(tabId, 'mouseReleased', point, { button: 'left', buttons: 0, clickCount: 1 });
    if (entry) entry.pointer = { x: point.x, y: point.y };
    scheduleDetach(tabId);
  }

  // Text into the focused field, one character at a time (autocomplete fields react to
  // each), each a trusted keydown/input/keyup through Chrome's own text input. A line
  // break is inserted as text, never pressed as Enter: Enter would submit a form or send
  // a chat message, which a fill was never approved for (DEL-2348 review).
  async function type(tabId, text) {
    for (const char of Array.from(String(text))) {
      if (char === '\n' || char === '\r') {
        await send(tabId, 'Input.insertText', { text: '\n' });
      } else {
        await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char, unmodifiedText: char });
        await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: char });
      }
      await sleep(between(random, timing.charMinMs, timing.charMaxMs));
    }
    scheduleDetach(tabId);
  }

  // A long text goes in as one trusted text input (a paste-like insert): typing 2 000
  // characters one by one would take minutes.
  async function insert(tabId, text) {
    await send(tabId, 'Input.insertText', { text: String(text) });
    scheduleDetach(tabId);
  }

  // Select the field's text before typing over it (⌘A / Ctrl+A, as Chrome's command).
  async function selectAll(tabId) {
    const base = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 };
    await send(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, commands: ['selectAll'] });
    await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async function key(tabId, name, { shift = false } = {}) {
    const spec = TRUSTED_KEYS[name];
    if (!spec) throw new Error(`unknown key ${name}`);
    const base = {
      key: spec.key, code: spec.code,
      windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
      modifiers: shift ? SHIFT_MODIFIER : 0
    };
    await send(tabId, 'Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) });
    await sleep(between(random, timing.holdMinMs, timing.holdMaxMs));
    await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    scheduleDetach(tabId);
  }

  // The wheel over a point, in notches, as a trackpad or a mouse scrolls.
  async function wheel(tabId, point, deltaY) {
    const notches = Math.max(1, Math.round(Math.abs(deltaY) / timing.wheelStepPx));
    const per = deltaY / notches;
    await mouse(tabId, 'mouseMoved', point, { button: 'none', buttons: 0 });
    for (let index = 0; index < notches; index += 1) {
      await mouse(tabId, 'mouseWheel', point, { deltaX: 0, deltaY: per });
      await sleep(timing.wheelStepMs);
    }
    scheduleDetach(tabId);
  }

  function isAttached(tabId) {
    return attached.has(tabId);
  }

  // The connection went away (Déconnecter, replaced): Chrome's bar goes at once.
  async function detachAll() {
    await Promise.all([...attached.keys()].map(detach));
  }

  return { available, ensure, click, type, insert, selectAll, key, wheel, detachAll, isAttached, actedCount, takeFreshAttach };
}
