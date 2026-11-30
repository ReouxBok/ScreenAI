// team-controller.js — The « Limova » connection's rules: the person's approval on this
// device, autonomy, pause, take-over and « Tout arrêter » (TEAM-724, DEL-2348).
//
// The socket (device-socket.js) hands every `call`, `set_autonomy` and
// `browser_control` to this controller. The controller decides, the engine
// (browser-engine.js) acts:
//
// - paused: every call answers `paused`; the person resumes from Charly's side panel
//   (« Reprendre »);
// - taken over (« Prendre la main »): new calls are held (`progress` `taken_over`) and
//   run in order on « Rendre la main »; a call still held at its deadline answers
//   `taken_over`;
// - otherwise reads run at once, and actions run once the person's level allows them.
//   The engine still checks every action (sensitive fields, blocked sites, stale ids).
//   `browser.press_key` and `browser.upload` are actions like the others (Enter on
//   « Payer » is `pay`); a key pressed on the focused element names no element;
// - « Tout arrêter » cancels running and held calls (`paused`), sets paused and sends
//   `state`.
//
// The person approves on this device, in the extension's own window (approvals.js).
// Before an action or `browser.request_tab` that the level set by the server requires
// (`needsDeviceApproval`, judged on the stricter of the server's and the extension's
// readings), the window asks, with `progress` `waiting_approval`; « Refuser » answers
// `denied_by_owner`, no answer `approval_timeout`. « Accès complet » asks nothing. A
// payment is refused at every level (`payment_confirmation_required`, Reouven
// 2026-11-29: Limova pays nothing yet). The window lists every step and the whole text
// that will be typed. After « Autoriser », the element is read again: a stricter
// reading, or a change in what the window showed (the element renamed, another site),
// asks again. `browser.request_tab` names the tab before asking, and joins that very
// tab only if it is still on that page. The Limova api also sends `needs_approval: true`
// when it wants the person's yes (a page warned of hidden instructions in that turn, or
// its own level; never at « Accès complet »): the window then asks whatever the level,
// before an action, `browser.request_tab`, `browser.open_tab` or `browser.navigate`. It
// can only add a question, never remove one. The model's own words (`reason`) are shown
// as the agent's.
//
// « Autoriser pour ce site pendant cette tâche » (DEL-2348, site-grants.js): the window
// offers it for an action or a page to open on a site, never for a reason that always
// asks (send, publish, delete, book), for `browser.request_tab` or a level raise. The
// grant then covers the following calls of the same task (`turn_id`) on that site,
// `needs_approval` included; it ends with the task, « Tout arrêter », a lower level or
// the connection going away.
//
// `set_autonomy` (from the Limova app): a lower level applies at once; a higher one
// (« Approuver pour moi », « Accès complet ») waits for the person's « Confirmer » in the
// extension's window, like the Mac's consent card (DEL-2348): never more power without
// the person's yes on this device. Answers `applied`, `rejected` (« Annuler », the window
// closed, a newer level) or `timeout`. It sends `state` before answering an applied level
// and never resumes a paused app.

import { DEFAULT_AUTONOMY, isAutonomyLevel } from './products.js';
import {
  classifyAction, isPaymentClass, needsDeviceApproval, readServerRisk, stricterRisk, toolKind
} from './risk.js';
import { BATCH_MAX_STEPS, toolError } from './browser-engine.js';
import { isGrantable } from './site-grants.js';

const DEFAULT_READ_DEADLINE_MS = 40_000;
const DEFAULT_ACTION_DEADLINE_MS = 115_000;
// What the approval window shows (DEL-2348): every step (a batch has at most
// BATCH_MAX_STEPS), names cut at APPROVAL_MAX_TEXT, the text to type in full (the
// engine caps it at 5000 characters).
const APPROVAL_MAX_TEXT = 120;
// Invisible format characters (bidi overrides, zero-width) never reach the window.
const FORMAT_CHARACTERS = /\p{Cf}/gu;
// Control characters, except the tab and the line break a typed text may hold.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
// A reading still changing after this many « Autoriser » ends the call.
const APPROVAL_MAX_ROUNDS = 3;
// Order of the levels: a move up asks the person, a move down applies at once.
const LEVEL_RANK = Object.freeze({ ask_every_time: 0, approve_for_me: 1, full_access: 2 });
// `browser.request_tab` hands the person's own tab to the agent: risky by itself.
const ACCESS_RISK = Object.freeze({ risk: 'risky', reason: null });
// The reads the api may ask the person about (`needs_approval`), and what the window says.
const ASKED_READ_STEPS = Object.freeze({ 'browser.open_tab': 'open', 'browser.navigate': 'navigate' });
const NO_RISK = Object.freeze({ risk: 'write', reason: null });

