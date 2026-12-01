import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { APPROVAL_PAGE, APPROVAL_TIMING, createApprovalManager } from '../../../src/team/approvals.js';
import { needsDeviceApproval, readServerRisk, stricterRisk } from '../../../src/team/risk.js';
import { createTeamController } from '../../../src/team/team-controller.js';
import { BATCH_MAX_STEPS, toolError } from '../../../src/team/browser-engine.js';
import { DEFAULT_AUTONOMY, PRODUCTS } from '../../../src/team/products.js';
import { sanitizeConnection } from '../../../src/team/connections.js';

// DEL-2348: « Limova » asks the person on this device, in the extension's own window,
// before what their level (set by the server) requires; « Accès complet » asks nothing and
// a payment is refused at every level.

const LIMOVA = PRODUCTS.limova;
const LEVELS = ['ask_every_time', 'approve_for_me', 'full_access'];

function fakeWindows() {
  let next = 40;
  return {
    focused: true,
    create: vi.fn(async () => ({ id: (next += 1) })),
    get: vi.fn(async function get(id) { return { id, focused: this.focused }; }),
    remove: vi.fn(async () => {})
  };
}

function manager({ windowsApi = fakeWindows(), now } = {}) {
  let ids = 0;
  const clock = { at: 1_000_000 };
  const approvals = createApprovalManager({
    windowsApi,
    getUrl: path => `chrome-extension://abc/${path}`,
    timers: globalThis,
    now: now || (() => clock.at),
    randomId: () => `req-${(ids += 1)}`
  });
  return { approvals, windowsApi, clock };
}

const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

describe('when the device asks', () => {
  it('« Demander une approbation » asks before every action; « Approuver pour moi » before risky ones; « Accès complet » never', () => {
    const write = { risk: 'write', reason: null };
    const external = { risk: 'risky', reason: 'external_form' };
    expect(LEVELS.map(level => needsDeviceApproval(level, write))).toEqual([true, false, false]);
    expect(LEVELS.map(level => needsDeviceApproval(level, external))).toEqual([true, true, false]);
    for (const reason of ['send', 'delete', 'publish']) {
      expect(LEVELS.map(level => needsDeviceApproval(level, { risk: 'risky', reason }))).toEqual([true, true, false]);
    }
    for (const reason of ['account', 'upload']) {
      expect(needsDeviceApproval('full_access', { risk: 'risky', reason })).toBe(false);
      expect(needsDeviceApproval('approve_for_me', { risk: 'risky', reason })).toBe(true);
    }
    // A level the extension does not know asks.
    expect(needsDeviceApproval('whatever', write)).toBe(true);
  });

  it('reads the Limova api’s one-word risk: a reason is risky with it, read is a write', () => {
    expect(readServerRisk({ risk: 'send' })).toEqual({ risk: 'risky', reason: 'send' });
    expect(readServerRisk({ risk: 'external_form' })).toEqual({ risk: 'risky', reason: 'external_form' });
    expect(readServerRisk({ risk: 'read' })).toEqual({ risk: 'write', reason: null });
    expect(readServerRisk({ risk: 'risky', risk_reason: 'delete' })).toEqual({ risk: 'risky', reason: 'delete' });
    expect(readServerRisk({})).toEqual({ risk: undefined, reason: undefined });
  });

  it('keeps the server’s reason next to a « read »: a read that sends is risky, so it asks at « Approuver pour moi » but not at « Accès complet »', () => {
    const reading = readServerRisk({ risk: 'read', risk_reason: 'send' });
    expect(reading).toEqual({ risk: 'risky', reason: 'send' });
    const stricter = stricterRisk(reading, { risk: 'write', reason: null });
    expect(needsDeviceApproval('approve_for_me', stricter)).toBe(true);
    expect(needsDeviceApproval('full_access', stricter)).toBe(false);
    expect(readServerRisk({ risk: 'read', risk_reason: 'other' })).toEqual({ risk: 'write', reason: 'other' });
  });

  it('a new « Limova » connection asks before every action until the server sends the level', () => {
    const stored = {
      product: 'limova',
      environment: 'production',
      device_id: '7a1c2e3f-0000-4000-8000-0000000000aa',
      device_token: 'lmd_LimovaDeviceToken_0123456789abcdef',
      machine_id: '5d2c9a10-1111-4111-8111-111111111111'
    };
    expect(sanitizeConnection('limova', stored).autonomy).toBe('ask_every_time');
    expect(sanitizeConnection('limova', { ...stored, autonomy: 'full_access' }).autonomy).toBe('full_access');
    expect(sanitizeConnection('limova_team', { ...stored, product: 'limova_team' })).toBeNull();
    expect(DEFAULT_AUTONOMY).toBe('ask_every_time');
  });
});

