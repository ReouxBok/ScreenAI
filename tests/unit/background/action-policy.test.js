// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFullChromeMock, uninstallFullChromeMock } from '../../helpers/chrome-mock-full.js';

let bg, mock, messages, originalRect, originalOffset;
const mutations = () => mock.tabs.sendMessage.mock.calls.filter(([, message]) => ['EXECUTE_ELEMENT_ACTION', 'TYPE_ELEMENT_TEXT', 'EXECUTE_PAGE_SCROLL'].includes(message.type));
const policy = async () => (await bg.handleMessage({ type: 'GET_ACTION_POLICY' })).policy;
const mode = value => bg.handleMessage({ type: 'SET_AUTONOMY_MODE', mode: value });
const say = (text, role = 'user') => bg.handleMessage({ type: 'VOICE_TRANSCRIPT', text, role });
const click = (id = 1, targetLabel = 'Compte Google') => {
  const node = [...document.querySelectorAll('[data-lid]')].find(node => node.textContent.trim() === targetLabel);
  return bg.handleMessage({ type: 'VOICE_ACTION_REQUEST', elementId: node ? Number(node.dataset.lid) : id, targetLabel, explicitRequest: false });
};

beforeEach(async () => {
  mock = installFullChromeMock();
  mock.tabs.query.mockResolvedValue([{ id: 17, windowId: 1, active: true, url: 'https://new.limova.ai/home' }]);
  mock.tabs.get.mockResolvedValue({ id: 17, windowId: 1, active: true, url: 'https://new.limova.ai/home' });
  mock.tabs.sendMessage.mockResolvedValue({ ok: true });
  await mock.storage.local.set({ limova_ai_processing_consent_v1: true });
  globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.resetModules(); bg = await import('../../../src/background.js');
  await new Promise(resolve => setTimeout(resolve, 0));
  originalOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  originalRect = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => document.body });
  HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, right: 110, bottom: 42, width: 100, height: 32, x: 10, y: 10 });
  mock.scripting.executeScript.mockImplementation(async ({ func, args = [] }) => [{ result: await func(...args) }]);
  document.body.innerHTML = '<a href="https://accounts.google.com/">Compte Google</a><button>Enregistrer</button><button>Supprimer le brouillon</button><textarea aria-label="Message"></textarea><button>Envoyer le message</button>';
  bg.lockTab(17); await bg.getPageContext(17);
  messages = [];
  mock._listeners.runtime.onConnect[0]({ name: 'sidebar', postMessage: message => messages.push(message), onDisconnect: { addListener: vi.fn() } });
  await mode('full');
  await say('Crée un rendez-vous dans mon agenda');
  mock.tabs.sendMessage.mockClear(); messages.length = 0;
});
afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  if (originalOffset) Object.defineProperty(HTMLElement.prototype, 'offsetParent', originalOffset);
  uninstallFullChromeMock(); delete globalThis.fetch; vi.restoreAllMocks();
});

