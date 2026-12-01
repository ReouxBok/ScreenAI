import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTeamService, isTeamMessage, RECONNECT_ALARM } from '../../../src/team/team-service.js';
import { CONNECTIONS_STORAGE_KEY } from '../../../src/team/connections.js';
import { TEAM_BUILD } from '../../../src/team/build-config.js';

// DEL-2348: builds that ship the « Limova » product (local, staging test and end-to-end builds).
const LIMOVA_BUILD = { ...TEAM_BUILD, limovaProduct: true };

class FakeWebSocket {
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
}

function area(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: vi.fn(async key => (data.has(key) ? { [key]: structuredClone(data.get(key)) } : {})),
    set: vi.fn(async values => { for (const [key, value] of Object.entries(values)) data.set(key, structuredClone(value)); }),
    remove: vi.fn(async key => { data.delete(key); })
  };
}

const STORED = {
  version: 1,
  connections: {
    limova: {
      product: 'limova',
      environment: 'staging',
      device_id: '3f8b2c1e-0000-4000-8000-000000000001',
      device_token: 'lmd_abcdefghijklmnopqrstuvwxyz012345',
      machine_id: '5d2c9a10-1111-4111-8111-111111111111',
      autonomy: 'approve_for_me',
      paused: false
    }
  }
};

function fakeChrome(local) {
  return {
    storage: { local, session: area() },
    runtime: {
      id: 'fpkgfhhomlijmhbgcpbpjnfafdedfccj',
      getURL: path => `chrome-extension://fpkgfhhomlijmhbgcpbpjnfafdedfccj/${path}`,
      getManifest: () => ({ version: '2.2.67' }),
      sendMessage: vi.fn(async () => {})
    },
    tabs: { create: vi.fn(async () => ({ id: 1 })), query: vi.fn(async () => []), onCreated: { addListener() {}, removeListener() {} } },
    windows: {
      onRemoved: { addListener: vi.fn() },
      onFocusChanged: { addListener: vi.fn() },
      create: vi.fn(async () => ({ id: 3 })),
      get: vi.fn(async id => ({ id, focused: true })),
      remove: vi.fn(async () => {})
    },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setBadgeTextColor: vi.fn(async () => {}) }
  };
}