function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// What the window shows before a page opens: its address, or back, forward or reload.
function readApprovalStep(call) {
  const args = call.args || {};
  const action = args.url ? ASKED_READ_STEPS[call.tool] : String(args.action || 'navigate');
  return { kind: 'action', domain: hostOf(args.url), steps: [{ action, target: approvalText(args.url || ''), value: '', key: '', files: 0 }] };
}

function approvalText(value) {
  const text = String(value ?? '').replace(FORMAT_CHARACTERS, '').replace(/\s+/g, ' ').trim();
  return text.length > APPROVAL_MAX_TEXT ? `${text.slice(0, APPROVAL_MAX_TEXT - 1)}…` : text;
}

// The text that will be typed, whole, with its line breaks.
function typedText(value) {
  return String(value ?? '').replace(FORMAT_CHARACTERS, '').replace(CONTROL_CHARACTERS, '');
}

// Enter in a search field (DEL-2348) runs a search: the window says « Lancer la
// recherche « … » » with the text typed just before, not « Appuyer sur Enter ».
function isSearchKey(step) {
  return step.action === 'key' && step.key === 'Enter' && step.element?.is_search === true;
}

function approvalStep(step, searched = '') {
  // A checkbox step says which way it goes: the person must see whether a consent box
  // gets ticked or unticked.
  const action = step.action === 'check' && typeof step.checked === 'boolean'
    ? (step.checked ? 'check_on' : 'check_off')
    : isSearchKey(step) ? (searched ? 'search' : 'searchIn') : step.action;
  return {
    action,
    // A name Limova made up for an unnamed control: the window says so.
    ...(step.element?.generated_name === true ? { generated: true } : {}),
    target: approvalText(step.element?.name || step.target),
    value: step.action === 'fill' ? typedText(step.value) : step.action === 'select' ? approvalText(step.option) : action === 'search' ? approvalText(searched) : '',
    key: step.action === 'key' ? String(step.key || '') : '',
    files: step.action === 'upload' && Array.isArray(step.files) ? step.files.length : 0
  };
}

// The steps the person approves, in order: a batch's steps, or the one action.
function approvalSteps(call, plan) {
  const args = call.args || {};
  const steps = plan.kind === 'batch'
    ? plan.steps
    : [{ ...args, action: String(call.tool).replace('browser.', '').replace('press_key', 'key'), element: plan.element }];
  // The text a step typed in each field, for a search run on that field afterwards.
  const typed = new Map();
  return {
    steps: steps.slice(0, BATCH_MAX_STEPS).map(step => {
      const shown = approvalStep(step, typed.get(step.element_id) || '');
      if (step.action === 'fill' && step.element_id) typed.set(step.element_id, String(step.value ?? ''));
      return shown;
    })
  };
}

// What the window shows about an action: its site and its steps.
function approvalView(call, plan) {
  return { domain: plan.domain || '', ...approvalSteps(call, plan) };
}

