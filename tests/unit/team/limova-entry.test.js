// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installChromeMock, uninstallChromeMock } from '../../helpers/chrome-mock.js';
import { loadSidebarScript } from '../../helpers/load-script.js';

// DEL-2348: Charly's menu gets one « Connecter Limova à Chrome » item; nothing else in
// Charly changes. These tests mount the real sidebar.html markup.

const LIMOVA = connection => ({
  id: 'limova',
  label: 'Limova',
  color: '#F15A24',
  defaultEnvironment: 'production',
  environments: [{ id: 'production', label: 'Production' }],
  connection
});

const CONNECTED = overrides => ({
  environment: 'production',
  environment_label: 'Production',
  device_name: 'Chrome · macOS',
  status: 'online',
  email: 'lea.martin@acme.fr',
  autonomy: 'ask_before_acting',
  paused: false,
  control: 'agent',
  running: 0,
  held: 0,
  ...overrides
});

function mountSidebar() {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../../src/sidebar/sidebar.html'), 'utf8');
  const body = /<body>([\s\S]*)<\/body>/.exec(html)[1].replace(/<script\b[\s\S]*?<\/script>/g, '');
  document.body.innerHTML = body;
}

const flush = async (times = 3) => {
  for (let index = 0; index < times; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

describe('« Connecter Limova à Chrome » in Charly’s menu (DEL-2348)', () => {
  let chromeMock;
  let products;
  let stateListener;

  beforeEach(() => {
    chromeMock = installChromeMock({ lang: 'fr-FR' });
    Object.defineProperty(navigator, 'language', { value: 'fr-FR', configurable: true });
    products = [LIMOVA(null)];
    chromeMock.runtime.sendMessage = vi.fn(async message => {
      if (message.type === 'TEAM_GET_STATE') return { ok: true, state: { products } };
      return { ok: true };
    });
    chromeMock.runtime.onMessage.addListener = vi.fn(listener => { stateListener = listener; });
    mountSidebar();
    loadSidebarScript('src/sidebar/i18n.js');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    uninstallChromeMock();
  });

  async function load() {
    loadSidebarScript('src/team/limova-entry.js');
    await flush();
  }

  const item = () => document.getElementById('limovaConnectBtn');
  const label = () => document.getElementById('limovaConnectLabel').textContent;
  const status = () => document.getElementById('limovaConnectStatus');
  const banner = () => document.getElementById('limovaBanner');
  const bannerText = () => document.getElementById('limovaBannerText').textContent;
  const control = () => document.getElementById('limovaBannerControl');
  const stopButton = () => document.getElementById('limovaBannerStop');
  const sent = type => chromeMock.runtime.sendMessage.mock.calls.map(([message]) => message).filter(message => message.type === type);

  it('sits in Charly\'s menu, hidden until the state is known; the banner too', () => {
    expect(item().hidden).toBe(true);
    expect(item().closest('#headerMenu')).not.toBeNull();
    expect(banner().hidden).toBe(true);
  });

  it('not connected: « Connecter Limova à Chrome », no status, and a click starts the pairing of « Limova »', async () => {
    await load();
    expect(item().hidden).toBe(false);
    expect(label()).toBe('Connecter Limova à Chrome');
    expect(status().hidden).toBe(true);
    document.getElementById('headerMenu').hidden = false;

    item().click();
    await flush();

    expect(sent('TEAM_CONNECT')).toEqual([{ type: 'TEAM_CONNECT', productId: 'limova' }]);
    expect(sent('TEAM_DISCONNECT')).toEqual([]);
    expect(document.getElementById('headerMenu').hidden).toBe(true);
  });

  it('connected: shows the status and the account, and a confirmed click disconnects « Limova » only', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    products = [LIMOVA(CONNECTED())];
    await load();
    expect(label()).toBe('Déconnecter Limova de Chrome');
    expect(status().hidden).toBe(false);
    expect(status().textContent).toBe('En ligne');
    expect(item().title).toBe('lea.martin@acme.fr');

    item().click();
    await flush();

    expect(confirm).toHaveBeenCalledWith(globalThis.t('limovaDisconnectConfirm'));
    expect(sent('TEAM_DISCONNECT')).toEqual([{ type: 'TEAM_DISCONNECT', productId: 'limova' }]);
    expect(sent('TEAM_CONNECT')).toEqual([]);
  });

  it('« Déconnecter » refused in the confirmation sends nothing and keeps the connection', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    products = [LIMOVA(CONNECTED())];
    await load();
    item().click();
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(sent('TEAM_DISCONNECT')).toEqual([]);
    expect(label()).toBe('Déconnecter Limova de Chrome');
  });

  it('a connection that cannot start says so under the item, and a new try clears it', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    chromeMock.runtime.sendMessage = vi.fn(async message => {
      if (message.type === 'TEAM_GET_STATE') return { ok: true, state: { products } };
      return { ok: false, error: 'invalid_environment' };
    });
    await load();
    item().click();
    await flush();
    expect(confirm).not.toHaveBeenCalled();
    expect(status().hidden).toBe(false);
    expect(status().textContent).toBe('La connexion n’a pas pu démarrer. Réessaie.');
    chromeMock.runtime.sendMessage = vi.fn(async message => {
      if (message.type === 'TEAM_GET_STATE') return { ok: true, state: { products } };
      return { ok: true };
    });
    item().click();
    await flush();
    expect(status().hidden).toBe(true);
  });

  it('follows TEAM_STATE: offline, then connected once the pairing is done', async () => {
    await load();
    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(CONNECTED({ status: 'offline' }))] } });
    expect(label()).toBe('Déconnecter Limova de Chrome');
    expect(status().textContent).toBe('Hors ligne');
    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(CONNECTED({ status: 'connecting' }))] } });
    expect(status().textContent).toBe('Connexion…');
    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(null)] } });
    expect(label()).toBe('Connecter Limova à Chrome');
    expect(item().title).toBe('');
  });

  it('a second click while the first is running sends nothing more', async () => {
    let release;
    chromeMock.runtime.sendMessage = vi.fn(message => {
      if (message.type === 'TEAM_GET_STATE') return Promise.resolve({ ok: true, state: { products } });
      return new Promise(resolve => { release = () => resolve({ ok: true }); });
    });
    await load();
    item().click();
    item().click();
    await flush();
    expect(sent('TEAM_CONNECT')).toHaveLength(1);
    expect(item().disabled).toBe(true);
    release();
    await flush();
    expect(item().disabled).toBe(false);
  });

  it('a build without the « Limova » product keeps the item hidden', async () => {
    products = [];
    await load();
    expect(item().hidden).toBe(true);
  });

  it('adds no menu divider of its own until the « Limova » product is known', async () => {
    const divider = () => document.getElementById('limovaMenuDivider');
    const visibleDividers = () => [...document.querySelectorAll('#headerMenu .menu-divider')].filter(node => !node.hidden).length;
    const before = visibleDividers();
    expect(divider().hidden).toBe(true);
    products = [];
    await load();
    expect(divider().hidden).toBe(true);
    expect(visibleDividers()).toBe(before);
    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(null)] } });
    expect(divider().hidden).toBe(false);
  });

  it('replaced by another Chrome: keeps « Déconnecter » and offers « Reconnecter » as its own item', async () => {
    const reconnect = () => document.getElementById('limovaReconnectBtn');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    products = [LIMOVA(CONNECTED({ status: 'replaced' }))];
    await load();
    expect(label()).toBe('Déconnecter Limova de Chrome');
    expect(status().textContent).toBe('Utilisé par un autre Chrome');
    expect(reconnect().hidden).toBe(false);

    reconnect().click();
    await flush();
    expect(sent('TEAM_RECONNECT')).toEqual([{ type: 'TEAM_RECONNECT', productId: 'limova' }]);
    expect(confirm).not.toHaveBeenCalled();

    item().click();
    await flush();
    expect(sent('TEAM_DISCONNECT')).toEqual([{ type: 'TEAM_DISCONNECT', productId: 'limova' }]);
  });

  it('a reconnection that fails says so under the item', async () => {
    products = [LIMOVA(CONNECTED({ status: 'replaced' }))];
    chromeMock.runtime.sendMessage = vi.fn(async message => {
      if (message.type === 'TEAM_GET_STATE') return { ok: true, state: { products } };
      return { ok: false, error: 'not_connected' };
    });
    await load();
    document.getElementById('limovaReconnectBtn').click();
    await flush();
    expect(status().hidden).toBe(false);
    expect(status().textContent).toBe('La reconnexion n’a pas abouti. Réessaie.');
  });

  it('the reconnect item stays hidden while the connection is not replaced', async () => {
    products = [LIMOVA(CONNECTED())];
    await load();
    expect(document.getElementById('limovaReconnectBtn').hidden).toBe(true);
  });

  it('the banner shows while Limova drives Chrome, offers « Prendre la main » and « Tout arrêter »', async () => {
    products = [LIMOVA(CONNECTED({ running: 1 }))];
    await load();
    expect(banner().hidden).toBe(false);
    expect(bannerText()).toBe('Limova · agit dans Chrome');
    expect(control().textContent).toBe('Prendre la main');
    expect(stopButton().hidden).toBe(false);
    control().click();
    stopButton().click();
    await flush();
    expect(sent('TEAM_TAKE_OVER')).toEqual([{ type: 'TEAM_TAKE_OVER', productId: 'limova' }]);
    expect(sent('TEAM_STOP_ALL')).toEqual([{ type: 'TEAM_STOP_ALL' }]);
  });

  it('the banner offers « Rendre la main » while the person drives, and « Reprendre » once stopped', async () => {
    products = [LIMOVA(CONNECTED({ control: 'owner' }))];
    await load();
    expect(bannerText()).toBe('Limova · tu as la main');
    expect(control().textContent).toBe('Rendre la main');
    control().click();
    await flush();
    expect(sent('TEAM_HAND_BACK')).toEqual([{ type: 'TEAM_HAND_BACK', productId: 'limova' }]);

    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(CONNECTED({ paused: true }))] } });
    expect(bannerText()).toBe('Limova · en pause');
    expect(control().textContent).toBe('Reprendre');
    expect(stopButton().hidden).toBe(true);
    control().click();
    await flush();
    expect(sent('TEAM_RESUME')).toEqual([{ type: 'TEAM_RESUME', productId: 'limova' }]);

    stateListener({ type: 'TEAM_STATE', state: { products: [LIMOVA(CONNECTED())] } });
    expect(banner().hidden).toBe(true);
  });

  it('the item follows the language', async () => {
    await load();
    globalThis.setLang('en');
    await flush();
    expect(label()).toBe('Connect Limova to Chrome');
  });

  it('keeps the online status and autonomy translated after changing languages', async () => {
    products = [LIMOVA(CONNECTED({ autonomy: 'full_access' }))];
    await load();

    await globalThis.setLang('en');

    expect(status().textContent).toBe(`${globalThis.t('limovaStatusOnline')} · ${globalThis.t('limovaLevel_full_access')}`);
  });

  it('every new key exists in French, English and Spanish', async () => {
    for (const lang of ['fr', 'en', 'es']) {
      await globalThis.setLang(lang);
      for (const key of ['limovaConnect', 'limovaDisconnect', 'limovaStatusOnline', 'limovaStatusConnecting', 'limovaStatusOffline', 'limovaDisconnectConfirm', 'limovaConnectFailed', 'limovaStopAll', 'limovaTakeOver', 'limovaHandBack', 'limovaAgentDriving', 'limovaOwnerDriving', 'limovaPaused', 'limovaResume']) {
        expect(globalThis.t(key)).not.toBe(key);
      }
    }
  });
});
