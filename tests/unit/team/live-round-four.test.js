// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348, live runs on the real airfrance.fr (2026-11-30): the whole site sits in a
// « Menu principal » dialog, its date picker opens outside it, a day is kept only after
// the day's own mouseenter and a click that has a position (not element.click()), the
// chosen dates show through the field's labels, the first read can land on a document
// that is being replaced, robot checks stop the agent, and the three-tab cap holds
// across an extension reload.

const TAB_ID = 917;
const byName = (data, name) => data.elements.find(element => element.name === name);

describe('the engine on the real Air France page', () => {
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
    delete document.elementFromPoint;
  });

  function setup(chromeApi) {
    const api = chromeApi || createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://wwws.airfrance.fr/', title: 'Air France', groupId: 7 }] });
    const engine = createBrowserEngine({ chromeApi: api, sleep: vi.fn(async () => {}), now: steppingClock(), random: () => 0.5 });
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

  it('a « dialog » that wraps the whole page (its <main>) is not a layer: the date picker outside it is not « behind »', async () => {
    document.body.innerHTML = `
      <div role="dialog" aria-modal="true" aria-label="Menu principal"><main><button aria-label="Dates de voyage">📅</button></main></div>
      <div class="cdk-overlay-container"><div class="calendar"><button aria-label="Mois suivant">›</button></div></div>`;
    const clicks = [];
    document.querySelector('[aria-label="Mois suivant"]').addEventListener('click', () => clicks.push('next'));
    const { browser } = setup();
    const data = await read(browser);
    expect(data.surface).toBeUndefined();
    const next = byName(data, 'Mois suivant');
    expect(next.behind).toBeUndefined();
    const result = await act(browser, data, [{ action: 'click', element_id: next.id, target: next.name }]);
    expect(result.data.steps[0]).toEqual(expect.objectContaining({ ok: true }));
    expect(clicks).toEqual(['next']);
  });

  it('a day kept only after its own mouseenter and a positioned click (detail 1) is kept', async () => {
    document.body.innerHTML = `
      <div class="calendar"><table><tr>
        <td><span class="day"><button aria-label="15 January 2027"><span class="label">15</span></button></span></td>
        <td><span class="day"><button aria-label="22 January 2027"><span class="label">22</span></button></span></td>
      </tr></table></div>`;
    const kept = [];
    for (const button of document.querySelectorAll('button')) {
      let hovered = false;
      // Air France's day listens on the day button itself; its label is what the point hits.
      button.addEventListener('mouseenter', () => { hovered = true; });
      button.addEventListener('click', event => {
        if (hovered && event.detail === 1 && event.clientX > 0) kept.push(button.getAttribute('aria-label'));
      });
    }
    document.elementFromPoint = (x, y) => {
      const hit = [...document.querySelectorAll('button')].find(button => button.dataset.lastAim === `${x},${y}`);
      return hit?.querySelector('.label') || null;
    };
    for (const button of document.querySelectorAll('button')) {
      const rect = button.getBoundingClientRect();
      button.dataset.lastAim = `${rect.left + rect.width / 2},${rect.top + rect.height / 2}`;
    }
    const { browser } = setup();
    const data = await read(browser);
    const result = await act(browser, data, [
      { action: 'click', element_id: byName(data, '15 January 2027').id, target: '15 January 2027' },
      { action: 'click', element_id: byName(data, '22 January 2027').id, target: '22 January 2027' }
    ]);
    expect(result.data.steps.map(step => step.ok)).toEqual([true, true]);
    expect(kept).toEqual(['15 January 2027', '22 January 2027']);
  });

  it('« Confirmer » of a calendar reads the dates back from the field\'s labels (`value_after`)', async () => {
    document.body.innerHTML = `
      <div class="field"><span id="lbl">Dates de voyage</span><span id="val"></span>
        <button aria-haspopup="dialog" aria-expanded="true" aria-labelledby="lbl val"><svg aria-hidden="true"></svg></button></div>
      <div class="calendar"><div class="calendar__days"><button aria-label="15 January 2027">15</button><button aria-label="22 January 2027">22</button></div>
        <div class="calendar__actions"><button id="confirm">Confirmer</button></div></div>`;
    document.getElementById('confirm').addEventListener('click', () => {
      document.getElementById('val').textContent = 'janv. 15 - janv. 22';
      document.querySelector('[aria-haspopup]').setAttribute('aria-expanded', 'false');
    });
    const { browser } = setup();
    const data = await read(browser);
    const result = await act(browser, data, [{ action: 'click', element_id: byName(data, 'Confirmer').id, target: 'Confirmer' }]);
    expect(result.data.verification.value_after).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 'janv. 15 - janv. 22' })
    ]));
  });

  it('reads again when the first try ran on a document being replaced (an empty answer)', async () => {
    document.body.innerHTML = '<button>Rechercher les vols</button>';
    const { chromeApi, browser } = setup();
    const run = chromeApi.scripting.executeScript;
    let calls = 0;
    chromeApi.scripting.executeScript = vi.fn(async details => {
      calls += 1;
      if (calls === 1) return [{ result: null, documentId: 'old' }];
      return run(details);
    });
    const result = await browser.readPage({ tab_id: TAB_ID });
    expect(result.ok).toBe(true);
    expect(byName(result.data, 'Rechercher les vols')).toBeDefined();
  });

  it('a robot check in front of the page (DataDome, hCaptcha, Cloudflare) is reported as `blocked_by_site: captcha`', async () => {
    document.body.innerHTML = '<h1>Accès temporairement restreint</h1><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x" title="DataDome CAPTCHA"></iframe>';
    const { browser } = setup();
    expect((await read(browser)).blocked_by_site).toBe('captcha');
    resetIsolatedWorld();
    document.body.innerHTML = '<div id="challenge-form"></div><p>Just a moment...</p>';
    expect((await read(browser)).blocked_by_site).toBe('captcha');
  });

  it('a reCAPTCHA v3 corner badge or an ordinary frame is no robot check', async () => {
    document.body.innerHTML = `
      <div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=x"></iframe></div>
      <iframe src="https://www.youtube.com/embed/x"></iframe><button>Rechercher</button>`;
    const { browser } = setup();
    expect((await read(browser)).blocked_by_site).toBeUndefined();
  });
});

