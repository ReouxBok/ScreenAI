import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTeamController } from '../../../src/team/team-controller.js';
import { LIMOVA_PRODUCT } from './helpers.js';

// The « Limova » controller's rules besides the approval window (device-approval.test.js):
// reads, engine errors, autonomy, pause, take-over and « Tout arrêter ».

function setup({ autonomy = 'full_access', paused = false } = {}) {
  const browser = {
    runRead: vi.fn(async () => ({ ok: true, data: { tab: { domain: 'example.com' } } })),
    prepareAction: vi.fn(async (tool, args) => ({
      plan: { tool, args, element: { name: args.target, role: 'button', page: { path: '/' } }, domain: 'example.com', tab: { id: 1 } }
    })),
    executeAction: vi.fn(async () => ({ ok: true, data: { done: true, tab: { domain: 'example.com' } } })),
    setGroupTitle: vi.fn(async () => {})
  };
  const approvals = { request: vi.fn(async () => ({ decision: 'approve' })) };
  const store = { update: vi.fn(async () => ({})) };
  const socket = { sendState: vi.fn() };
  const busy = [];
  const controller = createTeamController({
    product: LIMOVA_PRODUCT,
    initial: { autonomy, paused },
    store,
    browser,
    approvals,
    onBusyChange: info => busy.push(info)
  });
  controller.attachSocket(socket);
  return { controller, browser, approvals, store, socket, busy };
}

const call = (tool, args = {}, extra = {}) => ({ call_id: `c-${Math.random()}`, tool, args, deadline_ms: Date.now() + 60_000, ...extra });

describe('team controller: reads and engine errors', () => {
  it('runs reads at every level, without asking', async () => {
    for (const autonomy of ['ask_every_time', 'approve_for_me', 'full_access']) {
      const { controller, approvals } = setup({ autonomy });
      expect((await controller.handleCall(call('browser.read_page', { tab_id: 1 }))).ok).toBe(true);
      expect(approvals.request).not.toHaveBeenCalled();
    }
  });

  it('returns the engine error without asking (sensitive field, stale snapshot…)', async () => {
    const { controller, browser, approvals } = setup({ autonomy: 'ask_every_time' });
    browser.prepareAction.mockResolvedValueOnce({ error: { ok: false, error: { code: 'sensitive_field', message: 'x' } } });
    expect((await controller.handleCall(call('browser.fill', { value: 'x' }))).error.code).toBe('sensitive_field');
    expect(browser.executeAction).not.toHaveBeenCalled();
    expect(approvals.request).not.toHaveBeenCalled();
  });

  it('refuses everything while paused, unknown tools and the saved-login fill', async () => {
    const { controller } = setup({ paused: true });
    expect((await controller.handleCall(call('browser.list_tabs'))).error.code).toBe('paused');
    const fresh = setup();
    expect((await fresh.controller.handleCall(call('files.list'))).error.code).toBe('unsupported');
    expect((await fresh.controller.handleCall(call('browser.fill_secret', { tab_id: 1 }))).error.code).toBe('unsupported');
  });

  it('refuses a request_tab without a short reason', async () => {
    const { controller } = setup();
    expect((await controller.handleCall(call('browser.request_tab', { reason: 'x'.repeat(201) }))).error.code).toBe('invalid_args');
    expect((await controller.handleCall(call('browser.request_tab', { reason: ' ' }))).error.code).toBe('invalid_args');
  });
});

