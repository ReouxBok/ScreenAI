import http from 'node:http';
import { test, expect, LIMOVA_PAIRING_IN_BUILD, LIMOVA_PRODUCT_IN_BUILD } from './fixtures.js';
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

// DEL-2348 (navigation): what the live runs on Air France (dates), Leboncoin and
// Doctolib (next page) needed. A date field that opens a calendar pop-up with month
// navigation; a results list whose « Page suivante » loads the next page in place
// (busy, then pushState); a cookie banner drawn in a shadow root above the page.
const DATES_PAGE = `<!doctype html><html><head><title>Vols</title><style>
  #cal{position:absolute;top:60px;left:10px;z-index:20;background:#fff;border:1px solid #ccc;padding:8px}
  #cal td{width:28px;height:24px;text-align:center;cursor:pointer}
</style></head><body>
  <label for="out">Aller</label><input id="out" readonly placeholder="Date de départ"
    onclick="document.getElementById('cal').hidden=false" aria-haspopup="dialog">
  <div id="cal" hidden>
    <button aria-label="Mois suivant" onclick="month=(month+1)%12;draw()">›</button>
    <h3 id="caption"></h3>
    <table role="grid"><tbody id="days"></tbody></table>
  </div>
  <script>
    const MONTHS=['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];
    let month=0;
    function draw(){
      document.getElementById('caption').textContent=MONTHS[month]+' 2027';
      const body=document.getElementById('days');body.innerHTML='';
      let row=document.createElement('tr');
      for(let d=1;d<=28;d++){
        const cell=document.createElement('td');cell.setAttribute('role','gridcell');
        const inner=document.createElement('span');inner.textContent=String(d);cell.append(inner);
        inner.addEventListener('mousedown',()=>{document.getElementById('out').value=d+' '+MONTHS[month]+' 2027';document.getElementById('cal').hidden=true});
        row.append(cell);if(d%7===0){body.append(row);row=document.createElement('tr');}
      }
    }
    draw();
  </script>
</body></html>`;
const RESULTS_PAGE = `<!doctype html><html><head><title>Annonces</title></head><body>
  <h1>Vélo électrique</h1>
  <ul id="results" aria-live="polite"></ul>
  <nav aria-label="Pagination"><button id="prev">Précédent</button><a id="current" href="/resultats?page=1" aria-current="page">1</a><button id="next">Page suivante</button></nav>
  <script>
    let page=1;
    function render(){
      const list=document.getElementById('results');
      list.innerHTML=Array.from({length:10},(_,i)=>'<li><a href="/annonce/'+(page*10+i)+'">Annonce '+((page-1)*10+i+1)+'</a></li>').join('');
      document.getElementById('current').textContent=String(page);
    }
    document.getElementById('next').addEventListener('click',()=>{
      const list=document.getElementById('results');list.setAttribute('aria-busy','true');
      setTimeout(()=>{page+=1;render();list.removeAttribute('aria-busy');history.pushState({},'', '/resultats?page='+page);},700);
    });
    render();
  </script>
</body></html>`;
const BANNER_PAGE = `<!doctype html><html><head><title>Médecins</title></head><body style="margin:0">
  <button id="search" style="position:absolute;top:300px;left:40px" onclick="document.getElementById('out').textContent='Recherche lancée'">Rechercher</button>
  <div role="status" id="out"></div>
  <div id="consent" style="position:fixed;inset:0;z-index:1000"></div>
  <script>
    const root=document.getElementById('consent').attachShadow({mode:'open'});
    root.innerHTML='<div style="position:absolute;inset:0;background:rgba(0,0,0,.4)"><div style="position:absolute;bottom:0;left:0;right:0;background:#fff;padding:20px"><p>Nous utilisons des cookies.</p><button id="refuse">Tout refuser</button></div></div>';
    root.getElementById('refuse').addEventListener('click',()=>document.getElementById('consent').remove());
  </script>
</body></html>`;

