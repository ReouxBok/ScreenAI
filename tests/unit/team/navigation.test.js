// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A build that ships the « Limova » product, as every build this engine runs in.
vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348 (navigation): what the live runs on Air France (dates), Leboncoin and
// Doctolib (next page) needed, ported from Charly where Charly already does it.

const TAB_ID = 913;

function setup() {
  const chromeApi = createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://www.example.test/search', title: 'Recherche', groupId: 7 }] });
  const sleep = vi.fn(async () => {});
  const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0.5 });
  return { chromeApi, browser: engine.forProduct(LIMOVA_PRODUCT) };
}

async function read(browser, args = {}) {
  const result = await browser.readPage({ tab_id: TAB_ID, ...args });
  expect(result.ok).toBe(true);
  return result.data;
}

async function act(browser, data, steps) {
  const prepared = await browser.prepareAction('browser.batch', {
    tab_id: TAB_ID, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null, steps
  });
  expect(prepared.error).toBeUndefined();
  return browser.executeAction(prepared.plan);
}

const byName = (data, name) => data.elements.find(element => element.name === name);

describe('the agent sees what moves between dates and pages', () => {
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
  });

  it('lists a calendar\'s day cells, named with their month, and the chosen one', async () => {
    document.body.innerHTML = `
      <div class="datepicker">
        <h3>janvier 2027</h3>
        <table role="grid"><tbody><tr>
          <td role="gridcell">14</td>
          <td role="gridcell" aria-selected="true">15</td>
          <td data-date="2027-01-16">16</td>
        </tr></tbody></table>
        <button aria-label="Mois suivant">›</button>
      </div>`;
    const { browser } = setup();
    const data = await read(browser);
    expect(byName(data, '14 (janvier 2027)')).toEqual(expect.objectContaining({ role: 'gridcell' }));
    expect(byName(data, '15 (janvier 2027)')).toEqual(expect.objectContaining({ role: 'gridcell', is_selected: true }));
    expect(byName(data, '16 (2027-01-16)')).toEqual(expect.objectContaining({ role: 'gridcell' }));
    expect(byName(data, 'Mois suivant')).toBeDefined();
  });

  it('keeps « Page suivante » and the current page when the page has more controls than the budget', async () => {
    const links = Array.from({ length: 30 }, (_, index) => `<a href="/annonce/${index}">Annonce ${index}</a>`).join('');
    document.body.innerHTML = `
      <main>${links}</main>
      <nav aria-label="Pagination">
        <a href="/search?page=1" aria-current="page">1</a>
        <a href="/search?page=2">2</a>
        <a href="/search?page=2" rel="next">Page suivante</a>
      </nav>`;
    const { browser } = setup();
    const data = await read(browser, { max_elements: 10 });
    expect(data.elements_truncated).toBe(true);
    expect(byName(data, 'Page suivante')).toEqual(expect.objectContaining({ pagination: true }));
    expect(byName(data, '1')).toEqual(expect.objectContaining({ pagination: true, current: 'page' }));
    expect(data.elements).toHaveLength(10);
  });

  it('lists an open dialog first, marks the page behind it, and refuses a click behind it', async () => {
    document.body.innerHTML = `
      <button id="behind">Rechercher</button>
      <div role="dialog" aria-label="Cookies" style="position:fixed">
        <button id="refuse">Tout refuser</button>
      </div>`;
    const clicked = [];
    document.getElementById('behind').addEventListener('click', () => clicked.push('behind'));
    const { browser } = setup();
    const data = await read(browser);
    expect(data.surface).toEqual({ kind: 'dialog', name: 'Cookies' });
    expect(byName(data, 'Tout refuser').behind).toBeUndefined();
    const behind = byName(data, 'Rechercher');
    expect(behind.behind).toBe(true);
    const result = await act(browser, data, [{ action: 'click', element_id: behind.id, target: behind.name }]);
    expect(result.data.steps[0]).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'target_occluded' }) }));
    expect(clicked).toEqual([]);
  });

  it('reads controls inside an open shadow root (a cookie banner)', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<button>Accepter uniquement les nécessaires</button>';
    const { browser } = setup();
    const data = await read(browser);
    expect(byName(data, 'Accepter uniquement les nécessaires')).toEqual(expect.objectContaining({ role: 'button' }));
  });

  it('reports ARIA state: open menus, pressed filters, custom checkboxes', async () => {
    document.body.innerHTML = `
      <button aria-expanded="true">Trier</button>
      <button aria-pressed="true">Vélo électrique</button>
      <div role="checkbox" aria-checked="false" tabindex="0">Livraison</div>`;
    const { browser } = setup();
    const data = await read(browser);
    expect(byName(data, 'Trier').expanded).toBe(true);
    expect(byName(data, 'Vélo électrique').pressed).toBe(true);
    expect(byName(data, 'Livraison').checked).toBe(false);
  });

  it('finds a re-rendered control again by its name and acts once (ids gone stale)', async () => {
    document.body.innerHTML = '<div id="list"><button>Page suivante</button></div>';
    const { browser } = setup();
    const data = await read(browser);
    const next = byName(data, 'Page suivante');
    // The page renders its list again: same control, new node.
    const clicks = [];
    document.getElementById('list').innerHTML = '<button>Page suivante</button>';
    document.querySelector('#list button').addEventListener('click', () => clicks.push('next'));
    const result = await act(browser, data, [{ action: 'click', element_id: next.id, target: next.name }]);
    expect(result.data.steps[0]).toEqual(expect.objectContaining({ ok: true, remapped: true, element_id: next.id }));
    expect(clicks).toEqual(['next']);
    expect(result.data.snapshot_stale).toBe(true);
  });

  it('never remaps onto one of two same-named controls', async () => {
    document.body.innerHTML = '<div id="list"><button>Voir</button></div>';
    const { browser } = setup();
    const data = await read(browser);
    const see = byName(data, 'Voir');
    document.getElementById('list').innerHTML = '<button>Voir</button><button>Voir</button>';
    const prepared = await browser.prepareAction('browser.batch', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null,
      steps: [{ action: 'click', element_id: see.id, target: see.name }]
    });
    expect(prepared.error.error.code).toBe('element_not_found');
  });

  it('says when a click changed nothing on the page', async () => {
    document.body.innerHTML = '<button>Rien</button>';
    const { browser } = setup();
    const data = await read(browser);
    const button = byName(data, 'Rien');
    const result = await act(browser, data, [{ action: 'click', element_id: button.id, target: button.name }]);
    expect(result.data.verification.effect).toBe('none');
  });

  it('types into an autocomplete field one character at a time', async () => {
    document.body.innerHTML = '<label for="from">Départ</label><input id="from" role="combobox" aria-autocomplete="list">';
    const inputs = [];
    document.getElementById('from').addEventListener('input', event => inputs.push(event.target.value));
    const { browser } = setup();
    const data = await read(browser);
    const field = byName(data, 'Départ');
    const result = await act(browser, data, [{ action: 'fill', element_id: field.id, target: field.name, value: 'Paris' }]);
    expect(result.data.steps[0].ok).toBe(true);
    expect(inputs).toEqual(['', 'P', 'Pa', 'Par', 'Pari', 'Paris']);
  });

  it('refuses a date typed in another format than the field\'s own', async () => {
    document.body.innerHTML = '<label for="d">Aller</label><input id="d" type="date">';
    const { browser } = setup();
    const data = await read(browser);
    const field = byName(data, 'Aller');
    const wrong = await act(browser, data, [{ action: 'fill', element_id: field.id, target: field.name, value: '15/01/2027' }]);
    expect(wrong.data.steps[0].error).toEqual(expect.objectContaining({ code: 'invalid_args', message: expect.stringContaining('AAAA-MM-JJ') }));
    const fresh = await read(browser);
    const right = await act(browser, fresh, [{ action: 'fill', element_id: byName(fresh, 'Aller').id, target: 'Aller', value: '2027-01-15' }]);
    expect(right.data.steps[0].ok).toBe(true);
    expect(document.getElementById('d').value).toBe('2027-01-15');
  });

  it('picks a list option only by its exact label or a single match', async () => {
    document.body.innerHTML = '<label for="c">Classe</label><select id="c"><option>Économique</option><option>Économique Premium</option><option>Affaires</option></select>';
    const { browser } = setup();
    const data = await read(browser);
    const field = byName(data, 'Classe');
    const exact = await act(browser, data, [{ action: 'select', element_id: field.id, target: field.name, option: 'Économique' }]);
    expect(exact.data.steps[0].ok).toBe(true);
    expect(document.getElementById('c').value).toBe('Économique');
    const fresh = await read(browser);
    const vague = await act(browser, fresh, [{ action: 'select', element_id: byName(fresh, 'Classe').id, target: 'Classe', option: 'Écono' }]);
    expect(vague.data.steps[0].error).toEqual(expect.objectContaining({ code: 'invalid_args' }));
  });

  it('shows the agent\'s tab before reading it, so Chrome does not slow it down', async () => {
    document.body.innerHTML = '<button>Ok</button>';
    const { chromeApi, browser } = setup();
    await chromeApi.tabs.update(TAB_ID, { active: false });
    chromeApi.tabs.update.mockClear();
    await read(browser);
    expect(chromeApi.tabs.update).toHaveBeenCalledWith(TAB_ID, { active: true });
  });
  it('opens the agent\'s tabs in a Chrome window of its own, unfocused, and keeps at most three of them', async () => {
    const chromeApi = createChromeFake({ tabs: [{ id: 5, url: 'https://mail.example.test/', title: 'Mail', windowId: 1 }], groupId: null });
    const windows = new Map([[1, { id: 1 }]]);
    chromeApi.windows.create = vi.fn(async ({ focused }) => {
      const id = 2;
      windows.set(id, { id, focused });
      chromeApi._tabs.set(800, { id: 800, windowId: id, url: 'about:blank', status: 'complete', active: true, groupId: -1 });
      return { id, tabs: [{ id: 800 }] };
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
    const browser = createBrowserEngine({ chromeApi, sleep: vi.fn(async () => {}), now: steppingClock(), random: () => 0.5 }).forProduct(LIMOVA_PRODUCT);
    const opened = [];
    for (let index = 0; index < 4; index += 1) {
      const result = await browser.openTab({ url: `https://www.example.test/page${index}` });
      expect(result.ok).toBe(true);
      opened.push(result.data.tab.tab_id);
    }
    expect(chromeApi.windows.create).toHaveBeenCalledTimes(1);
    expect(chromeApi.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false, state: 'normal' }));
    expect(chromeApi.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId: 2, active: true }));
    // The empty first tab of the new window and the oldest agent tab are closed; the
    // person's mail tab is never touched.
    expect(chromeApi._tabs.has(800)).toBe(false);
    expect(chromeApi._tabs.has(opened[0])).toBe(false);
    expect(opened.slice(1).every(id => chromeApi._tabs.has(id))).toBe(true);
    expect(chromeApi._tabs.has(5)).toBe(true);
  });
});
