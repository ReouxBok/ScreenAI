// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createTrustedInput, TRUSTED_INPUT_TIMING } from '../../../src/team/trusted-input.js';
import { classifyKey } from '../../../src/team/risk.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348, third review of the extension PR: a line break never presses Enter, the
// debugger stays while a long text is typed, a partly-run action is never run twice,
// a search keeps its form's reason, handed-over tabs are the person's, the person's
// window never jumps, Stop ends the scroll pause, clearing a field works, value_after
// reads dates only, a passed Turnstile is not a robot check, the zoom is honoured, and a
// remapped control that reads riskier asks again.

const TAB_ID = 812;

function debuggerFake({ failOn } = {}) {
  let attached = false;
  const listeners = [];
  return {
    attach: vi.fn(async () => { attached = true; }),
    detach: vi.fn(async () => { attached = false; }),
    sendCommand: vi.fn(async (_target, method, params) => {
      if (!attached) throw new Error('Debugger is not attached');
      if (failOn && failOn(method, params)) throw new Error('Detached while handling command');
      return {};
    }),
    onDetach: { addListener: fn => listeners.push(fn) }
  };
}

const sent = (fake, method) => fake.sendCommand.mock.calls.filter(call => call[1] === method).map(call => call[2]);

describe('trusted input (review round three)', () => {
  it('inserts a line break as text, never as an Enter key press', async () => {
    const debuggerApi = debuggerFake();
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, setTimer: () => null, clearTimer: () => {} });
    await input.ensure(5);
    await input.type(5, 'a\nb');
    const keys = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(keys.some(event => event.key === 'Enter')).toBe(false);
    expect(keys.filter(event => event.type === 'keyDown').map(event => event.text)).toEqual(['a', 'b']);
    expect(sent(debuggerApi, 'Input.insertText')).toEqual([{ text: '\n' }]);
  });

  it('keeps the debugger while a long text is typed (the idle detach waits for the last key)', async () => {
    let time = 0;
    const pending = [];
    const setTimer = (fn, ms) => { const handle = { fn, at: time + ms, cleared: false }; pending.push(handle); return handle; };
    const clearTimer = handle => { if (handle) handle.cleared = true; };
    const sleep = async ms => {
      time += ms;
      for (const handle of pending) {
        if (!handle.cleared && handle.at <= time) { handle.cleared = true; await handle.fn(); }
      }
    };
    const debuggerApi = debuggerFake();
    const input = createTrustedInput({
      chromeApi: { debugger: debuggerApi }, sleep, now: () => time, setTimer, clearTimer,
      timing: { ...TRUSTED_INPUT_TIMING, charMinMs: 70, charMaxMs: 70 }
    });
    await input.ensure(5);
    await expect(input.type(5, 'x'.repeat(150))).resolves.toBeUndefined();
    expect(debuggerApi.detach).not.toHaveBeenCalled();
  });

  it('counts the inputs that act on the page, not the moves', async () => {
    const debuggerApi = debuggerFake();
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, setTimer: () => null, clearTimer: () => {}, random: () => 0.5 });
    await input.ensure(5);
    expect(input.actedCount(5)).toBe(0);
    await input.click(5, { x: 10, y: 10 });
    expect(input.actedCount(5)).toBe(2);
  });
});

describe('risk: Enter in a search field (review round three)', () => {
  const field = extra => ({ role: 'searchbox', tag: 'input', editable: true, multiline: false, is_search: true, in_form: true, ...extra });

  it('keeps the form\'s reason: a search sent to another site is an external form', () => {
    expect(classifyKey('Enter', field({ form: { method: 'get', external: true } }))).toEqual({ risk: 'risky', reason: 'external_form' });
  });

  it('keeps the page\'s reason: a search on an account page stays « account »', () => {
    expect(classifyKey('Enter', field({ form: { method: 'get' }, page: { path: '/settings/billing' } }))).toEqual({ risk: 'risky', reason: 'account' });
  });

  it('a plain same-site search stays a write', () => {
    expect(classifyKey('Enter', field({ form: { method: 'get' } }))).toEqual({ risk: 'write', reason: null });
  });
});

