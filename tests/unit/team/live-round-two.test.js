// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createApprovalManager } from '../../../src/team/approvals.js';
import { classifyKey, classifyAction, needsDeviceApproval, reasonFromName } from '../../../src/team/risk.js';
import { createTeamController } from '../../../src/team/team-controller.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348, second live run (Air France, Leboncoin, Doctolib, Wikipédia, 2026-11-30):
// a higher level is confirmed in Chrome, the approval window comes to the front, a search
// is not a sending, Enter after typing still lands, a menu off to the side does not
// « cover » a calendar, the three-tab cap survives the worker's sleep, and booking asks.

const TAB_ID = 913;
const byName = (data, name) => data.elements.find(element => element.name === name);

function controllerWith(decision, autonomy = 'ask_every_time') {
  const approvals = { request: vi.fn(async () => (typeof decision === 'function' ? decision() : { decision })) };
  const store = { update: vi.fn(async () => ({})) };
  const socket = { sendState: vi.fn() };
  const controller = createTeamController({ product: LIMOVA_PRODUCT, initial: { autonomy }, store, browser: {}, approvals });
  controller.attachSocket(socket);
  return { controller, approvals, store, socket };
}

describe('a higher level from the Limova app is confirmed in Chrome', () => {
  it('« Annuler » keeps the level in force and answers rejected; nothing is stored', async () => {
    const { controller, approvals, store, socket } = controllerWith('deny');
    const answer = await controller.handleSetAutonomy({ autonomy: 'full_access', request_id: 'r1', deadline_ms: Date.now() + 50_000 });
    expect(answer).toEqual({ status: 'rejected' });
    expect(approvals.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'autonomy', level: 'full_access' }), expect.objectContaining({ deadlineMs: expect.any(Number) }));
    expect(controller.getState().autonomy).toBe('ask_every_time');
    expect(store.update).not.toHaveBeenCalled();
    expect(socket.sendState).not.toHaveBeenCalled();
  });

  it('« Confirmer » applies it; no answer is a timeout; « Approuver pour moi » asks too', async () => {
    const confirmed = controllerWith('approve');
    expect(await confirmed.controller.handleSetAutonomy({ autonomy: 'approve_for_me' })).toEqual({ status: 'applied' });
    expect(confirmed.controller.getState().autonomy).toBe('approve_for_me');
    expect(confirmed.approvals.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'autonomy', level: 'approve_for_me' }), expect.anything());
    const silent = controllerWith('timeout');
    expect(await silent.controller.handleSetAutonomy({ autonomy: 'full_access' })).toEqual({ status: 'timeout' });
    expect(silent.controller.getState().autonomy).toBe('ask_every_time');
  });

  it('a lower level applies at once, without a window', async () => {
    const { controller, approvals } = controllerWith('deny', 'full_access');
    expect(await controller.handleSetAutonomy({ autonomy: 'ask_every_time' })).toEqual({ status: 'applied' });
    expect(controller.getState().autonomy).toBe('ask_every_time');
    expect(approvals.request).not.toHaveBeenCalled();
  });

  it('a newer level replaces a raise still waiting: the raise is rejected, the new level stands', async () => {
    let release;
    const { controller } = controllerWith(() => new Promise(resolve => { release = resolve; }), 'approve_for_me');
    let aborted = false;
    const raise = controller.handleSetAutonomy({ autonomy: 'full_access' });
    await Promise.resolve();
    const lower = await controller.handleSetAutonomy({ autonomy: 'ask_every_time' });
    release({ decision: 'approve' });
    const raised = await raise;
    aborted = raised.status === 'rejected';
    expect(lower).toEqual({ status: 'applied' });
    expect(aborted).toBe(true);
    expect(controller.getState().autonomy).toBe('ask_every_time');
  });
});

describe('the approval window comes to the front', () => {
  it('focuses the window (and Chrome) once it exists, larger for a level to confirm', async () => {
    let next = 40;
    const windowsApi = {
      create: vi.fn(async () => ({ id: (next += 1) })),
      update: vi.fn(async () => ({})),
      get: vi.fn(async id => ({ id, focused: true })),
      remove: vi.fn(async () => {})
    };
    const approvals = createApprovalManager({ windowsApi, getUrl: path => `chrome-extension://abc/${path}`, timers: globalThis, randomId: () => 'req-1' });
    approvals.request({ kind: 'autonomy', level: 'full_access' }, { deadlineMs: Date.now() + 30_000 });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(windowsApi.create).toHaveBeenCalledWith(expect.objectContaining({ width: 460, height: 600, focused: true }));
    expect(windowsApi.update).toHaveBeenCalledWith(41, { focused: true, drawAttention: true });
    await approvals.decide('req-1', 'deny', { windowId: 41 });
  });
});

