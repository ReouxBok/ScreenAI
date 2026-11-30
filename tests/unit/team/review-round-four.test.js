// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createTrustedInput } from '../../../src/team/trusted-input.js';
import { createChromeFake, fakeEvent, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348, fourth review of the extension PR: the acted count survives the debugger
// leaving, handed tabs are given back, value_after reads strict dates only, a wheel that
// already scrolled is never followed by a page scroll, an unsolved Turnstile is a robot
// check, a wheel after a fresh attach waits for the bar, and a remapped control gets the
// checks the approved one passed.

const TAB_ID = 812;

function debuggerFake({ onSend } = {}) {
  let attached = false;
  const listeners = [];
  return {
    attach: vi.fn(async () => { attached = true; }),
    detach: vi.fn(async () => { attached = false; }),
    sendCommand: vi.fn(async (_target, method, params) => {
      if (!attached) throw new Error('Debugger is not attached');
      onSend?.(method, params);
      return {};
    }),
    onDetach: { addListener: fn => listeners.push(fn) },
    cancelBar: tabId => { attached = false; listeners.forEach(fn => fn({ tabId }, 'canceled_by_user')); }
  };
}

describe('trusted input (review round four)', () => {
  it('keeps the count of what acted when the person cancels the bar, so nothing is replayed', async () => {
    const debuggerApi = debuggerFake();
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, setTimer: () => null, clearTimer: () => {}, random: () => 0.5 });
    await input.ensure(5);
    await input.click(5, { x: 10, y: 10 });
    expect(input.actedCount(5)).toBe(2);
    debuggerApi.cancelBar(5);
    expect(input.actedCount(5)).toBe(2);
  });

  it('counts an input as acted before it is sent: a send that fails mid-way still counts', async () => {
    const debuggerApi = debuggerFake({ onSend: (method, params) => { if (params?.type === 'mousePressed') throw new Error('Detached while handling command'); } });
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, setTimer: () => null, clearTimer: () => {}, random: () => 0.5 });
    await input.ensure(5);
    await expect(input.click(5, { x: 10, y: 10 })).rejects.toThrow();
    expect(input.actedCount(5)).toBe(1);
  });
});

