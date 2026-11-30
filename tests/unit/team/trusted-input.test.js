// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../src/team/build-config.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, TEAM_BUILD: Object.freeze({ ...original.TEAM_BUILD, limovaProduct: true }) };
});
import { createBrowserEngine } from '../../../src/team/browser-engine.js';
import { createTrustedInput, pointerPath, TRUSTED_INPUT_TIMING } from '../../../src/team/trusted-input.js';
import { createChromeFake, installLayout, resetIsolatedWorld, steppingClock, LIMOVA_PRODUCT } from './helpers.js';

function debuggerFake({ attachFails = false } = {}) {
  const detachListeners = [];
  return {
    attach: vi.fn(async () => { if (attachFails) throw new Error('Another debugger is already attached'); }),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({})),
    onDetach: { addListener: fn => detachListeners.push(fn) },
    fireDetach: (tabId, reason) => detachListeners.forEach(fn => fn({ tabId }, reason))
  };
}

function timers() {
  const pending = [];
  return {
    setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false }; pending.push(handle); return handle; },
    clearTimer: handle => { if (handle) handle.cleared = true; },
    runAll: () => pending.filter(handle => !handle.cleared).forEach(handle => { handle.cleared = true; handle.fn(); }),
    live: () => pending.filter(handle => !handle.cleared)
  };
}

const sent = (fake, method) => fake.sendCommand.mock.calls.filter(call => call[1] === method).map(call => call[2]);

describe('trusted input: the debugger lifecycle', () => {
  it('attaches lazily to one tab, keeps it while actions come, detaches after the idle delay', async () => {
    const debuggerApi = debuggerFake();
    const clock = timers();
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, ...clock });
    expect(debuggerApi.attach).not.toHaveBeenCalled();
    expect(await input.ensure(812)).toBe(true);
    expect(await input.ensure(812)).toBe(true);
    expect(debuggerApi.attach).toHaveBeenCalledTimes(1);
    expect(debuggerApi.attach).toHaveBeenCalledWith({ tabId: 812 }, '1.3');
    expect(clock.live()).toHaveLength(1);
    expect(clock.live()[0].ms).toBe(TRUSTED_INPUT_TIMING.idleDetachMs);
    clock.runAll();
    await Promise.resolve();
    expect(debuggerApi.detach).toHaveBeenCalledWith({ tabId: 812 });
    expect(input.isAttached(812)).toBe(false);
  });

  it('says no when Chrome refuses the debugger, and for a while after the person cancelled the bar', async () => {
    const refused = createTrustedInput({ chromeApi: { debugger: debuggerFake({ attachFails: true }) }, sleep: async () => {}, ...timers() });
    expect(await refused.ensure(812)).toBe(false);

    const debuggerApi = debuggerFake();
    let time = 1_000;
    const input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, now: () => time, ...timers() });
    expect(await input.ensure(812)).toBe(true);
    debuggerApi.fireDetach(812, 'canceled_by_user');
    expect(input.isAttached(812)).toBe(false);
    expect(await input.ensure(812)).toBe(false);
    time += TRUSTED_INPUT_TIMING.refusedForMs + 1;
    expect(await input.ensure(812)).toBe(true);
  });

  it('is unavailable without the debugger permission', async () => {
    const input = createTrustedInput({ chromeApi: {}, sleep: async () => {}, ...timers() });
    expect(input.available()).toBe(false);
    expect(await input.ensure(812)).toBe(false);
  });
});

