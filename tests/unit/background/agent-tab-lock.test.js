// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFullChromeMock, uninstallFullChromeMock } from '../../helpers/chrome-mock-full.js';

// The « Limova » product ships only in local and end-to-end test builds (build-config.js).
vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});

// DEL-2348: Charly follows the tab in front, but never into a tab the « Limova » agent
// drives (its group), and it lets go of its tab when that agent takes it.

const CHARLY_TAB = 17;
const AGENT_TAB = 52;
const FREE_TAB = 31;
const SETTINGS_TAB = 64;
const APPROVAL_TAB = 77;
const AGENT_GROUP = 9;

function createSidebarPort() {
  const disconnectListeners = [];
  return {
    name: 'sidebar',
    messages: [],
    postMessage: vi.fn(function postMessage(message) { this.messages.push(message); }),
    onDisconnect: { addListener: vi.fn(listener => disconnectListeners.push(listener)) },
    disconnect() {
      disconnectListeners.splice(0).forEach(listener => listener());
    }
  };
}

const TABS = {
  [CHARLY_TAB]: { url: 'https://www.lefigaro.fr/economie/article', groupId: -1 },
  [AGENT_TAB]: { url: 'https://www.leboncoin.fr/recherche', groupId: AGENT_GROUP },
  [FREE_TAB]: { url: 'https://fr.wikipedia.org/wiki/Lyon', groupId: -1 },
  [SETTINGS_TAB]: { url: 'chrome://settings/', groupId: -1 },
  [APPROVAL_TAB]: { url: 'chrome-extension://test/src/team/approval.html?id=req-1', groupId: -1 }
};

describe('Charly and the agents never drive the same tab', () => {
  let background;
  let chromeMock;
  let port;
  const OriginalWebSocket = globalThis.WebSocket;

  beforeAll(async () => {
    chromeMock = installFullChromeMock();
    // « Limova » is connected and its group exists. Its socket is a fake: nothing leaves the test.
    globalThis.WebSocket = class FakeWebSocket {
      constructor() { this.readyState = 0; }
      send() {}
      close() {}
    };
    await chromeMock.storage.local.set({
      limova_connections_v1: {
        version: 1,
        connections: {
          limova: {
            product: 'limova',
            environment: 'production',
            device_id: '7a1c2e3f-0000-4000-8000-0000000000aa',
            device_token: 'lmd_LimovaDeviceToken_0123456789abcdef',
            machine_id: '5d2c9a10-1111-4111-8111-111111111111'
          }
        }
      }
    });
    await chromeMock.storage.session.set({ limova_tab_groups_v1: { limova: AGENT_GROUP } });
    chromeMock.tabGroups = { get: vi.fn(async id => ({ id })), update: vi.fn(async () => ({})) };
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.resetModules();
    background = await import('../../../src/background.js');
    for (let index = 0; index < 10; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
  });

  afterAll(() => {
    uninstallFullChromeMock();
    delete globalThis.fetch;
    globalThis.WebSocket = OriginalWebSocket;
  });

  beforeEach(async () => {
    port = createSidebarPort();
    chromeMock._listeners.runtime.onConnect[0](port);
    background.handleResetSession();
    await chromeMock.storage.local.set({ limova_ai_processing_consent_v1: true });
    chromeMock.scripting.executeScript.mockResolvedValue([{ result: '' }]);
    background.lockTab(CHARLY_TAB);
    chromeMock.tabs.sendMessage.mockReset();
    chromeMock.tabs.sendMessage.mockResolvedValue({ ok: true });
    port.messages.length = 0;
  });

  afterEach(() => port.disconnect());

  function activate(tabId) {
    chromeMock.tabs.get.mockImplementation(async id => ({ id, windowId: 1, active: id === tabId, ...TABS[id] }));
    return new Promise(resolve => {
      chromeMock._listeners.tabs.onActivated[0]({ tabId });
      setTimeout(resolve, 400);
    });
  }

  it('does not follow the person into the agent’s tab', async () => {
    await activate(AGENT_TAB);

    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(AGENT_TAB, { type: 'SESSION_STATE', active: true });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(CHARLY_TAB, { type: 'SESSION_STATE', active: false });
    expect(port.messages.map(message => message.type)).not.toContain('CORRECT_TAB');
  });

  it('still follows the person to a tab no agent drives (control)', async () => {
    await activate(FREE_TAB);

    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(FREE_TAB, { type: 'SESSION_STATE', active: true });
    expect(port.messages.map(message => message.type)).toContain('CORRECT_TAB');
  });

  it('lets go of its tab when an agent takes it, then follows the next free tab', async () => {
    background.releaseAgentTab(CHARLY_TAB);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(CHARLY_TAB, { type: 'SESSION_STATE', active: false });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(CHARLY_TAB, { type: 'AGENT_PRESENCE', active: false });

    await activate(FREE_TAB);
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(FREE_TAB, { type: 'SESSION_STATE', active: true });
  });

  it('keeps its tab when an agent takes another one', async () => {
    background.releaseAgentTab(AGENT_TAB);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(CHARLY_TAB, { type: 'SESSION_STATE', active: false });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(AGENT_TAB, { type: 'SESSION_STATE', active: false });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(AGENT_TAB, { type: 'AGENT_PRESENCE', active: false });
  });

  function front(tabId) {
    chromeMock.tabs.query.mockImplementation(async () => [{ id: tabId, windowId: 1, active: true, ...TABS[tabId] }]);
    chromeMock.tabs.get.mockImplementation(async id => ({ id, windowId: 1, active: id === tabId, ...TABS[id] }));
  }

  it('never picks the agent’s tab for a message or a page analysis', async () => {
    front(AGENT_TAB);
    expect((await background.getActiveAssistedTab())?.id).not.toBe(AGENT_TAB);

    front(FREE_TAB);
    expect((await background.getActiveAssistedTab())?.id).toBe(FREE_TAB);
  });

  it('never lets voice mode take the agent’s tab', async () => {
    front(AGENT_TAB);
    expect(await background.getVoiceContextTab()).toBeNull();

    front(FREE_TAB);
    expect((await background.getVoiceContextTab())?.id).toBe(FREE_TAB);
  });

  it('forgets that it left its tab to an agent when the session is reset', async () => {
    background.releaseAgentTab(CHARLY_TAB);
    background.handleResetSession();
    chromeMock.tabs.sendMessage.mockClear();

    await activate(FREE_TAB);
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(FREE_TAB, { type: 'SESSION_STATE', active: true });
  });

  it('forgets that it left its tab to an agent once that tab is closed', async () => {
    background.releaseAgentTab(CHARLY_TAB);
    chromeMock._listeners.tabs.onRemoved.forEach(listener => listener(CHARLY_TAB, {}));
    chromeMock.tabs.sendMessage.mockClear();

    await activate(FREE_TAB);
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalledWith(FREE_TAB, { type: 'SESSION_STATE', active: true });
  });

  it('does not warn about a wrong tab when the device’s approval window comes to the front', async () => {
    await activate(APPROVAL_TAB);
    expect(port.messages.map(message => message.type)).not.toContain('WRONG_TAB');
    // Control: another page Charly cannot follow still warns while Charly holds a tab.
    await activate(SETTINGS_TAB);
    expect(port.messages.map(message => message.type)).toContain('WRONG_TAB');
  });

  it('does not warn about a wrong tab when it holds no tab after leaving its tab to an agent', async () => {
    background.releaseAgentTab(CHARLY_TAB);
    port.messages.length = 0;

    await activate(SETTINGS_TAB);
    expect(port.messages.map(message => message.type)).not.toContain('WRONG_TAB');
  });
});