describe('a search is not a sending; booking asks like sending', () => {
  const searchField = { role: 'searchbox', tag: 'input', editable: true, multiline: false, in_form: true, is_search: true, name: 'Rechercher sur Wikipédia', form: { method: 'get', external: false, is_search: true } };

  it('Enter in a search field, or submitting a search form, is a write', () => {
    expect(classifyKey('Enter', searchField)).toEqual({ risk: 'write', reason: null });
    const postSearch = { ...searchField, role: 'textbox', is_search: true, form: { method: 'post', external: false, is_search: true } };
    expect(classifyKey('Enter', postSearch)).toEqual({ risk: 'write', reason: null });
    expect(classifyAction('browser.submit', { name: 'Rechercher', form: { method: 'post', external: false, is_search: true } })).toEqual({ risk: 'write', reason: null });
    // A form that is not a search, sent with Enter, stays risky.
    expect(classifyKey('Enter', { ...searchField, is_search: false, form: { method: 'post', external: false } })).toEqual({ risk: 'risky', reason: null });
  });

  it('« Prendre rendez-vous », « Réserver », « Book now » read as `book`: asked below « Accès complet »', () => {
    for (const name of ['Prendre rendez-vous', 'Réserver', 'Book now', 'Confirmer le rendez-vous', 'Reservar']) {
      expect(reasonFromName(name)).toBe('book');
      const reading = classifyAction('browser.click', { name, role: 'button' });
      expect(reading).toEqual({ risk: 'risky', reason: 'book' });
      expect([needsDeviceApproval('approve_for_me', reading), needsDeviceApproval('full_access', reading)]).toEqual([true, false]);
    }
    expect(reasonFromName('Réserver et payer')).toBe('pay');
    expect(reasonFromName('Rendez-vous disponibles')).toBeNull();
  });

  it('the approval window names Enter in a search field « Lancer la recherche » with the typed text', async () => {
    const approvals = { request: vi.fn(async () => ({ decision: 'deny' })) };
    const element = { ...searchField, page: { path: '/' } };
    const browser = {
      prepareAction: vi.fn(async (tool, args) => ({
        plan: {
          kind: 'batch', tool, args, domain: 'fr.wikipedia.org', element, local: { risk: 'write', reason: null },
          steps: [
            { action: 'fill', element_id: 'e1', target: 'Rechercher sur Wikipédia', value: 'tour Eiffel', element },
            { action: 'key', element_id: 'e1', key: 'Enter', element }
          ]
        }
      })),
      executeAction: vi.fn(),
      setGroupTitle: vi.fn(async () => {})
    };
    const controller = createTeamController({ product: LIMOVA_PRODUCT, initial: { autonomy: 'ask_every_time' }, browser, approvals });
    controller.attachSocket({ sendState: vi.fn() });
    await controller.handleCall({ call_id: 'c1', tool: 'browser.batch', args: { tab_id: 1, snapshot_id: 's', steps: [] }, deadline_ms: Date.now() + 60_000 });
    const shown = approvals.request.mock.calls[0][0];
    expect(shown.steps.map(step => [step.action, step.value])).toEqual([['fill', 'tour Eiffel'], ['search', 'tour Eiffel']]);
  });
});