// DEL-2348 (live test, Air France): a range picker whose day buttons only commit a day
// that was hovered first (pointerover, as a person's pointer does) in a visible tab; the
// « Dates de voyage » button shows the chosen dates.
const RANGE_PAGE = `<!doctype html><html><head><title>Réserver un vol</title><style>
  #picker{position:fixed;top:40px;left:20px;z-index:50;background:#fff;border:1px solid #ccc;padding:10px}
</style></head><body>
  <button id="dates" aria-haspopup="dialog" aria-expanded="false" aria-controls="picker">Dates de voyage</button>
  <div id="picker" role="dialog" aria-label="Sélectionnez vos dates" hidden>
    <h3>janvier 2027</h3><div id="grid" role="grid"></div>
    <button id="confirm">Confirmer</button>
  </div>
  <script>
    const picked=[];let hovered=null;
    const label=d=>d+' January 2027';
    const grid=document.getElementById('grid');
    for(let d=1;d<=31;d++){
      const b=document.createElement('button');b.textContent=String(d);b.setAttribute('aria-label',label(d));
      b.addEventListener('pointerover',()=>{hovered=d;});
      b.addEventListener('click',()=>{
        if(hovered!==d||document.visibilityState!=='visible')return;
        picked.push(d);
        document.getElementById('dates').textContent=picked.map(x=>x+' janv.').join(' – ');
      });
      grid.append(b);
    }
    document.getElementById('dates').addEventListener('click',()=>{document.getElementById('picker').hidden=false;document.getElementById('dates').setAttribute('aria-expanded','true');});
    document.getElementById('confirm').addEventListener('click',()=>{document.getElementById('picker').hidden=true;document.getElementById('dates').setAttribute('aria-expanded','false');});
  </script>
</body></html>`;

// DEL-2348 (live, airfrance.fr): the real shape. The whole site sits in a « Menu
// principal » dialog (role="dialog", aria-modal, taller than the window); the date picker
// opens in an overlay outside it, over a bare backdrop that closes it on a click; a day is
// kept only after its own mouseenter and a click with a position (detail 1), never on
// element.click(); « Confirmer » writes the range next to the field, which shows it
// through its labels.
const AF_PAGE = `<!doctype html><html><head><title>Billets d'avion</title><style>
  body{margin:0} #page{position:relative;z-index:1}
  #overlay{position:fixed;inset:0;z-index:1000;pointer-events:none}
  #backdrop{position:absolute;inset:0;pointer-events:auto}
  #pane{position:absolute;top:120px;left:300px;z-index:1001;background:#fff;border:1px solid #ccc;padding:12px;pointer-events:auto}
  #pane button{width:40px;height:32px}
</style></head><body>
  <div id="page" role="dialog" aria-modal="true" aria-label="Menu principal">
    <div id="banner">Situation au Proche-Orient <button id="close-banner" aria-label="Fermer la bannière">×</button></div>
    <main style="height:2400px">
      <span id="lbl">Dates de voyage</span> <span id="val"></span>
      <button id="dates" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="lbl val"><svg width="16" height="16" aria-hidden="true"></svg></button>
    </main>
  </div>
  <script>
    const banner=document.getElementById('banner');
    document.getElementById('close-banner').addEventListener('click',()=>banner.remove());
    let month=11, picked=[], overlay=null;
    const names=['décembre 2026','janvier 2027'];
    function close(){overlay?.remove();overlay=null;document.getElementById('dates').setAttribute('aria-expanded','false');}
    function render(pane){
      pane.innerHTML='';
      const h=document.createElement('h3');h.textContent=names[month===11?0:1];pane.append(h);
      const next=document.createElement('button');next.setAttribute('aria-label','Mois suivant');next.innerHTML='<span>›</span>';
      next.addEventListener('click',e=>{if(e.detail<1)return;month=0;render(pane);});pane.append(next);
      const grid=document.createElement('table');grid.setAttribute('role','grid');const row=document.createElement('tr');grid.append(row);
      for(const d of [15,22]){
        const td=document.createElement('td');const day=document.createElement('span');const b=document.createElement('button');
        b.setAttribute('aria-label',d+(month===11?' December 2026':' January 2027'));b.innerHTML='<span class="label">'+d+'</span>';
        let hovered=false;b.addEventListener('mouseenter',()=>{hovered=true;});
        b.addEventListener('click',e=>{(window.__dayTrusted=window.__dayTrusted||[]).push(e.isTrusted);if(!hovered||e.detail<1||month!==0)return;picked.push(d);});
        day.append(b);td.append(day);row.append(td);
      }
      pane.append(grid);
      const ok=document.createElement('button');ok.textContent='Confirmer';ok.className='calendar__confirm';
      ok.addEventListener('click',e=>{if(e.detail<1)return;if(picked.length===2)document.getElementById('val').textContent='janv. '+picked[0]+' - janv. '+picked[1];close();});
      pane.append(ok);
    }
    document.getElementById('dates').addEventListener('click',()=>{
      overlay=document.createElement('div');overlay.id='overlay';
      const backdrop=document.createElement('div');backdrop.id='backdrop';backdrop.addEventListener('click',close);
      const pane=document.createElement('div');pane.id='pane';pane.className='date-picker-overlay';
      overlay.append(backdrop,pane);document.body.append(overlay);
      document.getElementById('dates').setAttribute('aria-expanded','true');render(pane);
    });
    document.addEventListener('keydown',e=>{if(e.key==='Escape')close();});
  </script>
</body></html>`;


