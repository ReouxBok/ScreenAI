// browser-engine.js — The browser engine behind the « Limova » connection (DEL-2348).
//
// The engine comes from Limova Team's Chrome work (TEAM-724, TEAM-726, TEAM-751); only
// what « Limova » uses is here. One engine, one scope per product
// (`engine.forProduct(product)`). A product scope:
// - owns one Chrome tab group (« Limova », orange) and only touches tabs inside it;
//   any other tab answers `not_in_group`. Tabs it opens, and tabs an action opens, are
//   moved into the group;
// - runs every `browser.*` tool of docs/browser-device-protocol.md with its exact args,
//   data and error codes;
// - reads and acts through the injected page functions (page-snapshot.js,
//   page-actions.js), which keep the element map in the extension's isolated world;
// - never stores what it reads: page text, element names, screenshots and field values
//   live in memory until the answer is sent.
//
// `browser.v2` (TEAM-726): every page-changing tool takes `include_page: true` and
// answers `data.page` (read_page's data, read once the page settled), and
// `browser.batch` runs up to 20 fill/select/check/click steps on one snapshot, all
// checked before the first one runs. Waits follow the tab's events and DOM quiet
// rather than fixed delays; a navigation still gets at most 20 s.
//
// Nothing types into a sensitive field: `browser.fill` and `browser.batch` refuse them.
//
// Approvals and autonomy are not decided here (see team-controller.js). For actions the
// engine splits the work in two: `prepareAction` checks everything and reads the live
// element (so the controller can judge risk and ask the person), then `executeAction`
// acts and verifies what happened.
//
// TEAM-751 (`browser.v2+keys`, `+upload`, `+frames`):
// - `browser.press_key` presses one of PRESS_KEYS on an element (or the focused one),
//   with the default action emulated in the page (page-actions.js); a batch takes `key`
//   steps too;
// - `browser.upload` puts chat attachments (inline base64, 5 MiB in all) into a file
//   input or drops them on a drop area; files from the Mac (`source: "mac"`) answer
//   `unsupported`. The bytes live in this call's memory
//   until the answer is sent: never stored, never logged, never in an answer;
// - read_page reads child frames too: frame-tree.js decides which and names them
//   (`fr1`, `fr2`… per snapshot), each frame keeps its own map in its isolated world,
//   and an action on `fr2.e5` runs in that frame's document only (chrome.scripting
//   `documentIds`), so a frame that navigated answers `stale_snapshot`.
//
// Before each action on an element, a visible pointer glides to it at a human pace
// (page-cursor.js, agent-cursor.js); it only delays the action and is never in a capture.
// A tab that joins the group is announced (`onAgentTab`), so Charly lets go of it.
//
// `renderCapture(dataUrl, {viewportWidth, viewportHeight, masks, markers})` is injected
// (background.js's renderSilentVisualCapture) to avoid a circular import.

import { blockedHostSuffixes, classifyUrl, domainOf, safeFavicon, safeUrl } from './products.js';
import {
  ACTIVATING_KEYS, classifyAction, classifyKey, PRESS_KEYS, riskHint, strictestOf, targetMatches
} from './risk.js';
import { inspectPageElement, pageReadiness, pageSnapshot, preparePageCapture, probeFrame } from './page-snapshot.js';
import { collectPageVerification, dismissPopup, performPageAction, probeFocus, scrollPage, scrollReadback } from './page-actions.js';
import { hideAgentCursor, presentAgentAction } from './page-cursor.js';
import { trustedFollowUp } from './page-trusted.js';
import { createTrustedInput } from './trusted-input.js';
import { AGENT_CURSOR_TIMING, betweenStepsTime, typingTime } from './agent-cursor.js';
import { buildFrameTree, frameTextHeader, parseElementId, publicFrames } from './frame-tree.js';

const GROUPS_SESSION_KEY = 'limova_tab_groups_v1';
// DEL-2348 (live test): the agent works in a Chrome window of its own, never in the
// person's window (their mail tab stays in front). The window is normal and visible (a
// minimised window would be slowed down like a hidden tab), opened without taking the
// focus, and reused. The agent keeps at most AGENT_TABS_MAX of the tabs it opened; the
// others, and any left unused for AGENT_TAB_IDLE_MS, close when it opens a new one. A tab
// the person handed over (request_tab) is never closed.
const WINDOWS_SESSION_KEY = 'limova_agent_windows_v1';
// The tabs the agent opened (tab id -> last use), kept across service-worker restarts so
// the AGENT_TABS_MAX cap still holds after Chrome put the worker to sleep (DEL-2348).
const AGENT_TABS_SESSION_KEY = 'limova_agent_tabs_v1';
const AGENT_TABS_MAX = 3;
// The tabs the person handed over (request_tab): theirs, in their own window. They are
// never pruned, closed, moved into another window or adopted with the agent's window,
// and stay usable even when the agent's group lives elsewhere (DEL-2348 review).
const HANDED_TABS_SESSION_KEY = 'limova_handed_tabs_v1';
// DEL-2348 (anti-bot pace): a person does not scroll ten times in a row.
export const SCROLL_BURST = Object.freeze({ max: 3, windowMs: 10_000 });
const BLANK_TAB_URL = /^(?:chrome:\/\/newtab\/?|about:blank)$/;
const isBlankTab = tab => BLANK_TAB_URL.test(String(tab?.pendingUrl || tab?.url || ''));
const AGENT_TAB_IDLE_MS = 15 * 60_000;
const SCREENSHOT_MAX_BASE64 = 1_500_000;
const EXECUTE_RETRY_PAUSES_MS = [200, 600, 1200];
const NAVIGATION_SETTLE_MAX_MS = 20_000;
// Verification polls the page instead of sleeping a fixed time (TEAM-726): it ends as
// soon as the DOM has been quiet for VERIFY_QUIET_MS, after at least VERIFY_MIN_MS, and
// never later than VERIFY_MAX_MS (a navigation still gets its 20 s).
const VERIFY_FIRST_CHECK_MS = 120;
const VERIFY_POLL_MS = 100;
const VERIFY_MIN_MS = 350;
// DEL-2348: a page that keeps animating is not answering; 1.5 s is enough to see it react.
export const VERIFY_MAX_MS = 1_500;
const VERIFY_QUIET_MS = 300;
// DEL-2348 (navigation): when nothing moved yet, Charly looks again at 250, 450 and
// 700 ms (background.js); a region the page marks busy (results loading) is waited for
// up to VERIFY_BUSY_MAX_MS.
const VERIFY_RECHECK_MS = [250, 450, 700];
const VERIFY_BUSY_MAX_MS = 6_000;
const LOAD_POLL_FALLBACK_MS = 500;
const BATCH_NAVIGATION_PEEK_MS = 120;
export const BATCH_MAX_STEPS = 20;
const BATCH_ACTIONS = ['fill', 'select', 'check', 'click', 'key'];
// `browser.upload` (TEAM-751).
const UPLOAD_MAX_FILES = 10;
// 5 MiB in all: the call's base64 must stay under Redis' 8 MB pub/sub soft limit.
export const UPLOAD_MAX_INLINE_BYTES = 5 * 1024 * 1024;
const ELEMENT_ID_HELP = 'element_id must look like e12 (or fr2.e12 in a frame)';
const OPEN_TAB_WAIT_MS = 10_000;
// DEL-2348: downloads an action starts are reported in its verification (never the file's
// contents): at most DOWNLOADS_MAX, names cut, and a download still running is awaited
// for DOWNLOAD_SETTLE_MAX_MS at most.
const DOWNLOADS_MAX = 5;
const DOWNLOAD_NAME_MAX = 120;
// The longest extension kept when a name is cut (« .xlsx », « .tar.gz » is cut to « .gz »).
const DOWNLOAD_EXTENSION_MAX = 10;
const DOWNLOAD_SETTLE_MAX_MS = 3_000;
const DOWNLOAD_SETTLE_POLL_MS = 100;
const DOWNLOAD_STATES = ['in_progress', 'complete', 'interrupted'];
// DEL-2348: after a navigation, how long to wait for a single-page app to show its
// controls instead of its loading screen, and how often to look.
const USABLE_MAX_MS = 6_000;
const USABLE_POLL_MS = 300;
const USABLE_TEXT_DRIFT = 50;
const TEXT_LIMITS = { min: 500, max: 20000, fallback: 8000 };
// `include_page` reads a shorter page by default (TEAM-726).
const INCLUDED_TEXT_LIMITS = { min: 500, max: 20000, fallback: 4000 };
const ELEMENT_LIMITS = { min: 1, max: 400, fallback: 200 };

const HINT_LIMITS = { input_type: 30, input_name: 100, autocomplete: 60, testid: 100, id_attr: 100, href_path: 500, landmark: 60 };

// Keep only the descriptor fields of an element (label, placeholder, nearby text, hints),
// cut to their limits. Never a value.
function descriptorFieldsOf(item) {
  const out = {};
  for (const [key, max] of [['label', 200], ['placeholder', 200], ['nearby', 300]]) {
    if (typeof item?.[key] === 'string' && item[key]) out[key] = item[key].slice(0, max);
  }
  if (item?.hints && typeof item.hints === 'object') {
    const hints = {};
    for (const [key, max] of Object.entries(HINT_LIMITS)) {
      if (typeof item.hints[key] === 'string' && item.hints[key]) hints[key] = item.hints[key].slice(0, max);
    }
    if (Object.keys(hints).length) out.hints = hints;
  }
  return out;
}

export function toolError(code, message) {
  return { ok: false, error: { code, message: message || code } };
}

function ok(data) {
  return { ok: true, data };
}

function isTabId(value) {
  return Number.isInteger(value) && value >= 0;
}

function boundedInt(value, { min, max, fallback }) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function isCancelled(signal) {
  return Boolean(signal?.aborted);
}

