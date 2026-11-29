// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFullChromeMock, uninstallFullChromeMock } from '../../helpers/chrome-mock-full.js';

describe('background privacy boundaries', () => {
  let chromeMock;
  let background;
  let originalOffsetParent;
  let originalRect;

  beforeAll(async () => {
    chromeMock = installFullChromeMock();
    chromeMock.tabs.query.mockImplementation(async query => query?.active ? [{ id: 17, windowId: 1, url: 'https://new.limova.ai/home', active: true }] : []);
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.resetModules();
    background = await import('../../../src/background.js');
    await new Promise(resolve => setTimeout(resolve, 0));

    originalOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
    originalRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get() { return document.body; }
    });
    HTMLElement.prototype.getBoundingClientRect = () => ({
      left: 10, top: 10, right: 110, bottom: 42,
      width: 100, height: 32, x: 10, y: 10
    });
  });

  afterAll(() => {
    if (originalOffsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', originalOffsetParent);
    HTMLElement.prototype.getBoundingClientRect = originalRect;
    uninstallFullChromeMock();
    delete globalThis.fetch;
  });

  it('diagnoses the external page being used without requiring a Limova tab', async () => {
    chromeMock.tabs.query.mockResolvedValueOnce([{ id: 19, windowId: 1, active: true, url: 'https://calendar.google.com/calendar/' }]);
    chromeMock.tabs.sendMessage.mockResolvedValueOnce({ ok: true, documentReadyState: 'complete' });
    const result = await background.runDiagnostics();
    expect(result.checks.find(check => check.name === 'activePage')).toMatchObject({ status: 'ok' });
    expect(result.checks.find(check => check.name === 'contentScript')).toMatchObject({ status: 'ok' });
    expect(result.probableCause || '').not.toContain('onglet Limova');
  });

  it('keeps fields and selection controls beyond 150 links and 12000 voice characters', async () => {
    document.body.innerHTML = '<main>' + Array.from({ length: 180 }, (_, i) => `<a href="/item-${i}">Section navigation ${i}</a>`).join('') + '<label for="dense">Votre message</label><textarea id="dense"></textarea><label for="calendar">Agenda Anthony</label><input id="calendar" type="checkbox"></main>';
    const result = await background.getFreshVoiceContext();
    expect(result.elementCount).toBeGreaterThan(150);
    expect(result.pageContext.length).toBeGreaterThan(12000);
    expect(result.pageContext).toContain('Votre message');
    expect(result.pageContext).toContain('Agenda Anthony');
  });

  it('maps native and ARIA selection controls once with their state', async () => {
    document.body.innerHTML = '<main><label for="native">Agenda démo</label><input id="native" type="checkbox"><div role="checkbox" tabindex="0" aria-label="Agenda ARIA" aria-checked="true"></div><div role="switch" aria-label="Agenda switch" aria-checked="mixed"></div></main>';
    const context = await background.getPageContext(17);
    expect((context.match(/Agenda ARIA/g) || [])).toHaveLength(1);
    expect(context).toContain('checkbox(div) "Agenda ARIA" ☑ON');
    expect(context).toContain('checkbox(input) "Agenda démo" ☐OFF');
    expect(context).toContain('toggle(div) "Agenda switch"');
  });

  it('keeps a styled transparent native checkbox but rejects a hidden ancestor', async () => {
    document.body.innerHTML = '<main><label for="styled">Agenda stylé</label><input id="styled" type="checkbox" style="opacity:0"><div style="opacity:0"><label for="hidden">Agenda invisible</label><input id="hidden" type="checkbox" style="opacity:0"></div></main>';
    const context = await background.getPageContext(17);
    expect(context).toContain('checkbox(input) "Agenda stylé"');
    expect(context).not.toContain('Agenda invisible');
    expect(document.querySelector('#styled').hasAttribute('data-lid')).toBe(true);
    expect(document.querySelector('#hidden').hasAttribute('data-lid')).toBe(false);
  });

  it('returns ambiguity and missing-target results without a selection side effect', async () => {
    document.body.innerHTML = '<main><label for="one">Anthony Alpha</label><input id="one" type="checkbox"><label for="two">Anthony Beta</label><input id="two" type="checkbox"></main>';
    background.lockTab(17);
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    const ambiguous = await background.handleMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Anthony', checked: true }, sender);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.matches).toHaveLength(2);
    const missing = await background.handleMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Unknown calendar', checked: true }, sender);
    expect(missing.status).toBe('not_found');
    expect(document.querySelector('#one').checked).toBe(false);
    expect(document.querySelector('#two').checked).toBe(false);
  });

  it('selects and verifies a named transparent control in one request', async () => {
    document.body.innerHTML = '<main><label for="styled">Anthony Brignoli</label><input id="styled" type="checkbox" style="opacity:0"></main>';
    background.lockTab(17);
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    await background.handleMessage({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Affiche l’agenda de Anthony Brignoli' }, sender);
    const originalSend = chromeMock.tabs.sendMessage.getMockImplementation();
    chromeMock.tabs.sendMessage.mockImplementation(async (_tabId, request) => {
      if (request.type === 'EXECUTE_ELEMENT_ACTION') {
        document.querySelector('#styled').checked = request.desiredChecked;
        return { ok: true };
      }
      return { ok: true };
    });
    const result = await background.handleMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'agenda de Anthony Brignoli', checked: true }, sender);
    expect(result.ok).toBe(true);
    expect(result.verification.status).toBe('confirmed');
    expect(result.pageContext.length).toBeLessThan(2000);
    const repeated = await background.handleMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Anthony Brignoli', checked: true }, sender);
    expect(repeated.unchanged).toBe(true);
    expect(chromeMock.tabs.sendMessage.mock.calls.filter(([, request]) => request.type === 'EXECUTE_ELEMENT_ACTION')).toHaveLength(1);
    chromeMock.tabs.sendMessage.mockImplementation(originalSend);
  });

  it('uses the whole paused voice request for intent without merging caption bubbles or reusing it after correction', async () => {
    document.body.innerHTML = '<main><label for="calendar">Anthony Brignoli</label><input id="calendar" type="checkbox"></main>';
    background.lockTab(17);
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    const send = request => background.handleMessage(request, sender);
    const { revision } = await send({ type: 'VOICE_TASK_BEGIN' });
    await send({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Affiche mon agenda', utteranceId: 'paused:user:1', final: false,
      taskRevision: revision, taskInstruction: 'Affiche mon agenda puis affiche celui de Anthony Brignoli' });
    await send({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'puis affiche celui de Anthony Brignoli', utteranceId: 'paused:user:2', final: false });
    // Delayed persistence of the earlier bubble must not restore its old intent.
    await send({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Affiche mon agenda', utteranceId: 'paused:user:1', final: false });
    const originalSend = chromeMock.tabs.sendMessage.getMockImplementation();
    chromeMock.tabs.sendMessage.mockImplementation(async (_tabId, request) => {
      if (request.type === 'EXECUTE_ELEMENT_ACTION') document.querySelector('#calendar').checked = request.desiredChecked;
      return { ok: true };
    });
    try {
      expect(await send({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Anthony Brignoli', checked: true, taskRevision: revision })).toMatchObject({ ok: true });
      const { conversationHistory } = await send({ type: 'GET_STATE' });
      expect(conversationHistory.filter(item => item.voiceUtteranceId?.startsWith('paused:')).map(item => item.content)).toEqual([
        'Affiche mon agenda', 'puis affiche celui de Anthony Brignoli'
      ]);
      await send({ type: 'VOICE_TASK_UPDATE', revision: revision + 1 });
      await send({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Analyse la page', utteranceId: 'paused:user:3', final: false });
      document.querySelector('#calendar').checked = false;
      expect(await send({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Anthony Brignoli', checked: true, taskRevision: revision + 1 })).toMatchObject({ ok: false, clarificationRequired: true });
      expect(document.querySelector('#calendar').checked).toBe(false);
    } finally { chromeMock.tabs.sendMessage.mockImplementation(originalSend); }
  });

  it('does not turn a request to analyse into a selection', async () => {
    document.body.innerHTML = '<main><label for="styled">Anthony Brignoli</label><input id="styled" type="checkbox" style="opacity:0"></main>';
    background.lockTab(17);
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    await background.handleMessage({ type: 'VOICE_TRANSCRIPT', role: 'user', text: 'Analyse les informations sur Anthony Brignoli' }, sender);
    const result = await background.handleMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: 'Anthony Brignoli', checked: true }, sender);
    expect(result.ok).toBe(false);
    expect(result.clarificationRequired).toBe(true);
    expect(document.querySelector('#styled').checked).toBe(false);
  });

  it('allows explicit reversible selection but keeps sensitive choices gated', () => {
    const control = { type: 'checkbox', text: 'Agenda démo', checked: false };
    expect(background.classifyActionRisk(control, { explicitRequest: true }).level).toBe('low');
    expect(background.classifyActionRisk(control).level).toBe('sensitive');
    for (const change of [{ inForm: true }, { disabled: true }, { text: 'Accepter les conditions' }, { text: 'Autoriser le partage' }]) {
      expect(background.classifyActionRisk({ ...control, ...change }, { explicitRequest: true }).level).toBe('sensitive');
    }
  });

  it('requires observed postconditions instead of treating a page read as proof', async () => {
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    background.lockTab(17);
    const missing = await background.handleMessage({ type: 'VOICE_CONTEXT_REQUEST', toolName: 'verify_expected_result', conditions: [{ kind: 'text_present', text: 'IMPOSSIBLE_STATE' }] }, sender);
    expect(missing.ok).toBe(false);
    expect(missing.verification.status).toBe('not_confirmed');
    const empty = await background.handleMessage({ type: 'VOICE_CONTEXT_REQUEST', toolName: 'verify_expected_result' }, sender);
    expect(empty.verification.status).toBe('unverified');
    const found = await background.handleMessage({ type: 'VOICE_CONTEXT_REQUEST', toolName: 'verify_expected_result', expectation: 'La page Documents est affichée', conditions: [{ kind: 'text_present', text: 'Documents' }] }, sender);
    expect(found.verification.status).toBe('confirmed');
  });

  it('does not choose between two identically named selection controls', async () => {
    document.body.innerHTML = '<main><div role="checkbox" aria-label="Agenda démo" aria-checked="true"></div><div role="checkbox" aria-label="Agenda démo" aria-checked="false"></div></main>';
    background.lockTab(17);
    await background.getPageContext(17);
    const elementId = Number(document.querySelector('[data-lid]').getAttribute('data-lid'));
    const sender = { id: chromeMock.runtime.id, url: chromeMock.runtime.getURL('src/sidebar/sidebar.html') };
    const result = await background.handleMessage({ type: 'VOICE_CONTROL_STATE_REQUEST', elementId, checked: true, targetLabel: 'Agenda démo' }, sender);
    expect(result.ok).toBe(false);
    expect(result.clarificationRequired).toBe(true);
    const proof = await background.handleMessage({ type: 'VOICE_CONTEXT_REQUEST', toolName: 'verify_expected_result', conditions: [{ kind: 'control_checked', targetLabel: 'Agenda démo', checked: true }] }, sender);
    expect(proof.verification.status).toBe('not_confirmed');
  });

  beforeEach(async () => {
    background.handleResetSession();
    await chromeMock.storage.local.set({
      limova_ai_processing_consent_v1: true,
      charly_auth_session_v1: { token: 'test-charly-session-token-value', expiresAt: Date.now() + 60_000 }
    });
    document.head.innerHTML = '<title>Compte john.doe@example.com</title>';
    document.body.innerHTML = `
      <nav><a href="/documents/123456?token=url-secret">Documents</a></nav>
      <main>
        <h1>Bienvenue john.doe@example.com</h1>
        <form>
          <label for="email">Email</label>
          <input id="email" name="email" value="john.doe@example.com">
          <label for="password">Mot de passe</label>
          <input id="password" name="password" type="password" value="super-secret-password">
          <button type="submit">Sauvegarder</button>
        </form>
        <a href="https://third.example/private/john?secret=yes">Service externe</a>
        <div role="alert">Erreur pour john.doe@example.com au +33 6 12 34 56 78 avec eyJabcdefghijk.abcdefghijk.abcdefghijk</div>
      </main>
    `;
    window.history.replaceState({}, '', '/documents/123456?token=url-secret#private');
    Object.defineProperty(performance, 'getEntriesByType', {
      configurable: true,
      value: vi.fn(() => [
        {
          name: `${window.location.origin}/api/users/123456?token=network-secret`,
          initiatorType: 'fetch', responseStatus: 200, duration: 12.4
        },
        {
          name: 'https://third.example/private/john?email=john.doe@example.com',
          initiatorType: 'script', responseStatus: 204, duration: 42
        }
      ])
    });
    chromeMock.scripting.executeScript.mockImplementation(async ({ func, args = [] }) => [
      { result: await func(...args) }
    ]);
  });

  it('recaptures and locks a fresh Limova DOM map for voice even after session reset', async () => {
    chromeMock.tabs.query.mockResolvedValueOnce([{ id: 7, active: true, url: 'https://new.limova.ai/documents/123456' }]);

    const result = await background.getFreshVoiceContext();

    expect(result).toMatchObject({ ok: true, contextVersion: 1 });
    expect(result.elementCount).toBeGreaterThan(0);
    expect(result.pageContext).toContain('Bienvenue [email]');
    expect(result.pageContext).toContain('fetch /api/users/:id');
    expect(result.pageContext).not.toContain('super-secret-password');
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'SESSION_STATE', active: true });
  });

  it('reads the site in front for voice, not the Limova tab behind it', async () => {
    chromeMock.tabs.query.mockResolvedValueOnce([{ id: 8, active: true, url: 'https://www.lemonde.fr/societe/live/' }]);

    const result = await background.getFreshVoiceContext();

    expect(result).toMatchObject({ ok: true });
    expect(chromeMock.tabs.query).toHaveBeenLastCalledWith({ active: true, lastFocusedWindow: true });
    expect(chromeMock.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 8 } }));
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(8, { type: 'SESSION_STATE', active: true });
  });

  it('captures only a prepared Limova viewport and always removes privacy overlays', async () => {
    chromeMock.tabs.get.mockResolvedValueOnce({ id: 7, windowId: 3, active: true, url: 'https://new.limova.ai/home' });
    chromeMock.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.type === 'PREPARE_VISUAL_CAPTURE') return { ok: true, maskedCount: 2, markerCount: 4 };
      if (message.type === 'CLEAR_VISUAL_CAPTURE') return { ok: true };
      return undefined;
    });
    chromeMock.tabs.captureVisibleTab.mockResolvedValueOnce('data:image/jpeg;base64,QUJDRA==');

    const capture = await background.capturePageAnalysis(7);

    expect(capture).toEqual({ mimeType: 'image/jpeg', data: 'QUJDRA==' });
    expect(chromeMock.tabs.captureVisibleTab).toHaveBeenCalledWith(3, { format: 'jpeg', quality: 55 });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'CLEAR_VISUAL_CAPTURE' });
    chromeMock.tabs.sendMessage.mockResolvedValue(undefined);
  });

  it('reads the article on another site, masks identifiers and ignores a form styled as an overlay', async () => {
    const defaultRect = HTMLElement.prototype.getBoundingClientRect;
    // Like Le Monde's live comment form: "--overlay" in its class, laid out in the page, below the fold.
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (!this.dataset.rect) return defaultRect.call(this);
      const [left, top, width, height] = this.dataset.rect.split(',').map(Number);
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
    };
    document.body.innerHTML = `
      <main>
        <h1>En direct, manifestations du 17 octobre</h1>
        <p>La justice suspend l’interdiction. Contact presse : john.doe@example.com</p>
        <p data-rect="10,2000,600,40">Un cortège validé de Bastille à Nation samedi.</p>
        <div class="form__container-live--overlay" data-rect="230,1600,560,130">
          <textarea placeholder="Ecrivez votre message ici"></textarea>
        </div>
      </main>
    `;

    try {
      const context = await background.getPageContext(7);

      expect(context).toContain('Surface active: page entière');
      expect(context).toContain('[contenu à l’écran]\n  h1: En direct, manifestations du 17 octobre');
      expect(context).toContain('La justice suspend l’interdiction. Contact presse : [email]');
      expect(context).toContain('[suite de la page, plus bas]\n  Un cortège validé de Bastille à Nation samedi.');
      expect(context).not.toContain('john.doe@example.com');
    } finally {
      HTMLElement.prototype.getBoundingClientRect = defaultRect;
    }
  });

  it('names the external site and does not treat a Drupal page wrapper as a modal', async () => {
    document.body.innerHTML = `
      <div class="dialog-off-canvas-main-canvas">
        <header><a href="/fr/nous-contacter">Nous contacter</a></header>
        <main>
          <h2>Trouver un guichet</h2>
          <input type="text" aria-label="Renseigner votre code postal">
        </main>
      </div>
    `;

    const context = await background.getPageContext(7);

    expect(context.split('\n')[0]).toMatch(/^Site: .+ — site externe, ce n’est pas Limova$/);
    expect(context).toContain('Surface active: page entière');
    expect(context).not.toContain('[modal]');
    expect(context).toMatch(/\[header\]\n {2}\[\d+\] clickable\(a\) "Nous contacter"/);
  });

  it('keeps the whole page when a mini video player or a consent iframe is layered on top', async () => {
    const defaultRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (!this.dataset.rect) return defaultRect.call(this);
      const [left, top, width, height] = this.dataset.rect.split(',').map(Number);
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
    };
    // Le Figaro: the article video sticks to the bottom-right corner while scrolling.
    document.body.innerHTML = `
      <main>
        <h1>Gérald Darmanin partage les premières images des prisons préfabriquées</h1>
        <a href="/actualite-france/suite">Lire la suite</a>
        <div style="position: fixed; z-index: 100" data-rect="1056,650,328,185">
          <div class="jw-overlays jw-reset" style="position: absolute" data-rect="1056,650,328,185"><button>Lecture</button></div>
        </div>
      </main>
      <iframe title="Publicité" style="position: fixed; z-index: 2147483647" data-rect="0,0,1024,768"></iframe>
    `;

    try {
      const context = await background.getPageContext(7);

      expect(context).toContain('Surface active: page entière');
      expect(context).toContain('"Lire la suite"');
    } finally {
      HTMLElement.prototype.getBoundingClientRect = defaultRect;
    }
  });

  it('returns useful DOM and network structure without secrets or direct identifiers', async () => {
    const context = await background.getPageContext(7);
    expect(context).toContain('input(password) "Mot de passe"');
    expect(context).toContain('= [filled] [sensitive]');
    expect(context).toContain('/documents/:id');
    expect(context).toContain('fetch /api/users/:id status:200 12ms');
    expect(context).toContain('script https://third.example status:204 42ms');
    expect(context).toContain('[email]');
    expect(context).toContain('[phone]');
    expect(context).toContain('[token]');

    expect(context).not.toContain('super-secret-password');
    expect(context).not.toContain('john.doe@example.com');
    expect(context).not.toContain('url-secret');
    expect(context).not.toContain('network-secret');
    expect(context).not.toContain('/private/john');
    expect(context).not.toContain('eyJabcdefghijk');
  });

  it('strips query strings, fragments and identifier-like path segments from URLs', () => {
    expect(background.privacySafeUrl('https://new.limova.ai/documents/123456?token=x#secret'))
      .toBe('https://new.limova.ai/documents/:id');
    expect(background.analyticsSafePath('https://new.limova.ai/workspaces/550e8400-e29b-41d4-a716-446655440000/settings'))
      .toBe('/workspaces/:id/settings');
  });

  it('redacts secrets and identifiers from diagnostic logs', () => {
    const sanitized = background.sanitizeDiagnostic(
      'Bearer abc.def.ghi email john@example.com phone +33612345678 https://api.test/path?token=secret api_key=abcd'
    );
    expect(sanitized).toContain('Bearer [redacted]');
    expect(sanitized).toContain('[email-redacted]');
    expect(sanitized).toContain('[phone-redacted]');
    expect(sanitized).toContain('https://api.test/path');
    expect(sanitized).toContain('api_key=[redacted]');
    expect(sanitized).not.toContain('john@example.com');
    expect(sanitized).not.toContain('token=secret');
  });

  it('classifies safe internal links and ordinary visible controls as low risk', () => {
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Ouvrir les documents', hrefPath: '/documents', external: false, inForm: false
    }).level).toBe('low');
    for (const element of [
      { type: 'clickable', text: 'Sauvegarder', inForm: true },
      { type: 'clickable', text: 'Supprimer', hrefPath: '/delete' },
      { type: 'clickable', text: 'Service externe', external: true },
      { type: 'clickable', text: 'Déconnecter Google Drive', buttonType: 'button', inForm: false },
      { type: 'clickable', text: 'Autoriser Google Drive', buttonType: 'button', inForm: false }
    ]) {
      expect(background.classifyActionRisk(element).level).toBe('sensitive');
    }
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Afficher', buttonType: 'button', inForm: false, external: false
    })).toMatchObject({ level: 'low', reason: 'visible_control' });
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Étape suivante', buttonType: 'button', inForm: true, external: false
    })).toMatchObject({ level: 'low', reason: 'visible_control' });
  });

  it('opens a link to another site only on an explicit request', () => {
    for (const element of [
      { type: 'clickable', text: 'https://www.instagram.com/p/abc', external: true, inForm: false },
      { type: 'clickable', text: 'Limova — Assistants IA pour les entreprises', external: true, inForm: false },
      { type: 'clickable', text: 'Continuer vers le paiement', external: true, inForm: true },
      { type: 'clickable', text: 'Payer maintenant', external: true, inForm: false }
    ]) {
      expect(background.classifyActionRisk(element)).toMatchObject({ level: 'sensitive', reason: 'external_action' });
      expect(background.classifyActionRisk(element, { explicitRequest: true, strictExplicitRequest: false }))
        .toMatchObject({ level: 'low', reason: 'explicit_external_navigation' });
    }
    expect(background.classifyActionRisk(
      { type: 'clickable', text: 'Voir la page', external: true, disabled: true },
      { explicitRequest: true }
    ).level).toBe('sensitive');
  });

  it('requires a strictly explicit request for a consequential control', () => {
    const deleteButton = { type: 'clickable', text: 'Supprimer le brouillon', buttonType: 'button', inForm: false };
    expect(background.classifyActionRisk(deleteButton, { explicitRequest: true, strictExplicitRequest: false }).level)
      .toBe('sensitive');
    expect(background.classifyActionRisk(deleteButton, { explicitRequest: true }))
      .toMatchObject({ level: 'low', reason: 'explicit_consequential_control' });
  });

  it('understands natural spoken requests and short confirmations, not questions', () => {
    const link = { type: 'clickable', text: 'Amazon.fr : livres, DVD, jeux vidéo', external: true, inForm: false };
    const strict = (message, { assistantText = '', tool = false } = {}) => background.isStrictExplicitRequest(
      background.resolveActionIntent(message, link, assistantText),
      { toolExplicitRequest: tool, toolTargetMatched: tool, userMessage: message }
    );
    for (const message of ['Montre-moi le site Amazon', 'Emmène-moi sur Amazon', 'Je veux voir Amazon', 'Accède à Amazon', 'Rends-toi sur Amazon']) {
      expect(strict(message), message).toBe(true);
    }
    // Spoken, the voice tool names the exact link.
    for (const message of ['Vas-y montre-moi', 'Affiche le deuxième résultat', 'Oui vas-y', 'ok go']) {
      expect(strict(message, { tool: true }), message).toBe(true);
    }
    // Written, a short yes confirms the link Charly has just proposed.
    const proposal = 'Voulez-vous que je clique sur « Amazon.fr » ?';
    for (const message of ['Oui', 'Oui vas-y', 'Oui clique', 'ok go']) {
      expect(strict(message, { assistantText: proposal }), message).toBe(true);
      expect(strict(message), `${message} sans proposition`).toBe(false);
    }
    // Written questions or a bare "clique" never open the link.
    for (const message of ['C’est quoi ce lien ?', 'Il mène où ce lien ?', 'clique']) {
      expect(strict(message), message).toBe(false);
    }
    // Spoken, the link opens on the matched voice tool target alone, even with
    // a late or garbled transcript (explicitRequest, not the strict check).
    expect(background.classifyActionRisk(link, { explicitRequest: true, strictExplicitRequest: false }))
      .toMatchObject({ level: 'low', reason: 'explicit_external_navigation' });
  });

  it('recognises send and submit buttons of any site', () => {
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Envoyer' })).toBe(true);
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Valider', buttonType: 'submit' })).toBe(true);
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Publier le commentaire' })).toBe(true);
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Envoyer', disabled: true })).toBe(false);
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Ajouter une pièce jointe' })).toBe(false);
    expect(background.isSendLikeControl({ type: 'clickable', text: 'Envoi gratuit dès 50 €', external: true })).toBe(false);
  });

  it('allows only the preparatory connection step outside forms', () => {
    for (const text of ['Connecter Google Drive', 'Reconnecter HubSpot', 'Configurer cette intégration']) {
      expect(background.classifyActionRisk({
        type: 'clickable', text, buttonType: 'button', inForm: false, external: false
      })).toMatchObject({ level: 'low', reason: 'connection_setup' });
    }
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Connecter Google Drive', buttonType: 'submit', inForm: true
    }).level).toBe('sensitive');
  });

  it('allows harmless visible controls autonomously and consequential ones only when explicitly requested', () => {
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Gmail', tag: 'div', inForm: false, external: false
    })).toMatchObject({ level: 'low', reason: 'visible_control' });
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Supprimer Gmail', tag: 'div', inForm: false, external: false
    }).level).toBe('sensitive');
    expect(background.classifyActionRisk({
      type: 'clickable', text: 'Supprimer Gmail', tag: 'div', inForm: false, external: false
    }, { explicitRequest: true })).toMatchObject({ level: 'low', reason: 'explicit_consequential_control' });
  });

  it('allows message sending only for the exact send target and an explicit send request', () => {
    const sendButton = {
      type: 'clickable', text: 'Envoyer le message', actionKind: 'message_send', inForm: false, external: false
    };
    expect(background.classifyActionRisk(sendButton, {
      explicitRequest: true,
      userMessage: 'Envoie le message'
    })).toMatchObject({ level: 'low', reason: 'explicit_message_send' });
    expect(background.classifyActionRisk(sendButton, {
      explicitRequest: true,
      userMessage: 'Clique quelque part'
    }).level).toBe('sensitive');
  });

  it('extracts the exact action label and integration name from a Limova tile', async () => {
    document.body.innerHTML = `
      <main>
        <div tabindex="0" class="integration-card">
          <div><img alt="Gmail"><h3>Gmail</h3><p>Connectez votre compte Gmail</p></div>
          <div><span>Connecter Gmail</span></div>
        </div>
      </main>
    `;

    const context = await background.getPageContext(7);

    expect(context).toContain('clickable(div) "Connecter Gmail"');
    expect(context).toContain('in:"Gmail"');
  });

  it('reconstructs a connection button purpose when the visible label is only the integration name', async () => {
    document.body.innerHTML = `
      <main>
        <article class="integration-card">
          <h3>Gmail</h3>
          <p>Connectez votre compte pour continuer</p>
          <div class="cursor-pointer" data-testid="connect-gmail"><span>Gmail</span></div>
        </article>
      </main>
    `;

    const context = await background.getPageContext(7);

    expect(context).toContain('clickable(div) "Connecter Gmail"');
    expect(context).toContain('in:"Gmail"');
    expect(context).not.toContain('data-testid');
  });

  it('keeps repeated generic buttons distinct by their surrounding card', async () => {
    document.body.innerHTML = `
      <main>
        <article class="integration-card"><h3>Gmail</h3><button>Ouvrir</button></article>
        <article class="integration-card"><h3>HubSpot</h3><button>Ouvrir</button></article>
      </main>
    `;

    const context = await background.getPageContext(7);

    expect(context.match(/clickable\(button\) "Ouvrir"/g)).toHaveLength(2);
    expect(context).toContain('in:"Gmail"');
    expect(context).toContain('in:"HubSpot"');
  });

  it('rejects invented element IDs and remaps a stale command only when unambiguous', () => {
    const original = new Map([[88, {
      type: 'input', text: 'Rechercher des intégrations', zone: 'main', section: 'Catalogue', inputType: 'search'
    }]]);
    const current = new Map([[4, {
      type: 'input', text: 'Rechercher des intégrations', zone: 'main', section: 'Catalogue', inputType: 'search'
    }]]);

    expect(background.resolveElementCommand(99, 5, original, 'highlight', 6, current)).toBeNull();
    expect(background.resolveElementCommand(88, 5, original, 'highlight', 6, current))
      .toEqual({ id: 4, contextVersion: 6 });

    current.set(7, { ...current.get(4) });
    expect(background.resolveElementCommand(88, 5, original, 'highlight', 6, current)).toBeNull();
  });

  it('uses the remote published revision for the live voice agent', async () => {
    chromeMock.tabs.query.mockResolvedValue([{ id: 7, active: true, url: 'https://new.limova.ai/integrations' }]);
    chromeMock.scripting.executeScript.mockResolvedValueOnce([{ result: { ok: true, status: 200, data: { accessToken: 'valid-access-token-for-tests-123', expiresIn: 300 } } }]);
    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ revision: 'kb_test_42', results: [{
        id: 'article-gmail', title: 'Connecter Gmail', source: 'connecter-gmail', content: 'Ouvrez les intégrations puis cliquez sur Gmail.',
        actionHints: [{ order: 1, action: 'click', path: '/integrations', label: 'Connecter Gmail', target: { role: 'button', testId: 'connect-gmail', section: 'Gmail' }, expected: { path: '/integrations/accounts', network: ['POST /api/connect status:200'] } }]
      }] })
    });
    const result = await background.searchVoiceKnowledge('Comment connecter Gmail à Limova ?');
    expect(result.ok).toBe(true);
    expect(result.knowledge).toContain('Gmail');
    expect(result.knowledge).toContain('Ouvrez les intégrations');
    expect(result.knowledge).toContain('Empreintes d’action démontrées');
    expect(result.knowledge).toContain('test-id=connect-gmail');
    expect(result.knowledge).toContain('Page attendue : /integrations/accounts');
    expect(result.knowledge.length).toBeLessThanOrEqual(6_000);
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/knowledge/search'), expect.objectContaining({ method: 'POST' }));
  });

  it('does not resurrect retired embedded knowledge when the Studio is unavailable', async () => {
    chromeMock.tabs.query.mockResolvedValue([{ id: 7, active: true, url: 'https://new.limova.ai/integrations' }]);
    chromeMock.scripting.executeScript.mockResolvedValueOnce([{ result: { ok: true, status: 200, data: { accessToken: 'valid-access-token-for-fallback-123', expiresIn: 300 } } }]);
    globalThis.fetch.mockRejectedValueOnce(new Error('studio unavailable'));
    const result = await background.searchVoiceKnowledge('Comment connecter Gmail à Limova ?');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('momentanément indisponible');
    expect(result.failureCode).toBe('knowledge_unavailable');
    expect(result).not.toHaveProperty('knowledge');
  });

  it('distinguishes a working search with no relevant article from an outage', async () => {
    globalThis.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ revision: 'kb_empty', results: [] }) });
    const result = await background.searchVoiceKnowledge('Sujet sans documentation correspondante');
    expect(result).toMatchObject({ ok: false, status: 'not_found', failureCode: 'no_relevant_article' });
    expect(result.error).toContain('Aucun article pertinent');
  });
});