// DEL-2348 (second live test, Air France): a closed side menu (« Menu principal », a
// dialog parked off screen), a sticky header and a click-through overlay must not be
// taken for something covering the calendar's « Mois suivant ».
const MENU_PAGE = `<!doctype html><html><head><title>Vols</title></head><body style="margin:0">
  <header style="position:sticky;top:0;z-index:60;background:#fff;height:60px">Air test</header>
  <div role="dialog" aria-label="Menu principal" style="position:fixed;top:0;left:-400px;width:360px;height:100vh;z-index:100;background:#eee"><a href="/vols">Vols</a></div>
  <div style="position:fixed;inset:0;z-index:90;pointer-events:none"></div>
  <div style="height:900px"></div>
  <div style="position:relative"><button id="dates">Dates de voyage</button>
    <div style="position:absolute;top:30px;left:0;z-index:20;background:#fff"><h3 id="month">janvier 2027</h3><button aria-label="Mois suivant" id="nextm">›</button></div>
  </div>
  <div style="height:900px"></div>
  <script>document.getElementById('nextm').addEventListener('click',()=>{document.getElementById('month').textContent='février 2027';});</script>
</body></html>`;

// DEL-2348 (anti-bot, after Leboncoin flagged the agent): what the page sees of the
// agent's click and typing. A person's events are `isTrusted`; script events are not.
const TRUST_PAGE = `<!doctype html><html><head><title>Confiance</title></head><body>
  <label for="q">Recherche</label><input id="q" type="text">
  <button id="go">Rechercher</button>
  <script>
    window.__trust=[];
    const log=e=>window.__trust.push(e.type+':'+e.isTrusted);
    for(const t of ['pointerdown','mousedown','mouseup','click'])document.getElementById('go').addEventListener(t,log);
    for(const t of ['keydown','input','keyup'])document.getElementById('q').addEventListener(t,log);
  </script>
</body></html>`;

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
    if (request.url.startsWith('/af')) response.end(AF_PAGE);
    else if (request.url.startsWith('/confiance')) response.end(TRUST_PAGE);
    else if (request.url.startsWith('/vols-range')) response.end(RANGE_PAGE);
    else if (request.url.startsWith('/vols-menu')) response.end(MENU_PAGE);
    else if (request.url.startsWith('/vols')) response.end(DATES_PAGE);
    else if (request.url.startsWith('/resultats')) response.end(RESULTS_PAGE);
    else if (request.url.startsWith('/medecins')) response.end(BANNER_PAGE);
    else if (request.url.startsWith('/exports')) response.end(EXPORTS_PAGE);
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
  test.skip(LIMOVA_PRODUCT_IN_BUILD || LIMOVA_PAIRING_IN_BUILD, 'This build ships a Limova connection.');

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
  test('the agent clicks and types as a person: the page sees trusted events', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const opened = await browser.openTab({ url: `${site}/confiance`, active: true });
      const tabId = opened.data.tab.tab_id;
      const read = await browser.readPage({ tab_id: tabId });
      const id = name => read.data.elements.find(element => element.name === name).id;
      const fillStarted = performance.now();
      const filled = await browser.executeAction((await browser.prepareAction('browser.fill', {
        tab_id: tabId, snapshot_id: read.data.snapshot_id, element_id: id('Recherche'), target: 'Recherche', value: 'Lyon', risk: 'write', risk_reason: null
      })).plan);
      const fillMs = performance.now() - fillStarted;
      const clickStarted = performance.now();
      const clicked = await browser.executeAction((await browser.prepareAction('browser.click', {
        tab_id: tabId, snapshot_id: read.data.snapshot_id, element_id: id('Rechercher'), target: 'Rechercher', risk: 'write', risk_reason: null
      })).plan);
      const clickMs = performance.now() - clickStarted;
      const [seen] = await chrome.scripting.executeScript({
        target: { tabId }, world: 'MAIN', func: () => ({ events: window.__trust, value: document.getElementById('q').value })
      });
      return { filled: filled.data?.input, clicked: clicked.data?.input, fillMs, clickMs, ...seen.result };
    }, SITE);
    expect(run.filled).toBe('trusted');
    expect(run.clicked).toBe('trusted');
    expect(run.value).toBe('Lyon');
    expect(run.events.length).toBeGreaterThan(0);
    expect(run.events.filter(event => event.endsWith(':false'))).toEqual([]);
    expect(run.events).toEqual(expect.arrayContaining(['keydown:true', 'input:true', 'pointerdown:true', 'click:true']));
    console.log(`trusted input: fill « Lyon » ${Math.round(run.fillMs)} ms, click ${Math.round(run.clickMs)} ms`);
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
  test('the agent opens a calendar, moves to the next month and picks a day by its month', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const act = async (data, steps) => browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: data.tab.tab_id, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null, steps, include_page: true
      })).plan);
      const opened = await browser.openTab({ url: `${site}/vols`, active: true });
      const first = (await browser.readPage({ tab_id: opened.data.tab.tab_id })).data;
      const field = first.elements.find(element => element.name === 'Aller');
      const open = await act(first, [{ action: 'click', element_id: field.id, target: field.name }]);
      const next = open.data.page.elements.find(element => element.name === 'Mois suivant');
      const moved = await act(open.data.page, [{ action: 'click', element_id: next.id, target: next.name }]);
      const day = moved.data.page.elements.find(element => element.name === '15 (février 2027)');
      const picked = await act(moved.data.page, [{ action: 'click', element_id: day?.id, target: day?.name }]);
      return { dayRole: day?.role ?? null, picked: picked.ok && picked.data.steps[0].ok };
    }, SITE);
    expect(run.dayRole).toBe('gridcell');
    expect(run.picked).toBe(true);
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/vols`));
    await expect(site.locator('#out')).toHaveValue('15 février 2027');
    await host.close();
  });

  test('« Page suivante » that loads in place is waited for and the new page is read', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const opened = await browser.openTab({ url: `${site}/resultats`, active: true });
      const read = (await browser.readPage({ tab_id: opened.data.tab.tab_id, max_elements: 5 })).data;
      const next = read.elements.find(element => element.name === 'Page suivante');
      const clicked = await browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: read.tab.tab_id, snapshot_id: read.snapshot_id, risk: 'write', risk_reason: null,
        steps: [{ action: 'click', element_id: next.id, target: next.name }], include_page: true
      })).plan);
      return {
        kept: Boolean(next?.pagination),
        current: read.elements.find(element => element.current === 'page')?.name ?? null,
        urlChanged: clicked.data.verification.url_changed,
        names: clicked.data.page.elements.map(element => element.name)
      };
    }, SITE);
    expect(run.kept).toBe(true);
    expect(run.current).toBe('1');
    expect(run.urlChanged).toBe(true);
    expect(run.names).toContain('Annonce 11');
    await host.close();
  });

  test('a cookie banner in a shadow root is read, refuses a click behind it, and can be closed', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const act = async (data, element) => browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: data.tab.tab_id, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null,
        steps: [{ action: 'click', element_id: element.id, target: element.name }]
      })).plan);
      const opened = await browser.openTab({ url: `${site}/medecins`, active: true });
      const read = (await browser.readPage({ tab_id: opened.data.tab.tab_id })).data;
      const search = read.elements.find(element => element.name === 'Rechercher');
      const refuse = read.elements.find(element => element.name === 'Tout refuser');
      const blocked = await act(read, search);
      const closed = await act((await browser.readPage({ tab_id: read.tab.tab_id })).data, refuse);
      const again = (await browser.readPage({ tab_id: read.tab.tab_id })).data;
      const searched = await act(again, again.elements.find(element => element.name === 'Rechercher'));
      return {
        sawRefuse: Boolean(refuse),
        blocked: blocked.data.steps[0].error?.code ?? null,
        closed: closed.ok && closed.data.steps[0].ok,
        searched: searched.ok && searched.data.steps[0].ok
      };
    }, SITE);
    expect(run.sawRefuse).toBe(true);
    expect(run.blocked).toBe('target_occluded');
    expect(run.closed).toBe(true);
    expect(run.searched).toBe(true);
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/medecins`));
    await expect(site.locator('#out')).toHaveText('Recherche lancée');
    await host.close();
  });
  test('a range calendar that commits only hovered days keeps both dates, and the field is read back', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const act = async (data, steps) => browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: data.tab.tab_id, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null, steps, include_page: true
      })).plan);
      const opened = await browser.openTab({ url: `${site}/vols-range`, active: true });
      const first = (await browser.readPage({ tab_id: opened.data.tab.tab_id })).data;
      const field = first.elements.find(element => element.name === 'Dates de voyage');
      const open = await act(first, [{ action: 'click', element_id: field.id, target: field.name }]);
      const page = open.data.page;
      const day = name => page.elements.find(element => element.name === name);
      const picked = await act(page, [
        { action: 'click', element_id: day('15 January 2027').id, target: '15 January 2027' },
        { action: 'click', element_id: day('22 January 2027').id, target: '22 January 2027' }
      ]);
      return { steps: picked.data.steps.map(step => step.ok), valueAfter: picked.data.verification.value_after ?? null };
    }, SITE);
    expect(run.steps).toEqual([true, true]);
    expect(run.valueAfter).toEqual(expect.arrayContaining([expect.objectContaining({ value: '15 janv. – 22 janv.' })]));
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/vols-range`));
    await expect(site.locator('#dates')).toHaveText('15 janv. – 22 janv.');
    await host.close();
  });

  test('a side menu parked off screen and a click-through overlay never « cover » the calendar\'s « Mois suivant »', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const opened = await browser.openTab({ url: `${site}/vols-menu`, active: true });
      const read = (await browser.readPage({ tab_id: opened.data.tab.tab_id })).data;
      const next = read.elements.find(element => element.name === 'Mois suivant');
      const clicked = await browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: read.tab.tab_id, snapshot_id: read.snapshot_id, risk: 'write', risk_reason: null,
        steps: [{ action: 'click', element_id: next.id, target: next.name }]
      })).plan);
      return { behind: next.behind === true, step: clicked.data.steps[0] };
    }, SITE);
    expect(run.behind).toBe(false);
    expect(run.step).toEqual(expect.objectContaining({ ok: true }));
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/vols-menu`));
    await expect(site.locator('#month')).toHaveText('février 2027');
    await host.close();
  });

  test('on an Air France–shaped page the dates stay picked and are read back; a click behind the open calendar closes it first', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const browser = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      const act = async (data, steps) => browser.executeAction((await browser.prepareAction('browser.batch', {
        tab_id: data.tab.tab_id, snapshot_id: data.snapshot_id, risk: 'write', risk_reason: null, steps, include_page: true
      })).plan);
      const by = (data, name) => data.elements.find(element => element.name === name);
      const opened = await browser.openTab({ url: `${site}/af`, active: true });
      const first = (await browser.readPage({ tab_id: opened.data.tab.tab_id })).data;
      const open = await act(first, [{ action: 'click', element_id: by(first, 'Dates de voyage').id, target: 'Dates de voyage' }]);
      const calendar = open.data.page;
      const next = by(calendar, 'Mois suivant');
      const moved = await act(calendar, [{ action: 'click', element_id: next.id, target: next.name }]);
      const days = moved.data.page;
      const picked = await act(days, [
        { action: 'click', element_id: by(days, '15 January 2027').id, target: '15 January 2027' },
        { action: 'click', element_id: by(days, '22 January 2027').id, target: '22 January 2027' },
        { action: 'click', element_id: by(days, 'Confirmer').id, target: 'Confirmer' }
      ]);
      const field = picked.data.page.elements.find(element => element.name.startsWith('Dates de voyage'));
      const again = await act(picked.data.page, [{ action: 'click', element_id: field.id, target: field.name }]);
      const behindBanner = by(again.data.page, 'Fermer la bannière');
      const closed = await act(again.data.page, [{ action: 'click', element_id: behindBanner.id, target: behindBanner.name }]);
      return {
        surface: first.surface ?? null,
        nextBehind: next.behind === true,
        moved: moved.data.steps[0].ok,
        picked: picked.data.steps.map(step => step.ok),
        inputs: picked.data.steps.map(step => step.input ?? null),
        valueAfter: picked.data.verification.value_after ?? null,
        closed: closed.data.steps[0]
      };
    }, SITE);
    expect(run.surface).toBeNull();
    expect(run.nextBehind).toBe(false);
    expect(run.moved).toBe(true);
    expect(run.picked).toEqual([true, true, true]);
    // DEL-2348 (anti-bot): in a Limova build the days are clicked through Chrome's input.
    expect(run.inputs).toEqual(['trusted', 'trusted', 'trusted']);
    expect(run.valueAfter).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'janv. 15 - janv. 22' })]));
    expect(run.closed).toEqual(expect.objectContaining({ ok: true }));
    const site = context.pages().find(page => page.url().startsWith(`${SITE}/af`));
    await expect(site.locator('#val')).toHaveText('janv. 15 - janv. 22');
    expect(await site.evaluate(() => window.__dayTrusted)).toEqual([true, true]);
    await expect(site.locator('#banner')).toHaveCount(0);
    await expect(site.locator('#overlay')).toHaveCount(0);
    await host.close();
  });

  test('after the extension reloads (its session storage gone), the agent reuses its own window and keeps at most three tabs', async ({ context, extensionId }) => {
    const host = await enginePage(context, extensionId);
    const run = await host.evaluate(async site => {
      const { createBrowserEngine } = await import(chrome.runtime.getURL('src/team/browser-engine.js'));
      const { PRODUCTS } = await import(chrome.runtime.getURL('src/team/products.js'));
      const before = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      for (let index = 0; index < 3; index += 1) await before.openTab({ url: `${site}/annonces?a=${index}` });
      const windowsBefore = (await chrome.windows.getAll({ windowTypes: ['normal'] })).length;
      // The reload: a new worker, nothing left in session storage.
      await chrome.storage.session.clear();
      const after = createBrowserEngine({}).forProduct(PRODUCTS.limova);
      await after.openTab({ url: `${site}/annonces?b=1` });
      await after.openTab({ url: `${site}/annonces?b=2` });
      const groups = await chrome.tabGroups.query({ title: 'Limova' });
      const tabs = (await chrome.tabs.query({})).filter(tab => groups.some(group => group.id === tab.groupId));
      return {
        windowsBefore,
        windowsAfter: (await chrome.windows.getAll({ windowTypes: ['normal'] })).length,
        agentTabs: tabs.length,
        windows: [...new Set(tabs.map(tab => tab.windowId))].length,
        urls: tabs.map(tab => new URL(tab.url).search).sort()
      };
    }, SITE);
    expect(run.windowsAfter).toBe(run.windowsBefore);
    expect(run.agentTabs).toBeLessThanOrEqual(3);
    expect(run.windows).toBe(1);
    expect(run.urls).toEqual(expect.arrayContaining(['?b=1', '?b=2']));
    await host.close();
  });
});
