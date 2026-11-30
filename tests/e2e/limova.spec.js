import http from 'node:http';
import { test, expect, LIMOVA_PRODUCT_IN_BUILD } from './fixtures.js';
import { AGENT_CURSOR_TIMING } from '../../src/team/agent-cursor.js';
import { VERIFY_MAX_MS } from '../../src/team/browser-engine.js';

// DEL-2348: the « Limova » product (the Limova app's agent) on the device engine, in a
// real Chromium with the built extension. No Limova server is contacted: the API host
// does not resolve (fixtures.js) and the pairing answer comes from an in-page mock.

const PAGE = `<!doctype html><html><head><title>Annonces</title></head><body style="margin:0">
  <div style="height:900px"></div>
  <label for="city">Ville</label><input id="city" type="text">
  <label for="pw">Mot de passe</label><input id="pw" type="password">
  <button id="search" onclick="document.getElementById('out').textContent='Recherche lancée'">Rechercher</button>
  <div role="status" id="out"></div>
</body></html>`;

// DEL-2348: the Pennylane case: a select-all checkbox hidden behind a styled box, an
// icon-only menu button, and the menu it reveals.
const TABLE_PAGE = `<!doctype html><html><head><title>Transactions</title>
  <style>.box{display:inline-block;width:14px;height:14px;border:1px solid #888}input.hidden{display:none}</style></head><body>
  <h2>Transactions</h2>
  <table><thead><tr><th><label><input type="checkbox" class="hidden" id="all"><span class="box"></span></label></th><th>Libellé</th></tr></thead>
  <tbody><tr><td><label><input type="checkbox" class="hidden" id="row1"><span class="box"></span></label></td><td>Loyer novembre</td></tr></tbody></table>
  <button id="more" aria-haspopup="menu" onclick="document.getElementById('menu').hidden=false"><svg width="16" height="16"><use href="#icon-dots"></use></svg></button>
  <div id="menu" role="menu" hidden><div role="menuitem" tabindex="0" onclick="document.getElementById('out').textContent='Export lancé'">Exporter</div></div>
  <div role="status" id="out"></div>
</body></html>`;

// DEL-2348: a click that downloads a CSV, reported to the agent with the action.
const EXPORTS_PAGE = `<!doctype html><html><head><title>Exports</title></head><body>
  <h2>Exports</h2><a id="get" href="/files/export-2026.csv">Télécharger l'export</a>
</body></html>`;
const CSV = 'date;libelle;montant\n2026-01-03;Loyer;-1200\n';

let server;
let SITE;
test.beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url.startsWith('/files/')) {
      response.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="export-2026.csv"' });
      response.end(CSV);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (request.url.startsWith('/exports')) response.end(EXPORTS_PAGE);
    else response.end(request.url.startsWith('/transactions') ? TABLE_PAGE : PAGE);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  SITE = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

async function enginePage(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/team/pair-callback.html`);
  return page;
}

test.describe('« Limova » left out of the shipped build', () => {
  test.skip(LIMOVA_PRODUCT_IN_BUILD, 'This build ships the « Limova » product.');

  test('Charly’s side panel neither loads nor shows the Limova menu entry, and the manifest is Charly’s', async ({ context, extensionId, serviceWorker }) => {
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/src/sidebar/sidebar.html`);
    expect(await panel.locator('script[src="../team/limova-entry.js"]').count()).toBe(0);
    await expect(panel.locator('#limovaConnectBtn')).toBeHidden();
    await expect(panel.locator('#limovaBanner')).toBeHidden();
    const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.permissions).not.toContain('tabGroups');
    expect(manifest.content_security_policy.extension_pages).not.toContain('api.new.limova.ai');
    expect(manifest.web_accessible_resources).toBeUndefined();
  });
});

