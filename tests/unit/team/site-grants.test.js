import { describe, it, expect, vi } from 'vitest';
import { APPROVAL_TIMING, createApprovalManager } from '../../../src/team/approvals.js';
import { createTeamController } from '../../../src/team/team-controller.js';
import { PRODUCTS } from '../../../src/team/products.js';
import {
  GRANT_IDLE_MS, GRANT_MAX_MS, SITE_GRANTS_SESSION_KEY, createSiteGrants, isGrantable, siteOf
} from '../../../src/team/site-grants.js';

// DEL-2348: « Autoriser pour ce site pendant cette tâche ». One yes covers the next
// actions of the same task on the same site; sending, publishing, deleting and booking
// always ask; the grant ends with the task, « Tout arrêter » and a lower level.

const LIMOVA = PRODUCTS.limova;

function fakeSession() {
  const data = {};
  return {
    data,
    get: vi.fn(async key => (key in data ? { [key]: structuredClone(data[key]) } : {})),
    set: vi.fn(async values => { Object.assign(data, structuredClone(values)); })
  };
}

function setup({ autonomy = 'ask_every_time', decisions = [], domain = 'www.doctolib.fr', clock = { at: 1_000_000 } } = {}) {
  const browser = {
    runRead: vi.fn(async () => ({ ok: true, data: {} })),
    prepareAction: vi.fn(async (tool, args) => ({
      plan: { tool, args, element: { name: args.target, role: 'button', page: { path: '/' } }, domain: args.domain || domain, tab: { id: 1 } }
    })),
    executeAction: vi.fn(async () => ({ ok: true, data: { done: true } })),
    findActiveTab: vi.fn(async () => ({ tab: { id: 3, url: 'https://www.doctolib.fr/' }, domain: 'www.doctolib.fr' })),
    adoptTab: vi.fn(async () => ({ ok: true, data: { tab: { tab_id: 3 } } })),
    setGroupTitle: vi.fn(async () => {})
  };
  const queue = [...decisions];
  const approvals = { request: vi.fn(async () => queue.shift() || { decision: 'deny' }) };
  const session = fakeSession();
  const now = () => clock.at;
  const grants = createSiteGrants({ session, now });
  const controller = createTeamController({ product: LIMOVA, initial: { autonomy }, browser, approvals, grants, now });
  return { controller, browser, approvals, grants, session, clock };
}

const click = (target, { turn = 'turn-1', risk = 'write', domain, needs, strict } = {}) => ({
  call_id: `c-${Math.random()}`,
  tool: 'browser.click',
  args: {
    tab_id: 1, snapshot_id: 's1', element_id: 'e1', target, risk, domain,
    ...(turn ? { turn_id: turn } : {}),
    ...(needs ? { needs_approval: true } : {}),
    ...(strict ? { approval_strict: true } : {})
  },
  deadline_ms: Date.now() + 60_000
});

const SITE = { decision: 'approve', scope: 'site' };

describe('site of a grant', () => {
  it('is the exact host, never a wider domain', () => {
    expect(siteOf('www.doctolib.fr')).toBe('www.doctolib.fr');
    expect(siteOf('partners.doctolib.fr')).toBe('partners.doctolib.fr');
    expect(siteOf('docs.google.com')).toBe('docs.google.com');
    expect(siteOf('alice.github.io')).toBe('alice.github.io');
    expect(siteOf('WWW.Example.COM.')).toBe('www.example.com');
    expect(siteOf('')).toBe('');
  });

  it('is offered only for a step with no risk reason, never for a tab hand-over', () => {
    expect(isGrantable({ kind: 'action', domain: 'www.doctolib.fr', reason: null })).toBe(true);
    for (const reason of ['send', 'publish', 'delete', 'book', 'pay', 'account', 'external_form', 'upload']) {
      expect(isGrantable({ kind: 'action', domain: 'www.doctolib.fr', reason })).toBe(false);
    }
    expect(isGrantable({ kind: 'request_tab', domain: 'www.doctolib.fr', reason: null })).toBe(false);
    expect(isGrantable({ kind: 'autonomy', domain: 'www.doctolib.fr', reason: null })).toBe(false);
    expect(isGrantable({ kind: 'action', domain: '', reason: null })).toBe(false);
  });
});

