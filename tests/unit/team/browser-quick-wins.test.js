// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// A build that ships the « Limova » product, as every build this engine runs in.
vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import * as snapshotFunctions from '../../../src/team/page-snapshot.js';

const { pageSnapshot } = snapshotFunctions;
const pageReadiness = (...args) => snapshotFunctions.pageReadiness(...args);
import { performPageAction } from '../../../src/team/page-actions.js';
import { AGENT_CURSOR_TIMING } from '../../../src/team/agent-cursor.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348: what the Pennylane run showed. The export's entry point was a checkbox the
// page hides behind a styled box and an icon-only button; a navigation answered with
// the app's loading screen; an unnamed date field could never be acted on; badge
// counts drowned the page's real answer.

const TAB_ID = 812;

const PAGE = `
  <main>
    <h2>Transactions</h2>
    <table>
      <thead><tr>
        <th><label class="checkbox"><input type="checkbox" id="all" style="display:none"><span class="box"></span></label></th>
        <th>Libellé</th>
      </tr></thead>
      <tbody><tr>
        <td><label class="checkbox"><input type="checkbox" id="row1" style="display:none"><span class="box"></span></label></td>
        <td>Loyer novembre</td>
      </tr></tbody>
    </table>
    <button id="more" aria-haspopup="menu"><svg><use href="#icon-dots-horizontal"></use></svg></button>
    <div id="menu" role="menu" hidden><div role="menuitem" id="export">Exporter</div></div>
    <div id="tip" tabindex="0" data-tooltip="Filtrer"><svg></svg></div>
    <div id="card" tabindex="0">${'Un long texte de carte qui ne fait pas un bouton. '.repeat(4)}</div>
    <input id="date" type="date">
    <span role="status" id="badge">3573</span>
    <div role="alert" id="old">Ancienne alerte</div>
  </main>
`;

function setup({ executeScript } = {}) {
  const chromeApi = createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://app.pennylane.example/transactions', title: 'Transactions', groupId: 7 }] });
  if (executeScript) chromeApi.scripting.executeScript = executeScript;
  const sleep = vi.fn(async () => {});
  const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0.5 });
  return { chromeApi, sleep, browser: engine.forProduct(LIMOVA_PRODUCT) };
}

async function read(browser) {
  const result = await browser.readPage({ tab_id: TAB_ID });
  expect(result.ok).toBe(true);
  return result.data;
}