// DEL-2348: a wait that « Stop » ends at once.
function untilStopped(wait, signal) {
  if (typeof signal?.addEventListener !== 'function') return wait;
  if (signal.aborted) return Promise.resolve();
  let onAbort;
  const stopped = new Promise(resolve => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([wait, stopped]).finally(() => signal.removeEventListener('abort', onAbort));
}

function originOf(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The bytes a standard base64 string holds, or -1 when it is not standard base64
 * (TEAM-751: checked before anything reaches the page, without decoding it).
 * @param {string} data
 * @returns {number}
 */
export function base64ByteLength(data) {
  if (typeof data !== 'string' || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return -1;
  if (!data.length) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/**
 * Does a file input's `accept` let this file in? By extension (`.pdf`), MIME type
 * (`application/pdf`) or MIME family (`image/*`), as the file dialog filters them.
 * @param {string} accept the attribute as written ('' accepts everything)
 * @param {{name: string, mime?: string}} file
 * @returns {boolean}
 */
export function acceptAllows(accept, file) {
  const tokens = String(accept || '').split(',').map(token => token.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return true;
  const name = String(file?.name || '').toLowerCase();
  const mime = String(file?.mime || '').toLowerCase().split(';')[0].trim();
  return tokens.some(token => {
    if (token.startsWith('.')) return name.endsWith(token);
    if (token.endsWith('/*')) return Boolean(mime) && mime.startsWith(token.slice(0, -1));
    return Boolean(mime) && mime === token;
  });
}

/**
 * Check the `files` of a `browser.upload` before touching the page.
 * @param {unknown} files the call's `files`
 * @returns {{error: object}|{files: Array<{name: string, mime: string, size: number}>}} the
 *   files without their data (the data stays in the call's args)
 */
export function checkUploadFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > UPLOAD_MAX_FILES) {
    return { error: toolError('invalid_args', `files must hold 1 to ${UPLOAD_MAX_FILES} files`) };
  }
  let total = 0;
  const out = [];
  for (const [index, file] of files.entries()) {
    const fail = message => ({ error: toolError('invalid_args', `Fichier ${index + 1} : ${message}`) });
    if (!file || typeof file !== 'object' || Array.isArray(file)) return fail('a file must be an object');
    if (file.source === 'mac') {
      return { error: toolError('unsupported', 'Chrome cannot read the Mac’s folders: only Limova Desktop uploads a file from them. Use a chat attachment.') };
    }
    if (file.source !== 'inline') return fail('source must be inline');
    if (typeof file.name !== 'string' || !file.name.trim() || file.name.length > 200 || /[\/\\]/.test(file.name)) return fail('name must be a file name of at most 200 characters');
    if (file.mime !== undefined && file.mime !== null && (typeof file.mime !== 'string' || file.mime.length > 120)) return fail('mime must be at most 120 characters');
    if (!Number.isInteger(file.size) || file.size < 0) return fail('size must be a number of bytes');
    const bytes = base64ByteLength(file.data);
    if (bytes < 0) return fail('data must be standard base64');
    if (bytes !== file.size) return fail('size does not match data');
    total += bytes;
    if (total > UPLOAD_MAX_INLINE_BYTES) return { error: toolError('too_large', 'At most 5 MiB of files per call.') };
    out.push({ name: file.name, mime: typeof file.mime === 'string' ? file.mime : '', size: bytes });
  }
  return { files: out };
}

/**
 * @param {object} deps
 * @param {object} [deps.chromeApi] chrome.* (tabs, tabGroups, windows, scripting, storage)
 * @param {Function} deps.renderCapture background.js renderSilentVisualCapture
 * @param {object} [deps.trustedInput] DEL-2348: a person's input through chrome.debugger
 *   (trusted-input.js); without the `debugger` permission it is unavailable
 * @param {object} [deps.scrollBurst] DEL-2348: at most `max` scrolls per `windowMs` on one tab
 * @param {Function} [deps.onAgentTab] DEL-2348: told (tabId, productId) when a tab joins
 *   the group, so Charly lets go of it
 */
export function createBrowserEngine({
  chromeApi = globalThis.chrome,
  renderCapture,
  onAgentTab = () => {},
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  random = Math.random,
  trustedInput = createTrustedInput({ chromeApi, sleep, now, random }),
  scrollBurst = SCROLL_BURST
} = {}) {
  const groupIds = new Map();
  let groupsLoaded = null;
  // product id -> Chrome window id of the agent's own window; tab id -> last use, for the
  // tabs the agent opened itself.
  const windowIds = new Map();
  let windowsLoaded = null;
  const agentTabs = new Map();
  let agentTabsLoaded = null;
  // tab id -> product id, for the tabs the person handed over.
  const handedTabs = new Map();
  let handedLoaded = null;

  function loadHandedTabs() {
    if (!handedLoaded) {
      handedLoaded = Promise.resolve(chromeApi.storage?.session?.get(HANDED_TABS_SESSION_KEY))
        .then(data => {
          const saved = data?.[HANDED_TABS_SESSION_KEY];
          if (saved && typeof saved === 'object') {
            for (const [id, productId] of Object.entries(saved)) {
              const tabId = Number(id);
              if (Number.isInteger(tabId) && typeof productId === 'string' && !handedTabs.has(tabId)) handedTabs.set(tabId, productId);
            }
          }
        })
        .catch(() => {});
    }
    return handedLoaded;
  }

  async function saveHandedTabs() {
    await Promise.resolve(chromeApi.storage?.session?.set({ [HANDED_TABS_SESSION_KEY]: Object.fromEntries(handedTabs) })).catch(() => {});
  }

  // A handed tab the person closed is forgotten at once.
  chromeApi.tabs?.onRemoved?.addListener?.(tabId => {
    if (handedTabs.delete(tabId)) void saveHandedTabs();
  });

  async function isHandedTab(tabId, productIds = null) {
    await loadHandedTabs();
    const owner = handedTabs.get(tabId);
    return owner !== undefined && (!productIds || productIds.includes(owner));
  }
  // A random start, so snapshot ids from before a service-worker restart never collide.
  let snapshotCounter = 1000 + Math.floor(random() * 9000);

  function loadAgentTabs() {
    if (!agentTabsLoaded) {
      agentTabsLoaded = Promise.resolve(chromeApi.storage?.session?.get(AGENT_TABS_SESSION_KEY))
        .then(data => {
          const saved = data?.[AGENT_TABS_SESSION_KEY];
          if (saved && typeof saved === 'object') {
            for (const [id, usedAt] of Object.entries(saved)) {
              const tabId = Number(id);
              if (Number.isInteger(tabId) && Number.isFinite(usedAt) && !agentTabs.has(tabId)) agentTabs.set(tabId, usedAt);
            }
          }
        })
        .catch(() => {});
    }
    return agentTabsLoaded;
  }

  async function saveAgentTabs() {
    await Promise.resolve(chromeApi.storage?.session?.set({ [AGENT_TABS_SESSION_KEY]: Object.fromEntries(agentTabs) })).catch(() => {});
  }

  function loadGroups() {
    if (!groupsLoaded) {
      groupsLoaded = Promise.resolve(chromeApi.storage?.session?.get(GROUPS_SESSION_KEY))
        .then(data => {
          const saved = data?.[GROUPS_SESSION_KEY];
          if (saved && typeof saved === 'object') {
            for (const [productId, groupId] of Object.entries(saved)) {
              if (Number.isInteger(groupId) && !groupIds.has(productId)) groupIds.set(productId, groupId);
            }
          }
        })
        .catch(() => {});
    }
    return groupsLoaded;
  }

  async function saveGroups() {
    await chromeApi.storage?.session?.set({ [GROUPS_SESSION_KEY]: Object.fromEntries(groupIds) }).catch?.(() => {});
  }

  // DEL-2348: a tab of a product's group belongs to that agent; Charly does not follow
  // it. `productIds` limits the check to those products (the connected ones); with none,
  // nothing is read.
  async function isAgentTab(tabId, productIds = null) {
    if (!Number.isInteger(tabId)) return false;
    if (Array.isArray(productIds) && productIds.length === 0) return false;
    if (await isHandedTab(tabId, productIds)) return true;
    await loadGroups();
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    if (!Number.isInteger(tab?.groupId) || tab.groupId < 0) return false;
    return [...groupIds.entries()].some(([productId, groupId]) => groupId === tab.groupId && (!productIds || productIds.includes(productId)));
  }

  function announceAgentTab(tabId, productId) {
    try {
      onAgentTab(tabId, productId);
    } catch {
      // Charly's own bookkeeping never blocks the agent.
    }
  }

  // Run a page function in the top frame, or (TEAM-751) in one child frame's document.
  // `gone` says the frame's document no longer exists: the frame navigated or was
  // removed since the snapshot, so its ids are stale.
  async function execute(tabId, func, args, frame = null) {
    const target = !frame
      ? { tabId, frameIds: [0] }
      : frame.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame.frameId] };
    try {
      const results = await chromeApi.scripting.executeScript({ target, world: 'ISOLATED', func, args: [args] });
      const first = Array.isArray(results) ? results[0] : null;
      return { ok: true, result: first?.result ?? null, documentId: first?.documentId ?? null };
    } catch (error) {
      const message = String(error?.message || '');
      return { ok: false, message, gone: Boolean(frame) && /No document with id|No frame with id|Frame with ID/i.test(message) };
    }
  }

  // TEAM-751: every frame's own account of where it sits, then the frame tree.
  async function readFrameTree(tab) {
    const frames = await Promise.resolve(chromeApi.webNavigation?.getAllFrames?.({ tabId: tab.id })).catch(() => null);
    if (!Array.isArray(frames) || !frames.some(frame => frame?.frameId !== 0)) return [];
    let results;
    try {
      results = await chromeApi.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'ISOLATED',
        func: probeFrame,
        args: [{ blockedHosts: blockedHostSuffixes() }]
      });
    } catch {
      return [];
    }
    const probes = new Map();
    for (const item of results || []) {
      if (Number.isInteger(item?.frameId) && item.result?.ok) probes.set(item.frameId, { ...item.result, documentId: item.documentId || null });
    }
    return buildFrameTree({ frames, probes, classify: url => classifyUrl(url), topOrigin: originOf(tab.url || '') || '' });
  }

  function forProduct(product) {
    const productKey = product.id;
    // tab id -> {id, frames} of the latest snapshot read by this product; `frames` maps
    // each frame id of that snapshot (`fr2`) to its Chrome frame and document (TEAM-751).
    const latestSnapshots = new Map();
    const knownSnapshot = tabId => latestSnapshots.get(tabId)?.id;

    // Inject once; if the page was still loading (the frame was being replaced),
    // wait for it to settle and try once more.
    // A page can replace its document just after it loaded (a bot check that reloads, a
    // client redirect): the script then runs nowhere and comes back empty. Wait for the
    // new document and try again, a few times (DEL-2348, live test on Air France).
    async function executeWhenReady(tabId, func, args, signal) {
      let run = await execute(tabId, func, args);
      for (const pauseMs of EXECUTE_RETRY_PAUSES_MS) {
        if (run.ok && run.result !== null && run.result !== undefined) return run;
        if (signal?.aborted) return run;
        await waitForLoad(tabId, 5_000, signal);
        await new Promise(resolve => setTimeout(resolve, pauseMs));
        run = await execute(tabId, func, args);
      }
      return run;
    }

    async function currentGroupId() {
      await loadGroups();
      const groupId = groupIds.get(productKey);
      if (!Number.isInteger(groupId)) return null;
      try {
        await chromeApi.tabGroups.get(groupId);
        return groupId;
      } catch {
        groupIds.delete(productKey);
        await saveGroups();
        return null;
      }
    }

    // DEL-2348: the visible pointer before an action. It only delays the action (at most
    // presentTimeoutMs) and never changes or blocks it.
    async function presentAction(tabId, frame, { elementId, snapshotId, action, value }, signal) {
      if (!elementId) return;
      const shown = execute(tabId, presentAgentAction, {
        productKey,
        snapshotId,
        elementId,
        action,
        typingMs: action === 'fill' ? typingTime(String(value ?? '').length) : 0,
        color: product.color,
        timing: AGENT_CURSOR_TIMING
      }, frame).catch(() => null);
      await untilStopped(Promise.race([shown, sleep(AGENT_CURSOR_TIMING.presentTimeoutMs)]), signal);
    }

    // « Stop » after the pointer showed: it leaves the page at once, the action never runs.
    async function stopAfterPointer(tabId, frame) {
      await execute(tabId, hideAgentCursor, {}, frame).catch(() => null);
      return toolError('paused', 'Stopped.');
    }

    // DEL-2348 (trusted input): run one action as a person's input when Chrome lets the
    // debugger in (the top frame of the agent's own tab), else as page events. The page
    // first checks the element exactly as for page events and says where it is; Chrome
    // then clicks, types or presses there. `input` says which way it ran.
    const TRUSTED_ACTIONS = new Set(['click', 'download', 'fill', 'key']);
    const SCROLL_SETTLE_MS = 120;
    const INSERT_FROM_CHARS = 200;
    const TRUSTED_ATTACH_SETTLE_MS = 300;

    async function performStep(tab, options, frame) {
      const synthetic = async () => ({ ...(await execute(tab.id, performPageAction, options, frame)), input: 'synthetic' });
      const eligible = !frame && TRUSTED_ACTIONS.has(options.action) && trustedInput?.available?.()
        && await isAgentTab(tab.id, [productKey]);
      if (!eligible || !(await trustedInput.ensure(tab.id))) return synthetic();
      // Chrome shows its bar right after a new attach: the viewport may still shrink, so
      // the page is located once it settled (DEL-2348 review).
      if (trustedInput.takeFreshAttach?.(tab.id)) await sleep(TRUSTED_ATTACH_SETTLE_MS);
      const located = await execute(tab.id, performPageAction, { ...options, locate: true }, frame);
      // An error, or the page acted with its own events (a checkbox behind its box).
      if (!located.ok || !located.result?.ok || !located.result.locate) return { ...located, input: 'synthetic' };
      const point = await toScreenPoint(tab.id, located.result.locate);
      const sentBefore = trustedInput.actedCount?.(tab.id) ?? 0;
      try {
        if (options.action === 'key') {
          await trustedInput.key(tab.id, options.key, { shift: options.shift === true });
        } else {
          await trustedInput.click(tab.id, point);
          if (options.action === 'fill') {
            // A one-line field never gets a line break (no Enter, no submission); a
            // multi-line text goes in as text.
            const text = typeof located.result.text === 'string' ? located.result.text : String(options.value ?? '');
            if (located.result.replace) await trustedInput.selectAll(tab.id);
            if (!text && located.result.replace) await trustedInput.key(tab.id, 'Backspace');
            else if (text.length > INSERT_FROM_CHARS || (located.result.multiline && /\n/.test(text))) await trustedInput.insert(tab.id, text);
            else if (text) await trustedInput.type(tab.id, text);
          }
        }
      } catch {
        // The debugger left in the middle (the person cancelled the bar). Nothing went
        // out yet: the page events do the action. Something did: running it again would
        // click or type twice, so the agent reads the page first.
        if ((trustedInput.actedCount?.(tab.id) ?? 0) === sentBefore) return synthetic();
        return { ok: true, documentId: located.documentId, input: 'trusted', result: { ok: false, code: 'partial_action', message: 'The action stopped after part of it ran. Read the page before trying again.' } };
      }
      const follow = await execute(tab.id, trustedFollowUp, { fill: options.action === 'fill' }, frame);
      const facts = follow.ok && follow.result?.ok ? follow.result : {};
      return {
        ok: true,
        documentId: located.documentId,
        input: 'trusted',
        result: {
          ok: true,
          field_state: facts.field_state ?? located.result.field_state ?? null,
          ...(options.action === 'fill' && facts.kept === false ? { input_kept: false } : {}),
          ...(options.action === 'key' ? { focused: facts.focused ?? null, cancelled: false } : {})
        }
      };
    }

    // The page gives CSS pixels; Chrome's input wants them at the tab's zoom.
    async function toScreenPoint(tabId, point) {
      const zoom = await Promise.resolve(chromeApi.tabs?.getZoom?.(tabId)).catch(() => 1);
      const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
      return factor === 1 ? point : { x: Math.round(point.x * factor), y: Math.round(point.y * factor) };
    }

    async function setGroupTitle(busy) {
      const groupId = await currentGroupId();
      if (groupId === null) return;
      await chromeApi.tabGroups.update(groupId, {
        title: busy ? product.groupBusyTitle : product.groupTitle,
        color: product.groupColor
      }).catch(() => {});
    }

    async function addToGroup(tabId, busy = false) {
      const groupId = await currentGroupId();
      if (groupId !== null) {
        await chromeApi.tabs.group({ groupId, tabIds: [tabId] });
        announceAgentTab(tabId, productKey);
        return groupId;
      }
      const tab = await chromeApi.tabs.get(tabId);
      const created = await chromeApi.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      groupIds.set(productKey, created);
      await saveGroups();
      await chromeApi.tabGroups.update(created, {
        title: busy ? product.groupBusyTitle : product.groupTitle,
        color: product.groupColor,
        collapsed: false
      }).catch(() => {});
      announceAgentTab(tabId, productKey);
      return created;
    }

    function toTab(tab) {
      const url = tab?.url || tab?.pendingUrl || '';
      return {
        tab_id: tab.id,
        url: safeUrl(url),
        domain: domainOf(url),
        title: String(tab.title || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        favicon_url: safeFavicon(tab.favIconUrl),
        active: Boolean(tab.active),
        loading: tab.status === 'loading'
      };
    }

    // The tab, if it exists and is in this product's group.
    async function groupTab(tabId) {
      if (!isTabId(tabId)) return { error: toolError('invalid_args', 'tab_id must be a tab number') };
      let tab;
      try {
        tab = await chromeApi.tabs.get(tabId);
      } catch {
        return { error: toolError('tab_not_found', 'This tab was closed.') };
      }
      const groupId = await currentGroupId();
      const handed = await isHandedTab(tab.id, [productKey]);
      if (!handed && (groupId === null || tab.groupId !== groupId)) {
        return { error: toolError('not_in_group', `This tab is not in the ${product.groupTitle} tab group.`) };
      }
      await loadAgentTabs();
      if (agentTabs.has(tab.id)) {
        agentTabs.set(tab.id, now());
        await saveAgentTabs();
      }
      return { tab };
    }

    function pageError(tab) {
      const verdict = classifyUrl(tab.url || tab.pendingUrl || '');
      if (verdict.ok) return null;
      return toolError(verdict.code, verdict.code === 'blocked_site'
        ? 'Limova does not act on this site.'
        : 'Chrome does not let extensions read this page.');
    }

    // DEL-2348 (navigation): Chrome slows a hidden tab (no animation frames, no lazy
    // loading, throttled timers): a calendar never opens, results never arrive. The
    // agent's tab is shown in its own window before Limova reads it or acts on it.
    async function showTab(tab) {
      if (!tab || tab.active !== false) return tab;
      // Only in Limova's own window: a tab in the person's window (one they handed over)
      // is never brought to the front over what they are looking at (DEL-2348 review).
      const own = await agentWindowId();
      if (own === null || tab.windowId !== own) return tab;
      const shown = await chromeApi.tabs.update(tab.id, { active: true }).catch(() => null);
      return shown || tab;
    }

    function settled(tab) {
      // A new tab first reports `about:blank` as complete; wait for the real page.
      return Boolean(tab && tab.status !== 'loading' && !tab.pendingUrl && tab.url && tab.url !== 'about:blank');
    }

    // Wait for the tab to finish loading: woken by the tab's own onUpdated events,
    // with a slow poll as a fallback, capped at maxMs.
    async function waitForLoad(tabId, maxMs, signal) {
      const started = now();
      let wake = null;
      const listener = id => { if (id === tabId && wake) wake(); };
      chromeApi.tabs.onUpdated?.addListener?.(listener);
      try {
        let tab = null;
        while (now() - started < maxMs) {
          if (isCancelled(signal)) return tab;
          try {
            tab = await chromeApi.tabs.get(tabId);
          } catch {
            return null;
          }
          if (settled(tab)) return tab;
          await Promise.race([new Promise(resolve => { wake = resolve; }), sleep(LOAD_POLL_FALLBACK_MS)]);
          wake = null;
        }
        return tab;
      } finally {
        chromeApi.tabs.onUpdated?.removeListener?.(listener);
      }
    }

    // DEL-2348: a loaded tab may still show the app's loading screen. Wait until the
    // page has controls and they stop changing (two looks in a row), at most
    // USABLE_MAX_MS. False when the page is still loading at the end.
    async function waitUntilUsable(tabId, signal) {
      const started = now();
      let previous = null;
      while (now() - started < USABLE_MAX_MS) {
        if (isCancelled(signal)) return false;
        const run = await execute(tabId, pageReadiness, {});
        const look = run.ok && run.result?.ok ? run.result : null;
        if (!look) return true;
        // A JSON, text or image document has no controls to wait for.
        if (look.html === false && look.ready_state !== 'loading') return true;
        const steady = previous
          && previous.path === look.path
          && previous.interactive === look.interactive
          && Math.abs(previous.text - look.text) < USABLE_TEXT_DRIFT;
        if (steady && look.interactive > 0 && !look.busy && look.ready_state !== 'loading') return true;
        previous = look;
        await sleep(USABLE_POLL_MS);
      }
      return false;
    }

    async function agentWindowId() {
      if (!windowsLoaded) {
        windowsLoaded = Promise.resolve(chromeApi.storage?.session?.get(WINDOWS_SESSION_KEY))
          .then(data => {
            const saved = data?.[WINDOWS_SESSION_KEY];
            if (saved && typeof saved === 'object') {
              for (const [id, windowId] of Object.entries(saved)) if (Number.isInteger(windowId) && !windowIds.has(id)) windowIds.set(id, windowId);
            }
          })
          .catch(() => {});
      }
      await windowsLoaded;
      const known = windowIds.get(productKey);
      if (Number.isInteger(known)) {
        const window = await Promise.resolve(chromeApi.windows?.get?.(known)).catch(() => null);
        if (window?.id === known) return known;
        windowIds.delete(productKey);
      }
      // The window was forgotten (the extension reloaded and its session storage with it):
      // adopt a window that only holds the agent's tabs rather than open another one.
      const [adopted] = (await agentOnlyWindows()).sort((left, right) => right.lastUsed - left.lastUsed);
      if (!adopted) return null;
      windowIds.set(productKey, adopted.windowId);
      await Promise.resolve(chromeApi.storage?.session?.set({ [WINDOWS_SESSION_KEY]: Object.fromEntries(windowIds) })).catch(() => {});
      return adopted.windowId;
    }

    // The agent's tab groups (by title and colour) in every window, and the windows that
    // hold nothing else (blank tabs aside): Limova's own window, and any left over from
    // before the extension or its worker restarted (DEL-2348, live test: one stayed open
    // with 7 tabs). A group in the person's own window is never treated as the agent's.
    async function agentGroupIds() {
      // Without tabGroups.query (an older Chrome): the current group only, or « unknown ».
      if (typeof chromeApi.tabGroups?.query !== 'function') {
        const groupId = await currentGroupId();
        return groupId === null ? null : [await chromeApi.tabGroups.get(groupId).catch(() => ({ id: groupId, windowId: windowIds.get(productKey) }))];
      }
      const groups = await Promise.resolve(chromeApi.tabGroups.query({ color: product.groupColor })).catch(() => []);
      return (groups || []).filter(group => group.title === product.groupTitle || group.title === product.groupBusyTitle);
    }
    async function agentOnlyWindows() {
      const byWindow = new Map();
      for (const group of (await agentGroupIds()) || []) {
        if (!byWindow.has(group.windowId)) byWindow.set(group.windowId, new Set());
        byWindow.get(group.windowId).add(group.id);
      }
      const windows = [];
      for (const [windowId, groupSet] of byWindow) {
        const tabs = await Promise.resolve(chromeApi.tabs.query({ windowId })).catch(() => []);
        const own = (tabs || []).filter(tab => groupSet.has(tab.groupId));
        // A tab the agent just opened is not grouped yet: it is the agent's, not the person's.
        await loadHandedTabs();
        const others = (tabs || []).filter(tab => handedTabs.has(tab.id) || (!groupSet.has(tab.groupId) && !isBlankTab(tab) && !agentTabs.has(tab.id)));
        if (own.length && !others.length) {
          windows.push({ windowId, tabs: own, lastUsed: Math.max(...own.map(tab => Number(tab.lastAccessed) || 0)) });
        }
      }
      return windows;
    }

    // The agent's own window: the known one, else a new normal window opened behind the
    // person's (focused: false). Its first, empty tab is closed once a real tab is there.
    async function ownWindow() {
      const known = await agentWindowId();
      if (known !== null) return { id: known, placeholder: null };
      if (typeof chromeApi.windows?.create !== 'function') return null;
      const created = await Promise.resolve(chromeApi.windows.create({ focused: false, state: 'normal', type: 'normal' })).catch(() => null);
      if (!Number.isInteger(created?.id)) return null;
      windowIds.set(productKey, created.id);
      await chromeApi.storage?.session?.set({ [WINDOWS_SESSION_KEY]: Object.fromEntries(windowIds) }).catch?.(() => {});
      const placeholder = Array.isArray(created.tabs) && Number.isInteger(created.tabs[0]?.id) ? created.tabs[0].id : null;
      return { id: created.id, placeholder };
    }

    async function targetWindow() {
      const own = await ownWindow();
      const groupId = await currentGroupId();
      if (own) {
        // A group left in the person's window from before: start a new one in Limova's.
        if (groupId !== null) {
          const group = await chromeApi.tabGroups.get(groupId).catch(() => null);
          if (group?.windowId && group.windowId !== own.id) {
            groupIds.delete(productKey);
            await saveGroups();
          }
        }
        return own;
      }
      if (groupId !== null) {
        const group = await chromeApi.tabGroups.get(groupId).catch(() => null);
        if (group?.windowId) return { id: group.windowId, placeholder: null };
      }
      const window = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      return window?.id !== undefined ? { id: window.id, placeholder: null } : null;
    }

    async function targetWindowId() {
      return (await targetWindow())?.id;
    }

    // The tabs the agent opened beyond the newest AGENT_TABS_MAX, or unused for
    // AGENT_TAB_IDLE_MS, close (never `keep`, never a tab the person handed over).
    async function pruneAgentTabs(keep) {
      await loadAgentTabs();
      // Rebuilt from the agent's groups in every window that holds only them: a tab the
      // agent opened before the worker slept, or in a window left from before a reload,
      // still counts (a tab handed over with request_tab stays in the person's own window,
      // so it is never picked up here).
      for (const window of await agentOnlyWindows()) {
        for (const tab of window.tabs) {
          if (Number.isInteger(tab.id) && !agentTabs.has(tab.id) && !(await isHandedTab(tab.id))) agentTabs.set(tab.id, Number(tab.lastAccessed) || 0);
        }
      }
      const groups = await agentGroupIds();
      const ours = groups ? new Set(groups.map(group => group.id)) : null;
      const alive = [];
      for (const [tabId, usedAt] of agentTabs) {
        const tab = await chromeApi.tabs.get(tabId).catch(() => null);
        // The tab just opened is not grouped yet: it counts, and is never closed here.
        if (!tab || (ours && tabId !== keep && !ours.has(tab.groupId)) || await isHandedTab(tabId)) { agentTabs.delete(tabId); continue; }
        alive.push({ tabId, usedAt });
      }
      alive.sort((a, b) => b.usedAt - a.usedAt);
      const current = now();
      for (const [rank, item] of alive.entries()) {
        if (item.tabId === keep) continue;
        if (rank >= AGENT_TABS_MAX || current - item.usedAt >= AGENT_TAB_IDLE_MS) {
          await chromeApi.tabs.remove(item.tabId).catch(() => {});
          agentTabs.delete(item.tabId);
          latestSnapshots.delete(item.tabId);
        }
      }
      await saveAgentTabs();
    }

    // ---------------------------------------------------------------- read tools

    async function listTabs() {
      const groupId = await currentGroupId();
      const all = await chromeApi.tabs.query({});
      const inGroup = groupId === null ? [] : all.filter(tab => tab.groupId === groupId);
      return ok({
        group: { title: product.groupTitle, color: product.groupColor },
        tabs: inGroup.map(toTab),
        other_tabs: all.length - inGroup.length
      });
    }

    async function openTab(args, { signal, busy } = {}) {
      if (typeof args.url !== 'string') return toolError('invalid_args', 'url is required');
      if (args.active !== undefined && typeof args.active !== 'boolean') return toolError('invalid_args', 'active must be a boolean');
      const verdict = classifyUrl(args.url, { fromAgent: true });
      if (!verdict.ok) return toolError(verdict.code, verdict.code === 'invalid_args' ? 'Only http(s) URLs can be opened.' : 'Limova does not open this site.');
      const target = await targetWindow();
      const windowId = target?.id;
      // A link that is a file downloads instead of opening a page: report it too.
      const watch = watchNewTabs(null);
      try {
        const created = await chromeApi.tabs.create({
          url: verdict.url.href,
          // In Limova's own window the new tab is shown there (a hidden tab is slowed down).
          active: args.active === true || Boolean(target?.placeholder !== undefined && windowIds.get(productKey) === windowId),
          ...(windowId !== undefined ? { windowId } : {})
        });
        await loadAgentTabs();
        agentTabs.set(created.id, now());
        if (target?.placeholder) await chromeApi.tabs.remove(target.placeholder).catch(() => {});
        await pruneAgentTabs(created.id);
        // Chrome closes a tab opened only to download a file: report the file.
        const grouped = await addToGroup(created.id, busy).then(() => true, () => false);
        const alive = grouped || Boolean(await chromeApi.tabs.get(created.id).catch(() => null));
        if (!alive) {
          const downloads = await settledDownloads(watch, signal);
          if (isCancelled(signal)) return toolError('paused', 'Stopped.');
          if (!downloads.length) return toolError('tab_not_found', 'This tab was closed before it could be used.');
          return ok({
            tab: toTab(created),
            tab_closed: true,
            downloads,
            ...(watch.omitted ? { downloads_omitted: watch.omitted } : {})
          });
        }
        if (!grouped) await addToGroup(created.id, busy);
        const loaded = await waitForLoad(created.id, OPEN_TAB_WAIT_MS, signal);
        const usable = loaded && !pageError(loaded) ? await waitUntilUsable(created.id, signal) : true;
        const downloads = await settledDownloads(watch, signal);
        if (isCancelled(signal)) return toolError('paused', 'Stopped.');
        const fresh = await chromeApi.tabs.get(created.id).catch(() => loaded || created);
        return ok({
          tab: toTab(fresh || loaded || created),
          ...(usable ? {} : { loading: true }),
          ...(downloads.length ? { downloads } : {}),
          ...(watch.omitted ? { downloads_omitted: watch.omitted } : {})
        });
      } finally {
        watch.stop();
      }
    }

    // Give handed tabs back to the person: out of the agent's group, no longer the
    // agent's. On « Fermer », « Tout arrêter » and when the connection goes away.
    async function releaseHanded(tabIds) {
      await loadHandedTabs();
      for (const tabId of tabIds) {
        if (handedTabs.get(tabId) !== productKey) continue;
        handedTabs.delete(tabId);
        latestSnapshots.delete(tabId);
        await Promise.resolve(chromeApi.tabs.ungroup?.(tabId)).catch(() => {});
      }
      await saveHandedTabs();
    }

    async function releaseHandedTabs() {
      await loadHandedTabs();
      const mine = [...handedTabs].filter(([, owner]) => owner === productKey).map(([tabId]) => tabId);
      if (mine.length) await releaseHanded(mine);
    }

    async function closeTab(args) {
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return error;
      // The person's tab stays open: Limova only lets go of it.
      if (await isHandedTab(tab.id, [productKey])) {
        await releaseHanded([tab.id]);
        return ok({ closed: false, released: true });
      }
      await chromeApi.tabs.remove(tab.id).catch(() => {});
      latestSnapshots.delete(tab.id);
      return ok({ closed: true });
    }

    async function readPage(args, { signal } = {}) {
      const maxText = boundedInt(args.max_text_chars, TEXT_LIMITS);
      const maxElements = boundedInt(args.max_elements, ELEMENT_LIMITS);
      if (maxText === null) return toolError('invalid_args', 'max_text_chars must be 500 to 20000');
      if (maxElements === null) return toolError('invalid_args', 'max_elements must be 1 to 400');
      const checked = await groupTab(args.tab_id);
      if (checked.error) return checked.error;
      // Never map the outgoing document of a page that is still loading.
      const tab = checked.tab.status === 'loading'
        ? (await waitForLoad(checked.tab.id, NAVIGATION_SETTLE_MAX_MS, signal)) || checked.tab
        : checked.tab;
      const unavailable = pageError(tab);
      if (unavailable) return unavailable;
      await showTab(tab);
      const snapshotId = `s${snapshotCounter += 1}`;
      const run = await executeWhenReady(tab.id, pageSnapshot, { productKey, snapshotId, maxText, maxElements });
      if (!run.ok || !run.result) return toolError('page_unavailable', 'Chrome cannot read this page.');
      if (!run.result.ok) return toolError(run.result.code || 'page_unavailable', 'Chrome cannot read this page.');
      const raw = run.result;
      const elements = publicElements(raw, null);
      const forms = publicForms(raw, null);
      let text = String(raw.text || '');
      let textTruncated = Boolean(raw.text_truncated);
      let elementsTruncated = Boolean(raw.elements_truncated);
      const suspicious = (raw.suspicious || []).slice(0, 5).map(item => ({ kind: 'hidden_instructions', text: String(item.text || '').slice(0, 300) }));

      // TEAM-751: child frames, top first for the element and text budgets.
      const tree = await readFrameTree(tab);
      for (const entry of tree) {
        if (!entry.readable) continue;
        if (isCancelled(signal)) {
          entry.readable = false;
          entry.reason = 'page_unavailable';
          continue;
        }
        const header = frameTextHeader(entry);
        const textLeft = Math.max(0, maxText - text.length - header.length - 2);
        const frameRun = await execute(tab.id, pageSnapshot, {
          productKey, snapshotId, maxText: textLeft, maxElements: Math.max(0, maxElements - elements.length), frame: true
        }, entry);
        if (!frameRun.ok || !frameRun.result?.ok) {
          entry.readable = false;
          entry.reason = 'page_unavailable';
          continue;
        }
        const part = frameRun.result;
        const frameElements = publicElements(part, entry);
        entry.elements = frameElements.length;
        elements.push(...frameElements);
        forms.push(...publicForms(part, entry));
        if (part.elements_truncated) elementsTruncated = true;
        if (part.text_truncated) textTruncated = true;
        if (part.text) text += `\n${header}\n${part.text}`;
        for (const item of (part.suspicious || []).slice(0, 5)) {
          if (suspicious.length >= 10) break;
          suspicious.push({ kind: 'hidden_instructions', text: String(item.text || '').slice(0, 300), frame: entry.id });
        }
      }
      latestSnapshots.set(tab.id, {
        id: snapshotId,
        frames: new Map(tree.map(entry => [entry.id, {
          id: entry.id, frameId: entry.frameId, documentId: entry.documentId, origin: entry.origin,
          readable: entry.readable, reason: entry.reason || null
        }]))
      });
      const fresh = await chromeApi.tabs.get(tab.id).catch(() => tab);
      return ok({
        tab: toTab(fresh),
        snapshot_id: snapshotId,
        elements,
        forms,
        frames: publicFrames(tree),
        text: text.slice(0, maxText),
        text_truncated: textTruncated || text.length > maxText,
        elements_truncated: elementsTruncated,
        // DEL-2348 (navigation): an open dialog, whose controls come first, and a tab
        // Chrome hides (its page may not have rendered everything).
        ...(raw.surface ? { surface: { kind: 'dialog', name: String(raw.surface.name || '').slice(0, 80) } } : {}),
        ...(raw.visibility === 'hidden' ? { hidden_tab: true } : {}),
        // A robot check (captcha) only the person can get through, in Chrome (DEL-2348).
        ...(raw.blocked_by_site === 'captcha' ? { blocked_by_site: 'captcha' } : {}),
        suspicious
      });
    }

    // Whitelist: only these fields of a frame's elements leave the browser. A child
    // frame's ids, forms and elements carry its prefix (`fr2.e3`, TEAM-751).
    function publicElements(raw, frame) {
      const prefix = frame ? `${frame.id}.` : '';
      const formsById = new Map((raw.forms || []).map(form => [form.id, form]));
      return (raw.elements || []).map(item => {
        const entry = { id: `${prefix}${item.id}`, role: item.role, tag: item.tag };
        if (item.type) entry.type = item.type;
        entry.name = item.name;
        if (item.state) entry.state = item.state;
        if (typeof item.checked === 'boolean') entry.checked = item.checked;
        if (item.selected !== undefined && item.state !== 'sensitive') entry.selected = item.selected;
        if (Array.isArray(item.options) && item.state !== 'sensitive') entry.options = item.options;
        // browser.v2+upload: what a file field takes and how many files it holds.
        if (item.type === 'file') {
          entry.accept = typeof item.accept === 'string' ? item.accept.slice(0, 200) : '';
          entry.multiple = item.multiple === true;
          entry.files = Number.isInteger(item.files) ? item.files : 0;
        }
        if (item.form) entry.form = `${prefix}${item.form}`;
        if (item.href) entry.href = item.href;
        entry.in_viewport = Boolean(item.in_viewport) && (!frame || frame.in_viewport);
        if (item.disabled) entry.disabled = true;
        if (frame) entry.frame = frame.id;
        // DEL-2348: a name Limova made up for an unnamed control, and the controls the
        // last action revealed (a menu, a pop-up).
        if (item.generated_name === true) entry.generated_name = true;
        if (item.revealed === true) entry.revealed = true;
        // DEL-2348 (navigation): ARIA state (the chosen day, the current page, an open
        // menu, a pressed filter), the controls that change page, the page behind a dialog.
        if (item.is_selected === true) entry.is_selected = true;
        if (typeof item.current === 'string') entry.current = item.current.slice(0, 20);
        if (typeof item.expanded === 'boolean') entry.expanded = item.expanded;
        if (typeof item.pressed === 'boolean' || item.pressed === 'mixed') entry.pressed = item.pressed;
        if (entry.checked === undefined && (typeof item.checked === 'boolean' || item.checked === 'mixed')) entry.checked = item.checked;
        if (item.pagination === true) entry.pagination = true;
        if (item.behind === true) entry.behind = true;
        // DEL-2348: a search field (Enter runs a search, it sends nothing in the person's name).
        if (item.search === true) entry.search = true;
        // Label, placeholder, nearby text and hints help the agent tell elements apart.
        // Never a value.
        Object.assign(entry, descriptorFieldsOf(item));
        const hint = riskHint({ name: item.name, generated_name: item.generated_name === true, own_name: item.own_name, role: item.role, submits: item.submits, form: formsById.get(item.form) });
        if (hint) entry.risk_hint = hint;
        return entry;
      });
    }

    function publicForms(raw, frame) {
      const prefix = frame ? `${frame.id}.` : '';
      return (raw.forms || []).map(form => ({
        id: `${prefix}${form.id}`,
        method: form.method,
        action_origin: form.action_origin,
        external: Boolean(form.external),
        ...(form.is_search === true ? { search: true } : {})
      }));
    }

    // The frame an element id names in the latest snapshot of this tab, checked live:
    // still there, still the same document, not on a blocked site (TEAM-751).
    async function resolveFrame(tab, snapshotId, frameRef) {
      if (!frameRef) return { frame: null };
      const known = latestSnapshots.get(tab.id);
      if (!known || known.id !== snapshotId) return { error: toolError('stale_snapshot', 'These ids come from an older read. Read the page again.') };
      const entry = known.frames.get(frameRef);
      if (!entry) return { error: toolError('element_not_found', `No frame ${frameRef} in this snapshot.`) };
      if (!entry.readable) {
        return { error: entry.reason === 'blocked_site'
          ? toolError('blocked_site', 'Limova does not act in this frame’s site.')
          : toolError('element_not_found', `Frame ${frameRef} was not read.`) };
      }
      if (typeof chromeApi.webNavigation?.getFrame === 'function') {
        const live = await Promise.resolve(chromeApi.webNavigation.getFrame({ tabId: tab.id, frameId: entry.frameId })).catch(() => null);
        if (!live || (live.documentId && entry.documentId && live.documentId !== entry.documentId)) {
          return { error: toolError('stale_snapshot', 'This frame changed since the read. Read the page again.') };
        }
        if (classifyUrl(live.url || '').code === 'blocked_site') return { error: toolError('blocked_site', 'Limova does not act in this frame’s site.') };
      }
      return { frame: entry };
    }

    // Live facts about one element of the snapshot, in whatever frame it is.
    async function inspectElement(tab, snapshotId, elementId, { upload = false } = {}) {
      const parsed = parseElementId(elementId);
      if (!parsed) return { error: toolError('invalid_args', ELEMENT_ID_HELP) };
      const located = await resolveFrame(tab, snapshotId, parsed.frame);
      if (located.error) return located;
      const options = { productKey, snapshotId, elementId: parsed.local, upload };
      const run = located.frame
        ? await execute(tab.id, inspectPageElement, options, located.frame)
        : await executeWhenReady(tab.id, inspectPageElement, options);
      if (run.gone) return { error: toolError('stale_snapshot', 'This frame changed since the read. Read the page again.') };
      if (!run.ok || !run.result) return { error: toolError('page_unavailable', 'Chrome cannot read this page.') };
      if (!run.result.ok) {
        return { error: toolError(run.result.code, run.result.code === 'stale_snapshot' ? 'Read the page again.' : 'The element is gone, hidden or disabled.') };
      }
      const element = { ...run.result.element, page: run.result.page };
      if (located.frame) {
        // Risk reads the tab's page (a checkout page) and the frame's own page alike.
        element.frame_page = run.result.page;
        const top = parseTopPage(tab);
        if (top) element.page = top;
      }
      return { element, frame: located.frame, local: parsed.local };
    }

    function parseTopPage(tab) {
      try {
        const url = new URL(tab.url || '');
        return { origin: url.origin, path: url.pathname, title: String(tab.title || '').slice(0, 300) };
      } catch {
        return null;
      }
    }

    // The extension's reading of an action, on the tab's page and on the frame's.
    function localReading(read, element) {
      const readings = [read(element)];
      if (element?.frame_page) readings.push(read({ ...element, page: element.frame_page }));
      return strictestOf(readings);
    }

    async function screenshot(args) {
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return error;
      const unavailable = pageError(tab);
      if (unavailable) return unavailable;
      if (typeof renderCapture !== 'function') return toolError('unsupported', 'Screenshots are not available.');
      // captureVisibleTab only captures the visible tab of a window: bring it to the front.
      await chromeApi.windows.update(tab.windowId, { focused: true }).catch(() => {});
      await chromeApi.tabs.update(tab.id, { active: true }).catch(() => {});
      // DEL-2348: the agent's pointer leaves the page first, so the wait below also lets
      // the page paint it away (preparePageCapture hides it again, in case).
      await execute(tab.id, hideAgentCursor, {}).catch(() => null);
      // One frame for the window to come to the front before the capture.
      await sleep(150);
      const prep = await executeWhenReady(tab.id, preparePageCapture, { productKey });
      if (!prep.ok || !prep.result?.ok) return toolError('page_unavailable', 'Chrome cannot capture this page.');
      await addFrameGeometry(tab, prep.result);
      let capture = null;
      for (const quality of [55, 35]) {
        let dataUrl;
        try {
          dataUrl = await chromeApi.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality });
        } catch {
          return toolError('page_unavailable', 'Chrome cannot capture this page.');
        }
        capture = await renderCapture(dataUrl, prep.result).catch(() => null);
        dataUrl = null;
        if (capture?.data && capture.data.length <= SCREENSHOT_MAX_BASE64) break;
      }
      if (!capture?.data || capture.mimeType !== 'image/jpeg') return toolError('internal', 'The capture could not be prepared.');
      if (capture.data.length > SCREENSHOT_MAX_BASE64) return toolError('too_large', 'The capture is too large.');
      const fresh = await chromeApi.tabs.get(tab.id).catch(() => tab);
      return ok({ tab: toTab(fresh), image: { mime: 'image/jpeg', data: capture.data }, masked: Number(prep.result.maskedCount) || 0 });
    }

    // TEAM-751: the fields inside child frames are masked too, where the frame's place in
    // the tab is known (best effort: a frame Chrome does not let the extension script
    // keeps what it shows). Labels use the latest snapshot's frame ids (`#fr1.e3`).
    async function addFrameGeometry(tab, capture) {
      const tree = await readFrameTree(tab);
      if (!tree.length) return;
      const known = latestSnapshots.get(tab.id);
      const labelOf = new Map([...(known?.frames?.values() || [])].filter(entry => entry.documentId).map(entry => [entry.documentId, entry.id]));
      for (const entry of tree) {
        if (!entry.readable || !entry.offset || !entry.clip) continue;
        if (capture.masks.length >= 120) break;
        const label = labelOf.get(entry.documentId);
        const run = await execute(tab.id, preparePageCapture, { productKey, labelPrefix: label ? `${label}.` : '' }, entry);
        if (!run.ok || !run.result?.ok) continue;
        const place = box => {
          const left = Math.max(entry.clip.left, entry.offset.left + box.left);
          const top = Math.max(entry.clip.top, entry.offset.top + box.top);
          const right = Math.min(entry.clip.right, entry.offset.left + box.left + (box.width || 0));
          const bottom = Math.min(entry.clip.bottom, entry.offset.top + box.top + (box.height || 0));
          return right > left && bottom > top ? { left, top, width: right - left, height: bottom - top } : null;
        };
        for (const mask of run.result.masks || []) {
          const placed = place(mask);
          if (placed && capture.masks.length < 120) capture.masks.push(placed);
        }
        if (label) {
          for (const marker of run.result.markers || []) {
            const left = entry.offset.left + marker.left;
            const top = entry.offset.top + marker.top;
            if (left < entry.clip.left || top < entry.clip.top - 14 || left > entry.clip.right || top > entry.clip.bottom) continue;
            if (capture.markers.length < 80) capture.markers.push({ ...marker, left, top });
          }
        }
      }
      capture.maskedCount = capture.masks.length;
      capture.markerCount = capture.markers.length;
    }

    // ---------------------------------------------------------------- verification

    // DEL-2348: also the downloads that start while the action runs. A download item has
    // no tab id, so the window of the action is what ties it to the action; downloads
    // made by another extension are left out.
    function watchNewTabs(openerTabId) {
      const opened = [];
      const downloads = new Map();
      const watch = { opened, downloads, omitted: 0 };
      const listener = tab => {
        if (tab?.openerTabId === openerTabId) opened.push(tab);
      };
      const onDownload = item => {
        if (!Number.isInteger(item?.id) || item.byExtensionId) return;
        // Past DOWNLOADS_MAX, the agent is still told how many more there were.
        if (downloads.size >= DOWNLOADS_MAX) {
          watch.omitted += 1;
          return;
        }
        downloads.set(item.id, { ...item });
      };
      const onDownloadChanged = delta => {
        const item = downloads.get(delta?.id);
        if (!item) return;
        for (const key of ['filename', 'state', 'fileSize', 'totalBytes']) {
          if (delta[key] && 'current' in delta[key]) item[key] = delta[key].current;
        }
      };
      chromeApi.tabs.onCreated?.addListener(listener);
      chromeApi.downloads?.onCreated?.addListener(onDownload);
      chromeApi.downloads?.onChanged?.addListener(onDownloadChanged);
      return Object.assign(watch, {
        stop: () => {
          chromeApi.tabs.onCreated?.removeListener(listener);
          chromeApi.downloads?.onCreated?.removeListener(onDownload);
          chromeApi.downloads?.onChanged?.removeListener(onDownloadChanged);
        }
      });
    }

    function downloadName(item) {
      const path = String(item.filename || '') || safeUrl(item.finalUrl || item.url || '') || '';
      const name = path.split(/[\\/]/).filter(Boolean).pop() || '';
      if (name.length <= DOWNLOAD_NAME_MAX) return name;
      // Cut the base name, never the extension: « rapport….csv » still says it is a CSV.
      const dot = name.lastIndexOf('.');
      const extension = dot > 0 && name.length - dot <= DOWNLOAD_EXTENSION_MAX ? name.slice(dot) : '';
      return `${name.slice(0, DOWNLOAD_NAME_MAX - extension.length - 1)}…${extension}`;
    }

    function toDownload(item) {
      const size = Number(item.fileSize) > 0 ? Number(item.fileSize) : Number(item.totalBytes) > 0 ? Number(item.totalBytes) : null;
      return {
        filename: downloadName(item),
        size,
        state: DOWNLOAD_STATES.includes(item.state) ? item.state : 'in_progress'
      };
    }

    // A download the action started may still be running when the page is quiet: wait a
    // little for it to finish, then report where it stands.
    async function settledDownloads(watch, signal) {
      if (!watch?.downloads?.size) return [];
      const started = now();
      while (!isCancelled(signal) && now() - started < DOWNLOAD_SETTLE_MAX_MS) {
        if ([...watch.downloads.values()].every(item => item.state === 'complete' || item.state === 'interrupted')) break;
        await sleep(DOWNLOAD_SETTLE_POLL_MS);
      }
      return [...watch.downloads.values()].map(toDownload);
    }

    // What the frames an action touched say now (TEAM-751: one action may run in a child
    // frame, a batch in several). A frame whose document went away navigated.
    async function collectFrom(tabId, targets, finish) {
      const infos = [];
      for (const target of targets) {
        const run = await execute(tabId, collectPageVerification, { productKey, elementId: finish ? null : target.elementId, finish }, target.frame);
        if (run.ok && run.result) infos.push(run.result);
        else if (target.frame) infos.push({ same_document: false, mutations: 0, structural: 0, quiet_ms: null, messages: [], field_state: null });
        else return null;
      }
      if (infos.length === 1) return infos[0];
      const messages = [];
      for (const info of infos) for (const text of info.messages || []) if (!messages.includes(text)) messages.push(text);
      const quiet = infos.map(info => info.quiet_ms).filter(Number.isFinite);
      return {
        same_document: infos.every(info => info.same_document),
        mutations: infos.reduce((sum, info) => sum + (info.mutations || 0), 0),
        structural: infos.reduce((sum, info) => sum + (info.structural || 0), 0),
        quiet_ms: quiet.length ? Math.min(...quiet) : null,
        messages: messages.slice(0, 5),
        field_state: infos.find(info => info.field_state !== null && info.field_state !== undefined)?.field_state ?? null,
        busy: infos.some(info => info.busy === true),
        value_after: infos.flatMap(info => info.value_after || []).slice(0, 4),
        ...(infos.some(info => info.blocked_by_site === 'captcha') ? { blocked_by_site: 'captcha' } : {}),
        requests: infos.reduce((sum, info) => sum + (info.requests || 0), 0),
        ...(infos.some(info => info.input_kept === false) ? { input_kept: false } : {})
      };
    }

    function sameFrame(a, b) {
      return (a?.documentId || a?.frameId || null) === (b?.documentId || b?.frameId || null);
    }

    async function verify(tabId, before, { elementId = null, targets = null, signal, newTabs, busy } = {}) {
      const watched = Array.isArray(targets) && targets.length ? targets : [{ frame: null, elementId }];
      const started = now();
      await sleep(VERIFY_FIRST_CHECK_MS);
      let tab = await chromeApi.tabs.get(tabId).catch(() => null);
      if (tab?.status === 'loading') tab = await waitForLoad(tabId, NAVIGATION_SETTLE_MAX_MS, signal);
      let info = null;
      while (tab && !isCancelled(signal)) {
        info = await collectFrom(tabId, watched, false);
        const elapsed = now() - started;
        if (!info || !info.same_document) break;
        // Results the page marks as loading are waited for, within a bound.
        const waitingForBusy = info.busy === true && elapsed < VERIFY_BUSY_MAX_MS;
        if (!waitingForBusy && elapsed >= VERIFY_MAX_MS) break;
        if (!waitingForBusy && elapsed >= VERIFY_MIN_MS && (info.quiet_ms ?? 0) >= VERIFY_QUIET_MS) break;
        await sleep(VERIFY_POLL_MS);
        tab = await chromeApi.tabs.get(tabId).catch(() => null);
        if (tab?.status === 'loading') tab = await waitForLoad(tabId, NAVIGATION_SETTLE_MAX_MS, signal);
      }
      // Nothing moved yet: a page that answers late (a fetch, then a render) gets
      // Charly's three more looks before the action is said to have had no effect.
      if (tab && info?.same_document && !info.mutations && !newTabs?.opened?.length) {
        for (const delay of VERIFY_RECHECK_MS) {
          if (isCancelled(signal)) break;
          await sleep(delay);
          const later = await collectFrom(tabId, watched, false);
          if (later) info = later;
          if (!info?.same_document || info?.mutations) break;
        }
        tab = await chromeApi.tabs.get(tabId).catch(() => tab);
      }
      if (tab) await collectFrom(tabId, watched, true);
      let newTab = null;
      if (newTabs?.opened.length) {
        const opened = newTabs.opened[0];
        await addToGroup(opened.id, busy).catch(() => {});
        const fresh = await chromeApi.tabs.get(opened.id).catch(() => opened);
        newTab = toTab(fresh);
      }
      const downloads = await settledDownloads(newTabs, signal);
      const urlChanged = Boolean(tab && before.url !== (tab.url || ''));
      const newDocument = Boolean(info && !info.same_document);
      const domChanged = urlChanged || newDocument || Boolean(info?.mutations);
      // A click that changed page (a link, « Page suivante » in a single-page app) is
      // read only once the new page is usable, as after navigate.
      const usable = (urlChanged || newDocument) && tab && !pageError(tab) && !isCancelled(signal)
        ? await waitUntilUsable(tabId, signal)
        : true;
      const messages = Array.isArray(info?.messages) ? info.messages.slice(0, 5) : [];
      const noEffect = !domChanged && !newTab && !downloads.length && !messages.length;
      return {
        tab: tab ? toTab(tab) : null,
        verification: {
          url_changed: urlChanged,
          title: tab ? String(tab.title || '').slice(0, 300) : null,
          dom_changed: domChanged,
          messages,
          field_state: watched.some(target => target.elementId) && info?.same_document ? info.field_state ?? null : null,
          new_tab: newTab,
          ...(noEffect ? { effect: 'none' } : {}),
          ...(info?.busy ? { busy: true } : {}),
          ...(info?.input_kept === false ? { input_kept: false } : {}),
          ...(Array.isArray(info?.value_after) && info.value_after.length ? { value_after: info.value_after.slice(0, 4) } : {}),
          ...(info?.blocked_by_site === 'captcha' ? { blocked_by_site: 'captcha' } : {}),
          ...(usable ? {} : { loading: true }),
          ...(downloads.length ? { downloads } : {}),
          ...(newTabs?.omitted ? { downloads_omitted: newTabs.omitted } : {})
        },
        snapshot_stale: urlChanged || newDocument || Boolean(info?.structural)
      };
    }

    // `include_page: true` (TEAM-726): validated before acting, read after settling.
    function pageOptions(args) {
      if (args.include_page === undefined || args.include_page === false) return { include: false };
      if (args.include_page !== true) return { error: toolError('invalid_args', 'include_page must be a boolean') };
      const maxText = boundedInt(args.max_text_chars, INCLUDED_TEXT_LIMITS);
      const maxElements = boundedInt(args.max_elements, ELEMENT_LIMITS);
      if (maxText === null) return { error: toolError('invalid_args', 'max_text_chars must be 500 to 20000') };
      if (maxElements === null) return { error: toolError('invalid_args', 'max_elements must be 1 to 400') };
      return { include: true, maxText, maxElements };
    }

    // `data.page` is exactly read_page's data; its snapshot replaces the previous one.
    async function attachPage(result, tabId, page, signal) {
      if (!page?.include || !result?.ok || !isTabId(tabId)) return result;
      const read = await readPage({ tab_id: tabId, max_text_chars: page.maxText, max_elements: page.maxElements }, { signal });
      if (read.ok) result.data.page = read.data;
      else result.data.page_error = read.error.code;
      return result;
    }

    async function withPage(args, run, tabIdOf, signal) {
      const page = pageOptions(args);
      if (page.error) return page.error;
      const result = await run();
      return attachPage(result, tabIdOf(result), page, signal);
    }

    async function navigate(args, { signal, busy } = {}) {
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return error;
      const hasUrl = args.url !== undefined;
      const hasAction = args.action !== undefined;
      if (hasUrl === hasAction) return toolError('invalid_args', 'Give either url or action.');
      let target = null;
      if (hasUrl) {
        const verdict = classifyUrl(args.url, { fromAgent: true });
        if (!verdict.ok) return toolError(verdict.code, verdict.code === 'invalid_args' ? 'Only http(s) URLs can be opened.' : 'Limova does not open this site.');
        target = verdict.url.href;
      } else if (!['back', 'forward', 'reload'].includes(args.action)) {
        return toolError('invalid_args', 'action must be back, forward or reload');
      }
      if (!hasUrl) {
        const unavailable = pageError(tab);
        if (unavailable?.error.code === 'blocked_site') return unavailable;
      }
      const before = { url: tab.url || '' };
      const newTabs = watchNewTabs(tab.id);
      let done = true;
      try {
        if (target) await chromeApi.tabs.update(tab.id, { url: target });
        else if (args.action === 'back') await chromeApi.tabs.goBack(tab.id);
        else if (args.action === 'forward') await chromeApi.tabs.goForward(tab.id);
        else await chromeApi.tabs.reload(tab.id);
      } catch {
        // No page to go back or forward to.
        done = false;
      }
      latestSnapshots.delete(tab.id);
      const outcome = await verify(tab.id, before, { signal, newTabs, busy });
      newTabs.stop();
      // verify waited for the new page to be usable (DEL-2348); navigate says it on top.
      const usable = !outcome.verification.loading;
      delete outcome.verification.loading;
      if (isCancelled(signal)) return toolError('paused', 'Stopped.');
      return ok({
        tab: outcome.tab || toTab(tab),
        done,
        verification: outcome.verification,
        snapshot_stale: true,
        ...(usable ? {} : { loading: true })
      });
    }

    async function scroll(args, { signal, busy } = {}) {
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return error;
      if (!['down', 'up', 'top', 'bottom'].includes(args.direction)) return toolError('invalid_args', 'direction must be down, up, top or bottom');
      const usesElement = args.element_id !== undefined || args.snapshot_id !== undefined;
      if (usesElement && (typeof args.element_id !== 'string' || typeof args.snapshot_id !== 'string')) {
        return toolError('invalid_args', 'element_id needs its snapshot_id');
      }
      const unavailable = pageError(tab);
      if (unavailable) return unavailable;
      await showTab(tab);
      let frame = null;
      let elementId = null;
      if (usesElement) {
        const known = knownSnapshot(tab.id);
        if (known && known !== args.snapshot_id) return toolError('stale_snapshot', 'Read the page again.');
        const parsed = parseElementId(args.element_id);
        if (!parsed) return toolError('invalid_args', ELEMENT_ID_HELP);
        // An element of a child frame scrolls inside that frame (TEAM-751).
        const located = await resolveFrame(tab, args.snapshot_id, parsed.frame);
        if (located.error) return located.error;
        frame = located.frame;
        elementId = parsed.local;
      }
      const deferredMs = await paceScroll(tab.id, signal);
      if (signal?.aborted) return toolError('paused', 'Stopped.');
      const scrollOptions = {
        productKey, direction: args.direction,
        snapshotId: usesElement ? args.snapshot_id : null,
        elementId
      };
      const run = await scrollStep(tab, scrollOptions, frame);
      if (run.gone) return toolError('stale_snapshot', 'This frame changed since the read. Read the page again.');
      if (!run.ok || !run.result) return toolError('page_unavailable', 'Chrome cannot scroll this page.');
      if (!run.result.ok) return toolError(run.result.code, run.result.code);
      const outcome = await verify(tab.id, { url: tab.url || '' }, { targets: [{ frame, elementId: null }], signal, busy });
      return ok({
        tab: outcome.tab || toTab(tab),
        done: true,
        input: run.input,
        verification: {
          ...outcome.verification,
          scroll: {
            moved: run.result.moved, at_top: run.result.at_top, at_bottom: run.result.at_bottom,
            ...(run.result.region ? { region: true } : {}),
            ...(deferredMs > 0 ? { deferred_ms: deferredMs } : {})
          }
        },
        snapshot_stale: true
      });
    }

    // DEL-2348 (anti-bot pace): at most SCROLL_BURST.max scrolls in SCROLL_BURST.windowMs
    // on one tab. A fourth waits until the oldest leaves the window (a person pauses to
    // read); the result says how long (`scroll.deferred_ms`). Reading more of the page in
    // one read_page is the better way to see more.
    const scrollTimes = new Map();
    async function paceScroll(tabId, signal) {
      const recent = (scrollTimes.get(tabId) || []).filter(at => now() - at < scrollBurst.windowMs);
      let waited = 0;
      if (recent.length >= scrollBurst.max) {
        waited = Math.max(0, scrollBurst.windowMs - (now() - recent[0]));
        if (waited > 0 && !signal?.aborted) await untilStopped(sleep(waited), signal).catch(() => {});
        recent.shift();
      }
      recent.push(now());
      scrollTimes.set(tabId, recent);
      return waited;
    }

    // DEL-2348 (trusted input): up and down go through Chrome's wheel when the debugger is
    // in (the top frame of the agent's tab): the page says where and how far, Chrome
    // scrolls there in notches, the page reads where the box now stands. Otherwise, and
    // for top / bottom / an element brought into view, the page scrolls itself.
    async function scrollStep(tab, options, frame) {
      const synthetic = async () => ({ ...(await execute(tab.id, scrollPage, options, frame)), input: 'synthetic' });
      const eligible = !frame && (options.direction === 'down' || options.direction === 'up')
        && trustedInput?.available?.() && await isAgentTab(tab.id, [productKey]);
      if (!eligible || !(await trustedInput.ensure(tab.id))) return synthetic();
      // Same settle as a click: the bar may still be shrinking the viewport.
      if (trustedInput.takeFreshAttach?.(tab.id)) await sleep(TRUSTED_ATTACH_SETTLE_MS);
      const located = await execute(tab.id, scrollPage, { ...options, locate: true }, frame);
      if (!located.ok || !located.result?.ok || !located.result.locate) return { ...located, input: 'synthetic' };
      const sentBefore = trustedInput.actedCount?.(tab.id) ?? 0;
      try {
        await trustedInput.wheel(tab.id, await toScreenPoint(tab.id, located.result.locate), located.result.delta_y);
      } catch {
        // A notch already scrolled: scrolling again by page events would go twice as far.
        if ((trustedInput.actedCount?.(tab.id) ?? 0) === sentBefore) return synthetic();
      }
      await sleep(SCROLL_SETTLE_MS);
      const read = await execute(tab.id, scrollReadback, {}, frame);
      if (!read.ok || !read.result?.ok) {
        // Notches went out: the page did scroll; only the read-back failed (the box was
        // remounted). Scrolling again by page events would go twice as far.
        if ((trustedInput.actedCount?.(tab.id) ?? 0) > sentBefore) {
          return { ok: true, documentId: located.documentId, input: 'trusted', result: { ok: true, moved: null } };
        }
        return synthetic();
      }
      return { ok: true, documentId: located.documentId, input: 'trusted', result: read.result };
    }

    // ---------------------------------------------------------------- actions

    const ACTIONS = {
      'browser.click': 'click',
      'browser.fill': 'fill',
      'browser.select': 'select',
      'browser.submit': 'submit',
      'browser.download': 'download'
    };

    function targetError(element) {
      return toolError('stale_snapshot', `This id now names « ${String(element.name).slice(0, 60)} », not the target. Read the page again.`);
    }

    function keyArgsError(source, { needElement }) {
      if (!PRESS_KEYS.includes(source.key)) return `key must be one of ${PRESS_KEYS.join(', ')}`;
      if (source.shift !== undefined && typeof source.shift !== 'boolean') return 'shift must be true or false';
      const named = source.element_id !== undefined && source.element_id !== null;
      if (!named && ACTIVATING_KEYS.includes(source.key)) return `${source.key} activates an element: give its element_id and target`;
      if (named || needElement) {
        if (!parseElementId(source.element_id)) return ELEMENT_ID_HELP;
        if (typeof source.target !== 'string' || !source.target.trim() || source.target.length > 300) return 'target must name the element';
      }
      return null;
    }

    // What an action may not do on this element, whatever was approved: checked when the
    // step is prepared and again when a stale id is remapped to a live control.
    function actionRefusal(action, element) {
      // A file field takes files, not clicks: a click would only try to open the file dialog.
      if (element.is_file) return toolError('invalid_args', 'This is a file field: use browser.upload.');
      if (action === 'fill') {
        if (element.sensitive) return toolError('sensitive_field', 'Limova never types passwords, card numbers or codes. Ask the person to take over.');
        if (!element.editable) return toolError('invalid_args', 'This element is not a text field.');
      }
      if (action === 'select' && !element.is_select) return toolError('invalid_args', 'This element is not a list of choices; use a click.');
      if (action === 'submit' && !element.in_form && !element.is_form) return toolError('invalid_args', 'This element is not in a form.');
      // A download is a click on a link or button the page offers.
      if (action === 'download' && !['link', 'button', 'menuitem'].includes(element.role)) {
        return toolError('invalid_args', 'Only a link or a button can start a download.');
      }
      if (element.href) {
        const verdict = classifyUrl(element.href, { fromAgent: true });
        if (!verdict.ok && verdict.code === 'blocked_site') return toolError('blocked_site', 'This link leads to a site Limova does not act on.');
      }
      if (element.form?.action_origin && (action === 'submit' || element.submits)) {
        const verdict = classifyUrl(element.form.action_origin, { fromAgent: true });
        if (!verdict.ok && verdict.code === 'blocked_site') return toolError('blocked_site', 'This form sends to a site Limova does not act on.');
      }
      return null;
    }

    // A key that edits a field never runs in a password, card or code field.
    function keyRefusal(key, element) {
      if (['Backspace', 'Delete', 'Space'].includes(key) && element?.sensitive) {
        return toolError('sensitive_field', 'Limova never types in password, card or code fields. Ask the person to take over.');
      }
      if (key === 'Enter' && element?.href && classifyUrl(element.href, { fromAgent: true }).code === 'blocked_site') {
        return toolError('blocked_site', 'This link leads to a site Limova does not act on.');
      }
      if (key === 'Enter' && element?.form?.action_origin && (element.submits || (element.editable && !element.multiline))
        && classifyUrl(element.form.action_origin, { fromAgent: true }).code === 'blocked_site') {
        return toolError('blocked_site', 'This form sends to a site Limova does not act on.');
      }
      return null;
    }

    // The tab is still in the group and on the page the plan was made on.
    async function liveTab(plan) {
      const tab = await chromeApi.tabs.get(plan.tab.id).catch(() => null);
      if (!tab) return { error: toolError('tab_not_found', 'This tab was closed.') };
      const groupId = await currentGroupId();
      if (groupId === null || tab.groupId !== groupId) return { error: toolError('not_in_group', 'This tab left the group.') };
      if (safeUrl(tab.url) !== safeUrl(plan.tab.url)) return { error: toolError('stale_snapshot', 'The page changed. Read it again.') };
      return { tab };
    }

    // The frame that has the focus now, for a key without an element (TEAM-751): each
    // frame says whether its focused element is a child frame, from the top down.
    async function focusedFrame(tab) {
      const frames = await Promise.resolve(chromeApi.webNavigation?.getAllFrames?.({ tabId: tab.id })).catch(() => null);
      if (!Array.isArray(frames) || !frames.some(frame => frame?.frameId !== 0)) return { frame: null };
      let results;
      try {
        results = await chromeApi.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true }, world: 'ISOLATED', func: probeFocus, args: [{ blockedHosts: blockedHostSuffixes() }]
        });
      } catch {
        return { frame: null };
      }
      const byPath = new Map();
      for (const item of results || []) {
        if (Array.isArray(item?.result?.path)) byPath.set(item.result.path.join('.'), item);
      }
      let current = byPath.get('');
      let frame = null;
      for (let depth = 0; current && Number.isInteger(current.result.child) && depth < 6; depth += 1) {
        const path = [...current.result.path, current.result.child];
        const next = byPath.get(path.join('.'));
        if (!next) return { error: toolError('page_unavailable', 'The focus is in a frame Chrome does not let Limova reach.') };
        if (next.result.blocked) return { error: toolError('blocked_site', 'The focus is in a frame of a site Limova does not act on.') };
        frame = { frameId: next.frameId, documentId: next.documentId || null };
        current = next;
      }
      return { frame };
    }

    // A page function that ran while its frame went away did run: it navigated.
    function navigatedDuring(run) {
      return !run.ok && !run.gone && /removed|navigat|closed|unloaded|No frame/i.test(run.message);
    }

    /**
     * Check an action and read its live element. Returns {error} or {plan}.
     * plan.element holds the facts risk.classifyAction needs (never a value).
     */
    async function prepareAction(tool, args) {
      if (tool === 'browser.batch') return prepareBatch(args);
      if (tool === 'browser.press_key') return prepareKey(args);
      if (tool === 'browser.upload') return prepareUpload(args);
      const page = pageOptions(args);
      if (page.error) return { error: page.error };
      const action = ACTIONS[tool];
      if (!action) return { error: toolError('unsupported', `Unknown tool ${tool}`) };
      if (typeof args.snapshot_id !== 'string' || !args.snapshot_id) return { error: toolError('invalid_args', 'snapshot_id is required') };
      if (!parseElementId(args.element_id)) return { error: toolError('invalid_args', ELEMENT_ID_HELP) };
      if (typeof args.target !== 'string' || !args.target.trim() || args.target.length > 300) return { error: toolError('invalid_args', 'target must name the element') };
      if (action === 'fill') {
        if (typeof args.value !== 'string') return { error: toolError('invalid_args', 'value must be text') };
        if (args.value.length > 5000) return { error: toolError('too_large', 'value is limited to 5000 characters') };
      }
      if (action === 'select' && (typeof args.option !== 'string' || !args.option.trim())) {
        return { error: toolError('invalid_args', 'option must name the choice') };
      }
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return { error };
      const unavailable = pageError(tab);
      if (unavailable) return { error: unavailable };
      const known = knownSnapshot(tab.id);
      if (known && known !== args.snapshot_id) return { error: toolError('stale_snapshot', 'These ids come from an older read. Read the page again.') };
      const inspected = await inspectElement(tab, args.snapshot_id, args.element_id);
      if (inspected.error) return { error: inspected.error };
      const { element } = inspected;
      if (!targetMatches(args.target, element.name)) return { error: targetError(element) };
      const refusal = actionRefusal(action, element);
      if (refusal) return { error: refusal };
      return {
        plan: {
          tool, action, tab, args, element, page,
          frame: inspected.frame,
          local: localReading(item => classifyAction(tool, item), element),
          domain: domainOf(tab.url || ''),
          snapshotId: args.snapshot_id,
          elementId: inspected.local
        }
      };
    }

    async function executeAction(plan, options = {}) {
      if (plan.kind === 'batch') return executeBatch(plan, options);
      if (plan.kind === 'key') return executeKey(plan, options);
      if (plan.kind === 'upload') return executeUpload(plan, options);
      const { signal, busy } = options;
      if (isCancelled(signal)) return toolError('paused', 'Stopped.');
      const live = await liveTab(plan);
      if (live.error) return live.error;
      const { tab } = live;
      await showTab(tab);
      await presentAction(tab.id, plan.frame, {
        elementId: plan.elementId, snapshotId: plan.snapshotId, action: plan.action, value: plan.args.value
      }, signal);
      if (isCancelled(signal)) return stopAfterPointer(tab.id, plan.frame);
      const newTabs = watchNewTabs(tab.id);
      const before = { url: tab.url || '' };
      const run = await performStep(tab, {
        productKey,
        snapshotId: plan.snapshotId,
        elementId: plan.elementId,
        action: plan.action,
        value: plan.action === 'fill' ? plan.args.value : undefined,
        option: plan.action === 'select' ? plan.args.option : undefined,
        expectName: plan.element.name
      }, plan.frame);
      if (run.gone) {
        newTabs.stop();
        return toolError('stale_snapshot', 'This frame changed since the read. Read the page again.');
      }
      if (!run.ok) {
        // The frame went away while the action ran: it navigated, so it did run.
        if (!navigatedDuring(run)) {
          newTabs.stop();
          return toolError('page_unavailable', 'Chrome cannot act on this page.');
        }
      } else if (!run.result?.ok) {
        newTabs.stop();
        const code = run.result?.code || 'internal';
        return toolError(code, run.result?.message || code);
      }
      const outcome = await verify(tab.id, before, {
        targets: [{ frame: plan.frame, elementId: plan.action === 'fill' || plan.action === 'select' ? plan.elementId : null }],
        signal, newTabs, busy
      });
      newTabs.stop();
      if (outcome.verification.url_changed) latestSnapshots.delete(tab.id);
      const verification = outcome.verification;
      if (plan.action === 'fill' && verification.field_state === null && run.result?.field_state) {
        verification.field_state = run.result.field_state;
      }
      return attachPage(ok({
        tab: outcome.tab || toTab(tab),
        done: true,
        verification,
        snapshot_stale: outcome.snapshot_stale,
        input: run.input || 'synthetic'
      }), tab.id, plan.page, signal);
    }

    // ---------------------------------------------------------------- keys (TEAM-751)

    async function prepareKey(args) {
      const page = pageOptions(args);
      if (page.error) return { error: page.error };
      const problem = keyArgsError(args, { needElement: false });
      if (problem) return { error: toolError('invalid_args', problem) };
      const named = args.element_id !== undefined && args.element_id !== null;
      if (named && (typeof args.snapshot_id !== 'string' || !args.snapshot_id)) return { error: toolError('invalid_args', 'snapshot_id is required with element_id') };
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return { error };
      const unavailable = pageError(tab);
      if (unavailable) return { error: unavailable };
      let inspected = { element: null, frame: null, local: null };
      if (named) {
        const known = knownSnapshot(tab.id);
        if (known && known !== args.snapshot_id) return { error: toolError('stale_snapshot', 'These ids come from an older read. Read the page again.') };
        inspected = await inspectElement(tab, args.snapshot_id, args.element_id);
        if (inspected.error) return { error: inspected.error };
        if (!targetMatches(args.target, inspected.element.name)) return { error: targetError(inspected.element) };
        const refusal = keyRefusal(args.key, inspected.element);
        if (refusal) return { error: refusal };
      }
      const element = inspected.element;
      return {
        plan: {
          kind: 'key', tool: 'browser.press_key', action: 'key', tab, args, page, element,
          frame: inspected.frame,
          key: args.key,
          shift: args.shift === true,
          local: element ? localReading(item => classifyKey(args.key, item), element) : { risk: 'write', reason: null },
          domain: domainOf(tab.url || ''),
          snapshotId: named ? args.snapshot_id : null,
          elementId: inspected.local
        }
      };
    }

    // Run one key in its frame: on the named element, or on the focused one.
    async function runKey(tab, { key, shift, frame, elementId, snapshotId, expectName, keepWatch = false }) {
      let target = frame;
      if (!elementId) {
        const focus = await focusedFrame(tab);
        if (focus.error) return { error: focus.error };
        target = focus.frame;
        // The focused frame may never have been read: install the page kit there first.
        await execute(tab.id, pageSnapshot, { installOnly: true }, target);
      }
      const run = await performStep(tab, {
        productKey, snapshotId, elementId, action: 'key', key, shift, expectName, keepWatch
      }, target);
      return { run, frame: target };
    }

    async function executeKey(plan, { signal, busy } = {}) {
      if (isCancelled(signal)) return toolError('paused', 'Stopped.');
      const live = await liveTab(plan);
      if (live.error) return live.error;
      const { tab } = live;
      await presentAction(tab.id, plan.frame, { elementId: plan.elementId, snapshotId: plan.snapshotId, action: 'key' }, signal);
      if (isCancelled(signal)) return stopAfterPointer(tab.id, plan.frame);
      const newTabs = watchNewTabs(tab.id);
      const before = { url: tab.url || '' };
      const pressed = await runKey(tab, {
        key: plan.key, shift: plan.shift, frame: plan.frame, elementId: plan.elementId,
        snapshotId: plan.snapshotId, expectName: plan.element?.name
      });
      if (pressed.error) {
        newTabs.stop();
        return pressed.error;
      }
      const { run, frame } = pressed;
      if (run.gone) {
        newTabs.stop();
        return toolError('stale_snapshot', 'This frame changed since the read. Read the page again.');
      }
      if (!run.ok && !navigatedDuring(run)) {
        newTabs.stop();
        return toolError('page_unavailable', 'Chrome cannot act on this page.');
      }
      if (run.ok && !run.result?.ok) {
        newTabs.stop();
        const code = run.result?.code || 'internal';
        return toolError(code, run.result?.message || code);
      }
      const outcome = await verify(tab.id, before, { targets: [{ frame, elementId: null }], signal, newTabs, busy });
      newTabs.stop();
      if (outcome.verification.url_changed) latestSnapshots.delete(tab.id);
      if (outcome.verification.field_state === null && run.result?.field_state) outcome.verification.field_state = run.result.field_state;
      return attachPage(ok({
        tab: outcome.tab || toTab(tab),
        done: true,
        verification: outcome.verification,
        snapshot_stale: outcome.snapshot_stale,
        // The element that has the focus now: its role and name, never its value.
        focused: run.result?.focused ?? null,
        input: run.input || 'synthetic'
      }), tab.id, plan.page, signal);
    }

    // ---------------------------------------------------------------- uploads (TEAM-751)

    async function prepareUpload(args) {
      const page = pageOptions(args);
      if (page.error) return { error: page.error };
      const checked = checkUploadFiles(args.files);
      if (checked.error) return { error: checked.error };
      if (typeof args.snapshot_id !== 'string' || !args.snapshot_id) return { error: toolError('invalid_args', 'snapshot_id is required') };
      if (!parseElementId(args.element_id)) return { error: toolError('invalid_args', ELEMENT_ID_HELP) };
      if (typeof args.target !== 'string' || !args.target.trim() || args.target.length > 300) return { error: toolError('invalid_args', 'target must name the element') };
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return { error };
      const unavailable = pageError(tab);
      if (unavailable) return { error: unavailable };
      const known = knownSnapshot(tab.id);
      if (known && known !== args.snapshot_id) return { error: toolError('stale_snapshot', 'These ids come from an older read. Read the page again.') };
      const inspected = await inspectElement(tab, args.snapshot_id, args.element_id, { upload: true });
      if (inspected.error) return { error: inspected.error };
      const { element } = inspected;
      if (!targetMatches(args.target, element.name)) return { error: targetError(element) };
      const field = element.upload || { kind: 'drop' };
      if (field.kind === 'input') {
        if (field.disabled) return { error: toolError('element_not_found', 'This file field is disabled.') };
        if (checked.files.length > 1 && !field.multiple) {
          return { error: toolError('invalid_args', 'This file field takes one file only (no `multiple`).') };
        }
        const refused = checked.files.find(file => !acceptAllows(field.accept, file));
        if (refused) {
          return { error: toolError('invalid_args', `« ${refused.name.slice(0, 80)} » is not a type this field accepts (${field.accept.slice(0, 120)}).`) };
        }
      }
      return {
        plan: {
          kind: 'upload', tool: 'browser.upload', action: 'upload', tab, args, page, element,
          frame: inspected.frame,
          field,
          local: localReading(item => classifyAction('browser.upload', item), element),
          domain: domainOf(tab.url || ''),
          snapshotId: args.snapshot_id,
          elementId: inspected.local
        }
      };
    }

    // The files' bytes leave the call's args as soon as the page has them.
    function dropFileData(args) {
      for (const file of Array.isArray(args?.files) ? args.files : []) {
        if (file && typeof file === 'object') file.data = null;
      }
    }

    async function executeUpload(plan, { signal, busy } = {}) {
      try {
        if (isCancelled(signal)) return toolError('paused', 'Stopped.');
        const live = await liveTab(plan);
        if (live.error) return live.error;
        const { tab } = live;
        await presentAction(tab.id, plan.frame, { elementId: plan.elementId, snapshotId: plan.snapshotId, action: 'upload' }, signal);
        if (isCancelled(signal)) return stopAfterPointer(tab.id, plan.frame);
        const newTabs = watchNewTabs(tab.id);
        const before = { url: tab.url || '' };
        const files = plan.args.files.map(file => ({ name: file.name, mime: typeof file.mime === 'string' ? file.mime : '', data: file.data }));
        dropFileData(plan.args);
        const run = await execute(tab.id, performPageAction, {
          productKey, snapshotId: plan.snapshotId, elementId: plan.elementId, action: 'upload', files, expectName: plan.element.name
        }, plan.frame);
        files.length = 0;
        if (run.gone) {
          newTabs.stop();
          return toolError('stale_snapshot', 'This frame changed since the read. Read the page again.');
        }
        if (!run.ok && !navigatedDuring(run)) {
          newTabs.stop();
          return toolError('page_unavailable', 'Chrome cannot act on this page.');
        }
        if (run.ok && !run.result?.ok) {
          newTabs.stop();
          const code = run.result?.code || 'internal';
          return toolError(code, run.result?.message || code);
        }
        const outcome = await verify(tab.id, before, {
          targets: [{ frame: plan.frame, elementId: plan.field.kind === 'input' && plan.element.is_file ? plan.elementId : null }],
          signal, newTabs, busy
        });
        newTabs.stop();
        if (outcome.verification.url_changed) latestSnapshots.delete(tab.id);
        if (outcome.verification.field_state === null && run.result?.field_state) outcome.verification.field_state = run.result.field_state;
        return attachPage(ok({
          tab: outcome.tab || toTab(tab),
          done: true,
          verification: outcome.verification,
          snapshot_stale: outcome.snapshot_stale,
          // What the field holds now: names and sizes, never bytes.
          files: (run.result?.files || []).slice(0, UPLOAD_MAX_FILES).map(file => ({ name: String(file.name || '').slice(0, 200), size: Number(file.size) || 0 }))
        }), tab.id, plan.page, signal);
      } finally {
        dropFileData(plan.args);
      }
    }

    // ---------------------------------------------------------------- batch (TEAM-726)

    function stepError(index, error) {
      return toolError(error.error.code, `Étape ${index + 1} : ${error.error.message}`);
    }

    // Every step is checked before the first one runs: a bad step fails the whole call.
    async function prepareBatch(args) {
      const page = pageOptions(args);
      if (page.error) return { error: page.error };
      if (typeof args.snapshot_id !== 'string' || !args.snapshot_id) return { error: toolError('invalid_args', 'snapshot_id is required') };
      if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > BATCH_MAX_STEPS) {
        return { error: toolError('invalid_args', `steps must hold 1 to ${BATCH_MAX_STEPS} steps`) };
      }
      for (const [index, step] of args.steps.entries()) {
        const fail = message => ({ error: toolError('invalid_args', `Étape ${index + 1} : ${message}`) });
        if (!step || typeof step !== 'object' || Array.isArray(step)) return fail('a step must be an object');
        if (!BATCH_ACTIONS.includes(step.action)) return fail('action must be fill, select, check, click or key');
        if (step.action === 'key') {
          // TEAM-751: element_id and target are optional, except for Enter and Space.
          const problem = keyArgsError(step, { needElement: false });
          if (problem) return fail(problem);
          continue;
        }
        if (!parseElementId(step.element_id)) return fail(ELEMENT_ID_HELP);
        if (typeof step.target !== 'string' || !step.target.trim() || step.target.length > 300) return fail('target must name the element');
        if (step.action === 'fill') {
          if (typeof step.value !== 'string') return fail('value must be text');
          if (step.value.length > 5000) return { error: toolError('too_large', `Étape ${index + 1} : value is limited to 5000 characters`) };
        }
        if (step.action === 'select' && (typeof step.option !== 'string' || !step.option.trim())) return fail('option must name the choice');
        if (step.action === 'check' && typeof step.checked !== 'boolean') return fail('checked must be true or false');
      }
      const { tab, error } = await groupTab(args.tab_id);
      if (error) return { error };
      const unavailable = pageError(tab);
      if (unavailable) return { error: unavailable };
      const known = knownSnapshot(tab.id);
      if (known && known !== args.snapshot_id) return { error: toolError('stale_snapshot', 'These ids come from an older read. Read the page again.') };

      let snapshotId = args.snapshot_id;
      // DEL-2348 (navigation): the agent's ids, or (after a re-render) the ids of the same
      // controls in a fresh read.
      let liveIds = null;
      const steps = [];
      const readings = [];
      for (let index = 0; index < args.steps.length; index += 1) {
        const step = args.steps[index];
        if (step.action === 'key' && (step.element_id === undefined || step.element_id === null)) {
          readings.push({ risk: 'write', reason: null });
          steps.push({ ...step, element: null, frame: null, local: null });
          continue;
        }
        let inspected = await inspectElement(tab, snapshotId, liveIds ? liveIds[index] : step.element_id);
        if (inspected.error && !liveIds && ['stale_snapshot', 'element_not_found'].includes(inspected.error.error?.code)) {
          const fresh = await relocateSteps(tab, args.steps);
          if (fresh) {
            ({ snapshotId, liveIds } = fresh);
            steps.length = 0;
            readings.length = 0;
            index = -1;
            continue;
          }
        }
        if (inspected.error) return { error: stepError(index, inspected.error) };
        const { element } = inspected;
        if (!targetMatches(step.target, element.name)) {
          return { error: stepError(index, toolError('stale_snapshot', `This id now names « ${String(element.name).slice(0, 60)} », not the target.`)) };
        }
        if (element.is_file) return { error: stepError(index, toolError('invalid_args', 'This is a file field: use browser.upload.')) };
        if (step.action === 'key') {
          const refusal = keyRefusal(step.key, element);
          if (refusal) return { error: stepError(index, refusal) };
          const keyReading = localReading(item => classifyKey(step.key, item), element);
          readings.push(keyReading);
          steps.push({ ...step, element, frame: inspected.frame, local: inspected.local, reading: keyReading });
          continue;
        }
        if (step.action === 'fill') {
          if (element.sensitive) return { error: stepError(index, toolError('sensitive_field', 'Limova never types passwords, card numbers or codes. Ask the person to take over.')) };
          if (!element.editable) return { error: stepError(index, toolError('invalid_args', 'This element is not a text field.')) };
        }
        if (step.action === 'select' && !element.is_select) return { error: stepError(index, toolError('invalid_args', 'This element is not a list of choices.')) };
        if (step.action === 'check' && !element.is_checkable && !['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(element.role)) {
          return { error: stepError(index, toolError('invalid_args', 'This element is not a checkbox.')) };
        }
        if (step.action === 'click') {
          if (element.href && classifyUrl(element.href, { fromAgent: true }).code === 'blocked_site') {
            return { error: stepError(index, toolError('blocked_site', 'This link leads to a site Limova does not act on.')) };
          }
          if (element.submits && element.form?.action_origin && classifyUrl(element.form.action_origin, { fromAgent: true }).code === 'blocked_site') {
            return { error: stepError(index, toolError('blocked_site', 'This form sends to a site Limova does not act on.')) };
          }
        }
        const reading = localReading(item => classifyAction(step.action === 'click' ? 'browser.click' : 'browser.fill', item), element);
        readings.push(reading);
        steps.push({ ...step, element, frame: inspected.frame, local: inspected.local, reading });
      }
      const local = strictestOf(readings);
      // The element the approval window names: the riskiest step, else the last one with an element.
      const riskiest = steps[readings.findIndex(reading => reading.reason && reading.reason === local.reason)];
      const named = riskiest?.element ? riskiest : [...steps].reverse().find(step => step.element) || null;
      return {
        plan: {
          kind: 'batch', tool: 'browser.batch', tab, args, steps, local, page,
          element: named?.element || null,
          domain: domainOf(tab.url || ''),
          snapshotId,
          ...(liveIds ? { relocated: true } : {})
        }
      };
    }

    // DEL-2348 (navigation, Charly's resolveElementCommand): the page re-rendered since
    // the agent's read. Read it again and find each step's control by the name the agent
    // gave (its `target`); only a single match in the top frame is used, else nothing.
    async function relocateSteps(tab, rawSteps) {
      if (rawSteps.some(step => step.element_id && parseElementId(step.element_id)?.frame)) return null;
      const read = await readPage({ tab_id: tab.id });
      if (!read.ok) return null;
      const liveIds = [];
      for (const step of rawSteps) {
        if (!step.element_id) { liveIds.push(null); continue; }
        const same = read.data.elements.filter(item => !item.frame && targetMatches(step.target, item.name));
        const exact = same.filter(item => item.name.trim().toLowerCase() === String(step.target).trim().toLowerCase());
        const match = exact.length === 1 ? exact[0] : same.length === 1 ? same[0] : null;
        if (!match) return null;
        liveIds.push(match.id);
      }
      return { snapshotId: read.data.snapshot_id, liveIds };
    }

    // DEL-2348 (navigation, Charly's refreshAndRetryElementCommand): the page changed
    // under the ids (a live label, a re-render). Read it again and find each remaining
    // step's control by its role and name; only one same-named match is used, in the
    // top frame, so a remapped step acts on the very control that was approved.
    async function remapSteps(tab, steps, signal) {
      const read = await readPage({ tab_id: tab.id }, { signal });
      if (!read.ok) return null;
      const elements = read.data.elements;
      const mapped = [];
      for (const step of steps) {
        if (!step.local) { mapped.push(step); continue; }
        if (step.frame || !step.element) return null;
        const same = elements.filter(item => !item.frame && item.role === step.element.role && item.name === step.element.name);
        if (same.length !== 1) return null;
        // The person approved the old control: the new one is read again, and a stricter
        // reading (now inside a payment form, an external form) asks again (DEL-2348 review).
        // The live control gets the checks the approved one passed (a blocked link or
        // form, a password field, a file field), whatever its risk reading.
        const inspected = await inspectElement(tab, read.data.snapshot_id, same[0].id);
        if (inspected.error) return null;
        const refusal = step.action === 'key' ? keyRefusal(step.key, inspected.element) : actionRefusal(step.action, inspected.element);
        if (refusal) return { refused: refusal };
        if (step.reading) {
          const fresh = step.action === 'key'
            ? localReading(item => classifyKey(step.key, item), inspected.element)
            : localReading(item => classifyAction(step.action === 'click' ? 'browser.click' : 'browser.fill', item), inspected.element);
          const stricter = strictestOf([step.reading, fresh]);
          if (stricter.risk !== step.reading.risk || stricter.reason !== step.reading.reason) return { stricter: true };
        }
        // The agent's id stays in the step result; only the live element changes.
        mapped.push({ ...step, local: same[0].id });
      }
      return { snapshotId: read.data.snapshot_id, steps: mapped };
    }

    async function executeBatch(plan, { signal, busy } = {}) {
      if (isCancelled(signal)) return toolError('paused', 'Stopped.');
      const live = await liveTab(plan);
      if (live.error) return live.error;
      const { tab } = live;
      await showTab(tab);
      let snapshotId = plan.snapshotId;
      const steps = [...plan.steps];
      let remapped = plan.relocated === true;
      // One re-read at run time, even when the plan was already relocated before an
      // approval (the page may change again while the person decides, DEL-2348).
      let retried = false;
      let dismissed = false;
      const newTabs = watchNewTabs(tab.id);
      const before = { url: tab.url || '' };
      const results = [];
      // One watcher per frame across the steps, so the verification sees every change.
      const touched = [];
      let done = 0;
      let navigated = false;
      let lastFieldState = null;
      const stepResult = (step, extra) => ({ element_id: step.element_id ?? null, ...(step.action === 'key' ? { key: step.key } : {}), ...extra });
      // One step as the page gets it: a key, or an action on a mapped element.
      async function runStep(step, keepWatch) {
        if (step.action === 'key') {
          const pressed = await runKey(tab, {
            key: step.key, shift: step.shift === true, frame: step.frame, elementId: step.local,
            snapshotId, expectName: step.element?.name,
            keepWatch: step.local ? keepWatch : false
          });
          return pressed.error ? { error: pressed.error } : pressed;
        }
        const run = await performStep(tab, {
          productKey,
          snapshotId,
          elementId: step.local,
          action: step.action,
          value: step.action === 'fill' ? step.value : undefined,
          option: step.action === 'select' ? step.option : undefined,
          checked: step.action === 'check' ? step.checked : undefined,
          expectName: step.element.name,
          keepWatch
        }, step.frame);
        return { run, frame: step.frame };
      }
      let index = 0;
      while (index < steps.length) {
        const step = steps[index];
        if (isCancelled(signal)) {
          newTabs.stop();
          return toolError('paused', 'Stopped.');
        }
        if (index > 0) await untilStopped(sleep(betweenStepsTime(random)), signal);
        if (!isCancelled(signal)) {
          await presentAction(tab.id, step.frame, { elementId: step.local, snapshotId, action: step.action, value: step.value }, signal);
        }
        if (isCancelled(signal)) {
          newTabs.stop();
          return stopAfterPointer(tab.id, step.frame);
        }
        const keepWatch = touched.some(item => sameFrame(item, step.frame));
        const attempt = await runStep(step, keepWatch);
        if (attempt.error) {
          results.push(stepResult(step, { ok: false, error: attempt.error.error }));
          break;
        }
        const { run, frame } = attempt;
        if (!touched.some(item => sameFrame(item, frame))) touched.push(frame);
        if (run.gone) {
          results.push(stepResult(step, { ok: false, error: { code: 'stale_snapshot', message: 'This frame changed since the read.' } }));
          break;
        }
        if (!run.ok) {
          if (navigatedDuring(run)) {
            // The page went away while this step ran: it did run, and it ends the batch.
            results.push(stepResult(step, { ok: true }));
            done += 1;
            navigated = true;
            break;
          }
          results.push(stepResult(step, { ok: false, error: { code: 'page_unavailable', message: 'Chrome cannot act on this page.' } }));
          break;
        }
        if (!run.result?.ok) {
          const code = run.result?.code || 'internal';
          // DEL-2348 (navigation): an open list or calendar covers the target: close it
          // (Escape, then a click on neutral space) and try this step once more.
          if (code === 'target_occluded' && run.result.popup === true && !dismissed) {
            dismissed = true;
            const closing = await execute(tab.id, dismissPopup, {}, step.frame);
            if (closing.ok && closing.result?.dismissed) continue;
          }
          // The ids went stale: read again, find the same controls, try once more.
          if ((code === 'stale_snapshot' || code === 'element_not_found') && !retried && !step.frame) {
            retried = true;
            remapped = true;
            const fresh = await remapSteps(tab, steps.slice(index), signal);
            if (fresh?.refused) {
              results.push(stepResult(step, { ok: false, error: { code: fresh.refused.error?.code || 'invalid_args', message: fresh.refused.error?.message || 'This control cannot be used this way.' } }));
              break;
            }
            if (fresh?.stricter) {
              results.push(stepResult(step, { ok: false, error: { code: 'approval_stale', message: 'This control changed since the approval and now reads as riskier. Ask again.' } }));
              break;
            }
            if (fresh) {
              snapshotId = fresh.snapshotId;
              steps.splice(index, steps.length - index, ...fresh.steps);
              continue;
            }
            // A key right after typing in that field (Enter to search): the field just
            // typed in has the focus, so the key goes to the focused element.
            const previous = index > 0 ? steps[index - 1] : null;
            if (step.action === 'key' && previous?.action === 'fill' && previous.local === step.local && results.at(-1)?.ok) {
              steps.splice(index, 1, { ...step, local: null });
              continue;
            }
          }
          results.push(stepResult(step, { ok: false, error: { code, message: run.result?.message || code } }));
          break;
        }
        results.push(stepResult(step, { ok: true, input: run.input || 'synthetic', ...(remapped ? { remapped: true } : {}) }));
        done += 1;
        lastFieldState = run.result.field_state ?? lastFieldState;
        if ((step.action === 'click' || step.action === 'key') && index < steps.length - 1) {
          // A click or a key (Enter) may navigate: a quick look, and a new page ends the batch.
          await sleep(BATCH_NAVIGATION_PEEK_MS);
          const peek = await chromeApi.tabs.get(tab.id).catch(() => null);
          if (!peek || peek.status === 'loading' || (peek.url || '') !== before.url) {
            navigated = true;
            break;
          }
        }
        index += 1;
      }
      if (navigated) {
        for (const step of steps.slice(results.length)) {
          results.push(stepResult(step, { ok: false, error: { code: 'stale_snapshot', message: 'The page changed before this step.' } }));
        }
      }
      const outcome = await verify(tab.id, before, {
        targets: (touched.length ? touched : [null]).map(frame => ({ frame, elementId: null })),
        signal, newTabs, busy
      });
      newTabs.stop();
      if (outcome.verification.url_changed || navigated) latestSnapshots.delete(tab.id);
      if (outcome.verification.field_state === null && lastFieldState) outcome.verification.field_state = lastFieldState;
      return attachPage(ok({
        tab: outcome.tab || toTab(tab),
        done,
        steps: results,
        verification: outcome.verification,
        snapshot_stale: navigated || remapped || outcome.snapshot_stale
      }), tab.id, plan.page, signal);
    }

    // ---------------------------------------------------------------- access

    // The tab `browser.request_tab` would take, without taking it: {tab, domain} or {error}.
    // It is the person's current tab (the active tab of the last focused normal window).
    // The person is usually writing to Limova in the Limova app, which is never shared
    // (blocked_site): then the tab they used just before it in that window is taken
    // (Chrome's `lastAccessed`, Chrome 121+). The controller asks the person about it
    // first, then `adoptTab` takes that very tab.
    async function findActiveTab() {
      const window = await chromeApi.windows?.getLastFocused?.({ windowTypes: ['normal'] }).catch(() => null);
      if (!window || !Number.isInteger(window.id)) return { error: toolError('tab_not_found', 'No Chrome window is open.') };
      const tabs = await chromeApi.tabs.query({ windowId: window.id }).catch(() => []);
      const active = tabs.find(tab => tab.active);
      if (!active) return { error: toolError('tab_not_found', 'No tab is open in this window.') };
      let chosen = active;
      const activeHost = (() => { try { return new URL(active.url || '').hostname.toLowerCase(); } catch { return ''; } })();
      const onOwnDashboard = (product.ownHosts || []).some(own => activeHost === own || activeHost.endsWith(`.${own}`));
      if (onOwnDashboard) {
        const previous = tabs
          .filter(tab => tab.id !== active.id && classifyUrl(tab.url || '').ok && Number.isFinite(tab.lastAccessed))
          .sort((a, b) => b.lastAccessed - a.lastAccessed)[0];
        if (previous) chosen = previous;
      }
      const verdict = classifyUrl(chosen.url || '');
      if (!verdict.ok) return { error: toolError(verdict.code, verdict.code === 'blocked_site' ? 'Limova does not act on this site.' : 'Chrome does not let extensions use this page.') };
      return { tab: chosen, domain: domainOf(chosen.url || '') };
    }

    // `expectedUrl` (DEL-2348): the page the person approved; another page is not taken.
    async function adoptTab(tabId, busy, { expectedUrl } = {}) {
      let tab;
      try {
        tab = await chromeApi.tabs.get(tabId);
      } catch {
        return toolError('tab_not_found', 'This tab was closed.');
      }
      if (!classifyUrl(tab.url || '').ok) return toolError('blocked_site', 'Limova does not act on this site.');
      if (typeof expectedUrl === 'string' && safeUrl(tab.url) !== safeUrl(expectedUrl)) {
        return toolError('stale_snapshot', 'The tab changed page while the person decided. Ask for it again.');
      }
      await loadHandedTabs();
      handedTabs.set(tab.id, productKey);
      await saveHandedTabs();
      // Grouped only in its own window: a group living in another window (Limova's) would
      // move the person's tab out of theirs.
      const groupId = await currentGroupId();
      const group = groupId === null ? null : await chromeApi.tabGroups.get(groupId).catch(() => null);
      if (!group || group.windowId === tab.windowId) await addToGroup(tab.id, busy);
      else announceAgentTab(tab.id, productKey);
      const fresh = await chromeApi.tabs.get(tab.id).catch(() => tab);
      return ok({ tab: toTab(fresh) });
    }

    return {
      product,
      listTabs,
      openTab,
      closeTab,
      readPage,
      screenshot,
      navigate,
      scroll,
      prepareAction,
      executeAction,
      findActiveTab,
      adoptTab,
      releaseHandedTabs,
      setGroupTitle,
      currentGroupId,
      runRead(tool, args, options) {
        switch (tool) {
          case 'browser.list_tabs': return listTabs(args, options);
          case 'browser.open_tab': return withPage(args, () => openTab(args, options), result => result?.data?.tab?.tab_id, options?.signal);
          case 'browser.close_tab': return closeTab(args, options);
          case 'browser.read_page': return readPage(args, options);
          case 'browser.screenshot': return screenshot(args, options);
          case 'browser.navigate': return withPage(args, () => navigate(args, options), () => args.tab_id, options?.signal);
          case 'browser.scroll': return withPage(args, () => scroll(args, options), () => args.tab_id, options?.signal);
          default: return Promise.resolve(toolError('unsupported', `Unknown tool ${tool}`));
        }
      }
    };
  }

  // The connection went away: Chrome's debugging bar goes at once.
  function releaseInput() {
    return Promise.resolve(trustedInput?.detachAll?.()).catch(() => {});
  }

  return { forProduct, isAgentTab, releaseInput };
}