describe('trusted input: what Chrome receives', () => {
  let debuggerApi;
  let input;
  beforeEach(async () => {
    debuggerApi = debuggerFake();
    input = createTrustedInput({ chromeApi: { debugger: debuggerApi }, sleep: async () => {}, random: () => 0.5, ...timers() });
    await input.ensure(5);
  });

  it('moves along a path, then presses and releases the left button at the point', async () => {
    await input.click(5, { x: 300, y: 200 });
    const events = sent(debuggerApi, 'Input.dispatchMouseEvent');
    const moves = events.filter(event => event.type === 'mouseMoved');
    expect(moves.length).toBe(TRUSTED_INPUT_TIMING.pathSteps);
    expect(moves.at(-1)).toMatchObject({ x: 300, y: 200 });
    const press = events.find(event => event.type === 'mousePressed');
    const release = events.find(event => event.type === 'mouseReleased');
    expect(press).toMatchObject({ x: 300, y: 200, button: 'left', clickCount: 1 });
    expect(release).toMatchObject({ x: 300, y: 200, button: 'left', clickCount: 1 });
    expect(events.indexOf(press)).toBeLessThan(events.indexOf(release));
  });

  it('types one character at a time, Enter with its text, Tab without', async () => {
    await input.type(5, 'Né');
    const keys = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(keys.filter(event => event.type === 'keyDown').map(event => event.text)).toEqual(['N', 'é']);
    debuggerApi.sendCommand.mockClear();
    await input.key(5, 'Enter');
    await input.key(5, 'Tab', { shift: true });
    const pressed = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(pressed[0]).toMatchObject({ type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    expect(pressed[2]).toMatchObject({ type: 'rawKeyDown', key: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
    expect(pressed[2].text).toBeUndefined();
    await expect(input.key(5, 'F13')).rejects.toThrow('unknown key');
  });

  it('inserts a long text at once and scrolls with wheel notches', async () => {
    await input.insert(5, 'x'.repeat(500));
    expect(sent(debuggerApi, 'Input.insertText')).toEqual([{ text: 'x'.repeat(500) }]);
    await input.wheel(5, { x: 100, y: 100 }, 360);
    const wheels = sent(debuggerApi, 'Input.dispatchMouseEvent').filter(event => event.type === 'mouseWheel');
    expect(wheels).toHaveLength(3);
    expect(wheels.reduce((sum, event) => sum + event.deltaY, 0)).toBe(360);
  });

  it('ends every pointer path on the target', () => {
    const path = pointerPath({ x: 0, y: 0 }, { x: 410.4, y: 77.6 }, 6, () => 0.9);
    expect(path).toHaveLength(6);
    expect(path.at(-1)).toEqual({ x: 410, y: 78 });
  });
});

describe('browser engine: actions as a person\'s input', () => {
  let restoreLayout;
  const PAGE = `
    <label for="q">Recherche</label><input id="q" type="text" value="ancien">
    <button id="go">Rechercher</button>
  `;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/search');
    document.title = 'Recherche';
    document.body.innerHTML = PAGE;
    restoreLayout = installLayout();
  });
  afterEach(() => {
    restoreLayout();
    resetIsolatedWorld();
  });

  function setup(debuggerApi) {
    const chromeApi = createChromeFake({ tabs: [{ id: 812, url: 'https://example.com/search', title: 'Recherche', groupId: 7 }] });
    if (debuggerApi) chromeApi.debugger = debuggerApi;
    const engine = createBrowserEngine({ chromeApi, sleep: async () => {}, now: steppingClock(), random: () => 0 });
    return engine.forProduct(LIMOVA_PRODUCT);
  }

  async function prepare(browser, action, name, extra = {}) {
    const read = await browser.readPage({ tab_id: 812 });
    const id = read.data.elements.find(element => element.name === name).id;
    return browser.prepareAction(action, { tab_id: 812, snapshot_id: read.data.snapshot_id, element_id: id, target: name, risk: 'write', risk_reason: null, ...extra });
  }

  it('clicks through Chrome at the element\'s centre, and the page script fires no click', async () => {
    const debuggerApi = debuggerFake();
    const browser = setup(debuggerApi);
    const scripted = vi.fn();
    document.getElementById('go').addEventListener('click', scripted);
    const prepared = await prepare(browser, 'browser.click', 'Rechercher');
    const result = await browser.executeAction(prepared.plan);
    expect(result.ok).toBe(true);
    expect(result.data.input).toBe('trusted');
    expect(debuggerApi.attach).toHaveBeenCalledWith({ tabId: 812 }, '1.3');
    const press = sent(debuggerApi, 'Input.dispatchMouseEvent').find(event => event.type === 'mousePressed');
    expect(press).toMatchObject({ x: 60, y: 20 });
    expect(scripted).not.toHaveBeenCalled();
  });

  it('types into a field through Chrome, replacing its text', async () => {
    const debuggerApi = debuggerFake();
    const browser = setup(debuggerApi);
    const prepared = await prepare(browser, 'browser.fill', 'Recherche', { value: 'vélo' });
    const result = await browser.executeAction(prepared.plan);
    expect(result.data.input).toBe('trusted');
    const keys = sent(debuggerApi, 'Input.dispatchKeyEvent');
    expect(keys[0]).toMatchObject({ commands: ['selectAll'] });
    expect(keys.filter(event => event.type === 'keyDown').map(event => event.text)).toEqual(['v', 'é', 'l', 'o']);
    // The page script did not set the value: Chrome types it.
    expect(document.getElementById('q').value).toBe('ancien');
  });

  it('falls back to page events when Chrome refuses the debugger, and says so', async () => {
    const browser = setup(debuggerFake({ attachFails: true }));
    const scripted = vi.fn();
    document.getElementById('go').addEventListener('click', scripted);
    const prepared = await prepare(browser, 'browser.click', 'Rechercher');
    const result = await browser.executeAction(prepared.plan);
    expect(result.data.input).toBe('synthetic');
    expect(scripted).toHaveBeenCalledTimes(1);
  });

  it('never attaches to a tab outside the agent\'s group', async () => {
    const debuggerApi = debuggerFake();
    const chromeApi = createChromeFake({ tabs: [{ id: 812, url: 'https://example.com/search', title: 'Recherche', groupId: 7 }] });
    chromeApi.debugger = debuggerApi;
    const engine = createBrowserEngine({ chromeApi, sleep: async () => {}, now: steppingClock(), random: () => 0 });
    const browser = engine.forProduct(LIMOVA_PRODUCT);
    const prepared = await prepare(browser, 'browser.click', 'Rechercher');
    // The person dragged the tab out of the group after the read.
    chromeApi._tabs.get(812).groupId = -1;
    const result = await browser.executeAction(prepared.plan);
    expect(debuggerApi.attach).not.toHaveBeenCalled();
    if (result.ok) expect(result.data.input).toBe('synthetic');
  });
});

describe('browser engine: scrolling as a person, at a person\'s pace', () => {
  let restoreLayout;
  let scrollHeight;
  let elementFromPoint;
  beforeEach(() => {
    resetIsolatedWorld();
    history.replaceState(null, '', '/results');
    document.title = 'Résultats';
    document.body.innerHTML = '<main><h1>Résultats</h1><p>Annonce</p></main>';
    restoreLayout = installLayout();
    scrollHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'scrollHeight');
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 5_000 });
    elementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => document.querySelector('p');
  });
  afterEach(() => {
    restoreLayout();
    if (scrollHeight) Object.defineProperty(document.documentElement, 'scrollHeight', scrollHeight);
    else delete document.documentElement.scrollHeight;
    document.elementFromPoint = elementFromPoint;
    resetIsolatedWorld();
  });

  function setup({ debuggerApi, clock, scrollBurst }) {
    const chromeApi = createChromeFake({ tabs: [{ id: 812, url: 'https://example.com/results', title: 'Résultats', groupId: 7 }] });
    if (debuggerApi) chromeApi.debugger = debuggerApi;
    const engine = createBrowserEngine({ chromeApi, sleep: clock?.sleep || (async () => {}), now: clock?.now || steppingClock(), random: () => 0, ...(scrollBurst ? { scrollBurst } : {}) });
    return engine.forProduct(LIMOVA_PRODUCT);
  }

  it('scrolls down with Chrome\'s wheel in the middle of the window, and the page script does not scroll', async () => {
    const debuggerApi = debuggerFake();
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const browser = setup({ debuggerApi });
    const result = await browser.scroll({ tab_id: 812, direction: 'down' });
    expect(result.ok).toBe(true);
    expect(result.data.input).toBe('trusted');
    const wheels = sent(debuggerApi, 'Input.dispatchMouseEvent').filter(event => event.type === 'mouseWheel');
    expect(wheels.length).toBeGreaterThan(0);
    expect(wheels[0]).toMatchObject({ x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) });
    const total = wheels.reduce((sum, event) => sum + event.deltaY, 0);
    expect(Math.round(total)).toBe(Math.round(innerHeight * 0.85));
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
  });

  it('scrolls with the page script when Chrome refuses the debugger, and for « top »', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const refused = setup({ debuggerApi: debuggerFake({ attachFails: true }) });
    expect((await refused.scroll({ tab_id: 812, direction: 'down' })).data.input).toBe('synthetic');
    const debuggerApi = debuggerFake();
    const browser = setup({ debuggerApi });
    expect((await browser.scroll({ tab_id: 812, direction: 'top' })).data.input).toBe('synthetic');
    expect(sent(debuggerApi, 'Input.dispatchMouseEvent').filter(event => event.type === 'mouseWheel')).toHaveLength(0);
    expect(scrollTo).toHaveBeenCalled();
    scrollTo.mockRestore();
  });

  it('waits before a fourth scroll inside the window on one tab, and says how long', async () => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    let time = 1_800_000_000_000;
    const slept = [];
    // The page's own short waits (verification) are lived; the pace's long wait is only
    // recorded, so the test controls how much of the window is left.
    const clock = { now: () => time, sleep: async ms => { slept.push(ms); if (ms < 5_000) time += ms; } };
    // A wide window, so the page's own verification waits never empty it.
    const browser = setup({ clock, scrollBurst: { max: 3, windowMs: 600_000 } });
    const results = [];
    for (let index = 0; index < 4; index += 1) {
      results.push(await browser.scroll({ tab_id: 812, direction: 'down' }));
      time += 1_000;
    }
    expect(results.slice(0, 3).every(result => result.data.verification.scroll.deferred_ms === undefined)).toBe(true);
    const deferred = results[3].data.verification.scroll.deferred_ms;
    // The fourth waits what is left of the 10 s window opened by the first scroll.
    expect(deferred).toBeGreaterThan(0);
    expect(deferred).toBeLessThan(600_000);
    expect(slept).toContain(deferred);
    window.scrollTo.mockRestore();
  });
});

describe('scroll pace', () => {
  it('allows three scrolls in ten seconds on one tab', async () => {
    const { SCROLL_BURST } = await import('../../../src/team/browser-engine.js');
    expect(SCROLL_BURST).toEqual({ max: 3, windowMs: 10_000 });
  });
});