describe('read_page lists what a person can click (DEL-2348)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/transactions');
    document.body.innerHTML = PAGE;
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  it('lists checkboxes hidden behind a styled box, named after where they are', async () => {
    const { browser } = setup();
    const data = await read(browser);
    const boxes = data.elements.filter(element => element.role === 'checkbox');
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toEqual(expect.objectContaining({ name: 'case à cocher (en-tête du tableau)', generated_name: true, state: 'empty', checked: false }));
    expect(boxes[1]).toEqual(expect.objectContaining({ name: 'case à cocher (Loyer novembre)', generated_name: true }));
  });

  it('lists icon-only buttons and tab stops with a tooltip, never a long clickable card', async () => {
    const { browser } = setup();
    const data = await read(browser);
    const names = data.elements.map(element => element.name);
    expect(names).toContain('bouton icône « dots horizontal » (Transactions)');
    expect(names).toContain('bouton icône « Filtrer » (Transactions)');
    expect(names.some(name => name.startsWith('Un long texte'))).toBe(false);
    // A named control keeps its name and is not marked as generated.
    expect(data.elements.find(element => element.name === 'bouton icône « Filtrer » (Transactions)').role).toBe('button');
  });

  it('checks a hidden checkbox by clicking its styled box', async () => {
    const { browser } = setup();
    const clicks = [];
    document.querySelector('th label').addEventListener('click', event => clicks.push(event.target.tagName));
    const data = await read(browser);
    const all = data.elements.find(element => element.name === 'case à cocher (en-tête du tableau)');
    const prepared = await browser.prepareAction('browser.batch', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null,
      steps: [{ action: 'check', element_id: all.id, target: all.name, checked: true }]
    });
    expect(prepared.error).toBeUndefined();
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(result.data.steps[0].ok).toBe(true);
    // Clicked where a person clicks: the styled box first (the browser then clicks the
    // checkbox inside it, once).
    expect(clicks).toEqual(['LABEL', 'INPUT']);
    expect(document.getElementById('all').checked).toBe(true);
  });

  it('acts on an unnamed field by its generated name instead of answering stale_snapshot', async () => {
    const { browser } = setup();
    const data = await read(browser);
    const date = data.elements.find(element => element.type === 'date');
    expect(date.name).toBe('champ (date) (Transactions)');
    const prepared = await browser.prepareAction('browser.fill', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, element_id: date.id, target: date.name, value: '2026-11-30', risk: 'write', risk_reason: null
    });
    expect(prepared.error).toBeUndefined();
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(document.getElementById('date').value).toBe('2026-11-30');
  });

  it('reports only what the page said after the action, and marks the menu it revealed', async () => {
    const { browser } = setup();
    document.getElementById('more').addEventListener('click', () => {
      document.getElementById('menu').hidden = false;
      document.getElementById('badge').textContent = '3574';
      const status = document.createElement('div');
      status.setAttribute('role', 'status');
      status.textContent = 'Menu ouvert';
      document.querySelector('main').append(status);
    });
    const data = await read(browser);
    const more = data.elements.find(element => element.name.startsWith('bouton icône « dots'));
    const prepared = await browser.prepareAction('browser.click', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, element_id: more.id, target: more.name, risk: 'write', risk_reason: null
    });
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(result.data.verification.messages).toEqual(['Menu ouvert']);

    const after = await read(browser);
    const exported = after.elements.find(element => element.name === 'Exporter');
    expect(exported).toEqual(expect.objectContaining({ role: 'menuitem', revealed: true }));
    expect(after.elements.filter(element => element.revealed)).toHaveLength(1);
  });
});

describe('a generated name is judged on the control, not on the row around it (DEL-2348)', () => {
  let restoreLayout;
  const LONG_ROW = 'Paiement fournisseur Orange pour la facture numéro 2026-11-0042 du mois';
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/transactions');
    document.body.innerHTML = `
      <main><table><tbody>
        <tr><td><label class="checkbox"><input type="checkbox" id="paren" style="display:none"><span class="box"></span></label></td><td>Paiement fournisseur Orange (SFR)</td></tr>
        <tr><td><button id="long" data-tooltip="Afficher les détails de cette ligne dans le panneau latéral droit"><svg></svg></button></td><td>${LONG_ROW}</td></tr>
      </tbody></table></main>`;
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  async function readingOf(browser, data, element) {
    const prepared = await browser.prepareAction('browser.click', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, element_id: element.id, target: element.name, risk: 'write', risk_reason: null
    });
    expect(prepared.plan).toBeTruthy();
    return prepared.plan.local;
  }

  it('a row whose text has parentheses does not make its checkbox a payment', async () => {
    const { browser } = setup();
    const data = await read(browser);
    const box = data.elements.find(element => element.role === 'checkbox');
    expect(box.name).toBe('case à cocher (Paiement fournisseur Orange (SFR))');
    expect(box.risk_hint).toBeUndefined();
    expect(await readingOf(browser, data, box)).toEqual({ risk: 'write', reason: null });
  });

  it('a long generated name cut with « … » does not make its button a payment', async () => {
    const { browser } = setup();
    const data = await read(browser);
    const button = data.elements.find(element => element.name.startsWith('bouton icône'));
    expect(button.name.endsWith('…')).toBe(true);
    expect(button.risk_hint).toBeUndefined();
    expect(await readingOf(browser, data, button)).toEqual({ risk: 'write', reason: null });
  });
});