describe('the three-tab cap holds across an extension reload', () => {
  it('adopts the agent window left from before (session storage gone) and closes its oldest tabs; the person\'s window is untouched', async () => {
    const chromeApi = createChromeFake({ tabs: [{ id: 5, url: 'https://mail.example.test/', title: 'Mail', windowId: 1, groupId: -1 }], groupId: null });
    // The window the agent used before the reload: only its « Limova » group, 4 tabs.
    chromeApi._groups.set(60, { id: 60, windowId: 2, title: 'Limova', color: 'orange' });
    for (const [index, id] of [701, 702, 703, 704].entries()) {
      chromeApi._tabs.set(id, { id, windowId: 2, url: `https://www.example.test/old${index}`, status: 'complete', active: false, groupId: 60, lastAccessed: 1_800_000_000_000 - (4 - index) * 1_000 });
    }
    const windows = new Map([[1, { id: 1 }], [2, { id: 2 }]]);
    chromeApi.windows.get = vi.fn(async id => {
      if (!windows.has(id)) throw new Error('No window');
      return windows.get(id);
    });
    chromeApi.windows.create = vi.fn(async () => ({ id: 3, tabs: [] }));
    chromeApi.tabGroups.query = vi.fn(async ({ color }) => [...chromeApi._groups.values()].filter(group => group.color === color));
    chromeApi.tabs.query = vi.fn(async ({ windowId } = {}) => [...chromeApi._tabs.values()].filter(tab => windowId === undefined || tab.windowId === windowId).map(tab => ({ ...tab })));
    const create = chromeApi.tabs.create;
    chromeApi.tabs.create = vi.fn(async args => {
      const tab = await create(args);
      chromeApi._tabs.get(tab.id).windowId = args.windowId;
      return { ...tab, windowId: args.windowId };
    });
    const browser = createBrowserEngine({ chromeApi, sleep: vi.fn(async () => {}), now: steppingClock(), random: () => 0.5 }).forProduct(LIMOVA_PRODUCT);
    const opened = await browser.openTab({ url: 'https://www.example.test/new' });
    expect(opened.ok).toBe(true);
    expect(chromeApi.windows.create).not.toHaveBeenCalled();
    expect(chromeApi.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId: 2 }));
    const left = [...chromeApi._tabs.values()].filter(tab => tab.windowId === 2).map(tab => tab.id).sort();
    expect(left).toEqual([703, 704, opened.data.tab.tab_id].sort());
    expect(chromeApi._tabs.has(5)).toBe(true);
  });

  it('a « Limova » group in the person\'s own window (next to their tabs) is never adopted nor pruned', async () => {
    const chromeApi = createChromeFake({ tabs: [{ id: 5, url: 'https://mail.example.test/', title: 'Mail', windowId: 1, groupId: -1 }], groupId: null });
    chromeApi._groups.set(61, { id: 61, windowId: 1, title: 'Limova', color: 'orange' });
    for (const id of [711, 712, 713, 714]) chromeApi._tabs.set(id, { id, windowId: 1, url: 'https://www.example.test/x', status: 'complete', groupId: 61, lastAccessed: id });
    const windows = new Map([[1, { id: 1 }]]);
    chromeApi.windows.get = vi.fn(async id => {
      if (!windows.has(id)) throw new Error('No window');
      return windows.get(id);
    });
    chromeApi.windows.create = vi.fn(async () => {
      windows.set(2, { id: 2 });
      return { id: 2, tabs: [] };
    });
    chromeApi.tabGroups.query = vi.fn(async ({ color }) => [...chromeApi._groups.values()].filter(group => group.color === color));
    chromeApi.tabs.query = vi.fn(async ({ windowId } = {}) => [...chromeApi._tabs.values()].filter(tab => windowId === undefined || tab.windowId === windowId).map(tab => ({ ...tab })));
    const browser = createBrowserEngine({ chromeApi, sleep: vi.fn(async () => {}), now: steppingClock(), random: () => 0.5 }).forProduct(LIMOVA_PRODUCT);
    expect((await browser.openTab({ url: 'https://www.example.test/new' })).ok).toBe(true);
    expect(chromeApi.windows.create).toHaveBeenCalledTimes(1);
    expect([711, 712, 713, 714].every(id => chromeApi._tabs.has(id))).toBe(true);
  });
});