function sameView(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

// Does `next` ask for more than `current` (riskier, or a weightier reason)?
function isStricter(current, next) {
  const merged = stricterRisk(current, next);
  return merged.risk !== current.risk || merged.reason !== current.reason;
}

export function createTeamController({
  product,
  initial = {},
  store,
  browser,
  // approvals.js manager: the person's yes or no in the extension's window.
  approvals = null,
  // site-grants.js: « Autoriser pour ce site pendant cette tâche ».
  grants = null,
  timers = globalThis,
  now = () => Date.now(),
  onStateChange = () => {},
  onBusyChange = () => {}
}) {
  const state = {
    autonomy: isAutonomyLevel(initial.autonomy) ? initial.autonomy : DEFAULT_AUTONOMY,
    paused: initial.paused === true,
    control: 'agent'
  };
  const running = new Map();
  const held = [];
  let socket = null;
  // A higher level waiting for the person's « Confirmer » (DEL-2348).
  let pendingRaise = null;

  function getState() {
    return { ...state };
  }

  function sendState() {
    socket?.sendState?.();
    onStateChange(getState());
  }

  function busyChanged() {
    onBusyChange({ running: running.size, held: held.length, control: state.control });
    Promise.resolve(browser?.setGroupTitle?.(running.size > 0)).catch(() => {});
  }

  function deadlineOf(call, kind) {
    const deadline = Number(call.deadline_ms);
    if (Number.isFinite(deadline) && deadline > now()) return deadline;
    return now() + (kind === 'read' ? DEFAULT_READ_DEADLINE_MS : DEFAULT_ACTION_DEADLINE_MS);
  }

  // Ask on the device; anything but « Autoriser » is the call's answer.
  // `deadlineKind`: the call's own kind, so a read (`browser.open_tab`) waits no longer
  // than the server waits for a read. Returns `{ error }` when the call must not run,
  // `{ asked }` otherwise (`asked`: the person answered in the window, so what it showed
  // is read again before acting). A site grant of this task covers the question.
  async function approveOnDevice(call, ctx, signal, risk, details, forced = false, deadlineKind = 'action') {
    if (!forced && !needsDeviceApproval(state.autonomy, risk)) return { asked: false };
    const request = { turnId: call.args?.turn_id, kind: details.kind, domain: details.domain || '', reason: risk.reason };
    // `approval_strict`: the Limova api wants a yes for this very call (a page of this
    // task carried hidden instructions), so no site grant covers it or is offered.
    const strict = call.args?.approval_strict === true;
    if (!strict && await grants?.covers(product.id, request)) return { asked: false };
    ctx.progress?.('waiting_approval');
    const siteGrant = grants !== null && !strict && isGrantable(request);
    const grantedSite = grants ? await grants.activeSite(product.id, request) : null;
    const outcome = approvals
      ? await approvals.request({
        productId: product.id,
        productLabel: product.label,
        productColor: product.color,
        reason: risk.reason,
        ...details,
        ...(siteGrant ? { site_grant: true } : {}),
        ...(grantedSite ? { granted_site: grantedSite } : {})
      }, { deadlineMs: deadlineOf(call, deadlineKind), signal })
      : { decision: 'deny' };
    if (outcome.decision === 'approve') {
      if (state.paused || signal.aborted) return { error: toolError('paused', 'Paused by the person.') };
      if (outcome.scope === 'site' && siteGrant) await grants.grant(product.id, request);
      return { asked: true };
    }
    if (outcome.decision === 'deny') return { error: toolError('denied_by_owner', 'The person refused on this device.') };
    if (outcome.decision === 'timeout') return { error: toolError('approval_timeout', 'The person did not answer in time.') };
    return { error: toolError('paused', 'Stopped by the person.') };
  }

  // The tab is named before asking; after « Autoriser », that very tab joins
  // the group, only if it is still on the page the person saw.
  async function requestTabOnDevice(call, ctx, signal) {
    const found = await browser.findActiveTab();
    if (found.error) return found.error;
    const answer = await approveOnDevice(call, ctx, signal, stricterRisk(readServerRisk(call.args || {}), ACCESS_RISK), {
      kind: 'request_tab',
      domain: found.domain || '',
      explanation: approvalText(call.args?.reason)
    }, isAsked(call));
    if (answer.error) return answer.error;
    return await browser.adoptTab(found.tab.id, true, { expectedUrl: found.tab.url || '' });
  }

  // An approval can wait up to 90 s. After « Autoriser » the element is read
  // again; a stricter reading (it now pays, sends, deletes…), or anything the window
  // showed that changed (an element renamed, another site), asks again.
  async function approveActionOnDevice(call, ctx, signal, firstPlan, firstRisk) {
    const args = call.args || {};
    let plan = firstPlan;
    let risk = firstRisk;
    const forced = isAsked(call);
    for (let round = 0; round < APPROVAL_MAX_ROUNDS; round += 1) {
      if (isPaymentClass(risk)) return { error: paymentRefused() };
      const shown = approvalView(call, plan);
      const answer = await approveOnDevice(call, ctx, signal, risk, { kind: 'action', ...shown }, forced);
      if (answer.error) return { error: answer.error };
      if (!answer.asked) return { plan };
      const again = await browser.prepareAction(call.tool, args);
      if (again.error) return { error: again.error };
      const next = stricterRisk(readServerRisk(args), again.plan.local || classifyAction(call.tool, again.plan.element || {}));
      plan = again.plan;
      if (!isStricter(risk, next) && sameView(shown, approvalView(call, plan))) return { plan };
      risk = stricterRisk(risk, next);
    }
    return { error: toolError('stale_snapshot', 'The page kept changing while the person decided. Read it again.') };
  }

  // Limova pays nothing yet, at any level.
  function paymentRefused() {
    return toolError('payment_confirmation_required', 'Limova does not pay or buy anything yet: the person finishes it.');
  }

  // The Limova api wants the person's yes for this call (`needs_approval`).
  function isAsked(call) {
    return call.args?.needs_approval === true;
  }

  async function execute(call, ctx, signal) {
    const kind = toolKind(call.tool);
    const args = call.args || {};
    if (kind === 'read') {
      if (isAsked(call) && ASKED_READ_STEPS[call.tool]) {
        const answer = await approveOnDevice(call, ctx, signal, NO_RISK, readApprovalStep(call), true, 'read');
        if (answer.error) return answer.error;
      }
      return await browser.runRead(call.tool, args, { signal, busy: true });
    }

    if (kind === 'access') {
      if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 200) {
        return toolError('invalid_args', 'reason must be 1 to 200 characters');
      }
      if (state.paused || signal.aborted) return toolError('paused', 'Paused by the person.');
      return await requestTabOnDevice(call, ctx, signal);
    }

    // Actions: check, judge, ask as the person's level requires, then act.
    const prepared = await browser.prepareAction(call.tool, args);
    if (prepared.error) return prepared.error;
    const { plan } = prepared;
    // The engine reads each action (a batch: the strictest of its steps).
    const local = plan.local || classifyAction(call.tool, plan.element || {});
    const approved = await approveActionOnDevice(call, ctx, signal, plan, stricterRisk(readServerRisk(args), local));
    if (approved.error) return approved.error;
    return await browser.executeAction(approved.plan, { signal, busy: true });
  }

  async function run(call, ctx) {
    const abort = new AbortController();
    let cancel;
    const cancelled = new Promise(resolve => {
      cancel = (code = 'paused', message = 'Stopped by the person.') => {
        abort.abort();
        resolve(toolError(code, message));
      };
    });
    running.set(call.call_id, { cancel, kind: toolKind(call.tool) });
    busyChanged();
    try {
      return await Promise.race([
        execute(call, ctx, abort.signal).catch(error => toolError('internal', String(error?.message || 'internal').slice(0, 200))),
        cancelled
      ]);
    } finally {
      running.delete(call.call_id);
      busyChanged();
    }
  }

  function hold(call, ctx) {
    return new Promise(resolve => {
      const item = { call, ctx, resolve, timer: null };
      const kind = toolKind(call.tool);
      item.timer = timers.setTimeout(() => {
        const index = held.indexOf(item);
        if (index >= 0) held.splice(index, 1);
        busyChanged();
        resolve(toolError('taken_over', 'The person is driving the browser. Ask them to hand back with « Rendre la main ».'));
      }, Math.max(0, deadlineOf(call, kind) - now()));
      held.push(item);
      if (state.control === 'owner') ctx.progress?.('taken_over');
      busyChanged();
    });
  }

  // One drain at a time: handing back twice during a drain must not run held calls
  // side by side or out of order.
  let draining = false;
  async function drainHeld() {
    if (draining) return;
    draining = true;
    try {
      await drainQueue();
    } finally {
      draining = false;
    }
  }

  async function drainQueue() {
    while (held.length) {
      if (state.control === 'owner') return;
      if (state.paused) {
        for (const item of held.splice(0)) {
          timers.clearTimeout(item.timer);
          item.resolve(toolError('paused', 'Limova is paused in this browser.'));
        }
        busyChanged();
        return;
      }
      const item = held.shift();
      timers.clearTimeout(item.timer);
      busyChanged();
      item.resolve(await run(item.call, item.ctx));
    }
  }

  async function handleCall(call, ctx = {}) {
    if (!toolKind(call.tool)) return toolError('unsupported', `This version does not know ${String(call.tool).slice(0, 60)}.`);
    if (state.paused) return toolError('paused', 'Limova is paused in this browser.');
    // A call of another task ends the site grants of the previous one.
    await grants?.noteTurn(product.id, call.args?.turn_id);
    // While held calls are being drained (or still wait), a new call queues behind them
    // so nothing runs alongside or before them.
    if (state.control === 'owner' || draining || held.length) {
      const pending = hold(call, ctx);
      if (state.control !== 'owner' && !draining) drainHeld();
      return pending;
    }
    return run(call, ctx);
  }

  async function applyAutonomy(level) {
    // Apply and announce before persisting: two quick changes must each send their own
    // `state` before their own answer, never the other one's level.
    state.autonomy = level;
    sendState();
    await store?.update(product.id, { autonomy: level }).catch(() => null);
  }

  // From the Limova app. A newer level replaces a raise still waiting for the person.
  async function handleSetAutonomy(message) {
    const level = message?.autonomy;
    if (!isAutonomyLevel(level)) return { status: 'rejected' };
    pendingRaise?.abort();
    pendingRaise = null;
    if (level === state.autonomy) return { status: 'applied' };
    if (LEVEL_RANK[level] < LEVEL_RANK[state.autonomy]) {
      // A lower level ends the site grants: the person wants to be asked more, not less.
      await grants?.clear(product.id);
      await applyAutonomy(level);
      return { status: 'applied' };
    }
    const raise = new AbortController();
    pendingRaise = raise;
    const deadline = Number(message.deadline_ms);
    const outcome = approvals
      ? await approvals.request({
        kind: 'autonomy',
        level,
        productId: product.id,
        productLabel: product.label,
        productColor: product.color
      }, { deadlineMs: Number.isFinite(deadline) ? deadline : undefined, signal: raise.signal })
      : { decision: 'deny' };
    if (pendingRaise === raise) pendingRaise = null;
    if (outcome.decision === 'approve' && !raise.signal.aborted) {
      await applyAutonomy(level);
      return { status: 'applied' };
    }
    return { status: outcome.decision === 'timeout' ? 'timeout' : 'rejected' };
  }

  function takeOver() {
    if (state.control !== 'owner') {
      state.control = 'owner';
      // A batch already running stops before its next step: the person has the browser.
      for (const entry of [...running.values()]) if (entry.kind === 'action') entry.cancel('taken_over', 'The person took over the browser; the rest of the action did not run. Ask them to hand back with « Rendre la main ».');
      sendState();
      busyChanged();
    }
    return { status: 'applied', control: state.control, paused: state.paused };
  }

  function handBack() {
    if (state.control !== 'agent') {
      state.control = 'agent';
      sendState();
      busyChanged();
      drainHeld();
    }
    return { status: 'applied', control: state.control, paused: state.paused };
  }

  function stopAll() {
    state.paused = true;
    grants?.clear(product.id);
    void Promise.resolve(browser.releaseHandedTabs?.()).catch(() => {});
    for (const entry of [...running.values()]) entry.cancel();
    for (const item of held.splice(0)) {
      timers.clearTimeout(item.timer);
      item.resolve(toolError('paused', 'Stopped by the person.'));
    }
    store?.update(product.id, { paused: true }).catch(() => null);
    sendState();
    busyChanged();
    return { status: 'applied', control: state.control, paused: true };
  }

  function resume() {
    if (!state.paused) return getState();
    state.paused = false;
    store?.update(product.id, { paused: false }).catch(() => null);
    sendState();
    drainHeld();
    return getState();
  }

  function handleBrowserControl(message) {
    switch (message?.action) {
      case 'take_over': return takeOver();
      case 'hand_back': return handBack();
      case 'stop_all': return stopAll();
      default: return { status: 'rejected', control: state.control, paused: state.paused };
    }
  }

  // The connection is going away (Déconnecter, 4401): nothing may keep running.
  function dispose() {
    grants?.clear(product.id);
    void Promise.resolve(browser.releaseHandedTabs?.()).catch(() => {});
    pendingRaise?.abort();
    pendingRaise = null;
    for (const entry of [...running.values()]) entry.cancel();
    for (const item of held.splice(0)) {
      timers.clearTimeout(item.timer);
      item.resolve(toolError('paused', 'Disconnected.'));
    }
    socket = null;
    busyChanged();
  }

  return {
    product,
    getState,
    attachSocket(next) { socket = next; },
    handleCall,
    handleSetAutonomy,
    handleBrowserControl,
    takeOver,
    handBack,
    stopAll,
    resume,
    dispose,
    counts: () => ({ running: running.size, held: held.length })
  };
}