describe('approval window manager', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('opens an extension window that carries only an opaque id', async () => {
    const { approvals, windowsApi } = manager();
    approvals.request({ kind: 'action', domain: 'example.com', steps: [{ action: 'click', target: 'Envoyer' }] });
    await flush();
    const [options] = windowsApi.create.mock.calls[0];
    expect(options).toEqual(expect.objectContaining({ type: 'popup', focused: true }));
    expect(options.url).toBe(`chrome-extension://abc/${APPROVAL_PAGE}?id=req-1`);
    expect(options.url).not.toContain('example.com');
  });

  it('« Autoriser » counts only once the request was on screen for the minimum time', async () => {
    const { approvals, clock, windowsApi } = manager();
    const pending = approvals.request({ kind: 'action' });
    await flush();
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: false, error: 'too_early' });
    const shown = approvals.get('req-1');
    expect(shown.allow_after).toBe(clock.at + APPROVAL_TIMING.minDisplayMs);
    clock.at += APPROVAL_TIMING.minDisplayMs - 1;
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: false, error: 'too_early' });
    clock.at += 1;
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: true });
    expect(await pending).toEqual({ decision: 'approve' });
    expect(windowsApi.remove).toHaveBeenCalledWith(41);
    expect(approvals.size()).toBe(0);
  });

  it('only the window opened for a request answers it', async () => {
    const { approvals } = manager();
    const pending = approvals.request({ kind: 'action' });
    await flush();
    expect(await approvals.decide('req-1', 'deny', { windowId: 7 })).toEqual({ ok: false, error: 'unknown' });
    expect(await approvals.decide('req-1', 'deny')).toEqual({ ok: false, error: 'unknown' });
    expect(approvals.size()).toBe(1);
    expect(await approvals.decide('req-1', 'deny', { windowId: 41 })).toEqual({ ok: true });
    expect(await pending).toEqual({ decision: 'deny' });
  });

  it('« Refuser » works at once; an unknown id or decision does nothing', async () => {
    const { approvals } = manager();
    const pending = approvals.request({ kind: 'action' });
    expect(await approvals.decide('req-1', 'maybe', { windowId: 41 })).toEqual({ ok: false, error: 'unknown' });
    expect(await approvals.decide('req-9', 'deny', { windowId: 41 })).toEqual({ ok: false, error: 'unknown' });
    expect(await approvals.decide('req-1', 'deny', { windowId: 41 })).toEqual({ ok: true });
    expect(await pending).toEqual({ decision: 'deny' });
  });

  it('times out below the server’s wait, or at the call’s own earlier deadline', async () => {
    const { approvals, clock } = manager({ now: () => Date.now() });
    expect(APPROVAL_TIMING.timeoutMs).toBeLessThanOrEqual(100_000);
    const late = approvals.request({ kind: 'action' }, { deadlineMs: Date.now() + 120_000 });
    const soon = approvals.request({ kind: 'action' }, { deadlineMs: Date.now() + 5_000 });
    expect(clock).toBeTruthy();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await soon).toEqual({ decision: 'timeout' });
    expect(approvals.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMING.timeoutMs - 5_000);
    expect(await late).toEqual({ decision: 'timeout' });
  });

  it('a closed window refuses; a window that cannot open refuses', async () => {
    const { approvals } = manager();
    const closed = approvals.request({ kind: 'action' });
    await flush();
    approvals.windowClosed(41);
    expect(await closed).toEqual({ decision: 'deny' });
    const failing = manager({ windowsApi: { create: vi.fn(async () => { throw new Error('no window'); }), remove: vi.fn() } });
    expect(await failing.approvals.request({ kind: 'action' })).toEqual({ decision: 'deny' });
  });

  it('a window closed in its last second has expired: no answer, not a refusal', async () => {
    const { approvals, clock } = manager();
    const late = approvals.request({ kind: 'action' }, { deadlineMs: clock.at + 10_000 });
    await flush();
    clock.at += 10_000 - APPROVAL_TIMING.closeGraceMs;
    approvals.windowClosed(41);
    expect(await late).toEqual({ decision: 'timeout' });
    const early = approvals.request({ kind: 'action' }, { deadlineMs: clock.at + 10_000 });
    await flush();
    clock.at += 10_000 - APPROVAL_TIMING.closeGraceMs - 1;
    approvals.windowClosed(42);
    expect(await early).toEqual({ decision: 'deny' });
  });

  it('shows one window at a time: the next request waits for the one on screen', async () => {
    const { approvals, windowsApi, clock } = manager();
    const first = approvals.request({ kind: 'action', domain: 'a.example' });
    const second = approvals.request({ kind: 'action', domain: 'b.example' });
    await flush();
    expect(windowsApi.create).toHaveBeenCalledTimes(1);
    expect(windowsApi.create.mock.calls[0][0].url).toContain('id=req-1');
    expect(approvals.get('req-2').domain).toBe('b.example');
    approvals.get('req-1');
    clock.at += APPROVAL_TIMING.minDisplayMs;
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: true });
    expect(await first).toEqual({ decision: 'approve' });
    await flush();
    expect(windowsApi.create).toHaveBeenCalledTimes(2);
    expect(windowsApi.create.mock.calls[1][0].url).toContain('id=req-2');
    expect(await approvals.decide('req-2', 'deny', { windowId: 42 })).toEqual({ ok: true });
    expect(await second).toEqual({ decision: 'deny' });
  });

  it('« Autoriser » counts only while its window has the focus, and the minimum time starts again when the focus comes back', async () => {
    const { approvals, windowsApi, clock } = manager();
    const pending = approvals.request({ kind: 'action' });
    await flush();
    approvals.get('req-1');
    clock.at += APPROVAL_TIMING.minDisplayMs;
    windowsApi.focused = false;
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: false, error: 'not_focused' });
    windowsApi.focused = true;
    approvals.windowFocused(41);
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: false, error: 'too_early' });
    clock.at += APPROVAL_TIMING.minDisplayMs;
    expect(await approvals.decide('req-1', 'approve', { windowId: 41 })).toEqual({ ok: true });
    expect(await pending).toEqual({ decision: 'approve' });
  });

  it('« Tout arrêter » cancels it and closes the window', async () => {
    const { approvals, windowsApi } = manager();
    const controller = new AbortController();
    const pending = approvals.request({ kind: 'action' }, { signal: controller.signal });
    await flush();
    controller.abort();
    expect(await pending).toEqual({ decision: 'cancelled' });
    expect(windowsApi.remove).toHaveBeenCalledWith(41);
  });
});