test.describe('« Limova » in Chrome', () => {
  test.skip(!LIMOVA_PRODUCT_IN_BUILD, 'The shipped build has no « Limova » product (LIMOVA_PRODUCT=on adds it).');

  test('the test build’s manifest reaches the Limova API and site, never localhost', async ({ serviceWorker }) => {
    const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
    const csp = manifest.content_security_policy.extension_pages;
    expect(csp).toContain('https://api.new.limova.ai');
    expect(csp).toContain('wss://api.new.limova.ai');
    expect(csp).not.toContain('localhost');
    expect(manifest.web_accessible_resources[0].matches).toContain('https://new.limova.ai/*');
  });

  test('Charly’s menu offers « Connecter Limova à Chrome », which opens the Limova pairing page', async ({ context, extensionId }) => {
    await context.route(/^https:\/\/new\.limova\.ai\//, route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><title>Associer</title><p>Associer cet appareil</p>'
    }));
    const panel = await context.newPage();
    const errors = [];
    panel.on('pageerror', error => errors.push(error.message));
    await panel.goto(`chrome-extension://${extensionId}/src/sidebar/sidebar.html`);
    // Charly's own start first (its sign-in), then, as for a person already signed in to
    // Charly: its view, with the menu open.
    await expect(panel.locator('#authPanel')).toBeVisible();
    await panel.evaluate(() => {
      document.getElementById('authPanel').hidden = true;
      document.getElementById('headerMenu').hidden = false;
    });
    const item = panel.locator('#limovaConnectBtn');
    await expect(item).toBeVisible();
    await expect(panel.locator('#limovaConnectLabel')).toHaveText(/Limova/);
    const opened = context.waitForEvent('page');
    await item.click();
    const pair = await opened;
    await pair.waitForLoadState('domcontentloaded');
    const url = new URL(pair.url());
    expect(url.origin).toBe('https://new.limova.ai');
    expect(url.pathname).toBe('/desktop/pair');
    expect(url.searchParams.get('platform')).toBe('chrome');
    expect(url.searchParams.get('extension_id')).toBe(extensionId);
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The site sends the tab back with a code: the API is unreachable here, and the
    // message names Limova.
    await pair.goto(`chrome-extension://${extensionId}/src/team/pair-callback.html?code=pc_test&state=${encodeURIComponent(url.searchParams.get('state'))}`);
    await expect(pair.locator('body')).toContainText('Impossible de joindre Limova.', { timeout: 15_000 });
    await expect(pair.locator('body')).not.toContainText('Limova Team');
    expect(errors).toEqual([]);
  });

  test('pairing speaks the Limova dialect and the socket goes to /devices/me/socket', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const outcome = await host.evaluate(async () => {
      const { createPairing } = await import(chrome.runtime.getURL('src/team/pairing.js'));
      const { createConnectionStore } = await import(chrome.runtime.getURL('src/team/connections.js'));
      const { socketUrl } = await import(chrome.runtime.getURL('src/team/product-api.js'));
      const { getEnvironment } = await import(chrome.runtime.getURL('src/team/products.js'));
      const requests = [];
      const fetchImpl = async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ statusCode: 201, message: 'OK', data: { deviceToken: 'lmd_e2e_token_0001', device: { id: 'd3f0c1aa-0000-4000-8000-000000000042' } } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      };
      const memory = new Map();
      const storage = {
        get: async key => (memory.has(key) ? { [key]: memory.get(key) } : {}),
        set: async values => Object.entries(values).forEach(([key, value]) => memory.set(key, value)),
        remove: async key => memory.delete(key)
      };
      const store = createConnectionStore({ storage });
      const tabs = { create: async () => ({ id: 1 }) };
      const pairing = createPairing({ session: storage, tabs, runtime: chrome.runtime, store, fetchImpl });
      const started = await pairing.start({ productId: 'limova', environment: 'production' });
      const pending = await pairing.readPending();
      const connection = await pairing.complete({ code: 'pc_e2e', state: pending.state });
      return {
        started: Boolean(started),
        request: requests[0],
        connection: { product: connection.product, device_id: connection.device_id, token: connection.device_token },
        socket: socketUrl(getEnvironment('limova', 'production'))
      };
    });
    expect(outcome.request.url).toBe('https://api.new.limova.ai/devices/pair');
    expect(Object.keys(outcome.request.body).sort()).toEqual(['appVersion', 'code', 'codeVerifier', 'machineId']);
    expect(outcome.request.body.code).toBe('pc_e2e');
    expect(outcome.connection).toEqual({ product: 'limova', device_id: 'd3f0c1aa-0000-4000-8000-000000000042', token: 'lmd_e2e_token_0001' });
    expect(outcome.socket).toBe('wss://api.new.limova.ai/devices/me/socket');
    await host.close();
  });

  test('the agent acts in the orange « Limova » group with a gliding, ringed pointer', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const opened = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      globalThis.limovaBrowser = browser;
      const result = await browser.openTab({ url: `${site}/annonces`, active: true });
      const tabId = result.data.tab.tab_id;
      const group = await chrome.tabGroups.get((await chrome.tabs.get(tabId)).groupId);
      const read = await browser.readPage({ tab_id: tabId });
      return { tabId, group: { title: group.title, color: group.color }, read: read.data };
    }, SITE);
    expect(opened.group).toEqual({ title: 'Limova', color: 'orange' });
    const id = name => opened.read.elements.find(element => element.name === name)?.id;
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/annonces`));
    await site.bringToFront();

    const acted = await host.evaluate(async ({ tabId, snapshot, button, city, password }) => {
      const browser = globalThis.limovaBrowser;
      // The pointer's position on every frame, recorded in the page's isolated world
      // (a sampler from here, one script call every 40 ms, misses a short glide).
      const inPage = func => chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func });
      await inPage(() => {
        globalThis.__limovaTestSamples = [];
        globalThis.__limovaTestSampling = true;
        const tick = () => {
          const pointer = globalThis.__limovaAgentCursor?.pointer;
          if (pointer) globalThis.__limovaTestSamples.push(getComputedStyle(pointer).transform);
          if (globalThis.__limovaTestSampling) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const click = await browser.prepareAction('browser.click', { tab_id: tabId, snapshot_id: snapshot, element_id: button, target: 'Rechercher' });
      const started = performance.now();
      const clicked = await browser.executeAction(click.plan);
      const clickMs = performance.now() - started;
      const [sampled] = await inPage(() => {
        globalThis.__limovaTestSampling = false;
        return globalThis.__limovaTestSamples;
      });
      const positions = sampled?.result || [];
      const fill = await browser.prepareAction('browser.fill', { tab_id: tabId, snapshot_id: snapshot, element_id: city, target: 'Ville', value: 'Bordeaux', risk: 'write', risk_reason: null });
      const fillStarted = performance.now();
      const filled = await browser.executeAction(fill.plan);
      const fillMs = performance.now() - fillStarted;
      const sensitive = await browser.prepareAction('browser.fill', { tab_id: tabId, snapshot_id: snapshot, element_id: password, target: 'Mot de passe', value: 'x' });
      const readStarted = performance.now();
      await browser.readPage({ tab_id: tabId });
      const readMs = performance.now() - readStarted;
      return { clicked: clicked.ok, filled: filled.ok, clickMs, fillMs, readMs, positions: [...new Set(positions)], sensitive: sensitive.error?.error.code };
    }, { tabId: opened.tabId, snapshot: opened.read.snapshot_id, button: id('Rechercher'), city: id('Ville'), password: id('Mot de passe') });

    expect(acted.clicked).toBe(true);
    expect(acted.filled).toBe(true);
    await expect(site.locator('#out')).toHaveText('Recherche lancée');
    await expect(site.locator('#city')).toHaveValue('Bordeaux');
    // Human pace: travel + ring + press, and typing for the fill, within the bounds
    // (DEL-2348: the pointer show before an action is capped at presentTimeoutMs, and
    // the check after it at VERIFY_MAX_MS; the slack covers the page round trips).
    const timing = AGENT_CURSOR_TIMING;
    const ROUND_TRIP_SLACK_MS = 1_000;
    expect(acted.clickMs).toBeGreaterThanOrEqual(timing.travelMinMs + timing.highlightMs);
    expect(acted.clickMs).toBeLessThan(timing.presentTimeoutMs + VERIFY_MAX_MS + ROUND_TRIP_SLACK_MS);
    expect(acted.fillMs).toBeGreaterThanOrEqual(timing.travelMinMs + timing.typingMinMs);
    // The pointer moved through several positions: a glide, not a jump.
    expect(acted.positions.length).toBeGreaterThanOrEqual(3);
    // Reads show no pointer: a read is quicker than the pointer's own minimum.
    expect(acted.readMs).toBeLessThan(timing.travelMinMs + timing.highlightMs);
    expect(acted.sensitive).toBe('sensitive_field');

    // In the page: one fixed, zero-size layer that takes no click, outside the body.
    const layer = await site.evaluate(() => {
      const node = document.getElementById('limova-agent-cursor');
      const style = node && getComputedStyle(node);
      return node && {
        parent: node.parentNode === document.documentElement,
        position: style.position,
        width: style.width,
        height: style.height,
        pointerEvents: style.pointerEvents,
        open: node.shadowRoot !== null,
        count: document.querySelectorAll('#limova-agent-cursor').length
      };
    });
    expect(layer).toEqual({ parent: true, position: 'fixed', width: '0px', height: '0px', pointerEvents: 'none', open: false, count: 1 });
    await host.close();
  });

  test('the agent sees a checkbox hidden behind its box and an icon-only menu, and the menu it reveals', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const opened = await browser.openTab({ url: `${site}/transactions`, active: true });
      const tabId = opened.data.tab.tab_id;
      const read = await browser.readPage({ tab_id: tabId });
      const find = (data, start) => data.elements.find(element => element.name.startsWith(start));
      const all = find(read.data, 'case à cocher (en-tête');
      const more = find(read.data, 'bouton icône');
      const checked = await browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: tabId, snapshot_id: read.data.snapshot_id, risk: 'write', risk_reason: null,
        steps: [{ action: 'check', element_id: all.id, target: all.name, checked: true }]
      })).plan);
      const reread = await browser.readPage({ tab_id: tabId });
      const moreAgain = find(reread.data, 'bouton icône');
      const opening = await browser.executeAction((await browser.prepareAction('browser.click', {
        tab_id: tabId, snapshot_id: reread.data.snapshot_id, element_id: moreAgain.id, target: moreAgain.name, risk: 'write', risk_reason: null
      })).plan);
      const after = await browser.readPage({ tab_id: tabId });
      return {
        loading: opened.data.loading ?? null,
        names: read.data.elements.map(element => element.name),
        moreName: more?.name ?? null,
        checked: checked.ok && checked.data.steps[0].ok,
        opened: opening.ok,
        revealed: after.data.elements.filter(element => element.revealed).map(element => element.name)
      };
    }, SITE);
    expect(run.loading).toBeNull();
    expect(run.names).toEqual(expect.arrayContaining(['case à cocher (en-tête du tableau)', 'case à cocher (Loyer novembre)']));
    expect(run.moreName).toMatch(/^bouton icône « dots »/);
    expect(run.checked).toBe(true);
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/transactions`));
    expect(await site.locator('#all').isChecked()).toBe(true);
    expect(run.opened).toBe(true);
    expect(run.revealed).toEqual(['Exporter']);
    await host.close();
  });
  test('a click that downloads a file is reported with the action, by name, size and state', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const opened = await browser.openTab({ url: `${site}/exports`, active: true });
      const tabId = opened.data.tab.tab_id;
      const read = await browser.readPage({ tab_id: tabId });
      const link = read.data.elements.find(element => element.name.startsWith('Télécharger'));
      const clicked = await browser.executeAction((await browser.prepareAction('browser.click', {
        tab_id: tabId, snapshot_id: read.data.snapshot_id, element_id: link.id, target: link.name, risk: 'write', risk_reason: null
      })).plan);
      return { ok: clicked.ok, downloads: clicked.data?.verification?.downloads ?? null };
    }, SITE);
    expect(run.ok).toBe(true);
    expect(run.downloads).toHaveLength(1);
    expect(run.downloads[0]).toEqual(expect.objectContaining({ state: 'complete', size: 44 }));
    expect(run.downloads[0].filename).toMatch(/\.csv$|^[0-9a-f-]{36}$/);
    await host.close();
  });
});