describe('navigation waits for the page to be usable (DEL-2348)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/transactions');
    document.body.innerHTML = '<div class="splash">En cours de chargement…</div>';
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  function readinessScript({ appearAfter }) {
    let looks = 0;
    return vi.fn(async ({ func, args }) => {
      if (func === snapshotFunctions.pageReadiness) {
        looks += 1;
        if (looks === appearAfter) document.body.innerHTML = PAGE;
      }
      return [{ result: func(...args), documentId: 'doc' }];
    });
  }

  it('navigate waits past the loading screen until the controls stop changing', async () => {
    const executeScript = readinessScript({ appearAfter: 3 });
    const { browser } = setup({ executeScript });
    const result = await browser.navigate({ tab_id: TAB_ID, url: 'https://app.pennylane.example/exports' });
    expect(result.ok).toBe(true);
    expect(result.data.loading).toBeUndefined();
    const looks = executeScript.mock.calls.filter(([{ func }]) => func === snapshotFunctions.pageReadiness).length;
    // Empty, empty, controls appear, the same controls again: usable.
    expect(looks).toBe(4);
  });

  it('says loading when the page never shows a control', async () => {
    const executeScript = readinessScript({ appearAfter: Infinity });
    const { browser } = setup({ executeScript });
    const result = await browser.navigate({ tab_id: TAB_ID, url: 'https://app.pennylane.example/exports' });
    expect(result.ok).toBe(true);
    expect(result.data.loading).toBe(true);
  });

  it('open_tab waits the same way', async () => {
    const executeScript = readinessScript({ appearAfter: 2 });
    const { browser } = setup({ executeScript });
    const result = await browser.openTab({ url: 'https://app.pennylane.example/exports' });
    expect(result.ok).toBe(true);
    expect(result.data.loading).toBeUndefined();
  });

  it('reads counts only, never the page content', () => {
    document.body.innerHTML = PAGE;
    const look = pageReadiness();
    expect(Object.keys(look).sort()).toEqual(['busy', 'html', 'interactive', 'ok', 'path', 'ready_state', 'text', 'visibility']);
    expect(look.interactive).toBeGreaterThan(0);
    expect(JSON.stringify(look)).not.toContain('Loyer');
  });
});

