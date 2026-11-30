// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

// A build that ships the « Limova » product, as every build this engine runs in.
vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { classifyAction, isPaymentClass, reasonFromName, stricterRisk, strictestOf } from '../../../src/team/risk.js';
import { createTeamController } from '../../../src/team/team-controller.js';
import { createConnectionStore, fetchDeviceOwner, revokeConnection } from '../../../src/team/connections.js';
import { createPairing, PAIRING_SESSION_KEY } from '../../../src/team/pairing.js';
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import * as snapshotFunctions from '../../../src/team/page-snapshot.js';
import { collectPageVerification } from '../../../src/team/page-actions.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

// DEL-2348: the review of the engine-only PR. Each test fails on f2211958.

describe('a payment always wins over any other reading', () => {
  it('a batch that opens « Facturation » then clicks « Payer maintenant » is a payment', () => {
    const reading = strictestOf([
      classifyAction('browser.click', { name: 'Facturation', role: 'link', page: { path: '/' } }),
      classifyAction('browser.click', { name: 'Payer maintenant', role: 'button', page: { path: '/' } })
    ]);
    expect(reading.reason).toBe('pay');
    expect(isPaymentClass(reading)).toBe(true);
  });

  it('a server reading `account` does not hide the extension\'s payment', () => {
    const local = classifyAction('browser.click', { name: 'Payer', role: 'button', page: { path: '/' } });
    expect(isPaymentClass(stricterRisk({ risk: 'risky', reason: 'account' }, local))).toBe(true);
  });

  it('« Payer et enregistrer le moyen de paiement » pays; « Ajouter un moyen de paiement » is a setting', () => {
    expect(reasonFromName('Payer et enregistrer le moyen de paiement')).toBe('pay');
    expect(reasonFromName('Ajouter un moyen de paiement')).toBe('account');
  });

  it('« Métodos de pago » is a setting like « Método de pago », not a payment', () => {
    expect(reasonFromName('Métodos de pago')).toBe('account');
    expect(reasonFromName('Método de pago')).toBe('account');
    expect(reasonFromName('Pagar ahora')).toBe('pay');
  });
});

describe('a generated name is judged on its kind and hint, never on the text around it', () => {
  it('a row checkbox named after « Paiement fournisseur Orange » is not a payment', () => {
    const reading = classifyAction('browser.click', { name: 'case à cocher (Paiement fournisseur Orange)', generated_name: true, own_name: 'case à cocher', role: 'checkbox', page: { path: '/' } });
    expect(reading).toEqual({ risk: 'write', reason: null });
  });

  it('an icon button in a « Facturation » section is not an account change; its own hint still counts', () => {
    expect(classifyAction('browser.click', { name: 'bouton icône « more » (Facturation)', generated_name: true, own_name: 'bouton icône « more »', role: 'button', page: { path: '/' } }))
      .toEqual({ risk: 'write', reason: null });
    expect(classifyAction('browser.click', { name: 'bouton icône « trash » (Factures)', generated_name: true, own_name: 'bouton icône « trash »', role: 'button', page: { path: '/' } }).reason)
      .toBe('delete');
    // A real name keeps its words.
    expect(classifyAction('browser.click', { name: 'Paiement fournisseur', role: 'button', page: { path: '/' } }).reason).toBe('pay');
  });
});

function controllerSetup({ autonomy = 'full_access', executeAction, runRead, prepareAction } = {}) {
  const browser = {
    runRead: runRead || vi.fn(async () => ({ ok: true, data: {} })),
    prepareAction: prepareAction || vi.fn(async (tool, args) => ({
      plan: { tool, args, element: { name: args.target, role: 'button', page: { path: '/' } }, domain: 'example.com', tab: { id: 1 } }
    })),
    executeAction: executeAction || vi.fn(async () => ({ ok: true, data: {} })),
    setGroupTitle: vi.fn(async () => {})
  };
  const approvals = { request: vi.fn(async () => ({ decision: 'approve' })) };
  const controller = createTeamController({
    product: LIMOVA_PRODUCT,
    initial: { autonomy },
    store: { update: vi.fn(async () => ({})) },
    browser,
    approvals,
    onBusyChange: () => {}
  });
  controller.attachSocket({ sendState: vi.fn() });
  return { controller, browser, approvals };
}

