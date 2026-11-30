// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installChromeMock, uninstallChromeMock } from '../../helpers/chrome-mock.js';
import { loadSidebarScript } from '../../helpers/load-script.js';

// DEL-2348: the device's approval window for « Limova ». It lives in the extension
// (never in a page a site can script), writes page texts as text only, has « Refuser »
// focused, refuses on Escape, never approves on Return, and counts « Autoriser » only
// after its minimum display time.

const NOW = 1_795_680_000_000;
const DETAILS = overrides => ({
  id: 'req-1',
  kind: 'action',
  productId: 'limova',
  productLabel: 'Limova',
  productColor: '#F15A24',
  domain: 'www.seloger.com',
  reason: 'send',
  steps: [
    { action: 'fill', target: 'Message', value: 'Bonjour, <b>toujours dispo</b> ?', key: '', files: 0 },
    { action: 'click', target: 'Envoyer', value: '', key: '', files: 0 }
  ],
  expires_at: NOW + 90_000,
  allow_after: NOW + 600,
  min_display_ms: 600,
  ...overrides
});

function mount() {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../../src/team/approval.html'), 'utf8');
  document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)[1].replace(/<script\b[\s\S]*?<\/script>/g, '');
}

describe('« Limova » approval window', () => {
  let chromeMock;
  let details;
  let decideAnswer;
  // Each test loads the window's script again: its document listeners go with the test.
  let added;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
    chromeMock = installChromeMock({ lang: 'fr-FR' });
    Object.defineProperty(navigator, 'language', { value: 'fr-FR', configurable: true });
    history.replaceState(null, '', '/src/team/approval.html?id=req-1');
    details = DETAILS();
    decideAnswer = message => (message.decision === 'deny' || Date.now() >= details.allow_after ? { ok: true } : { ok: false, error: 'too_early' });
    chromeMock.runtime.sendMessage = vi.fn(async message => {
      if (message.type === 'TEAM_APPROVAL_GET') return message.id === 'req-1' ? { ok: true, details } : { ok: false };
      if (message.type === 'TEAM_APPROVAL_DECIDE') return decideAnswer(message);
      return { ok: true };
    });
    window.close = vi.fn();
    added = [];
    const addListener = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((...args) => {
      added.push([document, args]);
      addListener(...args);
    });
    const addWindowListener = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((...args) => {
      added.push([window, args]);
      addWindowListener(...args);
    });
    mount();
    loadSidebarScript('src/sidebar/i18n.js');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [target, args] of added) target.removeEventListener(...args);
    vi.useRealTimers();
    uninstallChromeMock();
  });

  async function open() {
    loadSidebarScript('src/team/approval.js');
    await vi.advanceTimersByTimeAsync(0);
  }

  const decisions = () => chromeMock.runtime.sendMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'TEAM_APPROVAL_DECIDE');
  const press = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('says what will happen, in plain words, with page texts as text only', async () => {
    await open();
    expect(document.getElementById('title').textContent).toBe('Limova veut agir sur www.seloger.com');
    expect(document.getElementById('reason').textContent).toBe('Ça envoie quelque chose en ton nom.');
    const label = item => [...item.childNodes].filter(node => node.nodeName !== 'PRE').map(node => node.textContent).join('');
    const steps = [...document.querySelectorAll('#steps li')].map(label);
    expect(steps).toEqual(['Écrire dans « Message » :', 'Cliquer sur « Envoyer »']);
    expect(document.querySelector('#steps li pre.typed').textContent).toBe('Bonjour, <b>toujours dispo</b> ?');
    expect(document.querySelector('#steps b')).toBeNull();
    expect(document.getElementById('countdown').textContent).toBe('Sans réponse dans 90 s, Limova n’agira pas.');
  });

  it('« Refuser » has the focus; Return never approves, whatever has the focus', async () => {
    await open();
    expect(document.activeElement.id).toBe('deny');
    press('Enter');
    await vi.advanceTimersByTimeAsync(1000);
    document.getElementById('approve').focus();
    press('Enter');
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions()).toEqual([]);
  });

  it('Escape refuses at once', async () => {
    await open();
    press('Escape');
    await vi.advanceTimersByTimeAsync(200);
    expect(decisions()).toEqual([{ type: 'TEAM_APPROVAL_DECIDE', id: 'req-1', decision: 'deny' }]);
    expect(window.close).toHaveBeenCalled();
  });

  it('« Autoriser » counts only after the minimum display time', async () => {
    await open();
    const approve = document.getElementById('approve');
    expect(approve.disabled).toBe(true);
    approve.disabled = false;
    approve.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions()).toEqual([]);
    approve.disabled = true;
    await vi.advanceTimersByTimeAsync(600);
    expect(approve.disabled).toBe(false);
    approve.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(decisions()).toEqual([{ type: 'TEAM_APPROVAL_DECIDE', id: 'req-1', decision: 'approve' }]);
    expect(window.close).toHaveBeenCalled();
  });

  it('a request that is gone shows « plus valable » and cannot be approved', async () => {
    history.replaceState(null, '', '/src/team/approval.html?id=req-9');
    await open();
    expect(document.getElementById('title').textContent).toBe('Cette demande n’est plus valable.');
    expect(document.getElementById('approve').hidden).toBe(true);
  });

  it('the tab request names the tab’s site, and the window follows the language (EN, ES)', async () => {
    details = DETAILS({ kind: 'request_tab', domain: 'www.seloger.com', reason: null, steps: [], explanation: 'Compare listings' });
    await globalThis.setLang('en');
    await open();
    expect(document.getElementById('title').textContent).toBe('Limova wants to use your www.seloger.com tab');
    // The model's words are shown as the agent's, never as Limova's own.
    expect(document.getElementById('reason').textContent).toBe('According to the agent: Compare listings');
    expect(document.getElementById('approve').textContent).toBe('Allow');
    for (const lang of ['fr', 'en', 'es']) {
      await globalThis.setLang(lang);
      for (const key of ['approvalAllow', 'approvalDeny', 'approvalTitleAction', 'approvalTitleTab', 'approvalTitleTabSite', 'approvalCountdown', 'approvalExpired', 'approvalStep_fill', 'approvalStep_click', 'approvalStep_key', 'approvalStep_other', 'approvalTryAgain', 'approvalReason_send', 'approvalReason_pay', 'approvalReason_delete']) {
        expect(globalThis.t(key)).not.toBe(key);
      }
    }
  });

  it('names the page it will open or the move it will make, when Limova asks before a page (DEL-2348 needs_approval)', async () => {
    details = DETAILS({
      reason: null,
      steps: [
        { action: 'open', target: 'https://www.seloger.com/annonces', value: '', key: '', files: 0 },
        { action: 'navigate', target: 'https://www.seloger.com/favoris', value: '', key: '', files: 0 },
        { action: 'back', target: '', value: '', key: '', files: 0 }
      ]
    });
    await open();
    expect([...document.querySelectorAll('#steps li')].map(item => item.textContent)).toEqual([
      'Ouvrir « https://www.seloger.com/annonces »',
      'Aller sur « https://www.seloger.com/favoris »',
      'Revenir à la page précédente'
    ]);
    for (const lang of ['fr', 'en', 'es']) {
      await globalThis.setLang(lang);
      for (const key of ['approvalStep_open', 'approvalStep_navigate', 'approvalStep_back', 'approvalStep_forward', 'approvalStep_reload']) {
        expect(globalThis.t(key)).not.toBe(key);
      }
    }
  });

  it('names an action it has no words for as such, never as a click', async () => {
    details = DETAILS({ reason: null, steps: [{ action: 'submit_later', target: 'Commande', value: '', key: '', files: 0 }] });
    await open();
    expect(document.querySelector('#steps li').textContent).toBe('Agir sur « Commande »');
  });

  it('shows the whole text that will be typed, line breaks included', async () => {
    const message = `Bonjour,\n${'je suis toujours intéressé. '.repeat(180)}`.slice(0, 5000);
    details = DETAILS({ steps: [{ action: 'fill', target: 'Message', value: message, key: '', files: 0 }] });
    await open();
    expect(document.querySelector('#steps pre.typed')?.textContent).toBe(message);
  });

  it('a page text that looks like a placeholder is shown as is, each page text in its own isolated span', async () => {
    details = DETAILS({ steps: [
      { action: 'click', target: '{value}', value: '', key: '', files: 0 },
      { action: 'select', target: 'Pays', value: '{target} {count}', key: '', files: 0 }
    ] });
    await open();
    const steps = [...document.querySelectorAll('#steps li')].map(item => item.textContent);
    expect(steps).toEqual(['Cliquer sur « {value} »', 'Choisir « {target} {count} » dans « Pays »']);
    expect([...document.querySelectorAll('#steps li:first-child bdi')].map(item => item.textContent)).toEqual(['{value}']);
    expect([...document.querySelectorAll('#title bdi')].map(item => item.textContent)).toEqual(['Limova', 'www.seloger.com']);
  });

  it('never closes itself on expiry: it says so and cannot be approved, the service worker answers « no answer »', async () => {
    details = DETAILS({ expires_at: NOW + 3_000 });
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(document.getElementById('countdown').textContent).toBe('Cette demande n’est plus valable.');
    expect(document.getElementById('approve').disabled).toBe(true);
    expect(window.close).not.toHaveBeenCalled();
    expect(decisions()).toEqual([]);
  });

  it('« Autoriser » waits for the focus to come back, then for the minimum time again', async () => {
    await open();
    const approve = document.getElementById('approve');
    await vi.advanceTimersByTimeAsync(600);
    expect(approve.disabled).toBe(false);
    window.dispatchEvent(new Event('blur'));
    expect(approve.disabled).toBe(true);
    approve.disabled = false;
    approve.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions()).toEqual([]);
    approve.disabled = true;
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(599);
    expect(approve.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(approve.disabled).toBe(false);
    approve.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(decisions()).toEqual([{ type: 'TEAM_APPROVAL_DECIDE', id: 'req-1', decision: 'approve' }]);
  });

  it('an « Autoriser » the service worker no longer knows says the request is gone; one it finds too early stays open', async () => {
    await open();
    const approve = document.getElementById('approve');
    await vi.advanceTimersByTimeAsync(600);
    decideAnswer = () => ({ ok: false, error: 'not_focused' });
    expect(document.getElementById('notice').hidden).toBe(true);
    approve.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(approve.hidden).toBe(false);
    expect(window.close).not.toHaveBeenCalled();
    // The person learns why nothing happened.
    expect(document.getElementById('notice').hidden).toBe(false);
    expect(document.getElementById('notice').textContent).toBe('Attends un instant, puis clique à nouveau sur « Autoriser ».');
    decideAnswer = () => ({ ok: false });
    approve.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(document.getElementById('title').textContent).toBe('Cette demande n’est plus valable.');
    expect(approve.hidden).toBe(true);
  });

  it('asks to confirm a higher level like the Mac\'s consent card: Chrome row, payments refused, risks, « Annuler » focused', async () => {
    details = DETAILS({ kind: 'autonomy', level: 'full_access', domain: '', reason: null, steps: undefined });
    await open();
    expect(document.getElementById('title').textContent).toBe('Activer l’accès complet ?');
    expect(document.getElementById('reason').textContent).toBe('Limova pourra agir dans ce Chrome sans te demander ton accord. Cela inclut notamment :');
    const consent = document.getElementById('consent');
    expect(consent.hidden).toBe(false);
    expect(consent.querySelector('.row strong').textContent).toBe('Ton navigateur');
    expect(consent.textContent).toContain('Ouvrir des sites, remplir des formulaires, envoyer et publier');
    expect(consent.textContent).toContain('Les paiements restent refusés.');
    expect(consent.textContent).toContain('page piégée');
    expect(document.getElementById('steps').hidden).toBe(true);
    expect(document.getElementById('approve').textContent).toBe('Confirmer');
    expect(document.getElementById('deny').textContent).toBe('Annuler');
    expect(document.activeElement.id).toBe('deny');
    expect(document.getElementById('countdown').textContent).toBe('Sans réponse dans 90 s, rien ne change.');
  });

  it('says « Lancer la recherche » for Enter in a search field, with the text typed', async () => {
    details = DETAILS({ reason: null, steps: [
      { action: 'fill', target: 'Rechercher sur Wikipédia', value: 'tour Eiffel', key: '', files: 0 },
      { action: 'search', target: 'Rechercher sur Wikipédia', value: 'tour Eiffel', key: 'Enter', files: 0 }
    ] });
    await open();
    const label = item => [...item.childNodes].filter(node => node.nodeName !== 'PRE').map(node => node.textContent).join('');
    expect([...document.querySelectorAll('#steps li')].map(label)).toEqual(['Écrire dans « Rechercher sur Wikipédia » :', 'Lancer la recherche « tour Eiffel »']);
    expect(document.getElementById('reason').hidden).toBe(true);
  });
  it('offers « Autoriser pour ce site pendant cette tâche » only when the request does, armed like « Autoriser »', async () => {
    details = DETAILS({ reason: null, site_grant: true, domain: 'www.doctolib.fr' });
    await open();
    const site = document.getElementById('approveSite');
    expect(site.hidden).toBe(false);
    expect(site.textContent).toBe('Autoriser pour www.doctolib.fr pendant cette tâche');
    expect(site.disabled).toBe(true);
    expect(document.activeElement.id).toBe('deny');
    await vi.advanceTimersByTimeAsync(600);
    expect(site.disabled).toBe(false);
    site.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(decisions()).toEqual([{ type: 'TEAM_APPROVAL_DECIDE', id: 'req-1', decision: 'approve_site' }]);
  });

  it('hides the site choice when the request does not offer it, and says when a grant is already active', async () => {
    details = DETAILS({ granted_site: 'doctolib.fr' });
    await open();
    expect(document.getElementById('approveSite').hidden).toBe(true);
    expect(document.getElementById('granted').hidden).toBe(false);
    expect(document.getElementById('granted').textContent).toBe('Accordé pour doctolib.fr jusqu’à la fin de la tâche, sauf ce qui demande toujours ton accord.');
  });
});
