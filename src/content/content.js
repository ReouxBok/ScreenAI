/**
 * Limova AI - Content Script
 * Handles: page context extraction, modal detection, element highlighting,
 *          and DOM context extraction.
 */

let trainingCaptureActive = false;
let assistantSessionActive = false;
let assistantInteractionCaptureActive = false;
let assistantScrollTimer = null;
let suppressAssistantScrollUntil = 0;
const VISUAL_CAPTURE_OVERLAY_ID = 'limova-visual-capture-overlays';

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (event.data?.source !== 'limova-charly-page' || event.data?.type !== 'LIMOVA_PROFILE') return;
  const profile = event.data.profile;
  if (!profile || typeof profile !== 'object') return;
  chrome.runtime.sendMessage({ type: 'LIMOVA_PROFILE', profile }).catch(() => {});
});

function clearVisualCaptureOverlays() {
  document.getElementById(VISUAL_CAPTURE_OVERLAY_ID)?.remove();
}

function prepareVisualCapture(contextVersion) {
  clearVisualCaptureOverlays();
  if (document.documentElement.dataset.limovaContextVersion !== String(contextVersion)) {
    return { ok: false, error: 'La page a changé.' };
  }

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const visibleRect = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return null;
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= viewportWidth || rect.top >= viewportHeight) return null;
    return rect;
  };

  const privateSelectors = [
    'input', 'textarea', 'select', '[contenteditable="true"]',
    '[data-private]', '[data-sensitive]', '[data-limova-private]',
    '[autocomplete="one-time-code"]', '[autocomplete="cc-number"]'
  ].join(',');
  const masked = new Set();
  const masks = [];
  document.querySelectorAll(privateSelectors).forEach(element => {
    if (!(element instanceof HTMLElement) || masked.has(element)) return;
    const rect = visibleRect(element);
    if (!rect) return;
    masked.add(element);
    masks.push({
      left: Math.max(0, rect.left),
      top: Math.max(0, rect.top),
      width: Math.max(0, Math.min(viewportWidth, rect.right) - Math.max(0, rect.left)),
      height: Math.max(0, Math.min(viewportHeight, rect.bottom) - Math.max(0, rect.top))
    });
  });

  const markers = [];
  document.querySelectorAll('[data-lid]').forEach(element => {
    if (!(element instanceof HTMLElement) || markers.length >= 80) return;
    const id = Number(element.dataset.lid);
    const rect = visibleRect(element);
    if (!Number.isInteger(id) || !rect) return;
    markers.push({
      id,
      left: Math.max(2, Math.min(viewportWidth - 34, rect.left + 2)),
      top: Math.max(2, Math.min(viewportHeight - 20, rect.top + 2))
    });
  });

  // Only geometry leaves the page. Rendering happens on an OffscreenCanvas in
  // the service worker, so the user never sees masks, markers or a flash.
  return {
    ok: true,
    viewportWidth,
    viewportHeight,
    masks,
    markers,
    maskedCount: masks.length,
    markerCount: markers.length
  };
}

// ============================================================================
// Message Handler
// ============================================================================

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === 'DIAGNOSTIC_PING') {
    sendResponse({
      ok: true,
      documentReadyState: document.readyState,
      modalObserverActive: Boolean(modalObserver),
      path: window.location.pathname
    });
  }

  if (request.type === 'GET_PAGE_CONTEXT') {
    sendResponse({
      title: document.title,
      url: `${window.location.origin}${window.location.pathname}`,
      hasErrors: checkForErrors()
    });
  }

  if (request.type === 'VERIFY_VISIBLE_TEXTS') {
    sendResponse(verifyVisibleTexts(request.contextVersion, request.texts));
  }

  if (request.type === 'PREPARE_VISUAL_CAPTURE') {
    setAgentPresenceHiddenForCapture(true);
    sendResponse(prepareVisualCapture(request.contextVersion));
  }

  if (request.type === 'CLEAR_VISUAL_CAPTURE') {
    clearVisualCaptureOverlays();
    setAgentPresenceHiddenForCapture(false);
    sendResponse({ ok: true });
  }

  if (request.type === 'SESSION_STATE') {
    assistantSessionActive = request.active === true;
    if (!assistantSessionActive) {
      clearHighlights();
      setAgentPresence(false);
    }
    refreshModalObserver();
    refreshAssistantInteractionCapture();
  }

  if (request.type === 'CLEAR_ASSISTANT_OVERLAYS') {
    clearHighlights();
    setAgentPresence(false);
    sendResponse({ ok: true });
  }

  if (request.type === 'TRAINING_STATE') {
    setTrainingCapture(request.active === true);
    refreshModalObserver();
    sendResponse({ ok: true });
  }

  if (request.type === 'HIGHLIGHT_ELEMENT') {
    sendResponse(highlightElementById(request.id, request.contextVersion));
  }

  if (request.type === 'EXECUTE_ELEMENT_ACTION') {
    executeElementActionWithCursor(request.id, request.contextVersion, request)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, failureCode: 'action_dispatch_failed', error: 'Le clic automatique a échoué.' }));
    return true;
  }

  if (request.type === 'DISMISS_TRANSIENT_POPUP') {
    dismissTransientPopup(request).then(sendResponse)
      .catch(() => sendResponse({ ok: false, failureCode: 'popup_not_dismissed', error: 'Le sélecteur n’a pas pu être fermé.' }));
    return true;
  }

  if (request.type === 'ACTION_POLICY_REVISION') {
    if (Number.isSafeInteger(request.revision)) contentPolicyRevision = Math.max(contentPolicyRevision, request.revision);
    sendResponse({ ok: true });
    return;
  }

  if (request.type === 'VOICE_TASK_REVISION') {
    if (Number.isSafeInteger(request.revision)) voiceTaskRevision = Math.max(voiceTaskRevision, request.revision);
    sendResponse({ ok: true });
    return;
  }

  if (request.type === 'TYPE_ELEMENT_TEXT') {
    executeElementTextInputWithCursor(request.id, request.contextVersion, request.text, request)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: 'La saisie automatique a échoué.' }));
    return true;
  }

  if (request.type === 'EXECUTE_PAGE_SCROLL') {
    executePageScroll(request)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: 'Le défilement automatique a échoué.' }));
    return true;
  }

  if (request.type === 'AGENT_PRESENCE') {
    if (request.stop === true) agentStopRequested = true;
    sendResponse(setAgentPresence(request.active === true, request.label || undefined));
  }

  if (request.type === 'GET_READABLE_CONTENT') {
    sendResponse(extractReadableContent());
  }

  if (request.type === 'LIMOVA_COMPOSE_AND_SEND') {
    composeAndSendInChat(request.handoffId, request.prompt, request)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, code: 'compose_failed', error: 'L’envoi dans Limova a échoué.' }));
    return true;
  }

  if (request.type === 'GET_PAGE_CONTENT') {
    const data = extractPageContent();
    sendResponse(data);
  }

});

// ============================================================================
// Agent presence: orange frame and stop button while Charly acts on the page
// ============================================================================

const AGENT_PRESENCE_HOST_ID = 'limova-agent-presence';