const call = (tool, args = {}) => ({ call_id: `c-${Math.random()}`, tool, args, deadline_ms: Date.now() + 60_000 });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('taking over and handing back', () => {
  it('runs held calls one at a time even when the person hands back twice during a drain', async () => {
    let active = 0;
    let most = 0;
    const releases = [];
    // A read ends when it is released or stopped (its signal aborted).
    const runRead = vi.fn((tool, args, { signal }) => new Promise(resolve => {
      active += 1;
      most = Math.max(most, active);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        active -= 1;
        resolve({ ok: true, data: {} });
      };
      signal?.addEventListener('abort', end);
      releases.push(end);
    }));
    const { controller } = controllerSetup({ runRead });
    controller.takeOver();
    const first = controller.handleCall(call('browser.read_page', { tab_id: 1 }));
    const second = controller.handleCall(call('browser.read_page', { tab_id: 1 }));
    controller.handBack();
    await tick();
    controller.takeOver();
    controller.handBack();
    await tick();
    while (releases.length) {
      releases.shift()();
      await tick();
    }
    await Promise.all([first, second]);
    expect(most).toBe(1);
  });

  it('a new call made while held calls are drained waits behind them', async () => {
    const order = [];
    const releases = [];
    let active = 0;
    let most = 0;
    const runRead = vi.fn((tool, args) => new Promise(resolve => {
      active += 1;
      most = Math.max(most, active);
      order.push(args.tab_id);
      releases.push(() => { active -= 1; resolve({ ok: true, data: {} }); });
    }));
    const { controller } = controllerSetup({ runRead });
    controller.takeOver();
    const first = controller.handleCall(call('browser.read_page', { tab_id: 1 }));
    const second = controller.handleCall(call('browser.read_page', { tab_id: 2 }));
    controller.handBack();
    await tick();
    const third = controller.handleCall(call('browser.read_page', { tab_id: 3 }));
    await tick();
    while (releases.length) {
      releases.shift()();
      await tick();
    }
    await Promise.all([first, second, third]);
    expect(most).toBe(1);
    expect(order).toEqual([1, 2, 3]);
  });

  it('stops an action already running when the person takes over', async () => {
    let finish;
    const executeAction = vi.fn(() => new Promise(resolve => { finish = () => resolve({ ok: true, data: {} }); }));
    const { controller } = controllerSetup({ executeAction });
    const pending = controller.handleCall(call('browser.click', { target: 'Valider', element_id: 'e1', snapshot_id: 's1' }));
    await tick();
    expect(executeAction).toHaveBeenCalledTimes(1);
    controller.takeOver();
    const result = await pending;
    finish();
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('taken_over');
  });
});

describe('the approval window says which way a box goes and which names Limova made up', () => {
  it('« Cocher » or « Décocher », and a mark on a generated name', async () => {
    const prepareAction = vi.fn(async (tool, args) => ({
      plan: {
        kind: 'batch', tool, args, domain: 'example.com', tab: { id: 1 }, local: { risk: 'write', reason: null },
        steps: [
          { action: 'check', checked: false, element: { name: 'J\'accepte les conditions' } },
          { action: 'check', checked: true, element: { name: 'case à cocher (en-tête du tableau)', generated_name: true } }
        ]
      }
    }));
    const { controller, approvals } = controllerSetup({ autonomy: 'ask_every_time', prepareAction });
    await controller.handleCall(call('browser.batch', { steps: [] }));
    const shown = approvals.request.mock.calls[0][0];
    expect(shown.steps.map(step => step.action)).toEqual(['check_off', 'check_on']);
    expect(shown.steps.map(step => step.generated)).toEqual([undefined, true]);
  });
});

function memoryArea() {
  const data = new Map();
  return {
    data,
    get: vi.fn(async key => (data.has(key) ? { [key]: structuredClone(data.get(key)) } : {})),
    set: vi.fn(async values => { for (const [key, value] of Object.entries(values)) data.set(key, structuredClone(value)); }),
    remove: vi.fn(async key => { data.delete(key); })
  };
}

const CONNECTION = {
  product: 'limova',
  environment: 'production',
  device_id: '3f8b2c1e-0000-4000-8000-000000000001',
  device_token: 'lmd_abcdefghijklmnopqrstuvwxyz012345',
  machine_id: '5d2c9a10-1111-4111-8111-111111111111',
  device_name: 'Chrome · macOS',
  autonomy: 'full_access',
  paused: false
};