describe('the engine (review round four)', () => {
  let restoreLayout;
  let scrollHeight;
  let elementFromPoint;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/search');
    document.title = 'Recherche';
    document.body.innerHTML = '<main><h1>Résultats</h1><p>Annonce</p><button id="go">Rechercher</button></main>';
    restoreLayout = installLayout();
    scrollHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'scrollHeight');
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 5_000 });
    elementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => document.querySelector('p');
  });
  afterEach(() => {
    restoreLayout();
    if (scrollHeight) Object.defineProperty(document.documentElement, 'scrollHeight', scrollHeight);
    else delete document.documentElement.scrollHeight;
    document.elementFromPoint = elementFromPoint;
    resetIsolatedWorld();
    document.body.innerHTML = '';
  });

  function setup({ debuggerApi, sleep = vi.fn(async () => {}), tabs } = {}) {
    const chromeApi = createChromeFake({ tabs: tabs || [{ id: TAB_ID, url: 'https://example.com/search', title: 'Recherche', groupId: 7 }] });
    if (debuggerApi) chromeApi.debugger = debuggerApi;
    chromeApi.tabs.ungroup = vi.fn(async ids => { for (const id of [].concat(ids)) chromeApi._tabs.get(id).groupId = -1; });
    chromeApi.tabs.onRemoved = fakeEvent();
    const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0 });
    return { chromeApi, sleep, engine, browser: engine.forProduct(LIMOVA_PRODUCT) };
  }

  it('a wheel that already scrolled is never followed by a page scroll when the read-back fails', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    // The scrolled box is remounted under the wheel: the read-back finds no probe.
    const debuggerApi = debuggerFake({ onSend: (method, params) => { if (params?.type === 'mouseWheel') globalThis.__limovaScrollProbe = null; } });
    const { browser } = setup({ debuggerApi });
    const result = await browser.scroll({ tab_id: TAB_ID, direction: 'down' });
    expect(result.ok).toBe(true);
    expect(result.data.input).toBe('trusted');
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
  });

  it('a wheel right after the debugger came in waits for Chrome\'s bar to settle', async () => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const debuggerApi = debuggerFake();
    const { browser, sleep } = setup({ debuggerApi });
    await browser.scroll({ tab_id: TAB_ID, direction: 'down' });
    expect(sleep).toHaveBeenCalledWith(300);
    window.scrollTo.mockRestore();
  });

  it('gives a handed tab back on « Tout arrêter » or a disconnection: ungrouped and no longer the agent\'s', async () => {
    const { chromeApi, engine, browser } = setup({ tabs: [{ id: 400, url: 'https://example.com/search', title: 'Boîte', groupId: -1 }] });
    expect((await browser.adoptTab(400, false)).ok).toBe(true);
    expect(await engine.isAgentTab(400, [LIMOVA_PRODUCT.id])).toBe(true);
    await browser.releaseHandedTabs();
    expect(chromeApi.tabs.ungroup).toHaveBeenCalledWith(400);
    expect(await engine.isAgentTab(400, [LIMOVA_PRODUCT.id])).toBe(false);
  });

  it('forgets a handed tab the person closed, and « Fermer » ungroups it', async () => {
    const { chromeApi, browser } = setup({ tabs: [{ id: 400, url: 'https://example.com/search', title: 'Boîte', groupId: -1 }, { id: 401, url: 'https://example.com/search', title: 'Autre', groupId: -1 }] });
    await browser.adoptTab(400, false);
    chromeApi.tabs.onRemoved.fire(400);
    const stored = await chromeApi.storage.session.get('limova_handed_tabs_v1');
    expect(Object.keys(stored.limova_handed_tabs_v1 || {})).not.toContain('400');
    await browser.adoptTab(401, false);
    const closed = await browser.runRead('browser.close_tab', { tab_id: 401 }, {});
    expect(closed.data).toMatchObject({ closed: false, released: true });
    expect(chromeApi.tabs.ungroup).toHaveBeenCalledWith(401);
  });

  it('a remapped control gets the approved one\'s checks: a form now sending to a blocked site is refused', async () => {
    const debuggerApi = null;
    const { browser } = setup({ debuggerApi });
    const read = await browser.readPage({ tab_id: TAB_ID });
    const button = read.data.elements.find(element => element.name === 'Rechercher');
    const prepared = await browser.prepareAction('browser.batch', { tab_id: TAB_ID, snapshot_id: read.data.snapshot_id, risk: 'write', risk_reason: null, steps: [{ action: 'click', element_id: button.id, target: 'Rechercher' }] });
    expect(prepared.plan).toBeTruthy();
    // The page re-renders: the same-named button now sends a form to a site Limova never acts on.
    document.body.innerHTML = '<main><form action="https://new.limova.ai/send"><button>Rechercher</button></form></main>';
    const submitted = vi.fn(event => event.preventDefault());
    document.querySelector('form').addEventListener('submit', submitted);
    const result = await browser.executeAction(prepared.plan);
    expect(JSON.stringify(result)).toContain('blocked_site');
    expect(submitted).not.toHaveBeenCalled();
  });
});

describe('value_after and robot checks (review round four)', () => {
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

  it('never reads back an open address or phone field next to the calendar, only the date', async () => {
    document.body.innerHTML = `
      <label for="addr">Adresse</label><input id="addr" type="text" aria-haspopup="listbox" aria-expanded="true" value="12 rue de la Paix">
      <label for="tel">Téléphone</label><input id="tel" type="text" aria-haspopup="listbox" aria-expanded="true" value="06 12 34 56 78">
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
    expect(values).not.toContain('12 rue de la Paix');
    expect(values).not.toContain('06 12 34 56 78');
  });

  it('an unsolved Turnstile is a robot check even when another one on the page passed', async () => {
    document.body.innerHTML = `
      <form><div class="cf-turnstile" style="width:300px;height:65px"><input type="hidden" name="cf-turnstile-response" value="0.abc"></div></form>
      <form><div class="cf-turnstile" style="width:300px;height:65px"><input type="hidden" name="cf-turnstile-response" value=""></div><button>Envoyer</button></form>`;
    const browser = setup();
    const read = await browser.readPage({ tab_id: TAB_ID });
    expect(read.data.blocked_by_site).toBe('captcha');
  });
});