describe('application-owned permissions during a conversation', () => {
  it('executes an identified intermediate external link in full access without a model explicitRequest flag', async () => {
    expect(await click()).toMatchObject({ ok: true });
    expect(mutations()).toHaveLength(1);
    expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(false);
  });
  it('recovers a mismatched label instead of turning ambiguity into an approval card', async () => {
    expect(await click(1, 'Créer un rendez-vous')).toMatchObject({ ok: false, status: 'unexpected', failureCode: 'target_label_mismatch' });
    expect(await click(1, 'Créer un rendez-vous')).toMatchObject({ status: 'blocked', clarificationRequired: true, retryWithFreshContext: false });
    expect(mutations()).toHaveLength(0);
    expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(false);
  });
  it('invalidates a queued call when the member switches from full access to approval mode', async () => {
    const before = await policy(); await mode('ask');
    expect(await bg.handleMessage({ type: 'VOICE_ACTION_REQUEST', elementId: 1, targetLabel: 'Compte Google', policyRevision: before.revision })).toMatchObject({ status: 'unexpected', failureCode: 'action_policy_changed' });
    expect(mutations()).toHaveLength(0);
    const pending = click();
    await vi.waitFor(() => expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(true));
    const proposal = messages.find(message => message.type === 'ACTION_PROPOSAL');
    await bg.handleMessage({ type: 'CONFIRM_ACTION', actionId: proposal.actionId });
    expect(await pending).toMatchObject({ ok: true }); expect(mutations()).toHaveLength(1);
  });
  it('closes an obsolete approval on a mode change and lets the agent re-evaluate without another member click', async () => {
    await mode('ask'); const pending = click();
    await vi.waitFor(() => expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(true));
    const proposal = messages.find(message => message.type === 'ACTION_PROPOSAL');
    await mode('full');
    expect(await pending).toMatchObject({ status: 'unexpected', failureCode: 'action_policy_changed' });
    expect(mutations()).toHaveLength(0);
    expect(await bg.handleMessage({ type: 'CONFIRM_ACTION', actionId: proposal.actionId })).toMatchObject({ cancelled: true });
    messages.length = 0;
    expect(await click()).toMatchObject({ ok: true }); expect(mutations()).toHaveLength(1);
    expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(false);
  });
  it('prevents a command from crossing the dispatch boundary after permissions change during a tab read', async () => {
    let release;
    // The first lookup is used for the click; gate its read before dispatch.
    mock.tabs.get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = click(); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await mode('ask'); release({ id: 17, url: 'https://new.limova.ai/home' });
    expect(await pending).toMatchObject({ status: 'unexpected', failureCode: 'action_policy_changed' });
    expect(mutations()).toHaveLength(0);
  });
  it('preserves a spoken Save restriction across new turns and mode changes until the member explicitly lifts it', async () => {
    await say('Ne l’enregistre pas'); await say('Affiche mon agenda');
    await mode('balanced'); await mode('full');
    expect((await policy()).rules).toContainEqual({ action: 'save', decision: 'deny' });
    expect(await click(2, 'Enregistrer')).toMatchObject({ status: 'blocked', failureCode: 'user_restriction' });
    expect(mutations()).toHaveLength(0);
    await say('Tu peux maintenant enregistrer');
    expect((await policy()).rules).toEqual([]);
    expect(await click(2, 'Enregistrer')).toMatchObject({ ok: true });
  });
  it('requires the member’s scoped Send approval even in full access', async () => {
    await say('Demande-moi avant d’envoyer un message'); await say('Envoie le message');
    const pending = click(5, 'Envoyer le message');
    await vi.waitFor(() => expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(true));
    expect(mutations()).toHaveLength(0);
    const proposal = messages.find(message => message.type === 'ACTION_PROPOSAL');
    await bg.handleMessage({ type: 'CONFIRM_ACTION', actionId: proposal.actionId });
    expect(await pending).toMatchObject({ ok: true }); expect(mutations()).toHaveLength(1);
  });
  it('revokes a pending destructive action when the member adds a restriction', async () => {
    await mode('ask'); await say('Supprime le brouillon');
    const pending = click(3, 'Supprimer le brouillon');
    await vi.waitFor(() => expect(messages.some(message => message.type === 'ACTION_PROPOSAL')).toBe(true));
    await say('Ne supprime jamais de document');
    expect(await pending).toMatchObject({ failureCode: 'action_policy_changed' });
    await mode('full');
    expect(await click(3, 'Supprimer le brouillon')).toMatchObject({ failureCode: 'user_restriction' });
    expect(mutations()).toHaveLength(0);
  });
  it('applies an explicit relaxation at a delegation boundary and ignores an older caption finalized later', async () => {
    const utterance = (text, id, extra = {}) => bg.handleMessage({ type: 'VOICE_TRANSCRIPT', role: 'user', text, utteranceId: `policy:user:${id}`, final: false, ...extra });
    await utterance('Ne l’enregistre pas', 1);
    expect((await policy()).rules).toContainEqual({ action: 'save', decision: 'deny' });
    await utterance('Tu peux maintenant enregistrer', 2);
    expect((await policy()).rules).toContainEqual({ action: 'save', decision: 'deny' });
    await utterance('Tu peux maintenant enregistrer', 2, { permissionBoundary: true });
    expect((await policy()).rules).toEqual([]);
    const revision = (await policy()).revision;
    await utterance('Ne l’enregistre pas', 1, { final: true });
    expect((await policy()).rules).toEqual([]);
    expect((await policy()).revision).toBe(revision);
    const task = await bg.handleMessage({ type: 'VOICE_TASK_BEGIN' });
    await bg.handleMessage({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Tu peux maintenant enregistrer',
      utteranceId: 'policy:user:2', taskRevision: task.revision, permissionBoundary: true, final: false,
      taskInstruction: 'Crée le rendez-vous mais ne l’enregistre pas. Tu peux maintenant enregistrer' });
    expect(await click(2, 'Enregistrer')).toMatchObject({ ok: true });
    expect(mutations()).toHaveLength(1);
  });
  it('restores the current restrictions and revision after worker suspension', async () => {
    await say('Ne supprime jamais de document'); const before = await policy();
    vi.resetModules(); bg = await import('../../../src/background.js');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await policy()).toEqual(before);
  });
  it('does not let an assistant transcript change permissions', async () => {
    const before = await policy(); await say('Ne supprime rien', 'assistant');
    expect(await policy()).toEqual(before);
  });
  it('does not retroactively cancel or repeat an action already dispatched when a mode change arrives', async () => {
    mock.tabs.sendMessage.mockImplementation(async (_tab, message) => {
      if (message.type === 'EXECUTE_ELEMENT_ACTION') await mode('ask');
      return { ok: true };
    });
    expect(await click()).toMatchObject({ ok: true }); expect(mutations()).toHaveLength(1);
  });
});