describe('pairing and disconnecting', () => {
  async function pairAs(deviceId) {
    const store = createConnectionStore({ storage: memoryArea() });
    await store.save(CONNECTION);
    const session = memoryArea();
    const fetchImpl = vi.fn(async () => ({
      status: 201,
      ok: true,
      json: async () => ({ statusCode: 201, message: 'Created', data: { deviceToken: 'lmd_newtoken_abcdefghijklmnop', device: { id: deviceId } } })
    }));
    const pairing = createPairing({
      session, tabs: { create: vi.fn(async () => ({ id: 1 })) }, runtime: { getManifest: () => ({ version: '2.2.67' }) },
      store, fetchImpl, cryptoImpl: webcrypto
    });
    await pairing.start({ productId: 'limova', environment: 'production' });
    const pending = session.data.get(PAIRING_SESSION_KEY);
    const connection = await pairing.complete({ code: 'abc', state: pending.state });
    return { connection, fetchImpl };
  }

  it('pairing again as another device starts over at « Demander une approbation »', async () => {
    const { connection, fetchImpl } = await pairAs('3f8b2c1e-0000-4000-8000-000000000099');
    expect(connection.autonomy).toBe('ask_every_time');
    expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('pairing again as the same device keeps the person\'s level', async () => {
    const { connection } = await pairAs(CONNECTION.device_id);
    expect(connection.autonomy).toBe('full_access');
  });

  it('forgets the connection before the DELETE goes out, and every call has a time limit', async () => {
    const store = createConnectionStore({ storage: memoryArea() });
    await store.save(CONNECTION);
    let storedDuringCall = 'unset';
    const fetchImpl = vi.fn(async (url, init) => {
      storedDuringCall = await store.get('limova');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return { status: 204, ok: true };
    });
    await revokeConnection(store, 'limova', { fetchImpl });
    expect(storedDuringCall).toBeNull();
    const owner = vi.fn(async (url, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return { status: 200, ok: true, json: async () => ({ data: { user: { email: 'a@b.c' } } }) };
    });
    await fetchDeviceOwner(store, CONNECTION, { fetchImpl: owner });
    expect(owner).toHaveBeenCalledTimes(1);
  });
});

const TAB_ID = 812;

function engineSetup({ executeScript } = {}) {
  const chromeApi = createChromeFake({ tabs: [{ id: TAB_ID, url: 'https://app.example/exports', title: 'Exports', groupId: 7 }] });
  if (executeScript) chromeApi.scripting.executeScript = executeScript;
  const sleep = vi.fn(async () => {});
  const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0.5 });
  return { chromeApi, sleep, browser: engine.forProduct(LIMOVA_PRODUCT) };
}

async function clickByName(browser, name) {
  const read = await browser.readPage({ tab_id: TAB_ID });
  const element = read.data.elements.find(item => item.name === name);
  const prepared = await browser.prepareAction('browser.click', {
    tab_id: TAB_ID, snapshot_id: read.data.snapshot_id, element_id: element.id, target: element.name, risk: 'write', risk_reason: null
  });
  expect(prepared.error).toBeUndefined();
  return browser.executeAction(prepared.plan);
}

