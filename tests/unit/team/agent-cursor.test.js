// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { AGENT_CURSOR_TIMING, betweenStepsTime, typingTime } from '../../../src/team/agent-cursor.js';
import { hideAgentCursor, presentAgentAction } from '../../../src/team/page-cursor.js';
import { pageSnapshot, preparePageCapture } from '../../../src/team/page-snapshot.js';
import { PRODUCTS } from '../../../src/team/products.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock } from './helpers.js';

// DEL-2348: before each action on an element, « Limova » shows a pointer that glides to
// it, rings it, then clicks or types at a person's pace. Reads are never slowed, the
// pointer is never on a password field, never shifts the layout, follows « Réduire les
// animations », and never blocks or changes the action.

const PAGE = `
  <label for="city">Ville</label><input id="city" type="text" value="">
  <label for="pw">Mot de passe</label><input id="pw" type="password" value="">
  <label for="country">Pays</label>
  <select id="country"><option value="">--</option><option value="fr">France</option><option value="es">Espagne</option></select>
  <button id="search" type="button">Rechercher</button>
  <label for="proof">Justificatif</label><input id="proof" type="file" accept=".pdf">
  <label for="card">Numéro de carte</label><input id="card" type="text" autocomplete="cc-number" value="">
  <label for="code">Code reçu</label><input id="code" type="text" autocomplete="one-time-code" value="">
`;
const TAB_ID = 812;
const LIMOVA = PRODUCTS.limova;

function setup({ product = LIMOVA, present = async () => ({ ok: true, presented: true }), sleep = vi.fn(async () => {}) } = {}) {
  const chromeApi = createChromeFake({
    groupId: null,
    tabs: [{ id: TAB_ID, url: 'https://www.seloger.com/recherche', title: 'Recherche', groupId: 7 }]
  });
  chromeApi._groups.set(7, { id: 7, windowId: 1 });
  chromeApi.storage.session.set({ limova_tab_groups_v1: { [product.id]: 7 } });
  const calls = [];
  chromeApi.scripting.executeScript = vi.fn(async ({ func, args }) => {
    calls.push({ name: func.name, args: args[0] });
    const result = func === presentAgentAction ? await present(args[0]) : func(...args);
    return [{ result, documentId: 'doc' }];
  });
  const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0.5 });
  return { chromeApi, calls, sleep, browser: engine.forProduct(product) };
}

const names = calls => calls.map(call => call.name).filter(name => name === 'presentAgentAction' || name === 'performPageAction');
const POINTER_CALLS = ['presentAgentAction', 'hideAgentCursor', 'performPageAction'];
const pointerCalls = calls => calls.map(call => call.name).filter(name => POINTER_CALLS.includes(name));
const PDF = { source: 'inline', name: 'facture.pdf', mime: 'application/pdf', size: 3, data: btoa('abc') };
const HANG_MS = 200;
const hang = () => new Promise(() => {});
const settledOrHung = promise => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('hung'), HANG_MS))]);

describe('agent cursor timing', () => {
  it('types at a person’s pace, bounded', () => {
    expect(typingTime(0)).toBe(0);
    expect(typingTime(undefined)).toBe(0);
    expect(typingTime(2)).toBe(AGENT_CURSOR_TIMING.typingMinMs);
    expect(typingTime(20)).toBe(20 * AGENT_CURSOR_TIMING.typingPerCharMs);
    expect(typingTime(5000)).toBe(AGENT_CURSOR_TIMING.typingMaxMs);
  });

  it('pauses between batch steps around the base, within the jitter', () => {
    const base = AGENT_CURSOR_TIMING.betweenStepsMs;
    const spread = AGENT_CURSOR_TIMING.betweenStepsJitter;
    expect(betweenStepsTime(() => 0.5)).toBe(base);
    expect(betweenStepsTime(() => 0)).toBe(Math.round(base * (1 - spread)));
    expect(betweenStepsTime(() => 0.999999)).toBeLessThanOrEqual(Math.round(base * (1 + spread)));
  });

});