describe('a quicker pointer and a quieter page (DEL-2348)', () => {
  beforeEach(() => {
    resetIsolatedWorld();
    document.body.innerHTML = '<button id="go">Aller</button><div id="spinner"></div>';
  });
  afterEach(() => resetIsolatedWorld());

  it('caps the whole pointer show before an action at presentTimeoutMs, typing included', () => {
    // The engine races the show against presentTimeoutMs: a long typing is cut there.
    expect(AGENT_CURSOR_TIMING.presentTimeoutMs).toBeLessThanOrEqual(1000);
    expect(AGENT_CURSOR_TIMING.travelMaxMs + AGENT_CURSOR_TIMING.highlightMs).toBeLessThanOrEqual(AGENT_CURSOR_TIMING.presentTimeoutMs);
    expect(AGENT_CURSOR_TIMING.travelMinMs + AGENT_CURSOR_TIMING.highlightMs + AGENT_CURSOR_TIMING.typingMinMs).toBeLessThanOrEqual(AGENT_CURSOR_TIMING.presentTimeoutMs);
    expect(AGENT_CURSOR_TIMING.travelMinMs).toBeGreaterThanOrEqual(150);
  });

  it('an animation rewriting style does not keep the page from being quiet', async () => {
    const restore = installLayout();
    try {
      pageSnapshot({ productKey: 'limova', snapshotId: 's1' });
      const result = performPageAction({ productKey: 'limova', snapshotId: 's1', elementId: 'e1', action: 'click', expectName: 'Aller' });
      expect(result.ok).toBe(true);
      const watch = globalThis.__limovaBrowserWatch;
      document.getElementById('spinner').style.transform = 'rotate(10deg)';
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(watch.mutations).toBeGreaterThan(0);
      expect(watch.lastAt).toBe(0);
      document.getElementById('spinner').className = 'done';
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(watch.lastAt).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });
});

describe('downloads an action starts (DEL-2348)', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/exports');
    document.body.innerHTML = '<main><h2>Exports</h2><button id="get">Télécharger</button></main>';
    restoreLayout = installLayout();
  });
  afterEach(() => restoreLayout());

  async function clickDownload(browser) {
    const data = await read(browser);
    const button = data.elements.find(element => element.name === 'Télécharger');
    const prepared = await browser.prepareAction('browser.click', {
      tab_id: TAB_ID, snapshot_id: data.snapshot_id, element_id: button.id, target: button.name, risk: 'write', risk_reason: null
    });
    expect(prepared.error).toBeUndefined();
    return browser.executeAction(prepared.plan);
  }

  it('reports the file the click downloaded, by name only, once it is complete', async () => {
    const { chromeApi, sleep, browser } = setup();
    let pending = null;
    document.getElementById('get').addEventListener('click', () => {
      chromeApi.downloads.onCreated.fire({ id: 41, filename: '', url: 'https://app.pennylane.example/exports/export-2026.csv?token=secret', state: 'in_progress', totalBytes: 0 });
      pending = 41;
    });
    sleep.mockImplementation(async () => {
      if (pending === null) return;
      chromeApi.downloads.onChanged.fire({
        id: pending,
        filename: { current: '/Users/someone/Downloads/export-2026.csv' },
        state: { current: 'complete' },
        fileSize: { current: 2048 }
      });
      pending = null;
    });
    const result = await clickDownload(browser);
    expect(result.ok).toBe(true);
    expect(result.data.verification.downloads).toEqual([{ filename: 'export-2026.csv', size: 2048, state: 'complete' }]);
    expect(chromeApi.downloads.onCreated.size).toBe(0);
    expect(chromeApi.downloads.onChanged.size).toBe(0);
  });

  it('says a download is still running after a bounded wait, named from its address without the query', async () => {
    const { chromeApi, sleep, browser } = setup();
    document.getElementById('get').addEventListener('click', () => {
      chromeApi.downloads.onCreated.fire({ id: 42, filename: '', finalUrl: 'https://cdn.example/files/rapport.pdf?sig=abc', state: 'in_progress', totalBytes: 9000 });
    });
    const result = await clickDownload(browser);
    expect(result.data.verification.downloads).toEqual([{ filename: 'rapport.pdf', size: 9000, state: 'in_progress' }]);
    expect(sleep.mock.calls.length).toBeLessThan(40);
  });

  it('keeps at most five, cuts long names and leaves out other extensions and interrupted states as they are', async () => {
    const { chromeApi, browser } = setup();
    document.getElementById('get').addEventListener('click', () => {
      chromeApi.downloads.onCreated.fire({ id: 1, filename: '/tmp/a.csv', state: 'complete', fileSize: 10, byExtensionId: 'otherextension' });
      chromeApi.downloads.onCreated.fire({ id: 2, filename: `/tmp/${'x'.repeat(300)}.csv`, state: 'complete', fileSize: 10 });
      chromeApi.downloads.onCreated.fire({ id: 3, filename: 'C:\\Users\\a\\Downloads\\b.xlsx', state: 'interrupted', totalBytes: 5 });
      for (const id of [4, 5, 6, 7, 8]) chromeApi.downloads.onCreated.fire({ id, filename: `/tmp/f${id}.txt`, state: 'complete', fileSize: id });
    });
    const result = await clickDownload(browser);
    const downloads = result.data.verification.downloads;
    expect(downloads).toHaveLength(5);
    expect(downloads[0].filename).toHaveLength(120);
    expect(downloads[1]).toEqual({ filename: 'b.xlsx', size: 5, state: 'interrupted' });
    expect(downloads.map(item => item.filename)).not.toContain('a.csv');
  });

  it('adds nothing when the action downloads nothing', async () => {
    const { browser } = setup();
    const result = await clickDownload(browser);
    expect(result.ok).toBe(true);
    expect(result.data.verification).not.toHaveProperty('downloads');
  });
});