describe('the engine on a live page', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/exports');
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  it('says how many downloads were left out, and a cut name keeps its extension', async () => {
    document.body.innerHTML = '<main><button id="get">Télécharger</button></main>';
    const { chromeApi, browser } = engineSetup();
    document.getElementById('get').addEventListener('click', () => {
      chromeApi.downloads.onCreated.fire({ id: 1, filename: `/tmp/${'x'.repeat(300)}.csv`, state: 'complete', fileSize: 10 });
      for (const id of [2, 3, 4, 5, 6, 7, 8]) chromeApi.downloads.onCreated.fire({ id, filename: `/tmp/f${id}.txt`, state: 'complete', fileSize: id });
    });
    const result = await clickByName(browser, 'Télécharger');
    expect(result.data.verification.downloads).toHaveLength(5);
    expect(result.data.verification.downloads[0].filename.endsWith('….csv')).toBe(true);
    expect(result.data.verification.downloads[0].filename).toHaveLength(120);
    expect(result.data.verification.downloads_omitted).toBe(3);
  });

  it('open_tab reports a file the address downloads instead of opening', async () => {
    document.body.innerHTML = '<main><button>Ok</button></main>';
    const { chromeApi, browser } = engineSetup();
    const create = chromeApi.tabs.create;
    chromeApi.tabs.create = vi.fn(async options => {
      const tab = await create(options);
      chromeApi.downloads.onCreated.fire({ id: 9, filename: '/tmp/facture.pdf', state: 'complete', fileSize: 300 });
      return tab;
    });
    const result = await browser.openTab({ url: 'https://app.example/facture.pdf' });
    expect(result.ok).toBe(true);
    expect(result.data.downloads).toEqual([{ filename: 'facture.pdf', size: 300, state: 'complete' }]);
  });

  it('open_tab reports the file when Chrome closes a download-only tab, and stops watching', async () => {
    document.body.innerHTML = '<main><button>Ok</button></main>';
    const { chromeApi, browser } = engineSetup();
    const create = chromeApi.tabs.create;
    chromeApi.tabs.create = vi.fn(async options => {
      const tab = await create(options);
      chromeApi.downloads.onCreated.fire({ id: 11, filename: '/tmp/releve.csv', state: 'complete', fileSize: 42 });
      chromeApi._tabs.delete(tab.id);
      return tab;
    });
    const result = await browser.openTab({ url: 'https://app.example/releve.csv' });
    expect(result.ok).toBe(true);
    expect(result.data.tab_closed).toBe(true);
    expect(result.data.downloads).toEqual([{ filename: 'releve.csv', size: 42, state: 'complete' }]);
    expect(chromeApi.downloads.onCreated.size).toBe(0);
    expect(chromeApi.downloads.onChanged.size).toBe(0);
  });

  it('open_tab stops watching downloads when opening the tab fails', async () => {
    document.body.innerHTML = '<main><button>Ok</button></main>';
    const { chromeApi, browser } = engineSetup();
    chromeApi.tabs.create = vi.fn(async () => { throw new Error('No window'); });
    await browser.openTab({ url: 'https://app.example/' }).catch(() => null);
    expect(chromeApi.downloads.onCreated.size).toBe(0);
    expect(chromeApi.downloads.onChanged.size).toBe(0);
  });

  it('looks at a bounded number of message regions, hidden ones included', () => {
    document.body.innerHTML = `<main>${'<div role="status" hidden>x</div>'.repeat(3000)}</main>`;
    const seen = vi.fn(() => false);
    const original = Element.prototype.checkVisibility;
    Element.prototype.checkVisibility = seen;
    try {
      collectPageVerification({});
    } finally {
      Element.prototype.checkVisibility = original;
    }
    expect(seen.mock.calls.length).toBeLessThanOrEqual(2000);
  });

  it('does not wait for controls on a document that is not a web page', async () => {
    document.body.innerHTML = '<pre>{"a":1}</pre>';
    const executeScript = vi.fn(async ({ func, args }) => {
      const result = func === snapshotFunctions.pageReadiness ? { ...func(...args), html: false } : func(...args);
      return [{ result, documentId: 'doc' }];
    });
    const { browser } = engineSetup({ executeScript });
    const result = await browser.navigate({ tab_id: TAB_ID, url: 'https://app.example/data.json' });
    expect(result.ok).toBe(true);
    expect(result.data.loading).toBeUndefined();
    expect(executeScript.mock.calls.filter(([{ func }]) => func === snapshotFunctions.pageReadiness)).toHaveLength(1);
  });

  it('« Tout arrêter » while a page loads answers paused, not loading', async () => {
    document.body.innerHTML = '<div>En cours de chargement…</div>';
    const abort = new AbortController();
    const executeScript = vi.fn(async ({ func, args }) => {
      if (func === snapshotFunctions.pageReadiness) abort.abort();
      return [{ result: func(...args), documentId: 'doc' }];
    });
    const { browser } = engineSetup({ executeScript });
    const result = await browser.navigate({ tab_id: TAB_ID, url: 'https://app.example/exports' }, { signal: abort.signal });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('paused');
  });

  it('never puts a pre-filled text area\'s contents in its generated name', async () => {
    document.body.innerHTML = '<main><textarea id="note">Mon secret bancaire</textarea></main>';
    const { browser } = engineSetup();
    const read = await browser.readPage({ tab_id: TAB_ID });
    expect(JSON.stringify(read.data.elements)).not.toContain('secret');
  });

  it('a confirmation shown again in the same place after the action counts as the page answering', async () => {
    document.body.innerHTML = '<main><button id="save">Enregistrer</button><div role="status" id="status">Modifications enregistrées</div></main>';
    const { browser } = engineSetup();
    document.getElementById('save').addEventListener('click', () => {
      const status = document.getElementById('status');
      status.textContent = '';
      status.textContent = 'Modifications enregistrées';
    });
    const result = await clickByName(browser, 'Enregistrer');
    await tick();
    expect(result.data.verification.messages).toContain('Modifications enregistrées');
  });
});