const ACTIVE_TAB = { id: 3, url: 'https://www.seloger.com/annonces/achat' };

function setup({ product = LIMOVA, autonomy = 'ask_every_time', decision = 'approve', prepareAction } = {}) {
  const browser = {
    runRead: vi.fn(async () => ({ ok: true, data: {} })),
    prepareAction: prepareAction || vi.fn(async (tool, args) => ({
      plan: tool === 'browser.batch'
        ? { kind: 'batch', tool, args, steps: args.steps.map(step => ({ ...step, element: { name: step.target } })), domain: 'www.seloger.com', local: { risk: 'write', reason: null } }
        : { tool, args, element: { name: args.target, role: 'button', page: { path: '/' } }, domain: 'www.seloger.com', tab: { id: 1 } }
    })),
    executeAction: vi.fn(async () => ({ ok: true, data: { done: true } })),
    adoptActiveTab: vi.fn(async () => ({ ok: true, data: { tab: { tab_id: 3 } } })),
    findActiveTab: vi.fn(async () => ({ tab: ACTIVE_TAB, domain: 'www.seloger.com' })),
    adoptTab: vi.fn(async () => ({ ok: true, data: { tab: { tab_id: 3 } } })),
    setGroupTitle: vi.fn(async () => {})
  };
  const approvals = {
    request: vi.fn(async () => (typeof decision === 'function' ? decision() : { decision }))
  };
  const payments = { verify: vi.fn(async () => ({ ok: false, reason: 'missing' })) };
  const controller = createTeamController({ product, initial: { autonomy }, browser, approvals, payments });
  return { controller, browser, approvals, payments };
}