function setAgentPresence(active, label = 'Arrêter Charly') {
  agentPresenceActive = active === true;
  const existing = document.getElementById(AGENT_PRESENCE_HOST_ID);
  if (!agentPresenceActive) {
    if (existing) {
      existing.dataset.leaving = 'true';
      existing.style.opacity = '0';
      setTimeout(() => { if (existing.dataset.leaving === 'true') existing.remove(); }, 420);
    }
    releaseAgentPointer();
    return { ok: true, active: false };
  }
  if (existing) {
    delete existing.dataset.leaving;
    existing.style.opacity = '1';
    return { ok: true, active: true };
  }

  // A closed shadow root keeps the host site's CSS away from the frame and button.
  const host = document.createElement('div');
  host.id = AGENT_PRESENCE_HOST_ID;
  host.style.cssText = 'all: initial; opacity: 0; transition: opacity 400ms ease;';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .frame {
      position: fixed; inset: 0; pointer-events: none; z-index: 2147483644;
      box-shadow:
        inset 0 0 0 1.5px rgba(241, 90, 36, .55),
        inset 0 0 22px 6px rgba(241, 90, 36, .42),
        inset 0 0 90px 26px rgba(241, 90, 36, .16);
      animation: breathe 2.6s ease-in-out infinite;
    }
    .stop {
      position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 2147483647;
      display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px;
      border: 1px solid rgba(29, 29, 30, .12); border-radius: 999px; background: #fff; color: #1D1D1E;
      font: 600 13px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
      box-shadow: 0 6px 20px rgba(0, 0, 0, .14); cursor: pointer;
    }
    .stop:hover { background: #FFF4EE; border-color: rgba(241, 90, 36, .5); }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: ${LIMOVA_ORANGE}; animation: ping 1.6s ease-out infinite; }
    @keyframes breathe { 0%, 100% { opacity: .78; } 50% { opacity: 1; } }
    @keyframes ping { from { box-shadow: 0 0 0 0 rgba(241, 90, 36, .55); } to { box-shadow: 0 0 0 9px rgba(241, 90, 36, 0); } }
    @media (prefers-reduced-motion: reduce) { .frame, .dot { animation: none; } }
  `;
  const frame = document.createElement('div');
  frame.className = 'frame';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'stop';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const text = document.createElement('span');
  text.textContent = label;
  stop.append(dot, text);
  stop.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    agentStopRequested = true;
    setAgentPresence(false);
    chrome.runtime.sendMessage({ type: 'STOP_AGENT' }).catch(() => {});
  });
  root.append(style, frame, stop);
  document.documentElement.appendChild(host);
  (window.requestAnimationFrame || (callback => setTimeout(callback, 16)))(() => { host.style.opacity = '1'; });
  return { ok: true, active: true };
}

function setAgentPresenceHiddenForCapture(hidden) {
  const host = document.getElementById(AGENT_PRESENCE_HOST_ID);
  const pointer = document.getElementById(AGENT_POINTER_ID);
  for (const element of [host, pointer]) {
    if (element) element.style.visibility = hidden ? 'hidden' : '';
  }
}

// ============================================================================
// Limova handoff: readable page content and chat composer
// ============================================================================

const READABLE_CONTENT_LIMIT = 6000;
const COMPOSER_HINT = /(dis-moi|message|demande|écri|ask|tell me|prompt|chat|question|en tête|on your mind)/i;
const SEARCH_HINT = /(recherch|search|filtr|filter)/i;
const SEND_HINT = /(envoyer|send|submit|soumettre)/i;
const NOT_SEND_HINT = /(joindre|attach|fichier|file|micro|voice|vocal|dict|emoji|annuler|cancel|stop)/i;
let lastHandoff = null;
const handoffRequests = new Map();

function normalizeReadableText(value) {
  return String(value || '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function verifyVisibleTexts(contextVersion, texts) {
  if (document.documentElement.dataset.limovaContextVersion !== String(contextVersion)
    || !Array.isArray(texts) || texts.length < 1 || texts.length > 10
    || texts.some(text => typeof text !== 'string' || !text.trim() || text.length > 500)) return { ok: false };
  const root = getActiveModalSurface() || document.body;
  const fragments = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!element || element.closest('script,style,noscript,input,textarea,select,[contenteditable="true"],[data-private],[data-sensitive],[data-limova-private],#limova-agent-presence')) continue;
    let visible = true;
    for (let parent = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (parent.hidden || parent.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') { visible = false; break; }
      if (parent === root) break;
    }
    if (visible) fragments.push(node.textContent);
  }
  const normalize = text => String(text).replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  const visibleText = normalize(fragments.join(' '));
  // Return evidence only; page text and field values stay in the page.
  return { ok: true, matches: texts.map(text => visibleText.includes(normalize(text))) };
}

// innerText follows what is rendered, so hidden menus and field values stay out.
function extractReadableContent() {
  const root = document.querySelector('main, [role="main"], article') || document.body;
  const text = normalizeReadableText(root?.innerText ?? root?.textContent);
  const selection = normalizeReadableText(window.getSelection?.()?.toString());
  return {
    ok: true,
    title: document.title || '',
    url: `${window.location.origin}${window.location.pathname}`,
    selection: selection.slice(0, READABLE_CONTENT_LIMIT),
    text: text.slice(0, READABLE_CONTENT_LIMIT),
    truncated: text.length > READABLE_CONTENT_LIMIT
  };
}

function isVisibleControl(element) {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (element.closest('[aria-hidden="true"], [inert]')) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function controlHint(element) {
  return ['aria-label', 'placeholder', 'title', 'name', 'id', 'data-placeholder']
    .map(attribute => element.getAttribute(attribute) || '')
    .join(' ');
}

function scoreComposerCandidate(element) {
  if (!isVisibleControl(element) || element.disabled || element.readOnly) return -Infinity;
  const hint = controlHint(element);
  let score = 0;
  if (element.closest('[data-slot="composer"], [class*="composer" i], [class*="chat-input" i]')) score += 40;
  if (element.getAttribute('enterkeyhint') === 'send') score += 20;
  if (COMPOSER_HINT.test(hint)) score += 20;
  if (SEARCH_HINT.test(hint) || element.type === 'search' || element.getAttribute('role') === 'searchbox') score -= 60;
  if (element instanceof HTMLTextAreaElement || element.isContentEditable) score += 10;
  const rect = element.getBoundingClientRect();
  if (rect.width >= 280) score += 10;
  if (rect.top + rect.height / 2 > window.innerHeight * 0.4) score += 5;
  if (document.activeElement === element) score += 5;
  return score;
}

// The composer is found from what the page exposes (structure, labels and
// position on screen) rather than one selector, so small UI changes survive.
function findChatComposer() {
  const candidates = document.querySelectorAll(
    'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"], input[type="text"], input:not([type])'
  );
  let best = null;
  let bestScore = 20;
  candidates.forEach(element => {
    const score = scoreComposerCandidate(element);
    if (score > bestScore) {
      best = element;
      bestScore = score;
    }
  });
  return best;
}

function isControlDisabled(button) {
  return button.disabled || button.getAttribute('aria-disabled') === 'true';
}

function findSendButton(composer) {
  const composerRect = composer.getBoundingClientRect();
  let container = composer.parentElement;
  for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
    let best = null;
    let bestScore = 0;
    container.querySelectorAll('button, [role="button"], input[type="submit"]').forEach(button => {
      if (!isVisibleControl(button)) return;
      const label = `${controlHint(button)} ${button.textContent || ''}`;
      if (NOT_SEND_HINT.test(label)) return;
      let score = 0;
      if (SEND_HINT.test(label)) score += 40;
      if (button.getAttribute('type') === 'submit') score += 20;
      const rect = button.getBoundingClientRect();
      if (rect.left >= composerRect.left + composerRect.width / 2) score += 5;
      score -= Math.hypot(rect.left - composerRect.right, rect.top - composerRect.bottom) / 80;
      if (score > bestScore) {
        best = button;
        bestScore = score;
      }
    });
    if (best) return best;
  }
  return null;
}

async function waitForCondition(check, timeout, interval = 250) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await waitForPointerDelay(interval);
  }
}

function readComposerText(composer) {
  return composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
    ? composer.value
    : composer.textContent || '';
}

function writeComposerText(composer, text) {
  composer.focus();
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    // React controls these fields: the native setter plus an input event keeps its state in sync.
    const prototype = composer instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(composer, text);
    composer.dispatchEvent(typeof InputEvent === 'function'
      ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
      : new Event('input', { bubbles: true }));
    return;
  }
  const selection = window.getSelection?.();
  const range = document.createRange();
  range.selectNodeContents(composer);
  selection?.removeAllRanges();
  selection?.addRange(range);
  if (!document.execCommand?.('insertText', false, text)) composer.textContent = text;
  composer.dispatchEvent(new Event('input', { bubbles: true }));
}

const STOPPED_BY_USER = { ok: false, code: 'stopped', error: 'Arrêté à ta demande.' };

async function typeIntoComposer(composer, text, current = () => true) {
  const steps = Math.min(24, Math.max(1, Math.ceil(text.length / 40)));
  for (let step = 1; step <= steps; step += 1) {
    if (agentStopRequested || !current()) return false;
    writeComposerText(composer, text.slice(0, Math.ceil((text.length * step) / steps)));
    await waitForPointerDelay(25);
  }
  return true;
}

async function composeAndSendInChat(handoffId, rawPrompt, options = {}) {
  adoptActionPolicy(options);
  if (!actionPolicyCurrent(options)) return interruptedCommand(options);
  if (handoffRequests.has(handoffId)) return handoffRequests.get(handoffId);
  if (handoffRequests.size >= 12) return { ok: false, code: 'handoff_busy', error: 'Une demande Limova est déjà en cours.' };
  const pending = performComposeAndSendInChat(handoffId, rawPrompt, options).finally(() => handoffRequests.delete(handoffId));
  handoffRequests.set(handoffId, pending);
  return pending;
}

async function performComposeAndSendInChat(handoffId, rawPrompt, options = {}) {
  const current = () => actionPolicyCurrent(options);
  if (lastHandoff?.id === handoffId) return lastHandoff.result;
  const receiptKey = `charly_handoff_${String(handoffId).slice(0, 180)}`;
  try {
    const receipt = sessionStorage.getItem(receiptKey);
    if (receipt) return receipt === 'confirmed' ? { ok: true, sent: true, deduplicated: true }
      : { ok: false, alreadyDispatched: true, code: 'send_unconfirmed', error: 'L’envoi a déjà été déclenché. Vérifie la conversation Limova avant de réessayer.' };
  } catch { /* Storage may be unavailable; the in-memory guard still applies. */ }
  const prompt = String(rawPrompt || '').trim();
  if (!prompt) return { ok: false, code: 'empty_prompt', error: 'Rien à envoyer.' };
  if (/\/(auth|login|sign-?in)\b/i.test(window.location.pathname)) {
    return { ok: false, code: 'not_signed_in', error: 'Connecte-toi à Limova puis réessaie.' };
  }
  // A stop received while Limova is still loading also cancels this send.
  agentStopRequested = false;
  const composer = await waitForCondition(() => !current() || agentStopRequested || findChatComposer(), 25_000);
  if (!current()) return interruptedCommand(options);
  if (agentStopRequested) return STOPPED_BY_USER;
  if (!composer) return { ok: false, code: 'composer_not_found', error: 'Je ne trouve pas la zone de discussion de Limova.' };
  lastHandoff = { id: handoffId, result: { ok: false, code: 'in_progress' } };

  setAgentPresence(true);
  try {
    composer.scrollIntoView({ behavior: 'smooth', block: 'center' });
    await waitForPointerDelay(220);
    const composerRect = composer.getBoundingClientRect();
    await glideAgentPointer(composerRect.left + Math.min(composerRect.width / 2, 40), composerRect.top + composerRect.height / 2 - 3);
    showAgentClickRipple(composerRect.left + Math.min(composerRect.width / 2, 40), composerRect.top + composerRect.height / 2);
    if (!(await typeIntoComposer(composer, prompt, current))) return !current() ? interruptedCommand(options) : STOPPED_BY_USER;

    const sendButton = await waitForCondition(() => {
      if (!current()) return interruptedCommand(options);
    if (!current() || agentStopRequested) return true;
      const button = findSendButton(composer);
      return button && !isControlDisabled(button) ? button : null;
    }, 15_000);
    if (!current()) return interruptedCommand(options);
    if (agentStopRequested) return (lastHandoff = { id: handoffId, result: STOPPED_BY_USER }).result;
    if (!current()) return interruptedCommand(options);
    const beforeUrl = window.location.href;
    // Keep only a technical receipt across same-tab redirects; never the prompt.
    try { sessionStorage.setItem(receiptKey, 'dispatched'); } catch { /* Optional storage. */ }
    if (sendButton) {
      const rect = sendButton.getBoundingClientRect();
      await glideAgentPointer(rect.left + rect.width / 2 - 4, rect.top + rect.height / 2 - 3);
      if (!current()) return interruptedCommand(options);
    if (agentStopRequested) return (lastHandoff = { id: handoffId, result: STOPPED_BY_USER }).result;
      showAgentClickRipple(rect.left + rect.width / 2, rect.top + rect.height / 2);
      dispatchCompletePointerClick(sendButton, Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2));
    } else {
      composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    }
    const sent = await waitForCondition(
      () => !composer.isConnected || !readComposerText(composer).trim() || window.location.href !== beforeUrl,
      6_000
    );
    const result = sent
      ? { ok: true, sent: true, via: sendButton ? 'button' : 'enter' }
      : { ok: false, code: 'send_unconfirmed', error: 'Le message est prêt dans Limova mais je n’ai pas pu confirmer l’envoi.' };
    if (sent) try { sessionStorage.setItem(receiptKey, 'confirmed'); } catch { /* Optional storage. */ }
    lastHandoff = { id: handoffId, result };
    return result;
  } finally {
    setAgentPresence(false);
  }
}

// ============================================================================
// Page Content Extraction
// ============================================================================

function extractPageContent() {
  const selectors = 'h1,h2,h3,h4,nav a,button,[role="tab"],[role="menuitem"],label,.sidebar a,.sidebar span,th,td,[class*="title"],[class*="header"] span,[class*="menu"] a,[class*="nav"] a';
  const surface = getActiveModalSurface() || document;
  const elements = surface.querySelectorAll(selectors);
  const texts = new Set();
  elements.forEach(el => {
    const t = el.textContent.trim();
    if (t && t.length > 1 && t.length < 200) texts.add(t);
  });

  const activeEls = surface.querySelectorAll('[aria-selected="true"],[aria-current="page"],.active,.selected,[class*="active"]');
  const activeTexts = [];
  activeEls.forEach(el => {
    const t = el.textContent.trim();
    if (t && t.length < 200) activeTexts.push(t);
  });

  return {
    title: document.title || '',
    visibleElements: [...texts].slice(0, 60),
    activeElements: activeTexts.slice(0, 10)
  };
}

// ============================================================================
// Error Detection
// ============================================================================

function checkForErrors() {
  const errorSelectors = ['.error', '.alert-danger', '.alert-error', '[role="alert"]', '.notification-error'];
  const surface = getActiveModalSurface() || document;
  for (const selector of errorSelectors) {
    if (surface.querySelectorAll(selector).length > 0) return true;
  }
  return false;
}

// ============================================================================
// Modal / Popup Detection
// ============================================================================

let modalObserver = null;
let lastModalNotify = 0;
const MODAL_COOLDOWN = 5000;

const MODAL_SELECTORS = ['[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', 'dialog[open]'];
const MODAL_CLASS_PATTERNS = /(modal|dialog|overlay|popup|lightbox|drawer)/i;

function isVisiblyRendered(element) {
  if (!(element instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return style.display !== 'none'
    && style.visibility !== 'hidden'
    && style.opacity !== '0'
    && rect.width > 0
    && rect.height > 0
    && rect.right > 0
    && rect.bottom > 0
    && rect.left < window.innerWidth
    && rect.top < window.innerHeight;
}

function isLikelyModal(element) {
  if (!(element instanceof HTMLElement)) return false;

  const role = element.getAttribute('role');
  if (role === 'dialog' || role === 'alertdialog') return true;
  if (element.getAttribute('aria-modal') === 'true') return true;
  if (element.tagName === 'DIALOG' && element.hasAttribute('open')) return true;

  if (MODAL_CLASS_PATTERNS.test(String(element.className || ''))) {
    const rect = element.getBoundingClientRect();
    if (rect.width > 100 && rect.height > 100) return true;
  }

  const style = window.getComputedStyle(element);
  if (style.position === 'fixed' && (Number.parseInt(style.zIndex, 10) || 0) >= 10) {
    const rect = element.getBoundingClientRect();
    const viewportArea = window.innerWidth * window.innerHeight;
    const elementArea = rect.width * rect.height;
    const coversViewportCenter = rect.left <= window.innerWidth / 2
      && rect.right >= window.innerWidth / 2
      && rect.top <= window.innerHeight / 2
      && rect.bottom >= window.innerHeight / 2;
    if (coversViewportCenter && elementArea / viewportArea > 0.12) return true;
  }

  return false;
}

function getActiveModalSurface() {
  if (!document.body) return null;
  const signaled = document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], ' +
    '[class*="modal" i], [class*="dialog" i], [class*="overlay" i], [class*="popup" i], ' +
    '[class*="lightbox" i], [class*="drawer" i], [data-radix-portal] > *, [data-headlessui-portal] > *'
  );
  const shallow = [...document.body.children].flatMap(element => [element, ...element.children]);
  const candidates = [...new Set([...signaled, ...shallow])]
    .filter(element => {
      if (!(element instanceof HTMLElement) || !isVisiblyRendered(element)) return false;
      // Match the page map's modal rules. Ordinary page sections named
      // "popup"/"overlay" must not invalidate targets the map just exposed.
      const readable = element.tagName !== 'IFRAME'
        && element.querySelector('a[href], button, input, select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])');
      if (!readable) return false;
      const role = element.getAttribute('role');
      if (role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true'
        || (element.tagName === 'DIALOG' && element.hasAttribute('open'))) return true;
      const rect = element.getBoundingClientRect();
      const coversCenter = rect.left <= window.innerWidth / 2 && rect.right >= window.innerWidth / 2
        && rect.top <= window.innerHeight / 2 && rect.bottom >= window.innerHeight / 2;
      const coverage = rect.width * rect.height / Math.max(1, window.innerWidth * window.innerHeight);
      if (!coversCenter || coverage <= 0.12) return false;
      const style = window.getComputedStyle(element);
      if (style.position === 'fixed' && (Number.parseInt(style.zIndex, 10) || 0) >= 10) return true;
      if (!MODAL_CLASS_PATTERNS.test(String(element.className || '')) || rect.width <= 100 || rect.height <= 100) return false;
      for (let current = element; current && current !== document.body; current = current.parentElement) {
        const ancestorStyle = window.getComputedStyle(current);
        if (ancestorStyle.position === 'fixed'
          || (ancestorStyle.position === 'absolute' && (Number.parseInt(ancestorStyle.zIndex, 10) || 0) >= 10)) return true;
      }
      return false;
    });
  if (!candidates.length) return null;

  const score = element => {
    const rect = element.getBoundingClientRect();
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const role = element.getAttribute('role');
    const semantic = role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true' || element.tagName === 'DIALOG';
    const className = String(element.className || '');
    const modalClass = /(modal|dialog|popup|lightbox|drawer)/i.test(className);
    const zIndex = Number.parseInt(window.getComputedStyle(element).zIndex, 10) || 0;
    let depth = 0;
    for (let current = element; current && current !== document.body; current = current.parentElement) depth += 1;
    return (semantic ? 100000 : 0)
      + (modalClass ? 10000 : 0)
      + zIndex * 10
      + depth
      - (rect.width * rect.height / viewportArea) * 100;
  };
  return candidates.sort((left, right) => score(right) - score(left))[0];
}

function isElementOnActiveSurface(element, { allowOffscreen = false } = {}) {
  if (!(element instanceof HTMLElement)) return false;
  const surface = getActiveModalSurface();
  if (surface && !surface.contains(element)) return false;
  if (typeof document.elementFromPoint !== 'function') return true;
  const rect = element.getBoundingClientRect();
  const outsideViewport = rect.right <= 0
    || rect.bottom <= 0
    || rect.left >= window.innerWidth
    || rect.top >= window.innerHeight;
  // An action may legitimately target an element outside the viewport. Allow
  // only the pre-scroll lookup; the same target is checked again for real
  // occlusion after scrollIntoView has brought it onscreen.
  if (outsideViewport) return allowOffscreen;
  const x = Math.max(0, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
  const y = Math.max(0, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
  const topmost = document.elementFromPoint(x, y);
  return !topmost || topmost === element || element.contains(topmost);
}

function checkForModals(mutations) {
  const now = Date.now();
  if (now - lastModalNotify < MODAL_COOLDOWN) return;

  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (isLikelyModal(node)) { notifyModalDetected(node); return; }
      if (node instanceof HTMLElement) {
        for (const selector of MODAL_SELECTORS) {
          const modal = node.querySelector(selector);
          if (modal) { notifyModalDetected(modal); return; }
        }
        for (const child of node.querySelectorAll('*')) {
          if (MODAL_CLASS_PATTERNS.test(child.className)) {
            const rect = child.getBoundingClientRect();
            if (rect.width > 100 && rect.height > 100) { notifyModalDetected(child); return; }
          }
        }
      }
    }
  }
}

function describeModal(modal) {
  if (!(modal instanceof HTMLElement)) return {};
  const heading = modal.querySelector('h1,h2,h3,[role="heading"]');
  const controls = [...modal.querySelectorAll('button,a[href],[role="button"],[role="tab"]')]
    .map(control => String(control.getAttribute('aria-label') || control.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 20);
  return {
    title: String(heading?.textContent || modal.getAttribute('aria-label') || 'Fenêtre Limova').replace(/\s+/g, ' ').trim().slice(0, 180),
    role: modal.getAttribute('role') || (modal.tagName === 'DIALOG' ? 'dialog' : 'popup'),
    controls
  };
}

function notifyModalDetected(modal) {
  lastModalNotify = Date.now();
  chrome.runtime.sendMessage({ type: 'MODAL_DETECTED', modal: describeModal(modal) }).catch(() => {});
}

// Popup analysis is a Limova onboarding feature; other sites only get the
// page map when Charly reads them.
function refreshModalObserver() {
  if ((assistantSessionActive || trainingCaptureActive) && ['https://new.limova.ai', 'https://staging.new.limova.ai'].includes(window.location.origin)) startModalObserver();
  else stopModalObserver();
}

function startModalObserver() {
  if (modalObserver) return;
  modalObserver = new MutationObserver(checkForModals);
  modalObserver.observe(document.body, { childList: true, subtree: true });
}

function stopModalObserver() {
  if (modalObserver) {
    modalObserver.disconnect();
    modalObserver = null;
  }
}

// ============================================================================
// Element Highlighting (Visual Guidance)
// ============================================================================

let activeHighlights = [];

function clearHighlights() {
  activeHighlights.forEach(el => el.remove());
  activeHighlights = [];
}

function resolveHighlightTarget(element) {
  if (!(element instanceof HTMLElement)) return null;
  const exactControl = element.closest(
    'input, textarea, select, button, a[href], [contenteditable="true"], ' +
    '[role="button"], [role="tab"], [role="menuitem"], [role="link"], [role="switch"], [tabindex="0"]'
  );
  return exactControl || element;
}

function highlightElementById(id, contextVersion) {
  if (!Number.isInteger(id) || id < 1) return { ok: false, error: 'Identifiant invalide.' };
  if (document.documentElement.dataset.limovaContextVersion !== String(contextVersion)) {
    return { ok: false, error: 'La page a changé.' };
  }
  const target = resolveHighlightTarget(getElementByLid(id));
  if (!target) return { ok: false, error: 'Élément introuvable.' };
  if (!isElementOnActiveSurface(target)) return { ok: false, error: 'Une fenêtre au premier plan bloque cet élément.' };
  return highlightElement(target) ? { ok: true } : { ok: false, error: 'Élément non visible.' };
}

function highlightElement(domElement) {
  clearHighlights();
  const rect = domElement.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const overlay = document.createElement('div');
  overlay.className = 'limova-element-highlight';
  overlay.style.cssText = `
    position: fixed;
    top: ${rect.top - 3}px;
    left: ${rect.left - 3}px;
    width: ${rect.width + 6}px;
    height: ${rect.height + 6}px;
    border: 2px solid #f59e0b;
    border-radius: 10px;
    background: rgba(245,158,11,0.035);
    box-shadow: 0 0 0 3px rgba(245,158,11,0.16), 0 5px 18px rgba(120,53,15,0.12);
    z-index: 2147483645;
    pointer-events: none;
    animation: limova-highlight-attention 1.1s ease-in-out 2;
  `;

  // Add animation keyframes if not already present
  if (!document.getElementById('limova-highlight-styles')) {
    const style = document.createElement('style');
    style.id = 'limova-highlight-styles';
    style.textContent = `
      @keyframes limova-highlight-attention {
        0%, 100% { box-shadow: 0 0 0 3px rgba(245,158,11,0.16), 0 5px 18px rgba(120,53,15,0.12); }
        50% { box-shadow: 0 0 0 6px rgba(245,158,11,0.10), 0 7px 24px rgba(120,53,15,0.16); }
      }
    `;
    document.head.appendChild(style);
  }

  document.body.appendChild(overlay);
  activeHighlights.push(overlay);

  suppressAssistantScrollUntil = Date.now() + 1_000;
  domElement.scrollIntoView({ behavior: 'smooth', block: 'center' });

  // Clear highlight on user click anywhere
  const clickHandler = () => {
    document.removeEventListener('click', clickHandler, true);
    fadeOutHighlight(overlay);
  };
  document.addEventListener('click', clickHandler, true);

  // Auto-clear after 3s
  setTimeout(() => {
    document.removeEventListener('click', clickHandler, true);
    fadeOutHighlight(overlay);
  }, 3000);
  return true;
}

function fadeOutHighlight(overlay) {
  if (!overlay.parentElement) return;
  overlay.style.transition = 'opacity 0.3s';
  overlay.style.opacity = '0';
  setTimeout(() => { overlay.remove(); activeHighlights = activeHighlights.filter(h => h !== overlay); }, 300);
}

// ============================================================================
// Container Detection (walk up DOM to find the visual card/button container)
// ============================================================================

function findClickableContainer(el) {
  const containerSelectors = 'a, button, [role="button"], [role="menuitem"], [role="tab"], [class*="card"], [class*="item"], [class*="tile"], li';
  let current = el;
  let best = el;

  while (current && current !== document.body) {
    // If this ancestor matches a container pattern and is reasonably sized, prefer it
    if (current.matches && current.matches(containerSelectors)) {
      const rect = current.getBoundingClientRect();
      // Don't go too big (avoid wrapping entire sections)
      if (rect.width < window.innerWidth * 0.8 && rect.height < window.innerHeight * 0.6) {
        best = current;
      }
    }
    // Also check for click handlers or cursor pointer
    if (current.onclick || current.style?.cursor === 'pointer') {
      const rect = current.getBoundingClientRect();
      if (rect.width < window.innerWidth * 0.8 && rect.height < window.innerHeight * 0.6) {
        best = current;
      }
    }
    current = current.parentElement;
  }

  return best;
}

// ============================================================================
// Element Lookup (ID-based via data-lid attribute)
// ============================================================================

function getElementByLid(id) {
  return document.querySelector(`[data-lid="${id}"]`);
}

function selectionActivationSurface(element) {
  const rendered = node => {
    if (!(node instanceof HTMLElement)) return false;
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' && rect.width > 0 && rect.height > 0;
  };
  for (let parent = element; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (parent.hidden || parent.hasAttribute('inert') || parent.getAttribute('aria-hidden') === 'true'
      || style.display === 'none' || style.visibility === 'hidden' || (parent !== element && style.opacity === '0')) return null;
  }
  if (!(element instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(element.type) || getComputedStyle(element).opacity !== '0') return element;
  const label = [...(element.labels || [])].find(rendered);
  if (label) return label;
  const parent = element.parentElement;
  const labelled = element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby');
  const oneControl = parent?.querySelectorAll('input, [role="checkbox"], [role="radio"], [role="switch"]').length === 1;
  const painted = [...(parent?.children || [])].some(child => child !== element && rendered(child));
  return labelled && oneControl && painted && rendered(parent) ? parent : null;
}

function resolveElementAction(id, contextVersion, options = {}) {
  if (!Number.isInteger(id) || id < 1) return { ok: false, failureCode: 'invalid_target', error: 'Identifiant invalide.' };
  if (document.documentElement.dataset.limovaContextVersion !== String(contextVersion)) {
    return { ok: false, failureCode: 'stale_context', error: 'La page a changé.' };
  }

  const element = getElementByLid(id);
  if (!(element instanceof HTMLElement)) return { ok: false, failureCode: 'target_missing', error: 'Élément introuvable.' };
  const activationElement = selectionActivationSurface(element);
  if (!activationElement) return { ok: false, failureCode: 'target_hidden', error: 'Contrôle sans surface visible.' };
  const style = window.getComputedStyle(activationElement);
  const rect = activationElement.getBoundingClientRect();
  const disabled = element.matches(':disabled, [aria-disabled="true"]');
  const actionable = element.matches(
    'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="link"], ' +
    'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"], ' +
    'input[type="submit"], input[type="button"], [tabindex="0"], [class*="btn"], ' +
    'input:not([type="hidden"]):not([type="password"]):not([type="file"]), textarea, select, [contenteditable="true"], ' +
    '[onclick], [class*="cursor-pointer"], [class*="clickable"]'
  );
  if (!actionable || disabled || style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
    return { ok: false, failureCode: disabled ? 'target_disabled' : !actionable ? 'target_not_actionable' : 'target_hidden', error: 'Élément non disponible.' };
  }
  if (!isElementOnActiveSurface(activationElement, options)) {
    return { ok: false, status: 'unexpected', failureCode: 'target_occluded', error: 'Une fenêtre au premier plan bloque cet élément.' };
  }

  return { ok: true, element, activationElement };
}

function executeElementAction(id, contextVersion) {
  const resolved = resolveElementAction(id, contextVersion);
  if (!resolved.ok) return resolved;
  resolved.element.click();
  return { ok: true };
}

function resolveTextInput(id, contextVersion, options = {}) {
  if (!Number.isInteger(id) || id < 1) return { ok: false, failureCode: 'invalid_target', error: 'Identifiant invalide.' };
  if (document.documentElement.dataset.limovaContextVersion !== String(contextVersion)) {
    return { ok: false, failureCode: 'stale_context', error: 'La page a changé.' };
  }

  const element = getElementByLid(id);
  if (!(element instanceof HTMLElement)) return { ok: false, failureCode: 'field_unavailable', error: 'Champ introuvable.' };
  const style = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  const supported = element.matches(
    'textarea, select, [contenteditable="true"], ' +
    'input:not([type="password"]):not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])'
  );
  const sensitiveDescriptor = `${element.getAttribute('type') || ''} ${element.getAttribute('name') || ''} ${element.getAttribute('autocomplete') || ''} ${element.getAttribute('aria-label') || ''}`;
  const sensitive = /password|passcode|secret|token|api.?key|credit|card|payment|iban|cvv/i.test(sensitiveDescriptor);
  if (!supported || sensitive || element.matches(':disabled, [aria-disabled="true"], [readonly]')
    || style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
    return { ok: false, failureCode: sensitive ? 'sensitive_field' : !supported ? 'unsupported_field_type' : 'field_unavailable', error: sensitive ? 'Champ sensible interdit.' : 'Champ non disponible.' };
  }
  if (!isElementOnActiveSurface(element, options)) {
    return { ok: false, status: 'unexpected', failureCode: 'target_occluded', error: 'Une fenêtre au premier plan bloque ce champ.' };
  }
  return { ok: true, element };
}

function setElementText(id, contextVersion, rawText) {
  const resolved = resolveTextInput(id, contextVersion);
  if (!resolved.ok) return resolved;
  const text = String(rawText || '').trim();
  if (!text) return { ok: false, clarificationRequired: true, failureCode: 'missing_text', error: 'Texte manquant.' };
  const element = resolved.element;
  let value = text;
  if (element instanceof HTMLSelectElement) {
    const available = [...element.options].filter(option => !option.disabled && !option.closest('optgroup[disabled]'));
    const exact = available.filter(option => option.value === text);
    const normalize = input => String(input).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const matches = exact.length ? exact : available.filter(option => normalize(option.textContent) === normalize(text));
    if (matches.length !== 1 || element.multiple) return { ok: false, clarificationRequired: true,
      failureCode: matches.length > 1 || element.multiple ? 'ambiguous_field' : 'invalid_field_value',
      error: 'Précise une option unique et disponible dans cette liste.' };
    value = matches[0].value;
  }
  if (Number.isInteger(element.maxLength) && element.maxLength >= 0 && text.length > element.maxLength) {
    return { ok: false, clarificationRequired: true, failureCode: 'field_length_limit', error: `Le texte dépasse la limite de ${element.maxLength} caractères.` };
  }
  if (element instanceof HTMLInputElement && ['date', 'time', 'datetime-local'].includes(element.type)) {
    // Let the browser validate its native format and min/max/step constraints
    // on a detached field before touching the member's existing value.
    const probe = element.cloneNode(false);
    probe.value = text;
    if (probe.value !== text || !probe.validity.valid) return { ok: false, clarificationRequired: true,
      failureCode: 'invalid_field_value', error: 'La date ou l’heure ne respecte pas le format ou les limites du champ.' };
  }

  element.focus();
  if (element instanceof HTMLSelectElement) {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(element, value);
  } else if (element instanceof HTMLInputElement) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, text);
  } else if (element instanceof HTMLTextAreaElement) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(element, text);
  } else {
    element.textContent = text;
  }
  const inputEvent = typeof InputEvent === 'function'
    ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
    : new Event('input', { bubbles: true });
  element.dispatchEvent(inputEvent);
  element.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, ...(element instanceof HTMLSelectElement ? { expectedValue: value } : {}) };
}

function waitForPointerFrame() {
  const nextFrame = window.requestAnimationFrame || (callback => setTimeout(callback, 16));
  return new Promise(resolve => nextFrame(() => nextFrame(resolve)));
}

function waitForPointerDelay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function transientPopupCandidate() {
  const layered = element => {
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.position === 'fixed' || (style.position === 'absolute' && Number.parseInt(style.zIndex, 10) >= 10)) return true;
    }
    return false;
  };
  const expanded = [...document.querySelectorAll('[aria-expanded="true"][aria-controls]')];
  const owned = new Map();
  for (const trigger of expanded) {
    for (const id of trigger.getAttribute('aria-controls').split(/\s+/)) {
      const popup = document.getElementById(id);
      if (popup && isVisiblyRendered(trigger)) owned.set(popup, trigger);
    }
  }
  const candidates = new Set([...owned.keys()]);
  for (const node of document.querySelectorAll('[role="menu"], [role="listbox"], [role="tree"], [role="grid"], [popover]')) {
    const popup = node.closest('[role="dialog"], [role="menu"], [role="listbox"], [popover]') || node;
    if (layered(popup) && !popup.querySelector('form, textarea, [contenteditable="true"], input:not([type="hidden"]):not([type="button"]):not([type="submit"])')) candidates.add(popup);
  }
  return [...candidates].filter(popup => isVisiblyRendered(popup))
    .filter(popup => !popup.querySelector('form, textarea, [contenteditable="true"]'))
    // An expanded trigger can also own the entire event editor (Radix
    // dialogs, for example). That relationship alone is not a popup license.
    .filter(popup => popup.matches('[role="menu"], [role="listbox"], [role="tree"], [role="grid"]')
      || !popup.querySelector('input:not([type="hidden"]):not([type="button"]):not([type="submit"])'))
    .sort((a, b) => { const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); return x.width * x.height - y.width * y.height; })
    .map(popup => ({ popup, trigger: owned.get(popup) }))[0] || null;
}

async function dismissTransientPopup(request = {}) {
  adoptActionPolicy(request);
  const current = () => actionPolicyCurrent(request) && (request.taskRevision === undefined || request.taskRevision === voiceTaskRevision);
  if (!current()) return interruptedCommand(request);
  if (document.documentElement.dataset.limovaContextVersion !== String(request.contextVersion)) {
    return { ok: false, failureCode: 'stale_context', error: 'La page a changé.' };
  }
  const candidate = transientPopupCandidate();
  // Never press Escape blindly: it could discard the main editor instead.
  if (!candidate) return { ok: true, unchanged: true, dismissed: false };
  const { popup, trigger } = candidate;
  const gone = () => !popup.isConnected || !isVisiblyRendered(popup)
    || (trigger?.isConnected && trigger.getAttribute('aria-expanded') === 'false');
  const target = popup.contains(document.activeElement) || document.activeElement === trigger
    ? document.activeElement : popup;
  for (const type of ['keydown', 'keyup']) target.dispatchEvent(new KeyboardEvent(type, {
    key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true
  }));
  await waitForPointerFrame();
  await waitForPointerDelay(120);
  if (!current()) return interruptedCommand(request);
  if (gone()) return { ok: true, dismissed: true, dismissalMethod: 'escape' };

  // Some widgets listen only for outside pointer events. Click neutral space
  // within the enclosing editor, never a Save button or its backdrop.
  const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]')]
    .filter(node => node !== popup && !popup.contains(node) && isVisiblyRendered(node));
  const editor = trigger?.closest('[role="dialog"], [aria-modal="true"], dialog[open]')
    || popup.parentElement?.closest('[role="dialog"], [aria-modal="true"], dialog[open]')
    || dialogs.find(node => node.querySelector('input,textarea,[contenteditable="true"]'));
  const scope = editor || document.body;
  const rect = editor?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const interactive = 'button,a,input,textarea,select,label,[contenteditable="true"],[role="button"],[role="option"],[role="menuitem"],[onclick]';
  for (const fx of [0.1, 0.5, 0.9]) {
    for (const fy of [0.1, 0.5, 0.9]) {
      const x = Math.round(rect.left + rect.width * fx), y = Math.round(rect.top + rect.height * fy);
      const hit = document.elementFromPoint?.(x, y);
      if (!(hit instanceof HTMLElement) || !scope.contains(hit) || popup.contains(hit) || hit.closest(interactive)) continue;
      if (!current()) return interruptedCommand(request);
      dispatchCompletePointerClick(hit, x, y);
      await waitForPointerFrame();
      await waitForPointerDelay(120);
      return gone() ? { ok: true, dismissed: true, dismissalMethod: 'outside_pointer' }
        : { ok: false, failureCode: 'popup_not_dismissed', error: 'Le sélecteur est encore ouvert ; son état doit être relu.' };
    }
  }
  return { ok: false, failureCode: 'popup_not_dismissed', error: 'Aucune surface neutre ne permet de fermer ce sélecteur.' };
}

function dispatchCompletePointerClick(element, clientX, clientY) {
  if (!(element instanceof HTMLElement)) return { ok: false, error: 'Cible de clic invalide.' };
  const pointTarget = document.elementFromPoint?.(clientX, clientY);
  const eventTarget = pointTarget instanceof HTMLElement && element.contains(pointTarget)
    ? pointTarget
    : element;
  const shared = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    buttons: 1,
    detail: 1
  };
  const PointerCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const pointer = type => eventTarget.dispatchEvent(new PointerCtor(type, {
    ...shared,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true
  }));
  const mouse = (type, overrides = {}) => eventTarget.dispatchEvent(new MouseEvent(type, {
    ...shared,
    ...overrides
  }));

  // Several Limova controls (Radix/headless components and clickable divs)
  // listen on pointerdown/mousedown rather than on click alone. Reproduce the
  // browser event order, then issue one native HTMLElement.click() so React's
  // delegated onClick handler still receives exactly one click event.
  pointer('pointerover');
  pointer('pointerenter');
  mouse('mouseover');
  mouse('mouseenter');
  pointer('pointerdown');
  mouse('mousedown');
  const focusTarget = element.matches('input, textarea, [contenteditable="true"]') ? element : eventTarget;
  try { focusTarget.focus({ preventScroll: true }); } catch (_) { focusTarget.focus?.(); }
  pointer('pointerup');
  mouse('mouseup', { buttons: 0 });
  eventTarget.click();

  return {
    ok: true,
    retargetedToChild: eventTarget !== element,
    targetTag: eventTarget.tagName.toLowerCase(),
    sequence: 'pointer-mouse-click'
  };
}

const LIMOVA_ORANGE = '#F15A24';
const AGENT_POINTER_ID = 'limova-computer-use-pointer';
const AGENT_POINTER_SVG = '<span class="limova-pointer-halo"></span><svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><path d="M5 3.5v22.8l6.5-6.2 4.2 8.4 4.1-2-4.1-8.1 8.8-.9L5 3.5Z" fill="#1D1D1E" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>';
let agentPresenceActive = false;
let agentStopRequested = false;
let voiceTaskRevision = 0;
let contentPolicyRevision = 0;
function adoptActionPolicy(request) {
  if (Number.isSafeInteger(request.policyRevision)) contentPolicyRevision = Math.max(contentPolicyRevision, request.policyRevision);
}
function actionPolicyCurrent(request) {
  return request.policyRevision === undefined || request.policyRevision === contentPolicyRevision;
}
function interruptedCommand(request) {
  return !actionPolicyCurrent(request)
    ? { ok: false, status: 'unexpected', failureCode: 'action_policy_changed', error: 'Les autorisations du membre ont changé.' }
    : { ok: false, cancelled: true, error: 'Demande vocale remplacée.' };
}

// While Charly is acting, the pointer stays on screen and glides from one
// target to the next instead of reappearing from the corner for every action.
async function glideAgentPointer(x, y) {
  ensurePointerStyles();
  let pointer = document.getElementById(AGENT_POINTER_ID);
  if (!pointer) {
    pointer = document.createElement('div');
    pointer.id = AGENT_POINTER_ID;
    pointer.setAttribute('aria-hidden', 'true');
    pointer.innerHTML = AGENT_POINTER_SVG;
    pointer.style.transform = `translate3d(${Math.max(12, window.innerWidth - 48)}px, ${Math.max(12, window.innerHeight - 48)}px, 0)`;
    document.body.appendChild(pointer);
  }
  pointer.style.opacity = '1';
  await waitForPointerFrame();
  pointer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  await waitForPointerDelay(140);
  return pointer;
}

function releaseAgentPointer() {
  if (agentPresenceActive) return;
  const pointer = document.getElementById(AGENT_POINTER_ID);
  if (!pointer) return;
  pointer.style.opacity = '0';
  setTimeout(() => { if (!agentPresenceActive) pointer.remove(); }, 200);
}

function showAgentClickRipple(x, y) {
  ensurePointerStyles();
  const ripple = document.createElement('div');
  ripple.className = 'limova-computer-use-ripple';
  ripple.style.left = `${Math.round(x)}px`;
  ripple.style.top = `${Math.round(y)}px`;
  document.body.appendChild(ripple);
  setTimeout(() => ripple.remove(), 450);
}

function ensurePointerStyles() {
  if (document.getElementById('limova-computer-use-styles')) return;
  const style = document.createElement('style');
  style.id = 'limova-computer-use-styles';
  style.textContent = `
    #limova-computer-use-pointer {
      position: fixed;
      left: 0;
      top: 0;
      width: 34px;
      height: 34px;
      z-index: 2147483647;
      pointer-events: none;
      transition: transform 120ms cubic-bezier(.22,.8,.25,1), opacity 220ms ease;
    }
    #limova-computer-use-pointer svg {
      position: relative; display: block; width: 26px; height: 26px;
      filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .3));
    }
    #limova-computer-use-pointer .limova-pointer-halo {
      position: absolute; left: -17px; top: -17px; width: 54px; height: 54px; border-radius: 50%;
      background: radial-gradient(circle, rgba(241, 90, 36, .6) 0%, rgba(241, 90, 36, .26) 40%, rgba(241, 90, 36, 0) 70%);
      animation: limova-pointer-glow 1.8s ease-in-out infinite;
    }
    @keyframes limova-pointer-glow {
      0%, 100% { transform: scale(.88); opacity: .75; }
      50% { transform: scale(1.08); opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      #limova-computer-use-pointer .limova-pointer-halo { animation: none; }
    }
    .limova-computer-use-ripple {
      position: fixed;
      width: 18px;
      height: 18px;
      margin: -9px 0 0 -9px;
      z-index: 2147483646;
      pointer-events: none;
      border: 2px solid rgba(241, 90, 36, .85);
      background: rgba(241, 90, 36, .18);
      border-radius: 999px;
      animation: limova-computer-use-click 420ms ease-out forwards;
    }
    @keyframes limova-computer-use-click {
      from { transform: scale(.35); opacity: 1; }
      to { transform: scale(2.2); opacity: 0; }
    }
  `;
  document.head.appendChild(style);
}

async function executeElementActionWithCursor(id, contextVersion, options = {}) {
  if (Number.isSafeInteger(options.taskRevision) && options.taskRevision > voiceTaskRevision) voiceTaskRevision = options.taskRevision;
  adoptActionPolicy(options);
  const current = () => actionPolicyCurrent(options) && (options.taskRevision === undefined || options.taskRevision === voiceTaskRevision);
  if (!current()) return interruptedCommand(options);
  let resolved = resolveElementAction(id, contextVersion, { allowOffscreen: true });
  if (!resolved.ok) return resolved;
  const target = resolved.activationElement;
  suppressAssistantScrollUntil = Date.now() + 1_000;
  target.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
  await waitForPointerFrame();

  if (!current()) return interruptedCommand(options);

  resolved = resolveElementAction(id, contextVersion);
  if (!resolved.ok) return resolved;
  const rect = resolved.activationElement.getBoundingClientRect();
  const targetX = Math.round(rect.left + rect.width / 2 - 4);
  const targetY = Math.round(rect.top + rect.height / 2 - 3);
  await glideAgentPointer(targetX, targetY);

  if (!current()) { releaseAgentPointer(); return interruptedCommand(options); }

  resolved = resolveElementAction(id, contextVersion);
  if (!resolved.ok) {
    releaseAgentPointer();
    return resolved;
  }
  const clickRect = resolved.activationElement.getBoundingClientRect();
  const readChecked = element => element instanceof HTMLInputElement
    ? (element.indeterminate ? 'mixed' : element.checked)
    : element.getAttribute('aria-checked') === 'true' ? true : element.getAttribute('aria-checked') === 'false' ? false : 'mixed';
  if (typeof options.desiredChecked === 'boolean' && readChecked(resolved.element) === options.desiredChecked) {
    releaseAgentPointer(); return { ok: true, unchanged: true, checked: options.desiredChecked };
  }
  showAgentClickRipple(clickRect.left + clickRect.width / 2, clickRect.top + clickRect.height / 2);
  const click = dispatchCompletePointerClick(
    resolved.element,
    Math.round(clickRect.left + clickRect.width / 2),
    Math.round(clickRect.top + clickRect.height / 2)
  );
  releaseAgentPointer();
  if (!click.ok) return click;
  if (typeof options.desiredChecked === 'boolean') {
    await waitForPointerDelay(150);
    const checked = readChecked(resolved.element);
    if (checked !== options.desiredChecked) return { ok: false, verificationRequired: true, error: 'L’état demandé n’est pas confirmé.' };
  }
  return {
    ok: true,
    visualized: true,
    clickDispatched: true,
    interactionMode: click.sequence,
    retargetedToChild: click.retargetedToChild,
    targetTag: click.targetTag,
    // Focusing a field is a real result even when its text did not change.
    // It does not imply that the encompassing form has been submitted.
    fieldFocused: resolved.element.matches('input, textarea, [contenteditable="true"]')
      && document.activeElement === resolved.element
  };
}

async function executeElementTextInputWithCursor(id, contextVersion, text, options = {}) {
  if (Number.isSafeInteger(options.taskRevision) && options.taskRevision > voiceTaskRevision) voiceTaskRevision = options.taskRevision;
  adoptActionPolicy(options);
  const current = () => actionPolicyCurrent(options) && (options.taskRevision === undefined || options.taskRevision === voiceTaskRevision);
  if (!current()) return interruptedCommand(options);
  let resolved = resolveTextInput(id, contextVersion, { allowOffscreen: true });
  if (!resolved.ok) return resolved;
  suppressAssistantScrollUntil = Date.now() + 1_000;
  resolved.element.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
  await waitForPointerFrame();

  resolved = resolveTextInput(id, contextVersion);
  if (!resolved.ok) return resolved;
  const rect = resolved.element.getBoundingClientRect();
  const targetX = Math.round(rect.left + Math.min(rect.width / 2, 30));
  const targetY = Math.round(rect.top + rect.height / 2 - 3);
  await glideAgentPointer(targetX, targetY);

  if (!current()) { releaseAgentPointer(); return interruptedCommand(options); }
  const original = resolved.element;
  const result = setElementText(id, contextVersion, text);
  if (!result.ok) {
    releaseAgentPointer();
    return result;
  }
  const painted = getElementByLid(id);
  if (painted) {
    const inputRect = painted.getBoundingClientRect();
    showAgentClickRipple(inputRect.left + Math.min(inputRect.width / 2, 30), inputRect.top + inputRect.height / 2);
  }
  releaseAgentPointer();
  await waitForPointerDelay(80);
  // Check the value, not writability: some sites disable the field for a moment
  // while they look up what was typed (Banque de France postal code search).
  let typed = getElementByLid(id);
  if (!typed && original.id && document.documentElement.dataset.limovaContextVersion === String(contextVersion)) {
    const replacements = [...document.querySelectorAll('[id]')].filter(candidate => candidate.id === original.id
      && candidate.tagName === original.tagName && candidate.getAttribute('type') === original.getAttribute('type')
      && candidate.getAttribute('name') === original.getAttribute('name'));
    // Controlled forms sometimes replace an editor after its input event.
    // Verify the replacement instead of blindly submitting the value again.
    if (replacements.length === 1) typed = replacements[0];
  }
  if (!(typed instanceof HTMLElement) || !typed.isConnected) return { ok: false, failureCode: 'field_unavailable', error: 'Champ non disponible.' };
  const currentText = typed instanceof HTMLInputElement || typed instanceof HTMLTextAreaElement || typed instanceof HTMLSelectElement
    ? typed.value
    : typed.textContent;
  if (String(currentText || '').trim() !== String(result.expectedValue ?? text ?? '').trim()) {
    return { ok: false, failureCode: 'framework_reverted_input', error: 'La page a annulé la saisie.' };
  }
  return { ok: true, visualized: true, inputVerified: true };
}

function scrollableAncestor(element) {
  let current = element instanceof HTMLElement ? element : null;
  while (current && current !== document.body) {
    const style = window.getComputedStyle(current);
    if (/(auto|scroll|overlay)/.test(style.overflowY)
      && current.scrollHeight > current.clientHeight + 8) return current;
    current = current.parentElement;
  }
  return null;
}

function primaryScrollContainer() {
  const surface = getActiveModalSurface() || document;
  const candidates = [...surface.querySelectorAll('main,[role="main"],[class*="content"],[class*="scroll"],section,div')]
    .filter(element => element instanceof HTMLElement)
    .filter(element => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return /(auto|scroll|overlay)/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 8
        && rect.width > 120 && rect.height > 120;
    })
    .sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    });
  if (candidates[0]) return candidates[0];
  if (surface instanceof HTMLElement) return surface;
  return document.scrollingElement || document.documentElement;
}

async function executePageScroll(request = {}) {
  adoptActionPolicy(request);
  if (!actionPolicyCurrent(request)) return interruptedCommand(request);
  if (Number.isSafeInteger(request.taskRevision) && request.taskRevision > voiceTaskRevision) voiceTaskRevision = request.taskRevision;
  if (request.taskRevision !== undefined && request.taskRevision !== voiceTaskRevision) return { ok: false, cancelled: true, error: 'Demande vocale remplacée.' };
  const direction = ['up', 'down', 'top', 'bottom'].includes(request.direction) ? request.direction : '';
  const amount = ['small', 'medium', 'large'].includes(request.amount) ? request.amount : 'medium';
  const contextVersion = Number(request.contextVersion);
  if (!direction) return { ok: false, error: 'Direction de défilement invalide.' };
  if (Number.isInteger(contextVersion)
    && document.documentElement.dataset.limovaContextVersion !== String(contextVersion)) {
    return { ok: false, status: 'unexpected', error: 'La page a changé.' };
  }

  const targetElement = Number.isInteger(request.elementId) ? getElementByLid(request.elementId) : null;
  const container = scrollableAncestor(targetElement) || primaryScrollContainer();
  if (!(container instanceof HTMLElement)) return { ok: false, error: 'Aucune zone défilable trouvée.' };

  const before = Number(container.scrollTop || 0);
  const maximum = Math.max(0, Number(container.scrollHeight || 0) - Number(container.clientHeight || 0));
  const viewport = Math.max(120, Number(container.clientHeight || window.innerHeight || 600));
  const factor = amount === 'small' ? 0.3 : amount === 'large' ? 0.9 : 0.62;
  const target = direction === 'top'
    ? 0
    : direction === 'bottom'
      ? maximum
      : Math.max(0, Math.min(maximum, before + (direction === 'down' ? 1 : -1) * viewport * factor));

  suppressAssistantScrollUntil = Date.now() + 1_000;
  if (typeof container.scrollTo === 'function') container.scrollTo({ top: target, behavior: 'smooth' });
  else container.scrollTop = target;
  await waitForPointerDelay(420);
  const after = Number(container.scrollTop || 0);
  return {
    ok: Math.abs(after - before) >= 1 || (direction === 'top' && before === 0) || (direction === 'bottom' && before === maximum),
    moved: Math.abs(after - before) >= 1,
    atStart: after <= 1,
    atEnd: maximum <= 1 || after >= maximum - 1
  };
}

// Fallback: text-based search (for HIGHLIGHT_ELEMENT without ID)
function findElementByText(searchText) {
  const lower = searchText.toLowerCase();
  const surface = getActiveModalSurface() || document;
  const candidates = surface.querySelectorAll('button, a, [role="button"], [role="menuitem"], nav a, .sidebar a, input[type="submit"], h1, h2, h3, h4, label, span, p');
  let bestMatch = null;
  let bestScore = 0;

  candidates.forEach(el => {
    const text = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().toLowerCase();
    if (!text || text.length > 100 || text.length < 2) return;
    if (text === lower && text.length >= bestScore) {
      bestMatch = el;
      bestScore = text.length + 1000;
    } else if (lower.includes(text) && text.length > bestScore) {
      bestMatch = el;
      bestScore = text.length;
    }
  });

  return bestMatch;
}

// ============================================================================
// Auto-start: check if session is active
// ============================================================================

chrome.runtime.sendMessage({ type: 'GET_SESSION_STATE' }).then(response => {
  assistantSessionActive = response?.active === true;
  setTrainingCapture(response?.training === true);
  refreshModalObserver();
  refreshAssistantInteractionCapture();
}).catch(() => {});

function trainingLabel(element) {
  if (!(element instanceof HTMLElement)) return '';
  const labelled = element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('placeholder');
  const label = element.id ? [...document.querySelectorAll('label[for]')].find(node => node.htmlFor === element.id)?.textContent : '';
  return trainingSafeText(label || labelled || element.textContent || element.getAttribute('name') || element.tagName, 240);
}

function trainingSafeText(value, maxLength = 240) {
  return String(value || '')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\+?\d(?:[ .()-]?\d){7,}/g, '[phone]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function trainingPath() {
  return `${location.origin}${location.pathname}`;
}

function resolveTrainingClickTarget(origin) {
  if (!(origin instanceof Element)) return null;
  const semantic = origin.closest(
    'button,a[href],input[type="button"],input[type="submit"],input[type="checkbox"],input[type="radio"],' +
    '[role="button"],[role="tab"],[role="menuitem"],[role="link"],[role="option"],[role="switch"],' +
    '[onclick],[tabindex]:not([tabindex="-1"])'
  );
  if (semantic instanceof HTMLElement) return semantic;

  // Some Limova cards are React click targets without a semantic role. Limit
  // this fallback to the nearest visible ancestor that explicitly uses the
  // pointer cursor so a click on ordinary page text is never recorded as a button.
  let candidate = origin instanceof HTMLElement ? origin : origin.parentElement;
  let pointerTarget = null;
  for (let depth = 0; candidate && depth < 6; depth += 1, candidate = candidate.parentElement) {
    if (candidate === document.body) break;
    if (window.getComputedStyle(candidate).cursor === 'pointer') pointerTarget = candidate;
    else if (pointerTarget) break;
  }
  return pointerTarget;
}

function trainingControlType(target) {
  if (target instanceof HTMLButtonElement) return 'bouton';
  if (target instanceof HTMLAnchorElement) return 'lien';
  if (target instanceof HTMLInputElement) return target.type || 'champ';
  return target.getAttribute('role') || 'contrôle cliquable';
}

function safeElementIdentifier(value) {
  const identifier = String(value || '').trim();
  return /^[a-zA-Z][a-zA-Z0-9_.:-]{0,119}$/.test(identifier) ? identifier : '';
}

function trainingZone(target) {
  if (target.closest('[role="dialog"],[aria-modal="true"],dialog,[class*="modal"]')) return 'modal';
  if (target.closest('nav,[role="navigation"],[class*="sidebar"],[class*="nav"]')) return 'nav';
  if (target.closest('header,[class*="header"],[class*="topbar"]')) return 'header';
  if (target.closest('form,[class*="form"]')) return 'form';
  if (target.closest('footer')) return 'footer';
  return 'main';
}

function trainingSection(target) {
  const scope = target.closest('article,[role="listitem"],li,tr,section,fieldset,[class*="card"],[class*="panel"],[class*="group"]');
  if (!scope) return '';
  const heading = scope.querySelector('h1,h2,h3,h4,legend,[data-title],[class*="title"]');
  return heading && heading !== target ? trainingSafeText(heading.textContent, 160) : '';
}

function trainingOccurrence(target, controlName) {
  const candidates = [...document.querySelectorAll(
    'button,a[href],input[type="button"],input[type="submit"],[role="button"],[role="tab"],[role="menuitem"],[role="link"],[role="option"],[role="switch"],[onclick],[tabindex]:not([tabindex="-1"])'
  )].filter(candidate => trainingLabel(candidate) === controlName && trainingControlType(candidate) === trainingControlType(target));
  const index = candidates.indexOf(target);
  return index >= 0 ? index + 1 : 1;
}

function captureTrainingClick(event) {
  // Only learn from a real trainer gesture. Programmatic clicks produced by
  // Charly or the application must never become demonstration steps.
  if (!trainingCaptureActive || !event.isTrusted || !(event.target instanceof Element)) return;
  const target = resolveTrainingClickTarget(event.target);
  if (!target) return;
  const controlName = trainingLabel(target);
  const gestureId = crypto.randomUUID?.() || `gesture-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  chrome.runtime.sendMessage({
    type: 'TRAINING_EVENT',
    event: {
      kind: 'click',
      path: trainingPath(),
      label: controlName || `Contrôle ${trainingControlType(target)}`,
      payload: {
        controlName,
        controlType: trainingControlType(target),
        tag: target.tagName.toLowerCase(),
        role: target.getAttribute('role') || '',
        elementId: safeElementIdentifier(target.id),
        testId: safeElementIdentifier(target.getAttribute('data-testid')),
        hrefPath: target instanceof HTMLAnchorElement ? target.pathname : '',
        ariaLabel: trainingSafeText(target.getAttribute('aria-label'), 160),
        title: trainingSafeText(target.getAttribute('title'), 160),
        zone: trainingZone(target),
        section: trainingSection(target),
        occurrence: trainingOccurrence(target, controlName),
        gestureId,
        capturedAt: Date.now(),
        clickedTag: event.target.tagName.toLowerCase(),
        source: 'trainer',
        trusted: true
      }
    }
  }).catch(() => {});
}