describe('the engine (review round three)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/search');
    document.title = 'Recherche';
    document.body.innerHTML = `
      <label for="q">Recherche</label><input id="q" type="text" value="ancien">
      <button id="go">Rechercher</button>`;
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
    document.body.innerHTML = '';
  });

  function setup({ debuggerApi, tab = {}, sleep = vi.fn(async () => {}), now = steppingClock(), scrollBurst, chromeExtra = {} } = {}) {
    const chromeApi = createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://example.com/search', title: 'Recherche', groupId: 7, ...tab }] });
    if (debuggerApi) chromeApi.debugger = debuggerApi;
    Object.assign(chromeApi.tabs, chromeExtra);
    const engine = createBrowserEngine({ chromeApi, sleep, now, random: () => 0, ...(scrollBurst ? { scrollBurst } : {}) });
    return { chromeApi, sleep, browser: engine.forProduct(LIMOVA_PRODUCT) };
  }

  async function prepare(browser, action, name, extra = {}) {
    const read = await browser.readPage({ tab_id: TAB_ID });
    const id = read.data.elements.find(element => element.name === name).id;
    return browser.prepareAction(action, { tab_id: TAB_ID, snapshot_id: read.data.snapshot_id, element_id: id, target: name, risk: 'write', risk_reason: null, ...extra });
  }

  it('a one-line field never gets the line break (no Enter pressed, no submission)', async () => {
    const debuggerApi = debuggerFake();
    const { browser } = setup({ debuggerApi });
    const prepared = await prepare(browser, 'browser.fill', 'Recherche', { value: 'vélo\nrouge' });
    const result = await browser.executeAction(prepared.plan);
    expect(result.data.input).toBe('trusted');
    const keys = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(keys.some(event => event.key === 'Enter')).toBe(false);
    expect(keys.filter(event => event.type === 'keyDown').map(event => event.text).join('')).toBe('vélorouge');
  });

  it('clearing a field (an empty fill) erases its text through Chrome', async () => {
    const debuggerApi = debuggerFake();
    const { browser } = setup({ debuggerApi });
    const prepared = await prepare(browser, 'browser.fill', 'Recherche', { value: '' });
    await browser.executeAction(prepared.plan);
    const keys = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(keys.some(event => event.key === 'Backspace')).toBe(true);
  });

  it('an action stopped after part of it ran is never run again by page events', async () => {
    const debuggerApi = debuggerFake({ failOn: (method, params) => method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' });
    const { browser } = setup({ debuggerApi });
    const scripted = vi.fn();
    document.getElementById('go').addEventListener('click', scripted);
    const prepared = await prepare(browser, 'browser.click', 'Rechercher');
    const result = await browser.executeAction(prepared.plan);
    expect(JSON.stringify(result)).toContain('partial_action');
    expect(scripted).not.toHaveBeenCalled();
  });

  it('clicks at the tab\'s zoom, after letting the viewport settle once the debugger came in', async () => {
    const debuggerApi = debuggerFake();
    const { browser, sleep } = setup({ debuggerApi, chromeExtra: { getZoom: vi.fn(async () => 1.25) } });
    const prepared = await prepare(browser, 'browser.click', 'Rechercher');
    await browser.executeAction(prepared.plan);
    const press = sent(debuggerApi, 'Input.dispatchMouseEvent').find(event => event.type === 'mousePressed');
    expect(press).toMatchObject({ x: 75, y: 25 });
    expect(sleep).toHaveBeenCalledWith(300);
  });

  it('never brings a tab to the front in the person\'s own window', async () => {
    const { chromeApi, browser } = setup({ tab: { active: false } });
    // The person's own tab sits in the same window: it is theirs, not Limova's.
    chromeApi._tabs.set(401, { id: 401, windowId: 1, url: 'https://mail.example.com/', title: 'Boîte', status: 'complete', active: true, groupId: -1 });
    await browser.readPage({ tab_id: TAB_ID });
    expect(chromeApi.tabs.update).not.toHaveBeenCalledWith(TAB_ID, { active: true });
  });

  it('« Tout arrêter » ends the scroll pause at once', async () => {
    const controller = new AbortController();
    const { browser } = setup({
      sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 30_000))),
      now: () => Date.now(),
      scrollBurst: { max: 1, windowMs: 10_000 }
    });
    await browser.scroll({ tab_id: TAB_ID, direction: 'down' });
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    const result = await browser.scroll({ tab_id: TAB_ID, direction: 'down' }, { signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.error?.code).toBe('paused');
  }, 15_000);
});

