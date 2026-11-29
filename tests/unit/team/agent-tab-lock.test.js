// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { PRODUCTS } from '../../../src/team/products.js';
import { createChromeFake } from './helpers.js';

// DEL-2348: Charly's tab-following and an agent never drive the same tab. The engine
// says which tabs belong to an agent (its group) and tells Charly when a tab joins one.

const CHARLY_TAB = 640;
const AGENT_TAB = 641;
const OTHER_TAB = 642;

function setup({ onAgentTab = vi.fn() } = {}) {
  const chromeApi = createChromeFake({
    tabs: [
      { id: AGENT_TAB, url: 'https://shop.example.com/cart', title: 'Panier', groupId: 7 },
      { id: CHARLY_TAB, url: 'https://news.example.org/article', title: 'Article', groupId: -1 },
      { id: OTHER_TAB, url: 'https://docs.example.net/', title: 'Docs', groupId: 31 }
    ]
  });
  chromeApi.windows = { getLastFocused: vi.fn(async () => ({ id: 1 })) };
  const engine = createBrowserEngine({ chromeApi, sleep: async () => {}, onAgentTab });
  return { chromeApi, engine, onAgentTab };
}

describe('agent tab lock (DEL-2348)', () => {
  it('a tab of an agent group is the agent’s; a free tab or another extension’s group is not', async () => {
    const { engine } = setup();
    expect(await engine.isAgentTab(AGENT_TAB)).toBe(true);
    expect(await engine.isAgentTab(CHARLY_TAB)).toBe(false);
    expect(await engine.isAgentTab(OTHER_TAB)).toBe(false);
    expect(await engine.isAgentTab(9999)).toBe(false);
    expect(await engine.isAgentTab(undefined)).toBe(false);
  });

  it('« Limova » taking the person’s current tab tells Charly, and that tab is now the agent’s', async () => {
    const { chromeApi, engine, onAgentTab } = setup();
    chromeApi.tabs.query.mockResolvedValue([
      { id: CHARLY_TAB, windowId: 1, url: 'https://news.example.org/article', active: true, groupId: -1 }
    ]);
    const limova = engine.forProduct(PRODUCTS.limova);
    const found = await limova.findActiveTab();
    const result = await limova.adoptTab(found.tab.id, true, { expectedUrl: found.tab.url });
    expect(result.ok).toBe(true);
    expect(onAgentTab).toHaveBeenCalledWith(CHARLY_TAB, 'limova');
    expect(await engine.isAgentTab(CHARLY_TAB, ['limova'])).toBe(true);
  });

  it('the first tab of a new product group is announced too, with that product', async () => {
    const { engine, onAgentTab } = setup();
    const result = await engine.forProduct(PRODUCTS.limova).adoptTab(CHARLY_TAB, false);
    expect(result.ok).toBe(true);
    expect(onAgentTab).toHaveBeenCalledWith(CHARLY_TAB, 'limova');
    expect(await engine.isAgentTab(CHARLY_TAB)).toBe(true);
  });

  it('takes the tab the person approved only if it is still on the page they saw', async () => {
    const { engine } = setup();
    const limova = engine.forProduct(PRODUCTS.limova);
    const moved = await limova.adoptTab(CHARLY_TAB, true, { expectedUrl: 'https://news.example.org/other-article' });
    expect(moved.error?.code).toBe('stale_snapshot');
    expect(await engine.isAgentTab(CHARLY_TAB)).toBe(false);

    const same = await limova.adoptTab(CHARLY_TAB, true, { expectedUrl: 'https://news.example.org/article' });
    expect(same.ok).toBe(true);
    expect(await engine.isAgentTab(CHARLY_TAB)).toBe(true);
  });

  it('names the person’s current tab without taking it', async () => {
    const { chromeApi, engine } = setup();
    chromeApi.tabs.query.mockResolvedValue([
      { id: CHARLY_TAB, windowId: 1, url: 'https://news.example.org/article', active: true, groupId: -1 }
    ]);
    const found = await engine.forProduct(PRODUCTS.limova).findActiveTab();
    expect(found).toEqual({ tab: expect.objectContaining({ id: CHARLY_TAB }), domain: 'news.example.org' });
    expect(await engine.isAgentTab(CHARLY_TAB)).toBe(false);
  });

  it('only the groups of the products asked for count (a disconnected agent lets Charly back in)', async () => {
    const { engine } = setup();
    expect(await engine.isAgentTab(AGENT_TAB, ['limova'])).toBe(true);
    expect(await engine.isAgentTab(AGENT_TAB, ['another_product'])).toBe(false);
    expect(await engine.isAgentTab(AGENT_TAB, [])).toBe(false);
  });

  it('with no product to check, reads nothing (Charly’s tab switches cost nothing)', async () => {
    const { chromeApi, engine } = setup();
    const getSpy = vi.spyOn(chromeApi.tabs, 'get');
    const sessionGet = vi.spyOn(chromeApi.storage.session, 'get');
    expect(await engine.isAgentTab(AGENT_TAB, [])).toBe(false);
    expect(getSpy).not.toHaveBeenCalled();
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it('a failing listener never blocks the agent', async () => {
    const { engine } = setup({ onAgentTab: () => { throw new Error('boom'); } });
    const result = await engine.forProduct(PRODUCTS.limova).adoptTab(CHARLY_TAB, false);
    expect(result.ok).toBe(true);
  });
});