function captureTrainingInput(event) {
  if (!trainingCaptureActive || !(event.target instanceof HTMLElement)) return;
  const target = event.target.closest('input,textarea,select,[contenteditable="true"]');
  if (!target || target.matches('input[type="password"],input[type="hidden"],input[type="file"]')) return;
  const descriptor = `${target.getAttribute('name') || ''} ${target.getAttribute('autocomplete') || ''} ${trainingLabel(target)}`;
  if (/password|secret|token|api.?key|credit|card|iban|cvv/i.test(descriptor)) return;
  chrome.runtime.sendMessage({ type: 'TRAINING_EVENT', event: { kind: 'input', path: trainingPath(), label: trainingLabel(target), payload: {
    tag: target.tagName.toLowerCase(),
    inputType: target.getAttribute('type') || target.tagName.toLowerCase(),
    role: target.getAttribute('role') || '',
    elementId: safeElementIdentifier(target.id),
    testId: safeElementIdentifier(target.getAttribute('data-testid')),
    ariaLabel: trainingSafeText(target.getAttribute('aria-label'), 160),
    title: trainingSafeText(target.getAttribute('title'), 160),
    zone: trainingZone(target),
    section: trainingSection(target),
    filled: true
  } } }).catch(() => {});
}

function setTrainingCapture(active) {
  if (trainingCaptureActive === active) return;
  trainingCaptureActive = active;
  document[active ? 'addEventListener' : 'removeEventListener']('click', captureTrainingClick, true);
  document[active ? 'addEventListener' : 'removeEventListener']('change', captureTrainingInput, true);
  refreshAssistantInteractionCapture();
}