describe('the engine on the live pages', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/search');
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
    document.body.innerHTML = '';
    delete document.elementFromPoint;
  });

  function setup(chromeApi, now = steppingClock()) {
    const api = chromeApi || createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://www.example.test/search', title: 'Recherche', groupId: 7 }] });
    const engine = createBrowserEngine({ chromeApi: api, sleep: vi.fn(async () => {}), now, random: () => 0.5 });
    return { chromeApi: api, browser: engine.forProduct(LIMOVA_PRODUCT) };
  }

  async function read(browser) {
    const result = await browser.readPage({ tab_id: TAB_ID });
    expect(result.ok).toBe(true);
    return result.data;
  }

  async function act(browser, data, steps) {
    const prepared = await browser.prepareAction('browser.batch', { tab_id: TAB_ID, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null, steps });
    expect(prepared.error).toBeUndefined();
    return browser.executeAction(prepared.plan);
  }

  it('marks a search field and its form, so the server can tell a search from a sending', async () => {
    document.body.innerHTML = '<form role="search" action="/w/index.php"><input type="search" name="search" aria-label="Rechercher sur Wikipédia"></form>';
    const { browser } = setup();
    const data = await read(browser);
    expect(byName(data, 'Rechercher sur Wikipédia')).toEqual(expect.objectContaining({ search: true }));
    expect(data.forms[0]).toEqual(expect.objectContaining({ search: true }));
  });

  it('a closed menu off screen (Air France « Menu principal ») does not cover the calendar\'s « Mois suivant »', async () => {
    document.body.innerHTML = `
      <div role="dialog" aria-label="Menu principal" data-test-top="-2000"><a href="/vols">Vols</a></div>
      <div class="datepicker"><button aria-label="Mois suivant">›</button></div>`;
    const clicks = [];
    document.querySelector('[aria-label="Mois suivant"]').addEventListener('click', () => clicks.push('next'));
    const { browser } = setup();
    const data = await read(browser);
    const next = byName(data, 'Mois suivant');
    expect(next.behind).toBeUndefined();
    const result = await act(browser, data, [{ action: 'click', element_id: next.id, target: next.name }]);
    expect(result.data.steps[0]).toEqual(expect.objectContaining({ ok: true }));
    expect(clicks).toEqual(['next']);
  });

  it('what is really under the point decides: a dialog that does not cover the button takes nothing', async () => {
    document.body.innerHTML = `
      <div role="dialog" aria-label="Menu principal"><a href="/vols">Vols</a></div>
      <button aria-label="Mois suivant">›</button>`;
    const button = document.querySelector('[aria-label="Mois suivant"]');
    const clicks = [];
    button.addEventListener('click', () => clicks.push('next'));
    document.elementFromPoint = () => button;
    const { browser } = setup();
    const data = await read(browser);
    const next = byName(data, 'Mois suivant');
    const result = await act(browser, data, [{ action: 'click', element_id: next.id, target: next.name }]);
    expect(result.data.steps[0]).toEqual(expect.objectContaining({ ok: true }));
    expect(clicks).toEqual(['next']);
  });

  it('Enter right after typing still lands when the field renamed itself (focus kept), instead of stopping half-way', async () => {
    document.body.innerHTML = '<form role="search" action="/w/index.php"><input type="search" name="search" aria-label="Rechercher sur Wikipédia"></form>';
    const input = document.querySelector('input');
    const keys = [];
    input.addEventListener('keydown', event => keys.push(event.key));
    // Wikipédia-like: once text is typed, the field's accessible name changes.
    input.addEventListener('input', () => input.setAttribute('aria-label', 'Rechercher sur Wikipédia : suggestions ouvertes'));
    const { browser } = setup();
    const data = await read(browser);
    const field = byName(data, 'Rechercher sur Wikipédia');
    const result = await act(browser, data, [
      { action: 'fill', element_id: field.id, target: field.name, value: 'tour Eiffel' },
      { action: 'key', element_id: field.id, target: field.name, key: 'Enter' }
    ]);
    expect(result.data.steps.map(step => step.ok)).toEqual([true, true]);
    expect(keys).toContain('Enter');
  });

  it('keeps the three-tab cap after the service worker slept (the list is kept in session storage)', async () => {
    const chromeApi = createChromeFake({ tabs: [{ id: 5, url: 'https://mail.example.test/', title: 'Mail', windowId: 1 }], groupId: null });
    const windows = new Map([[1, { id: 1 }]]);
    chromeApi.windows.create = vi.fn(async () => {
      windows.set(2, { id: 2 });
      chromeApi._tabs.set(800, { id: 800, windowId: 2, url: 'about:blank', status: 'complete', active: true, groupId: -1 });
      return { id: 2, tabs: [{ id: 800 }] };
    });
    chromeApi.windows.get = vi.fn(async id => {
      if (!windows.has(id)) throw new Error('No window');
      return windows.get(id);
    });
    const create = chromeApi.tabs.create;
    chromeApi.tabs.create = vi.fn(async args => {
      const tab = await create(args);
      chromeApi._tabs.get(tab.id).windowId = args.windowId;
      return { ...tab, windowId: args.windowId };
    });
    const opened = [];
    // One clock for both lives of the worker, as Date.now() is.
    const clock = steppingClock();
    const first = setup(chromeApi, clock).browser;
    for (let index = 0; index < 3; index += 1) opened.push((await first.openTab({ url: `https://www.example.test/a${index}` })).data.tab.tab_id);
    // Chrome put the worker to sleep: a new engine, same session storage.
    const second = setup(chromeApi, clock).browser;
    opened.push((await second.openTab({ url: 'https://www.example.test/b' })).data.tab.tab_id);
    const agentTabs = [...chromeApi._tabs.values()].filter(tab => tab.windowId === 2);
    expect(agentTabs).toHaveLength(3);
    expect(chromeApi._tabs.has(opened[0])).toBe(false);
    expect(chromeApi._tabs.has(5)).toBe(true);
  });
});