describe('« Autoriser pour ce site pendant cette tâche » in the controller', () => {
  it('offers the grant in the window, then covers the next action of the same task on the same site', async () => {
    const { controller, approvals, browser } = setup({ decisions: [SITE] });
    expect((await controller.handleCall(click('Rechercher'))).ok).toBe(true);
    expect(approvals.request.mock.calls[0][0]).toEqual(expect.objectContaining({ site_grant: true, domain: 'www.doctolib.fr' }));
    expect((await controller.handleCall(click('Page suivante'))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(1);
    expect(browser.executeAction).toHaveBeenCalledTimes(2);
  });

  it('covers a call the Limova api asks about (`needs_approval`) on the granted site', async () => {
    const { controller, approvals } = setup({ autonomy: 'full_access', decisions: [SITE] });
    expect((await controller.handleCall(click('Rechercher', { needs: true }))).ok).toBe(true);
    expect((await controller.handleCall(click('Filtrer', { needs: true }))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(1);
  });

  it('never covers a call the Limova api marks `approval_strict`, and offers no grant for it', async () => {
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher'));
    expect((await controller.handleCall(click('Filtrer', { needs: true, strict: true }))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(2);
    expect(approvals.request.mock.calls[1][0].site_grant).toBeUndefined();
  });

  it('a yes for this site given on a strict call grants nothing', async () => {
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher', { needs: true, strict: true }));
    await controller.handleCall(click('Filtrer'));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('does not cover another site, nor another host of the same domain', async () => {
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher'));
    expect((await controller.handleCall(click('Rechercher', { domain: 'www.maiia.com' }))).ok).toBe(true);
    expect((await controller.handleCall(click('Page suivante', { domain: 'partners.doctolib.fr' }))).ok).toBe(true);
    expect(approvals.request).toHaveBeenCalledTimes(3);
  });

  it('never covers a step with a risk reason: it asks every time, and the window says a grant is active', async () => {
    for (const risk of ['send', 'publish', 'delete', 'book', 'account', 'external_form']) {
      const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }] });
      await controller.handleCall(click('Rechercher'));
      expect((await controller.handleCall(click('Bouton', { risk }))).ok).toBe(true);
      expect(approvals.request).toHaveBeenCalledTimes(2);
      const second = approvals.request.mock.calls[1][0];
      expect(second.site_grant).toBeUndefined();
      expect(second.granted_site).toBe('www.doctolib.fr');
    }
  });

  it('a plain « Autoriser » grants nothing', async () => {
    const { controller, approvals } = setup({ decisions: [{ decision: 'approve' }, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher'));
    await controller.handleCall(click('Page suivante'));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('ends when the next task starts (another `turn_id`)', async () => {
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher', { turn: 'turn-1' }));
    await controller.handleCall(click('Page suivante', { turn: 'turn-2' }));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('ends on « Tout arrêter »', async () => {
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }] });
    await controller.handleCall(click('Rechercher'));
    controller.stopAll();
    controller.resume();
    await controller.handleCall(click('Page suivante'));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('ends when the level is lowered', async () => {
    const { controller, approvals } = setup({ autonomy: 'approve_for_me', decisions: [SITE, { decision: 'approve' }] });
    await controller.handleCall(click('Soumettre', { risk: 'external_form' }));
    expect((await controller.handleSetAutonomy({ autonomy: 'ask_every_time' })).status).toBe('applied');
    await controller.handleCall(click('Soumettre', { risk: 'external_form' }));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('ends when the connection goes away', async () => {
    const { controller, grants } = setup({ decisions: [SITE] });
    await controller.handleCall(click('Rechercher'));
    controller.dispose();
    await Promise.resolve();
    expect(await grants.covers('limova', { turnId: 'turn-1', kind: 'action', domain: 'www.doctolib.fr', reason: null })).toBe(false);
  });

  it('never offers a grant for handing over a tab', async () => {
    const { controller, approvals } = setup({ decisions: [{ decision: 'approve' }] });
    await controller.handleCall({ call_id: 'c-tab', tool: 'browser.request_tab', args: { reason: 'Voir la page', turn_id: 'turn-1' }, deadline_ms: Date.now() + 60_000 });
    expect(approvals.request.mock.calls[0][0].site_grant).toBeUndefined();
  });

  it('without `turn_id`, ends after 10 minutes without a call it covers', async () => {
    const clock = { at: 1_000_000 };
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }], clock });
    await controller.handleCall(click('Rechercher', { turn: null }));
    clock.at += GRANT_IDLE_MS - 1_000;
    await controller.handleCall(click('Page suivante', { turn: null }));
    expect(approvals.request).toHaveBeenCalledTimes(1);
    clock.at += GRANT_IDLE_MS;
    await controller.handleCall(click('Page 3', { turn: null }));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('ends after 30 minutes whatever the task', async () => {
    const clock = { at: 1_000_000 };
    const { controller, approvals } = setup({ decisions: [SITE, { decision: 'approve' }], clock });
    await controller.handleCall(click('Rechercher'));
    clock.at += GRANT_MAX_MS;
    await controller.handleCall(click('Page suivante'));
    expect(approvals.request).toHaveBeenCalledTimes(2);
  });

  it('lives in storage.session: a restarted service worker keeps it', async () => {
    const { controller, session } = setup({ decisions: [SITE] });
    await controller.handleCall(click('Rechercher'));
    await Promise.resolve();
    expect(session.data[SITE_GRANTS_SESSION_KEY].limova.sites['www.doctolib.fr']).toBeTruthy();
    const restarted = createSiteGrants({ session, now: () => 1_000_000 });
    expect(await restarted.covers('limova', { turnId: 'turn-1', kind: 'action', domain: 'www.doctolib.fr', reason: null })).toBe(true);
  });

  it.each(['constructor', '__proto__'])('does not cover the ungranted hostname %s', async domain => {
    const { grants } = setup();
    const turnId = 'turn-1';
    await grants.grant('limova', { turnId, domain: 'www.doctolib.fr' });

    expect(await grants.covers('limova', { turnId, kind: 'action', domain, reason: null })).toBe(false);
    expect(await grants.activeSite('limova', { turnId, domain })).toBeNull();
  });
});

describe('« Autoriser pour ce site » in the approval manager', () => {
  function manager() {
    const clock = { at: 1_000_000 };
    const windowsApi = {
      create: vi.fn(async () => ({ id: 41 })),
      get: vi.fn(async id => ({ id, focused: true })),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {})
    };
    const approvals = createApprovalManager({ windowsApi, getUrl: p => p, now: () => clock.at, randomId: () => 'req-1' });
    return { approvals, clock };
  }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

  it('answers approve with scope site, under the same minimum display time', async () => {
    const { approvals, clock } = manager();
    const pending = approvals.request({ kind: 'action', domain: 'www.doctolib.fr', site_grant: true });
    await flush();
    approvals.get('req-1');
    expect(await approvals.decide('req-1', 'approve_site', { windowId: 41 })).toEqual({ ok: false, error: 'too_early' });
    clock.at += APPROVAL_TIMING.minDisplayMs;
    expect(await approvals.decide('req-1', 'approve_site', { windowId: 41 })).toEqual({ ok: true });
    expect(await pending).toEqual({ decision: 'approve', scope: 'site' });
  });

  it('refuses a site grant the window did not offer', async () => {
    const { approvals, clock } = manager();
    approvals.request({ kind: 'action', domain: 'www.doctolib.fr' });
    await flush();
    approvals.get('req-1');
    clock.at += APPROVAL_TIMING.minDisplayMs;
    expect(await approvals.decide('req-1', 'approve_site', { windowId: 41 })).toEqual({ ok: false, error: 'unknown' });
  });
});