function assistantInteractionPayload(kind, target = null) {
  const control = target instanceof Element ? resolveTrainingClickTarget(target) || target.closest('input,textarea,select,[contenteditable="true"]') : null;
  return {
    kind,
    path: trainingPath(),
    contextVersion: Number(document.documentElement.dataset.limovaContextVersion || 0),
    label: control instanceof HTMLElement ? trainingLabel(control) : '',
    controlType: control instanceof HTMLElement ? trainingControlType(control) : '',
    zone: control instanceof HTMLElement ? trainingZone(control) : '',
    filled: kind === 'input' ? true : undefined
  };
}

function captureAssistantClick(event) {
  if (!assistantSessionActive || trainingCaptureActive || !event.isTrusted || !(event.target instanceof Element)) return;
  if (event.target.closest(`#${AGENT_PRESENCE_HOST_ID}`)) return;
  const target = resolveTrainingClickTarget(event.target);
  if (!target) return;
  chrome.runtime.sendMessage({
    type: 'USER_PAGE_INTERACTION',
    interaction: assistantInteractionPayload('click', target)
  }).catch(() => {});
}

function captureAssistantInput(event) {
  if (!assistantSessionActive || trainingCaptureActive || !event.isTrusted || !(event.target instanceof Element)) return;
  const target = event.target.closest('input,textarea,select,[contenteditable="true"]');
  if (!target || target.matches('input[type="password"],input[type="hidden"],input[type="file"]')) return;
  chrome.runtime.sendMessage({
    type: 'USER_PAGE_INTERACTION',
    interaction: assistantInteractionPayload('input', target)
  }).catch(() => {});
}

function captureAssistantScroll(event) {
  if (!assistantSessionActive || trainingCaptureActive || Date.now() < suppressAssistantScrollUntil) return;
  if (event?.isTrusted === false) return;
  clearTimeout(assistantScrollTimer);
  assistantScrollTimer = setTimeout(() => {
    chrome.runtime.sendMessage({
      type: 'USER_PAGE_INTERACTION',
      interaction: assistantInteractionPayload('scroll')
    }).catch(() => {});
  }, 180);
}

function refreshAssistantInteractionCapture() {
  const active = assistantSessionActive && !trainingCaptureActive;
  if (assistantInteractionCaptureActive === active) return;
  assistantInteractionCaptureActive = active;
  document[active ? 'addEventListener' : 'removeEventListener']('click', captureAssistantClick, true);
  document[active ? 'addEventListener' : 'removeEventListener']('input', captureAssistantInput, true);
  window[active ? 'addEventListener' : 'removeEventListener']('scroll', captureAssistantScroll, true);
  if (!active) {
    clearTimeout(assistantScrollTimer);
    assistantScrollTimer = null;
  }
}