describe('handed-over tabs are the person\'s (review round three)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/inbox');
    document.body.innerHTML = '<h1>Boîte</h1><button>Lire</button>';
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
    document.body.innerHTML = '';
  });

  it('is never moved into another window\'s group, stays usable and is never closed', async () => {
    // The agent's group (7) lives in Limova's own window (2); the person's tab in theirs (1).
    const chromeApi = createChromeFake({ tabs: [{ id: 400, url: 'https://mail.example.com/inbox', title: 'Boîte', groupId: -1, windowId: 1 }], windowId: 2 });
    chromeApi._tabs.get(400).windowId = 1;
    const engine = createBrowserEngine({ chromeApi, sleep: async () => {}, now: steppingClock(), random: () => 0 });
    const browser = engine.forProduct(LIMOVA_PRODUCT);
    const adopted = await browser.adoptTab(400, false);
    expect(adopted.ok).toBe(true);
    expect(chromeApi.tabs.group).not.toHaveBeenCalledWith(expect.objectContaining({ tabIds: [400] }));
    const read = await browser.readPage({ tab_id: 400 });
    expect(read.ok).toBe(true);
    const closed = await browser.runRead('browser.close_tab', { tab_id: 400 }, {});
    expect(closed.data).toMatchObject({ closed: false, released: true });
    expect(chromeApi.tabs.remove).not.toHaveBeenCalledWith(400);
  });
});

describe('value_after and robot checks (review round three)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/');
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
    document.body.innerHTML = '';
  });

  function setup() {
    const chromeApi = createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://example.com/', title: 'Voyage', groupId: 7 }] });
    const engine = createBrowserEngine({ chromeApi, sleep: vi.fn(async () => {}), now: steppingClock(), random: () => 0.5 });
    return engine.forProduct(LIMOVA_PRODUCT);
  }

  it('reads back a date, never another value of a field near the calendar', async () => {
    document.body.innerHTML = `
      <label for="city">Ville de départ</label><input id="city" type="text" value="Paris">
      <label for="when">Date de départ</label><input id="when" type="text" aria-haspopup="dialog" aria-expanded="true" value="">
      <div role="dialog" class="calendar"><button aria-label="15 January 2027">15</button></div>`;
    document.querySelector('[aria-label="15 January 2027"]').addEventListener('click', () => { document.getElementById('when').value = '15/01/2027'; });
    const browser = setup();
    const read = await browser.readPage({ tab_id: TAB_ID });
    const day = read.data.elements.find(element => element.name === '15 January 2027');
    const prepared = await browser.prepareAction('browser.batch', { tab_id: TAB_ID, snapshot_id: read.data.snapshot_id, risk: 'write', risk_reason: null, steps: [{ action: 'click', element_id: day.id, target: '15 January 2027' }] });
    const result = await browser.executeAction(prepared.plan);
    const values = (result.data.verification.value_after || []).map(item => item.value);
    expect(values).toContain('15/01/2027');
    expect(values).not.toContain('Paris');
  });

  it('a Turnstile that already passed is not a robot check; Cloudflare\'s interstitial is', async () => {
    document.body.innerHTML = `
      <form><div class="cf-turnstile"><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x" style="width:300px;height:65px"></iframe>
      <input type="hidden" name="cf-turnstile-response" value="0.abc"></div><button>Envoyer</button></form>`;
    const browser = setup();
    const passed = await browser.readPage({ tab_id: TAB_ID });
    expect(passed.data.blocked_by_site).toBeUndefined();
    document.body.innerHTML = '<div id="challenge-running">Just a moment…</div>';
    const interstitial = await browser.readPage({ tab_id: TAB_ID });
    expect(interstitial.data.blocked_by_site).toBe('captcha');
  });
});