describe('team controller: set_autonomy', () => {
  it('applies a lower level at once and a confirmed higher one, then sends state before answering', async () => {
    for (const [from, to, asked] of [['full_access', 'ask_every_time', false], ['ask_every_time', 'full_access', true], ['approve_for_me', 'full_access', true]]) {
      const { controller, store, socket, approvals } = setup({ autonomy: from });
      const answer = await controller.handleSetAutonomy({ autonomy: to });
      expect(answer).toEqual({ status: 'applied' });
      expect(store.update).toHaveBeenCalledWith('limova', { autonomy: to });
      expect(socket.sendState).toHaveBeenCalledOnce();
      expect(controller.getState().autonomy).toBe(to);
      // DEL-2348: a higher level waits for the person's « Confirmer » in the window.
      expect(approvals.request).toHaveBeenCalledTimes(asked ? 1 : 0);
    }
  });

  it('sends each change its own state when two arrive together', async () => {
    const { controller, socket } = setup({ autonomy: 'full_access' });
    const levels = [];
    socket.sendState.mockImplementation(() => levels.push(controller.getState().autonomy));
    await Promise.all([
      controller.handleSetAutonomy({ autonomy: 'ask_every_time' }),
      controller.handleSetAutonomy({ autonomy: 'approve_for_me' })
    ]);
    expect(levels).toEqual(['ask_every_time', 'approve_for_me']);
  });

  it('asks before every action when nothing is stored', () => {
    const controller = createTeamController({ product: LIMOVA_PRODUCT, browser: {} });
    expect(controller.getState().autonomy).toBe('ask_every_time');
  });

  it('answers applied for the same level, rejected for an unknown one, and never resumes', async () => {
    const { controller, socket } = setup({ autonomy: 'approve_for_me', paused: true });
    expect(await controller.handleSetAutonomy({ autonomy: 'approve_for_me' })).toEqual({ status: 'applied' });
    expect(socket.sendState).not.toHaveBeenCalled();
    expect(await controller.handleSetAutonomy({ autonomy: 'yolo' })).toEqual({ status: 'rejected' });
    await controller.handleSetAutonomy({ autonomy: 'ask_every_time' });
    expect(controller.getState().paused).toBe(true);
  });
});

describe('team controller: take-over, hand-back and « Tout arrêter »', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('holds calls while the person drives, then runs them in order on hand-back', async () => {
    const { controller, browser, socket } = setup();
    expect(controller.handleBrowserControl({ action: 'take_over' })).toEqual({ status: 'applied', control: 'owner', paused: false });
    expect(socket.sendState).toHaveBeenCalledTimes(1);
    const progress = vi.fn();
    const first = controller.handleCall(call('browser.read_page', { tab_id: 1 }), { progress });
    const second = controller.handleCall(call('browser.list_tabs'), { progress });
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toHaveBeenCalledWith('taken_over');
    expect(browser.runRead).not.toHaveBeenCalled();
    expect(controller.counts().held).toBe(2);
    expect(controller.handleBrowserControl({ action: 'hand_back' })).toEqual({ status: 'applied', control: 'agent', paused: false });
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(browser.runRead.mock.calls.map(([tool]) => tool)).toEqual(['browser.read_page', 'browser.list_tabs']);
  });

  it('answers taken_over when a held call reaches its deadline', async () => {
    const { controller } = setup();
    controller.takeOver();
    const held = controller.handleCall(call('browser.read_page', { tab_id: 1 }, { deadline_ms: Date.now() + 5_000 }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await held).error.code).toBe('taken_over');
    expect(controller.counts().held).toBe(0);
  });

  it('« Tout arrêter » cancels running and held calls, pauses and sends state', async () => {
    let finishRead;
    const { controller, browser, store, socket } = setup();
    browser.runRead.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const runningCall = controller.handleCall(call('browser.read_page', { tab_id: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    controller.takeOver();
    const heldCall = controller.handleCall(call('browser.list_tabs'));
    await vi.advanceTimersByTimeAsync(0);
    const answer = controller.handleBrowserControl({ action: 'stop_all' });
    expect(answer).toEqual({ status: 'applied', control: 'owner', paused: true });
    expect((await runningCall).error.code).toBe('paused');
    expect((await heldCall).error.code).toBe('paused');
    expect(store.update).toHaveBeenCalledWith('limova', { paused: true });
    expect(socket.sendState).toHaveBeenCalled();
    expect((await controller.handleCall(call('browser.list_tabs'))).error.code).toBe('paused');
    finishRead({ ok: true, data: {} });
    // « Reprendre » in Charly's side panel.
    controller.resume();
    expect(controller.getState().paused).toBe(false);
    expect(store.update).toHaveBeenCalledWith('limova', { paused: false });
  });

  it('rejects an unknown browser_control action', () => {
    const { controller } = setup();
    expect(controller.handleBrowserControl({ action: 'explode' })).toEqual({ status: 'rejected', control: 'agent', paused: false });
  });

  it('reports busy state for the « IA » badge and the group title', async () => {
    let finish;
    const { controller, browser, busy } = setup();
    browser.runRead.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = controller.handleCall(call('browser.read_page', { tab_id: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(busy.at(-1)).toEqual(expect.objectContaining({ running: 1 }));
    expect(browser.setGroupTitle).toHaveBeenLastCalledWith(true);
    finish({ ok: true, data: {} });
    await pending;
    expect(busy.at(-1)).toEqual(expect.objectContaining({ running: 0 }));
    expect(browser.setGroupTitle).toHaveBeenLastCalledWith(false);
  });
});