describe('agent cursor in the engine', () => {
  let restoreLayout;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/recherche');
    document.body.innerHTML = PAGE;
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  async function read(browser) {
    const result = await browser.readPage({ tab_id: TAB_ID });
    const id = name => result.data.elements.find(element => element.name === name).id;
    return { snapshot: result.data.snapshot_id, id };
  }

  it('shows the pointer on the element before the click, never on the read', async () => {
    const { browser, calls } = setup();
    const { snapshot, id } = await read(browser);
    expect(names(calls)).toEqual([]);
    const prepared = await browser.prepareAction('browser.click', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Rechercher'), target: 'Rechercher' });
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(names(calls)).toEqual(['presentAgentAction', 'performPageAction']);
    const shown = calls.find(call => call.name === 'presentAgentAction').args;
    expect(shown).toEqual(expect.objectContaining({ productKey: 'limova', snapshotId: snapshot, action: 'click', typingMs: 0, color: LIMOVA.color }));
    expect(shown.elementId).toBe(prepared.plan.elementId);
    expect(shown.timing).toEqual(AGENT_CURSOR_TIMING);
  });

  it('a fill waits at the typing pace of its text, and the value never reaches the pointer', async () => {
    const { browser, calls } = setup();
    const { snapshot, id } = await read(browser);
    const value = 'Bordeaux Chartrons';
    const prepared = await browser.prepareAction('browser.fill', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Ville'), target: 'Ville', value, risk: 'write', risk_reason: null });
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(document.getElementById('city').value).toBe(value);
    const shown = calls.find(call => call.name === 'presentAgentAction').args;
    expect(shown.typingMs).toBe(typingTime(value.length));
    expect(JSON.stringify(shown)).not.toContain(value);
  });

  it('a batch: a human pause between steps and the pointer before each one', async () => {
    const { browser, calls, sleep } = setup();
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.batch', {
      tab_id: TAB_ID, snapshot_id: snapshot, risk: 'write', risk_reason: null,
      steps: [
        { action: 'fill', element_id: id('Ville'), target: 'Ville', value: 'Lyon' },
        { action: 'select', element_id: id('Pays'), target: 'Pays', option: 'Espagne' },
        { action: 'click', element_id: id('Rechercher'), target: 'Rechercher' }
      ]
    });
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(result.data.done).toBe(3);
    expect(names(calls)).toEqual([
      'presentAgentAction', 'performPageAction',
      'presentAgentAction', 'performPageAction',
      'presentAgentAction', 'performPageAction'
    ]);
    const pauses = sleep.mock.calls.map(([ms]) => ms).filter(ms => ms === betweenStepsTime(() => 0.5));
    expect(pauses).toHaveLength(2);
  });

  it('« Stop » during the pointer: the action never runs', async () => {
    const controller = new AbortController();
    const { browser, calls } = setup({ present: async () => { controller.abort(); return { ok: true, presented: true }; } });
    const clicked = vi.fn();
    document.getElementById('search').addEventListener('click', clicked);
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.click', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Rechercher'), target: 'Rechercher' });
    const result = await browser.executeAction(prepared.plan, { signal: controller.signal });
    expect(result.error.code).toBe('paused');
    expect(clicked).not.toHaveBeenCalled();
    expect(names(calls)).toEqual(['presentAgentAction']);
  });

  it('« Stop » while the pointer is still on its way: the wait ends at once and the pointer leaves', async () => {
    const controller = new AbortController();
    const sleep = vi.fn(ms => (ms === AGENT_CURSOR_TIMING.presentTimeoutMs ? hang() : Promise.resolve()));
    const { browser, calls } = setup({ present: hang, sleep });
    const clicked = vi.fn();
    document.getElementById('search').addEventListener('click', clicked);
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.click', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Rechercher'), target: 'Rechercher' });
    const pending = browser.executeAction(prepared.plan, { signal: controller.signal });
    await vi.waitFor(() => expect(names(calls)).toEqual(['presentAgentAction']));
    controller.abort();
    const result = await settledOrHung(pending);
    expect(result.error.code).toBe('paused');
    expect(clicked).not.toHaveBeenCalled();
    expect(pointerCalls(calls)).toEqual(['presentAgentAction', 'hideAgentCursor']);
  });

  it('« Stop » during the pointer of a batch step: that step and the next never run', async () => {
    const controller = new AbortController();
    const { browser, calls } = setup({ present: async () => { controller.abort(); return { ok: true, presented: true }; } });
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.batch', {
      tab_id: TAB_ID, snapshot_id: snapshot, risk: 'write', risk_reason: null,
      steps: [
        { action: 'fill', element_id: id('Ville'), target: 'Ville', value: 'Lyon' },
        { action: 'click', element_id: id('Rechercher'), target: 'Rechercher' }
      ]
    });
    const result = await browser.executeAction(prepared.plan, { signal: controller.signal });
    expect(result.error.code).toBe('paused');
    expect(document.getElementById('city').value).toBe('');
    expect(pointerCalls(calls)).toEqual(['presentAgentAction', 'hideAgentCursor']);
  });

  it('« Stop » during the pause between two batch steps: the next pointer never shows', async () => {
    const controller = new AbortController();
    const pause = betweenStepsTime(() => 0.5);
    const sleep = vi.fn(ms => (ms === pause ? hang() : Promise.resolve()));
    const { browser, calls } = setup({ sleep });
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.batch', {
      tab_id: TAB_ID, snapshot_id: snapshot, risk: 'write', risk_reason: null,
      steps: [
        { action: 'fill', element_id: id('Ville'), target: 'Ville', value: 'Lyon' },
        { action: 'click', element_id: id('Rechercher'), target: 'Rechercher' }
      ]
    });
    const pending = browser.executeAction(prepared.plan, { signal: controller.signal });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(pause));
    controller.abort();
    const result = await settledOrHung(pending);
    expect(result.error.code).toBe('paused');
    expect(document.getElementById('city').value).toBe('Lyon');
    expect(names(calls)).toEqual(['presentAgentAction', 'performPageAction']);
  });

  it('« Stop » during the pointer of an upload: the file never reaches the page', async () => {
    const controller = new AbortController();
    const { browser, calls } = setup({ present: async () => { controller.abort(); return { ok: true, presented: true }; } });
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.upload', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Justificatif'), target: 'Justificatif', files: [{ ...PDF }] });
    expect(prepared.plan.kind).toBe('upload');
    const result = await browser.executeAction(prepared.plan, { signal: controller.signal });
    expect(result.error.code).toBe('paused');
    expect(pointerCalls(calls)).toEqual(['presentAgentAction', 'hideAgentCursor']);
  });

  it('« Stop » during the pointer of a key: the key is never pressed', async () => {
    const controller = new AbortController();
    const { browser, calls } = setup({ present: async () => { controller.abort(); return { ok: true, presented: true }; } });
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.press_key', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Ville'), target: 'Ville', key: 'Tab' });
    const result = await browser.executeAction(prepared.plan, { signal: controller.signal });
    expect(result.error.code).toBe('paused');
    expect(pointerCalls(calls)).toEqual(['presentAgentAction', 'hideAgentCursor']);
  });

  function screenshotOrder(product) {
    const order = [];
    const chromeApi = createChromeFake({ groupId: null, tabs: [{ id: TAB_ID, url: 'https://www.seloger.com/recherche', title: 'Recherche', groupId: 7 }] });
    chromeApi._groups.set(7, { id: 7, windowId: 1 });
    chromeApi.storage.session.set({ limova_tab_groups_v1: { [product.id]: 7 } });
    chromeApi.scripting.executeScript = vi.fn(async ({ func, args }) => {
      if (func === hideAgentCursor) order.push('hide');
      if (func === preparePageCapture) order.push('prepare');
      return [{ result: func(...args), documentId: 'doc' }];
    });
    chromeApi.tabs.captureVisibleTab = vi.fn(async () => {
      order.push('capture');
      return 'data:image/jpeg;base64,AAAA';
    });
    const sleep = vi.fn(async ms => { order.push(`wait ${ms}`); });
    const engine = createBrowserEngine({ chromeApi, sleep, now: steppingClock(), random: () => 0.5, renderCapture: async () => ({ mimeType: 'image/jpeg', data: 'QUJD' }) });
    return { order, browser: engine.forProduct(product) };
  }

  it('a screenshot takes the pointer away before the wait, and measures the page after it, right before the capture', async () => {
    const { order, browser } = screenshotOrder(LIMOVA);
    await browser.readPage({ tab_id: TAB_ID });
    order.length = 0;
    expect((await browser.screenshot({ tab_id: TAB_ID })).ok).toBe(true);
    expect(order).toEqual(['hide', 'wait 150', 'prepare', 'capture']);
  });

  it('a pointer that never answers does not block the action past the timeout', async () => {
    const sleep = vi.fn(async () => {});
    const { browser } = setup({ present: () => new Promise(() => {}), sleep });
    const clicked = vi.fn();
    document.getElementById('search').addEventListener('click', clicked);
    const { snapshot, id } = await read(browser);
    const prepared = await browser.prepareAction('browser.click', { tab_id: TAB_ID, snapshot_id: snapshot, element_id: id('Rechercher'), target: 'Rechercher' });
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(AGENT_CURSOR_TIMING.presentTimeoutMs);
  });

});