describe('team service', () => {
  beforeEach(() => { FakeWebSocket.instances = []; });

  it('recognises only its own message types, none of Limova Team\'s', () => {
    expect(isTeamMessage('TEAM_GET_STATE')).toBe(true);
    expect(isTeamMessage('TEAM_RESUME')).toBe(true);
    expect(isTeamMessage('USER_MESSAGE')).toBe(false);
    for (const type of ['TEAM_RECORD_START', 'TEAM_SESSION_EXPORT', 'TEAM_WEB_LOGIN', 'TEAM_PICK_START', 'TEAM_LOGIN_SUBMITTED', 'TEAM_SET_AUTONOMY']) {
      expect(isTeamMessage(type)).toBe(false);
    }
  });

  it('a build without « Limova » does nothing: no alarm, no listener, no product, a stored connection never connects', async () => {
    const chromeApi = fakeChrome(area({ [CONNECTIONS_STORAGE_KEY]: STORED }));
    chromeApi.tabs.get = vi.fn();
    const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn() });
    await service.init();
    expect(chromeApi.alarms.create).not.toHaveBeenCalled();
    expect(chromeApi.alarms.onAlarm.addListener).not.toHaveBeenCalled();
    expect(chromeApi.windows.onRemoved.addListener).not.toHaveBeenCalled();
    expect(chromeApi.windows.onFocusChanged.addListener).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect((await service.handleMessage({ type: 'TEAM_GET_STATE' })).state).toEqual({ products: [] });
    expect(await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova' })).toEqual({ ok: false, error: 'invalid_environment' });
    expect(chromeApi.tabs.create).not.toHaveBeenCalled();
    // Charly's tab checks read nothing.
    expect(await service.isAgentTab(12)).toBe(false);
    expect(chromeApi.tabs.get).not.toHaveBeenCalled();
  });

  it('connects every stored connection on start and sets the reconnect alarm', async () => {
    const chromeApi = fakeChrome(area({ [CONNECTIONS_STORAGE_KEY]: STORED }));
    const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    expect(chromeApi.alarms.create).toHaveBeenCalledWith(RECONNECT_ALARM, { periodInMinutes: 1 });
    expect(chromeApi.windows.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(chromeApi.windows.onFocusChanged.addListener).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe('wss://api.staging.new.limova.ai/devices/me/socket');
    const { state } = await service.handleMessage({ type: 'TEAM_GET_STATE' });
    expect(state.products.map(product => product.id)).toEqual(['limova']);
    expect(state.products[0].connection).toEqual(expect.objectContaining({ environment: 'staging', autonomy: 'approve_for_me', status: 'connecting' }));
    expect(JSON.stringify(state)).not.toContain('lmd_');
  });

  it('forgets the connection when the socket closes with 4401', async () => {
    const local = area({ [CONNECTIONS_STORAGE_KEY]: STORED });
    const service = createTeamService({ chromeApi: fakeChrome(local), WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    FakeWebSocket.instances[0].onclose({ code: 4401 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(local.data.get(CONNECTIONS_STORAGE_KEY).connections).toEqual({});
    expect(service.links.size).toBe(0);
  });

  it('after 4409 (another Chrome took over) the person can reconnect from Charly\'s menu', async () => {
    const local = area({ [CONNECTIONS_STORAGE_KEY]: STORED });
    const service = createTeamService({ chromeApi: fakeChrome(local), WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    FakeWebSocket.instances[0].onclose({ code: 4409 });
    await new Promise(resolve => setTimeout(resolve, 0));
    const before = await service.handleMessage({ type: 'TEAM_GET_STATE' });
    expect(before.state.products[0].connection.status).toBe('replaced');
    expect(await service.handleMessage({ type: 'TEAM_RECONNECT', productId: 'limova' })).toEqual({ ok: true });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('after 4409 the tabs the person handed over are given back: out of the « Limova » group, no longer the agent\'s', async () => {
    const local = area({ [CONNECTIONS_STORAGE_KEY]: STORED });
    const chromeApi = fakeChrome(local);
    chromeApi.storage.session = area({ limova_handed_tabs_v1: { 400: 'limova' } });
    chromeApi.tabs.ungroup = vi.fn(async () => {});
    const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    FakeWebSocket.instances[0].onclose({ code: 4409 });
    await vi.waitFor(() => expect(chromeApi.tabs.ungroup).toHaveBeenCalledWith(400));
    await vi.waitFor(() => expect(chromeApi.storage.session.data.get('limova_handed_tabs_v1')).toEqual({}));
  });

  it('refuses a message from a web page, and a pairing callback from anything but its own page', async () => {
    const service = createTeamService({ chromeApi: fakeChrome(area()), WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    const web = { url: 'https://new.limova.ai/desktop/pair', tab: { id: 4 } };
    expect(await service.handleMessage({ type: 'TEAM_GET_STATE' }, web)).toEqual({ ok: false, error: 'unknown_message' });
    expect((await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'a', state: 'b' }, { url: 'https://new.limova.ai/desktop/pair' })).ok).toBe(false);
    expect((await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'a', state: 'b' }, {
      url: 'chrome-extension://fpkgfhhomlijmhbgcpbpjnfafdedfccj/src/sidebar/sidebar.html'
    })).ok).toBe(false);
    expect(await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'a', state: 'b' }, {
      url: 'chrome-extension://fpkgfhhomlijmhbgcpbpjnfafdedfccj/src/team/pair-callback.html'
    })).toEqual(expect.objectContaining({ ok: false, error: 'no_pending_pairing' }));
  });

  it('connects to the build environment only, unless the developer toggle is on', async () => {
    const chromeApi = fakeChrome(area());
    const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    expect(await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova', environment: 'https://evil.example' }))
      .toEqual({ ok: false, error: 'invalid_environment' });
    expect(await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova', environment: 'staging' }))
      .toEqual({ ok: false, error: 'invalid_environment' });
    expect((await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova' })).ok).toBe(true);
    expect(new URL(chromeApi.tabs.create.mock.calls[0][0].url).origin).toBe('https://new.limova.ai');

    const developer = fakeChrome(area({ limova_team_developer_v1: true }));
    const devService = createTeamService({ chromeApi: developer, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await devService.init();
    expect((await devService.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova', environment: 'staging' })).ok).toBe(true);
    expect(new URL(developer.tabs.create.mock.calls[0][0].url).origin).toBe('https://staging.new.limova.ai');
  });

  it('the banner\'s buttons: take over, hand back, « Tout arrêter » then « Reprendre »', async () => {
    const chromeApi = fakeChrome(area({ [CONNECTIONS_STORAGE_KEY]: STORED }));
    const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
    await service.init();
    const sidebar = { url: 'chrome-extension://fpkgfhhomlijmhbgcpbpjnfafdedfccj/src/sidebar/sidebar.html' };
    const connection = async () => (await service.handleMessage({ type: 'TEAM_GET_STATE' }, sidebar)).state.products[0].connection;
    expect(await service.handleMessage({ type: 'TEAM_TAKE_OVER', productId: 'limova' }, sidebar)).toEqual({ ok: true });
    expect((await connection()).control).toBe('owner');
    expect(await service.handleMessage({ type: 'TEAM_HAND_BACK', productId: 'limova' }, sidebar)).toEqual({ ok: true });
    expect((await connection()).control).toBe('agent');
    expect(await service.handleMessage({ type: 'TEAM_STOP_ALL' }, sidebar)).toEqual({ ok: true });
    expect((await connection()).paused).toBe(true);
    expect(await service.handleMessage({ type: 'TEAM_RESUME', productId: 'limova' }, sidebar)).toEqual({ ok: true });
    expect((await connection()).paused).toBe(false);
    expect(await service.handleMessage({ type: 'TEAM_RESUME', productId: 'limova_team' }, sidebar)).toEqual({ ok: false, error: 'not_connected' });
  });

  describe('« Limova » (DEL-2348)', () => {
    const CALLBACK = { url: 'chrome-extension://fpkgfhhomlijmhbgcpbpjnfafdedfccj/src/team/pair-callback.html' };
    const TOKEN = 'lmd_LimovaDeviceToken_0123456789abcdef';
    const DEVICE = '7a1c2e3f-0000-4000-8000-0000000000aa';

    async function startPairing(fetchImpl) {
      const chromeApi = fakeChrome(area());
      const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl, build: LIMOVA_BUILD });
      await service.init();
      expect((await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova' })).ok).toBe(true);
      const opened = new URL(chromeApi.tabs.create.mock.calls[0][0].url);
      return { chromeApi, service, opened };
    }

    it('pairs through the Limova site and API, in the Limova dialect, and opens its socket', async () => {
      const fetchImpl = vi.fn(async (url, init) => {
        if (init.method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ statusCode: 201, message: 'Created', data: { deviceToken: TOKEN, device: { id: DEVICE, name: 'Chrome · macOS' } } }) };
        }
        return { ok: true, status: 200, json: async () => ({ statusCode: 200, message: 'OK', data: { user: { firstName: 'Léa', lastName: 'Martin', email: 'lea.martin@acme.fr' } } }) };
      });
      const { chromeApi, service, opened } = await startPairing(fetchImpl);
      expect(opened.origin).toBe('https://new.limova.ai');
      expect(opened.pathname).toBe('/desktop/pair');
      expect(opened.searchParams.get('platform')).toBe('chrome');

      const answer = await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'pc_limova', state: opened.searchParams.get('state') }, CALLBACK);
      expect(answer).toEqual({ ok: true, product: 'Limova', product_id: 'limova', group: 'Limova' });
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe('https://api.new.limova.ai/devices/pair');
      const body = JSON.parse(init.body);
      expect(Object.keys(body).sort()).toEqual(['appVersion', 'code', 'codeVerifier', 'machineId']);
      expect(body).toEqual(expect.objectContaining({ code: 'pc_limova', appVersion: '2.2.67' }));

      const ws = FakeWebSocket.instances.at(-1);
      expect(ws.url).toBe('wss://api.new.limova.ai/devices/me/socket');
      expect(ws.protocols).toEqual(['limova-device.v1', TOKEN]);
      ws.readyState = 1;
      ws.onopen();
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      const hello = ws.sent[0];
      // No recorder, « Pointer un élément », vault or session export.
      expect(hello.capabilities).toEqual(expect.arrayContaining(['browser.v1', 'browser.v2', 'autonomy.v1']));
      expect(hello.capabilities).not.toContain('browser.v3');
      expect(hello.capabilities).not.toContain('browser.record.v1');
      expect(hello.capabilities).not.toContain('browser.pick.v1');
      expect(hello.capabilities).not.toContain('browser.v1+vault');
      expect(hello.capabilities).not.toContain('browser.v1+cookies');
      // The device asks the person itself (DEL-2348, approvals.js).
      expect(hello.capabilities).toContain('browser.approvals.v1');
      expect(hello.vault_key).toBeUndefined();
      const { state } = await service.handleMessage({ type: 'TEAM_GET_STATE' });
      expect(state.products[0].connection).toEqual(expect.objectContaining({ status: 'connecting', autonomy: 'ask_every_time', paused: false, control: 'agent' }));
      expect(JSON.stringify(state)).not.toContain('lmd_');

      await service.handleMessage({ type: 'TEAM_DISCONNECT', productId: 'limova' });
      const revoke = fetchImpl.mock.calls.find(([, options]) => options.method === 'DELETE');
      expect(revoke[0]).toBe('https://api.new.limova.ai/devices/me');
      expect(chromeApi.storage.local.data.get(CONNECTIONS_STORAGE_KEY).connections).toEqual({});
    });

    it('a staging test build with « Limova » pairs through the Limova staging site and api', async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ statusCode: 201, message: 'Created', data: { deviceToken: TOKEN, device: { id: DEVICE, name: 'Chrome · macOS' } } }) }));
      const chromeApi = fakeChrome(area());
      const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl, build: { ...LIMOVA_BUILD, defaultEnvironment: 'staging' } });
      await service.init();
      expect((await service.handleMessage({ type: 'TEAM_CONNECT', productId: 'limova' })).ok).toBe(true);
      const opened = new URL(chromeApi.tabs.create.mock.calls[0][0].url);
      expect(opened.origin).toBe('https://staging.new.limova.ai');

      await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'pc_limova', state: opened.searchParams.get('state') }, CALLBACK);
      expect(fetchImpl.mock.calls[0][0]).toBe('https://api.staging.new.limova.ai/devices/pair');
      expect(FakeWebSocket.instances.at(-1).url).toBe('wss://api.staging.new.limova.ai/devices/me/socket');
    });

    it('a « Limova » pairing started by a build that shipped it never connects in a build without it', async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ statusCode: 201, message: 'Created', data: { deviceToken: TOKEN, device: { id: DEVICE, name: 'Chrome · macOS' } } }) }));
      const { chromeApi, opened } = await startPairing(fetchImpl);
      const without = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl, build: { ...TEAM_BUILD, limovaProduct: false } });
      await without.init();
      const sockets = FakeWebSocket.instances.length;
      const answer = await without.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'pc_limova', state: opened.searchParams.get('state') }, CALLBACK);
      expect(answer).toEqual(expect.objectContaining({ ok: false, error: 'invalid_callback', product: 'Limova' }));
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(sockets);
      expect(chromeApi.storage.local.data.get(CONNECTIONS_STORAGE_KEY)?.connections?.limova).toBeUndefined();
    });

    it('a failed pairing names Limova', async () => {
      const fetchImpl = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
      const { service, opened } = await startPairing(fetchImpl);
      const answer = await service.handleMessage({ type: 'TEAM_PAIR_CALLBACK', code: 'pc_limova', state: opened.searchParams.get('state') }, CALLBACK);
      expect(answer).toEqual(expect.objectContaining({ ok: false, error: 'network', product: 'Limova' }));
      expect(answer.message).toBe('Impossible de joindre Limova. Vérifie ta connexion puis réessaie.');
    });
  });

  describe('approval window', () => {
    it('only the extension’s approval window reads or answers an approval request', async () => {
      const chromeApi = fakeChrome(area());
      const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD });
      await service.init();
      const pending = service.approvals.request({ kind: 'action', domain: 'example.com', steps: [] });
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      const [{ url }] = chromeApi.windows.create.mock.calls[0];
      const id = new URL(url).searchParams.get('id');
      const page = { url: chromeApi.runtime.getURL(`src/team/approval.html?id=${id}`), tab: { id: 9, windowId: 3 } };
      for (const sender of [
        { url: 'https://evil.example/', tab: { id: 3 } },
        { url: chromeApi.runtime.getURL('src/sidebar/sidebar.html') },
        { url: chromeApi.runtime.getURL('src/team/pair-callback.html') }
      ]) {
        expect((await service.handleMessage({ type: 'TEAM_APPROVAL_GET', id }, sender)).ok).toBe(false);
        expect((await service.handleMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision: 'deny' }, sender)).ok).toBe(false);
      }
      const read = await service.handleMessage({ type: 'TEAM_APPROVAL_GET', id }, page);
      expect(read).toEqual({ ok: true, details: expect.objectContaining({ id, domain: 'example.com', allow_after: expect.any(Number) }) });
      // The approval page of another window (an older request) cannot answer this one.
      const otherWindow = { url: page.url, tab: { id: 10, windowId: 5 } };
      expect(await service.handleMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision: 'deny' }, otherWindow)).toEqual({ ok: false, error: 'unknown' });
      expect(await service.handleMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision: 'deny' }, page)).toEqual({ ok: true });
      expect(await pending).toEqual({ decision: 'deny' });
      const closed = service.approvals.request({ kind: 'action' });
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      const [closeWindow] = chromeApi.windows.onRemoved.addListener.mock.calls.at(-1);
      closeWindow(3);
      expect(await closed).toEqual({ decision: 'deny' });
    });

    it('« Autoriser » through the window counts after the minimum time, counted again when its window gets the focus back', async () => {
      let at = 1_000_000;
      const chromeApi = fakeChrome(area());
      const service = createTeamService({ chromeApi, WebSocketImpl: FakeWebSocket, fetchImpl: vi.fn(), build: LIMOVA_BUILD, now: () => at });
      await service.init();
      const pending = service.approvals.request({ kind: 'action', domain: 'example.com', steps: [] });
      for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
      const id = new URL(chromeApi.windows.create.mock.calls[0][0].url).searchParams.get('id');
      const page = { url: chromeApi.runtime.getURL(`src/team/approval.html?id=${id}`), tab: { id: 9, windowId: 3 } };
      await service.handleMessage({ type: 'TEAM_APPROVAL_GET', id }, page);
      at += 600;
      expect(chromeApi.windows.onFocusChanged.addListener).toHaveBeenCalled();
      const [focusChanged] = chromeApi.windows.onFocusChanged.addListener.mock.calls.at(-1);
      focusChanged(3);
      expect(await service.handleMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision: 'approve' }, page)).toEqual({ ok: false, error: 'too_early' });
      at += 600;
      expect(await service.handleMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision: 'approve' }, page)).toEqual({ ok: true });
      expect(await pending).toEqual({ decision: 'approve' });
    });
  });
});