const call = (tool, args = {}) => ({ call_id: `c-${Math.random()}`, tool, args, deadline_ms: Date.now() + 60_000 });
const click = (target, risk) => call('browser.click', { tab_id: 1, snapshot_id: 's1', element_id: 'e1', target, risk });

describe('device approval in the controller (« Limova »)', () => {
  it('asks before the action, says waiting_approval, then acts on « Autoriser »', async () => {
    const { controller, browser, approvals } = setup();
    const progress = vi.fn(() => expect(browser.executeAction).not.toHaveBeenCalled());
    const result = await controller.handleCall(click('Rechercher', 'write'), { progress });
    expect(result.ok).toBe(true);
    expect(progress).toHaveBeenCalledWith('waiting_approval');
    expect(browser.executeAction).toHaveBeenCalledTimes(1);
    const [details, options] = approvals.request.mock.calls[0];
    expect(details).toEqual(expect.objectContaining({
      kind: 'action', productId: 'limova', productLabel: 'Limova', domain: 'www.seloger.com', reason: null,
      steps: [{ action: 'click', target: 'Rechercher', value: '', key: '', files: 0 }]
    }));
    expect(Number.isFinite(options.deadlineMs)).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('« Refuser » answers denied_by_owner and no answer approval_timeout; nothing is done', async () => {
    for (const [decision, code] of [['deny', 'denied_by_owner'], ['timeout', 'approval_timeout']]) {
      const { controller, browser } = setup({ decision });
      const result = await controller.handleCall(click('Envoyer', 'send'));
      expect(result.error.code).toBe(code);
      expect(browser.executeAction).not.toHaveBeenCalled();
    }
  });

  it('follows the level the server set: « Accès complet » asks nothing, sending and deleting included', async () => {
    const cases = [
      ['approve_for_me', 'write', false],
      ['approve_for_me', 'external_form', true],
      ['approve_for_me', 'send', true],
      ['approve_for_me', 'delete', true],
      ['full_access', 'external_form', false],
      ['full_access', 'send', false],
      ['full_access', 'delete', false],
      ['full_access', 'publish', false]
    ];
    for (const [autonomy, risk, asks] of cases) {
      const { controller, approvals, browser } = setup({ autonomy });
      expect((await controller.handleCall(click('Bouton', risk))).ok).toBe(true);
      expect(approvals.request).toHaveBeenCalledTimes(asks ? 1 : 0);
      expect(browser.executeAction).toHaveBeenCalledTimes(1);
    }
    const { controller, approvals } = setup({ autonomy: 'full_access' });
    await controller.handleSetAutonomy({ autonomy: 'ask_every_time' });
    await controller.handleCall(click('Tarifs', 'write'));
    expect(approvals.request).toHaveBeenCalledTimes(1);
  });

  it('the page can only raise the bar: a server « write » on « Supprimer » still asks at « Approuver pour moi »', async () => {
    const { controller, approvals } = setup({ autonomy: 'approve_for_me' });
    await controller.handleCall(click('Supprimer l’annonce', 'write'));
    expect(approvals.request).toHaveBeenCalledTimes(1);
    expect(approvals.request.mock.calls[0][0].reason).toBe('delete');
  });

  it('refuses a payment at every level, « Accès complet » included, without a window', async () => {
    for (const autonomy of LEVELS) {
      const { controller, browser, approvals, payments } = setup({ autonomy });
      const result = await controller.handleCall(click('Payer 49 €', 'pay'));
      expect(result.error?.code, autonomy).toBe('payment_confirmation_required');
      expect(approvals.request, autonomy).not.toHaveBeenCalled();
      expect(payments.verify, autonomy).not.toHaveBeenCalled();
      expect(browser.executeAction, autonomy).not.toHaveBeenCalled();
    }
  });

  it('refuses an action the page itself reads as a payment, even when the server said « write »', async () => {
    const { controller, browser, approvals } = setup({ autonomy: 'full_access' });
    const result = await controller.handleCall(click('Payer 49 €', 'write'));
    expect(result.error?.code).toBe('payment_confirmation_required');
    expect(approvals.request).not.toHaveBeenCalled();
    expect(browser.executeAction).not.toHaveBeenCalled();
  });

  it('lists every step of the largest batch, with the whole text it will type', async () => {
    const { controller, approvals } = setup();
    const message = `Bonjour,\n${'je suis toujours intéressé par l’appartement. '.repeat(100)}`.slice(0, 5000);
    const steps = [
      { action: 'fill', element_id: 'e1', target: 'Message', value: message },
      { action: 'select', element_id: 'e2', target: 'Pays', option: 'Espagne' },
      { action: 'key', key: 'Enter', element_id: 'e1', target: 'Ville' },
      ...Array.from({ length: BATCH_MAX_STEPS - 4 }, (_, index) => ({ action: 'click', element_id: `e${index + 3}`, target: `Filtre ${index}` })),
      { action: 'click', element_id: 'e99', target: 'Envoyer' }
    ];
    await controller.handleCall(call('browser.batch', { tab_id: 1, snapshot_id: 's1', steps, risk: 'send' }));
    const details = approvals.request.mock.calls[0][0];
    expect(details.steps).toHaveLength(BATCH_MAX_STEPS);
    expect(details).not.toHaveProperty('more');
    expect(details.steps.slice(0, 3)).toEqual([
      { action: 'fill', target: 'Message', value: message, key: '', files: 0 },
      { action: 'select', target: 'Pays', value: 'Espagne', key: '', files: 0 },
      { action: 'key', target: 'Ville', value: '', key: 'Enter', files: 0 }
    ]);
    expect(details.steps.at(-1)).toEqual({ action: 'click', target: 'Envoyer', value: '', key: '', files: 0 });
  });

  it('page texts lose their invisible direction and zero-width characters; the typed text keeps its line breaks', async () => {
    const { controller, approvals } = setup();
    const steps = [{ action: 'fill', element_id: 'e1', target: 'Mes\u202Esage\u200B', value: 'Ligne 1\nLigne\u2066 2\u0007' }];
    await controller.handleCall(call('browser.batch', { tab_id: 1, snapshot_id: 's1', steps, risk: 'write' }));
    expect(approvals.request.mock.calls[0][0].steps[0]).toEqual({ action: 'fill', target: 'Message', value: 'Ligne 1\nLigne 2', key: '', files: 0 });
  });

  it('request_tab names the tab before asking, at « Demander » and « Approuver pour moi », not at « Accès complet », and takes that very tab', async () => {
    for (const [autonomy, asks] of [['ask_every_time', true], ['approve_for_me', true], ['full_access', false]]) {
      const { controller, approvals, browser } = setup({ autonomy });
      const result = await controller.handleCall(call('browser.request_tab', { reason: 'Comparer les annonces' }));
      expect(result.ok).toBe(true);
      expect(approvals.request).toHaveBeenCalledTimes(asks ? 1 : 0);
      if (asks) {
        expect(approvals.request.mock.calls[0][0]).toEqual(expect.objectContaining({
          kind: 'request_tab', domain: 'www.seloger.com', explanation: 'Comparer les annonces'
        }));
      }
      expect(browser.adoptTab).toHaveBeenCalledWith(ACTIVE_TAB.id, true, { expectedUrl: ACTIVE_TAB.url });
      expect(browser.adoptActiveTab).not.toHaveBeenCalled();
    }
    const { controller, browser } = setup({ decision: 'deny' });
    expect((await controller.handleCall(call('browser.request_tab', { reason: 'Voir' }))).error.code).toBe('denied_by_owner');
    expect(browser.adoptTab).not.toHaveBeenCalled();
  });

  it('request_tab on a tab Limova may not use answers at once, without asking', async () => {
    const { controller, approvals, browser } = setup();
    browser.findActiveTab.mockResolvedValue({ error: toolError('blocked_site', 'Limova does not act on this site.') });
    expect((await controller.handleCall(call('browser.request_tab', { reason: 'Voir' }))).error?.code).toBe('blocked_site');
    expect(approvals.request).not.toHaveBeenCalled();
    expect(browser.adoptTab).not.toHaveBeenCalled();
  });

  it('reads the element again after « Autoriser »: a stricter reading asks again, the same reading acts on the fresh plan', async () => {
    const reading = element => ({ plan: { tool: 'browser.click', args: {}, element, domain: 'www.seloger.com', tab: { id: 1 } } });
    const plain = { name: 'Valider', role: 'button', page: { path: '/' } };
    const paying = { name: 'Valider', role: 'button', submits: true, form: { has_card: true }, page: { path: '/' } };

    const sending = { name: 'Envoyer', role: 'button', page: { path: '/' } };
    const changed = setup({ prepareAction: vi.fn().mockResolvedValueOnce(reading(plain)).mockResolvedValueOnce(reading(sending)).mockResolvedValue(reading(sending)) });
    expect((await changed.controller.handleCall(click('Valider', 'write'))).ok).toBe(true);
    expect(changed.approvals.request).toHaveBeenCalledTimes(2);
    expect(changed.approvals.request.mock.calls[1][0].reason).toBe('send');
    expect(changed.browser.executeAction.mock.calls[0][0].element).toBe(sending);

    const nowPays = setup({ prepareAction: vi.fn().mockResolvedValueOnce(reading(plain)).mockResolvedValue(reading(paying)) });
    expect((await nowPays.controller.handleCall(click('Valider', 'write'))).error?.code).toBe('payment_confirmation_required');
    expect(nowPays.approvals.request).toHaveBeenCalledTimes(1);
    expect(nowPays.browser.executeAction).not.toHaveBeenCalled();

    const refused = setup({ decision: vi.fn().mockReturnValueOnce({ decision: 'approve' }).mockReturnValue({ decision: 'deny' }),
      prepareAction: vi.fn().mockResolvedValueOnce(reading(plain)).mockResolvedValue(reading(sending)) });
    expect((await refused.controller.handleCall(click('Valider', 'write'))).error.code).toBe('denied_by_owner');
    expect(refused.browser.executeAction).not.toHaveBeenCalled();

    const same = setup({ prepareAction: vi.fn().mockResolvedValue(reading(plain)) });
    expect((await same.controller.handleCall(click('Valider', 'write'))).ok).toBe(true);
    expect(same.approvals.request).toHaveBeenCalledTimes(1);
    expect(same.browser.prepareAction).toHaveBeenCalledTimes(2);

    const notAsked = setup({ autonomy: 'full_access', prepareAction: vi.fn().mockResolvedValue(reading(plain)) });
    expect((await notAsked.controller.handleCall(click('Valider', 'write'))).ok).toBe(true);
    expect(notAsked.browser.prepareAction).toHaveBeenCalledTimes(1);
  });

  it('asks again when what the window showed changed after « Autoriser », at the same risk: a renamed element or another site', async () => {
    const reading = (name, domain = 'www.seloger.com') => ({ plan: { tool: 'browser.click', args: {}, element: { name, role: 'button', page: { path: '/' } }, domain, tab: { id: 1 } } });
    const renamed = setup({ prepareAction: vi.fn().mockResolvedValueOnce(reading('Envoyer à Alice')).mockResolvedValue(reading('Envoyer à Bob')) });
    expect((await renamed.controller.handleCall(click('Envoyer à Alice', 'send'))).ok).toBe(true);
    expect(renamed.approvals.request).toHaveBeenCalledTimes(2);
    expect(renamed.approvals.request.mock.calls[0][0].steps[0].target).toBe('Envoyer à Alice');
    expect(renamed.approvals.request.mock.calls[1][0].steps[0].target).toBe('Envoyer à Bob');
    expect(renamed.browser.executeAction.mock.calls[0][0].element.name).toBe('Envoyer à Bob');

    const refusedRename = setup({ decision: vi.fn().mockReturnValueOnce({ decision: 'approve' }).mockReturnValue({ decision: 'deny' }),
      prepareAction: vi.fn().mockResolvedValueOnce(reading('Envoyer à Alice')).mockResolvedValue(reading('Envoyer à Bob')) });
    expect((await refusedRename.controller.handleCall(click('Envoyer à Alice', 'send'))).error.code).toBe('denied_by_owner');
    expect(refusedRename.browser.executeAction).not.toHaveBeenCalled();

    const moved = setup({ prepareAction: vi.fn().mockResolvedValueOnce(reading('Valider')).mockResolvedValue(reading('Valider', 'paiement.example.com')) });
    expect((await moved.controller.handleCall(click('Valider', 'write'))).ok).toBe(true);
    expect(moved.approvals.request).toHaveBeenCalledTimes(2);
    expect(moved.approvals.request.mock.calls[1][0].domain).toBe('paiement.example.com');
  });

  it('a page the api asks about waits no longer than the server waits for a read', async () => {
    const { controller, approvals } = setup({ autonomy: 'full_access' });
    const before = Date.now();
    const open = { call_id: 'c-open', tool: 'browser.open_tab', args: { url: 'https://www.seloger.com/', needs_approval: true } };
    expect((await controller.handleCall(open)).ok).toBe(true);
    const { deadlineMs } = approvals.request.mock.calls[0][1];
    expect(deadlineMs).toBeGreaterThanOrEqual(before + 40_000);
    expect(deadlineMs).toBeLessThan(before + 41_000);
  });

  it('an element that keeps getting stricter ends the call without acting', async () => {
    const readings = [
      { name: 'Valider', role: 'button', page: { path: '/' } },
      { name: 'Publier', role: 'button', page: { path: '/' } },
      { name: 'Supprimer', role: 'button', page: { path: '/' } },
      { name: 'Payer', role: 'button', page: { path: '/' } }
    ].map(element => ({ plan: { tool: 'browser.click', args: {}, element, domain: 'www.seloger.com', tab: { id: 1 } } }));
    const prepareAction = vi.fn();
    for (const reading of readings) prepareAction.mockResolvedValueOnce(reading);
    const { controller, browser, approvals } = setup({ prepareAction });
    expect((await controller.handleCall(click('Valider', 'write'))).error?.code).toBe('stale_snapshot');
    expect(approvals.request).toHaveBeenCalledTimes(3);
    expect(browser.executeAction).not.toHaveBeenCalled();
  });

  it('a new « Limova » controller without a level asks before a plain action', async () => {
    const { approvals, browser } = setup();
    const controller = createTeamController({ product: LIMOVA, initial: {}, browser, approvals });
    expect((await controller.handleCall(click('Rechercher', 'write'))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(1);
  });

  it('« Tout arrêter » while it asks: paused, nothing done', async () => {
    let release;
    const { controller, browser, approvals } = setup({ decision: () => new Promise(resolve => { release = resolve; }) });
    const pending = controller.handleCall(click('Envoyer', 'send'));
    await vi.waitFor(() => expect(approvals.request).toHaveBeenCalled());
    const { signal } = approvals.request.mock.calls[0][1];
    controller.stopAll();
    expect(signal.aborted).toBe(true);
    expect((await pending).error.code).toBe('paused');
    release({ decision: 'approve' });
    await flush();
    expect(browser.executeAction).not.toHaveBeenCalled();
  });

  it('asks at « Accès complet » when the Limova api sends needs_approval, before a plain action', async () => {
    const asked = setup({ autonomy: 'full_access' });
    const action = call('browser.click', { tab_id: 1, snapshot_id: 's1', element_id: 'e1', target: 'Rechercher', risk: 'write', needs_approval: true });
    expect((await asked.controller.handleCall(action)).ok).toBe(true);
    expect(asked.approvals.request).toHaveBeenCalledTimes(1);
    expect(asked.browser.executeAction).toHaveBeenCalledTimes(1);

    const refused = setup({ autonomy: 'full_access', decision: 'deny' });
    expect((await refused.controller.handleCall(action)).error.code).toBe('denied_by_owner');
    expect(refused.browser.executeAction).not.toHaveBeenCalled();

    const plain = setup({ autonomy: 'full_access' });
    expect((await plain.controller.handleCall({ ...action, args: { ...action.args, needs_approval: false } })).ok).toBe(true);
    expect(plain.approvals.request).not.toHaveBeenCalled();
  });

  it('asks before opening or moving a page when the Limova api sends needs_approval, and opens nothing on « Refuser »', async () => {
    const url = 'https://www.seloger.com/annonces';
    const asked = setup({ autonomy: 'full_access' });
    expect((await asked.controller.handleCall(call('browser.open_tab', { url, needs_approval: true }))).ok).toBe(true);
    expect(asked.approvals.request.mock.calls[0][0]).toEqual(expect.objectContaining({
      kind: 'action', domain: 'www.seloger.com', reason: null,
      steps: [{ action: 'open', target: url, value: '', key: '', files: 0 }]
    }));
    expect(asked.browser.runRead).toHaveBeenCalledTimes(1);

    const back = setup({ autonomy: 'full_access' });
    await back.controller.handleCall(call('browser.navigate', { tab_id: 1, action: 'back', needs_approval: true }));
    expect(back.approvals.request.mock.calls[0][0].steps).toEqual([{ action: 'back', target: '', value: '', key: '', files: 0 }]);

    const refused = setup({ autonomy: 'full_access', decision: 'deny' });
    expect((await refused.controller.handleCall(call('browser.navigate', { tab_id: 1, url, needs_approval: true }))).error.code).toBe('denied_by_owner');
    expect(refused.browser.runRead).not.toHaveBeenCalled();
  });

  it('never asks before a read the api did not mark, nor before a read page or a scroll', async () => {
    const { controller, approvals, browser } = setup({ autonomy: 'ask_every_time' });
    await controller.handleCall(call('browser.open_tab', { url: 'https://www.seloger.com/' }));
    await controller.handleCall(call('browser.read_page', { tab_id: 1, needs_approval: true }));
    await controller.handleCall(call('browser.scroll', { tab_id: 1, direction: 'down', needs_approval: true }));
    expect(approvals.request).not.toHaveBeenCalled();
    expect(browser.runRead).toHaveBeenCalledTimes(3);
  });

  it('asks before taking the open tab at « Accès complet » when the api sends needs_approval', async () => {
    const { controller, approvals, browser } = setup({ autonomy: 'full_access' });
    expect((await controller.handleCall(call('browser.request_tab', { reason: 'Voir', needs_approval: true }))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(1);
    expect(approvals.request.mock.calls[0][0].kind).toBe('request_tab');
    expect(browser.adoptTab).toHaveBeenCalledTimes(1);
  });

  it('publishes without asking at « Accès complet », and asks at « Approuver pour moi »', async () => {
    const full = setup({ autonomy: 'full_access' });
    expect((await full.controller.handleCall(click('Publier le post', 'write'))).ok).toBe(true);
    expect(full.approvals.request).not.toHaveBeenCalled();
    const approving = setup({ autonomy: 'approve_for_me' });
    await approving.controller.handleCall(click('Publier le post', 'write'));
    expect(approving.approvals.request).toHaveBeenCalledTimes(1);
    expect(approving.approvals.request.mock.calls[0][0].reason).toBe('publish');
  });

});