describe('agent cursor in the page', () => {
  let restoreLayout;
  let snapshotId;
  let elementIds;
  beforeEach(() => {
    vi.useFakeTimers();
    resetIsolatedWorld();
    delete globalThis.__limovaAgentCursor;
    document.querySelectorAll('#limova-agent-cursor').forEach(node => node.remove());
    history.replaceState(null, '', '/recherche');
    document.body.innerHTML = PAGE;
    restoreLayout = installLayout();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    delete globalThis.matchMedia;
    const read = pageSnapshot({ productKey: 'limova', snapshotId: 's77' });
    snapshotId = 's77';
    elementIds = Object.fromEntries(read.elements.map(element => [element.name, element.local_id || element.id]));
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreLayout();
    resetIsolatedWorld();
    delete globalThis.__limovaAgentCursor;
    delete globalThis.matchMedia;
  });

  const options = overrides => ({ productKey: 'limova', snapshotId, elementId: elementIds.Rechercher, action: 'click', typingMs: 0, color: '#F15A24', timing: AGENT_CURSOR_TIMING, ...overrides });
  const host = () => document.getElementById('limova-agent-cursor');

  async function settle(promise) {
    let value;
    let settled = false;
    Promise.resolve(promise).then(result => { value = result; settled = true; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(true);
    return value;
  }

  it('glides, rings and presses within the bounds, on a fixed zero-size layer that takes no click', async () => {
    const before = document.body.innerHTML;
    const pending = presentAgentAction(options());
    let resolved = false;
    pending.then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(AGENT_CURSOR_TIMING.travelMinMs - 1);
    expect(resolved).toBe(false);
    const result = await settle(pending);
    expect(result.presented).toBe(true);
    expect(result.travel_ms).toBeGreaterThanOrEqual(AGENT_CURSOR_TIMING.travelMinMs);
    expect(result.travel_ms).toBeLessThanOrEqual(AGENT_CURSOR_TIMING.travelMaxMs);
    // Outside the body, so the page's own markup and layout are untouched.
    expect(document.body.innerHTML).toBe(before);
    expect(host().parentNode).toBe(document.documentElement);
    expect(host().style.position).toBe('fixed');
    expect(host().style.width).toBe('0px');
    expect(host().style.height).toBe('0px');
    expect(host().style.pointerEvents).toBe('none');
    // Closed shadow root: the page cannot reach into it.
    expect(host().shadowRoot).toBeNull();
  });

  it('a fill waits for its typing time', async () => {
    const typingMs = 600;
    const pending = presentAgentAction(options({ elementId: elementIds.Ville, action: 'fill', typingMs }));
    let resolved = false;
    pending.then(() => { resolved = true; });
    const travel = AGENT_CURSOR_TIMING.travelMaxMs + AGENT_CURSOR_TIMING.highlightMs;
    await vi.advanceTimersByTimeAsync(travel);
    expect(resolved).toBe(false);
    const result = await settle(pending);
    expect(result.typing_ms).toBe(typingMs);
  });

  it('settles an unfinished cursor presentation when the next one starts', async () => {
    const previous = presentAgentAction(options({ elementId: elementIds.Ville, action: 'fill', typingMs: 2000 }));
    await vi.advanceTimersByTimeAsync(1000);
    const next = presentAgentAction(options());

    expect(await settle(previous)).toEqual({ ok: true, presented: false, reason: 'superseded' });
    expect(await settle(next)).toMatchObject({ ok: true, presented: true });
  });

  it('never on a password field', () => {
    expect(elementIds['Mot de passe']).toBeTruthy();
    const result = presentAgentAction(options({ elementId: elementIds['Mot de passe'], action: 'fill', typingMs: 300 }));
    expect(result).toEqual({ ok: true, presented: false, reason: 'sensitive' });
    expect(host()).toBeNull();
  });

  it('never on a card number or a one-time code field', () => {
    for (const name of ['Numéro de carte', 'Code reçu']) {
      expect(elementIds[name]).toBeTruthy();
      const result = presentAgentAction(options({ elementId: elementIds[name], action: 'fill', typingMs: 300 }));
      expect(result).toEqual({ ok: true, presented: false, reason: 'sensitive' });
    }
    expect(host()).toBeNull();
  });

  it('scrolls at once only where the action scrolls: a click or a fill, never a key, a choice or an upload', async () => {
    const scrolled = [];
    Element.prototype.scrollIntoView = function scroll(arg) { scrolled.push([this.id, arg]); };
    try {
      await settle(presentAgentAction(options()));
      await settle(presentAgentAction(options({ elementId: elementIds.Ville, action: 'fill', typingMs: 200 })));
      await settle(presentAgentAction(options({ elementId: elementIds.Ville, action: 'key' })));
      await settle(presentAgentAction(options({ elementId: elementIds.Pays, action: 'select' })));
      await settle(presentAgentAction(options({ elementId: elementIds.Justificatif, action: 'upload' })));
      expect(scrolled).toEqual([
        ['search', { block: 'center', inline: 'center', behavior: 'instant' }],
        ['city', { block: 'center', behavior: 'instant' }]
      ]);
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  it('a key on an element off the screen shows no pointer and never scrolls to it', () => {
    document.getElementById('city').dataset.testTop = '5000';
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      expect(presentAgentAction(options({ elementId: elementIds.Ville, action: 'key' }))).toEqual({ ok: true, presented: false, reason: 'off_screen' });
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  it('« Stop » removes the pointer and its ring at once and ends the presentation', async () => {
    const pending = presentAgentAction(options());
    await vi.advanceTimersByTimeAsync(10);
    expect(host()).not.toBeNull();
    expect(hideAgentCursor()).toEqual({ ok: true, hidden: true });
    expect(host()).toBeNull();
    expect(globalThis.__limovaAgentCursor).toBeNull();
    expect(await pending).toEqual({ ok: true, presented: false, reason: 'stopped' });
    expect(vi.getTimerCount()).toBe(0);
    expect(hideAgentCursor()).toEqual({ ok: true, hidden: false });
  });

  it('« Réduire les animations »: no travel, only a short ring', async () => {
    globalThis.matchMedia = vi.fn(() => ({ matches: true }));
    const pending = presentAgentAction(options());
    let resolved = false;
    pending.then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(AGENT_CURSOR_TIMING.reducedMotionMs);
    expect(resolved).toBe(true);
    expect((await pending).travel_ms).toBe(0);
  });

  it('skips a background tab and an older snapshot, without drawing anything', () => {
    expect(presentAgentAction(options({ snapshotId: 's1' }))).toEqual({ ok: true, presented: false, reason: 'no_map' });
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    expect(presentAgentAction(options())).toEqual({ ok: true, presented: false, reason: 'hidden_tab' });
    expect(host()).toBeNull();
  });

  it('reuses one layer, and a screenshot never shows it', async () => {
    await settle(presentAgentAction(options()));
    await settle(presentAgentAction(options({ elementId: elementIds.Ville, action: 'fill', typingMs: 200 })));
    expect(document.querySelectorAll('#limova-agent-cursor')).toHaveLength(1);
    preparePageCapture({ productKey: 'limova' });
    expect(host().style.visibility).toBe('hidden');
    // A page rule cannot bring it back into the capture.
    expect(host().style.getPropertyPriority('visibility')).toBe('important');
    await settle(presentAgentAction(options()));
    expect(host().style.visibility).toBe('visible');
  });
});
