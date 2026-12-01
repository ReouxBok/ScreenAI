// approval.js — The window where the person approves or refuses on this device (DEL-2348).
//
// The URL only carries an opaque id; the details come from the service worker and are
// written with textContent only (element names come from web pages and are never parsed
// as HTML), each page text isolated in its own <bdi> so it cannot reorder the sentence
// around it. « Refuser » has the focus; Escape refuses; Return never approves;
// « Autoriser » only works once the request has been on screen for its minimum time,
// counted again each time the window gets the focus back, and never while the window
// does not have the focus (the service worker checks both again). Closing the window
// refuses (the service worker sees it go). On expiry the window stays and says so: the
// service worker closes it and answers « no answer », never « refused ».
// « Autoriser pour ce site pendant cette tâche » (DEL-2348) appears only when the request
// offers it (`site_grant`), under the same minimum time and focus rules as « Autoriser ».
(function approvalWindow() {
  const id = new URLSearchParams(location.search).get('id') || '';
  const $ = elementId => document.getElementById(elementId);
  // One pass over the template: a page text that looks like a placeholder stays as is.
  const PLACEHOLDER = /\{(\w+)\}/g;
  // The service worker keeps the request open: the person can click again.
  const RETRYABLE_ERRORS = ['too_early', 'not_focused'];
  const template = key => (typeof globalThis.t === 'function' ? globalThis.t(key) : key);
  const hasValue = (values, name) => Object.prototype.hasOwnProperty.call(values, name);
  const tr = (key, values = {}) => template(key)
    .replace(PLACEHOLDER, (match, name) => (hasValue(values, name) ? String(values[name]) : match));
  let details = null;
  let deciding = false;
  let countdownTimer = null;
  let armTimer = null;
  let allowAfter = Infinity;

  // The template as nodes: its own words as text, each value in a <bdi>.
  function trNodes(key, values = {}) {
    const text = template(key);
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(PLACEHOLDER)) {
      nodes.push(document.createTextNode(text.slice(last, match.index)));
      if (hasValue(values, match[1])) {
        const value = document.createElement('bdi');
        value.textContent = String(values[match[1]]);
        nodes.push(value);
      } else {
        nodes.push(document.createTextNode(match[0]));
      }
      last = match.index + match[0].length;
    }
    nodes.push(document.createTextNode(text.slice(last)));
    return nodes;
  }

  function closeSoon() {
    clearInterval(countdownTimer);
    setTimeout(() => window.close(), 150);
  }

  function setApproving(disabled) {
    $('approve').disabled = disabled;
    $('approveSite').disabled = disabled;
  }

  function disarm() {
    clearTimeout(armTimer);
    allowAfter = Infinity;
    setApproving(true);
  }

  // « Autoriser » becomes usable after `waitMs` with the focus, never before allow_after.
  function arm(waitMs) {
    if (!details) return;
    clearTimeout(armTimer);
    allowAfter = Math.max(details.allow_after, Date.now() + waitMs);
    setApproving(true);
    armTimer = setTimeout(() => { if (details) setApproving(false); }, Math.max(0, allowAfter - Date.now()));
  }

  async function decide(decision) {
    if (deciding || !details) return;
    const approving = decision === 'approve' || decision === 'approve_site';
    if (approving && (Date.now() < allowAfter || $('approve').disabled)) return;
    deciding = true;
    const answer = await Promise.resolve(chrome.runtime.sendMessage({ type: 'TEAM_APPROVAL_DECIDE', id, decision })).catch(() => null);
    if (approving && !answer?.ok) {
      deciding = false;
      // Too early or without the focus for the service worker: the request stays open,
      // and the person learns why nothing happened.
      if (RETRYABLE_ERRORS.includes(answer?.error)) {
        $('notice').textContent = tr('approvalTryAgain');
        $('notice').hidden = false;
        return;
      }
      // The service worker no longer knows it (it restarted, or the request ended).
      expired();
      return;
    }
    setApproving(true);
    $('deny').disabled = true;
    closeSoon();
  }

  function stepNodes(step) {
    const values = { target: step.target || '', value: step.value || '', key: step.key || '', count: step.files || 0 };
    if (step.action === 'key') return trNodes(step.target ? 'approvalStep_keyIn' : 'approvalStep_key', values);
    const key = `approvalStep_${step.action}`;
    // An action this window has no words for is named as such, never as a click.
    return template(key) === key ? trNodes('approvalStep_other', values) : trNodes(key, values);
  }

  function stepItem(step) {
    const item = document.createElement('li');
    item.append(...stepNodes(step));
    if (step.generated) {
      const note = document.createElement('small');
      note.className = 'generated';
      note.textContent = ` ${tr('approvalGeneratedName')}`;
      item.append(note);
    }
    // The whole text that will be typed, as it will be typed.
    if (step.action === 'fill') {
      const typed = document.createElement('pre');
      typed.className = 'typed';
      typed.textContent = step.value || '';
      item.append(typed);
    }
    return item;
  }

  function expired() {
    clearInterval(countdownTimer);
    disarm();
    $('title').textContent = tr('approvalExpired');
    $('countdown').textContent = '';
    $('approve').hidden = true;
    $('approveSite').hidden = true;
    $('deny').disabled = false;
    $('deny').textContent = tr('approvalClose');
    $('deny').onclick = closeSoon;
    details = null;
  }

  // DEL-2348: a higher level asked from the Limova app, confirmed here like on the Mac's
  // consent card: what Limova may then do in this Chrome, what stays protected, the risks.
  function renderConsent() {
    const level = details.level === 'approve_for_me' ? 'approve_for_me' : 'full_access';
    document.body.classList.add('consenting');
    $('title').textContent = tr(`consentTitle_${level}`);
    $('reason').textContent = tr(`consentIntro_${level}`);
    $('reason').hidden = false;
    $('steps').replaceChildren();
    $('steps').hidden = true;
    const row = document.createElement('div');
    row.className = 'row';
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '\u{1F310}\uFE0E';
    const text = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = tr('consentRowBrowserTitle');
    text.append(title, document.createTextNode(tr(`consentRowBrowser_${level}`)));
    row.append(icon, text);
    const rows = document.createElement('div');
    rows.className = 'rows';
    rows.append(row);
    const kept = document.createElement('p');
    kept.textContent = tr('consentProtected');
    const risks = document.createElement('p');
    risks.textContent = tr('consentRisks');
    $('consent').replaceChildren(rows, kept, risks);
    $('consent').hidden = false;
    $('approve').textContent = tr('consentConfirm');
    $('approve').classList.add('warning');
    $('deny').textContent = tr('consentCancel');
  }

  function titleNodes(product) {
    if (details.kind === 'request_tab') {
      return details.domain ? trNodes('approvalTitleTabSite', { product, site: details.domain }) : trNodes('approvalTitleTab', { product });
    }
    return details.domain ? trNodes('approvalTitleAction', { product, site: details.domain }) : trNodes('approvalTitleActionNoSite', { product });
  }

  function render() {
    document.documentElement.style.setProperty('--product', details.productColor || '#F15A24');
    $('productLabel').textContent = details.productLabel || 'Limova';
    const product = details.productLabel || 'Limova';
    if (details.kind === 'autonomy') {
      renderConsent();
      startCountdown();
      return;
    }
    $('title').replaceChildren(...titleNodes(product));
    const reasonKey = details.reason ? `approvalReason_${details.reason}` : '';
    const reason = reasonKey && template(reasonKey) !== reasonKey ? tr(reasonKey) : '';
    const reasonNodes = reason ? [document.createTextNode(reason)] : [];
    if (details.explanation) {
      if (reason) reasonNodes.push(document.createTextNode(' '));
      reasonNodes.push(...trNodes('approvalWhy', { text: details.explanation }));
    }
    $('reason').replaceChildren(...reasonNodes);
    $('reason').hidden = reasonNodes.length === 0;
    $('steps').replaceChildren(...(details.steps || []).map(stepItem));
    // A grant of this task already covers this site, but this step always asks.
    $('granted').replaceChildren(...(details.granted_site ? trNodes('approvalGrantActive', { site: details.granted_site }) : []));
    $('granted').hidden = !details.granted_site;
    if (details.site_grant === true && details.domain) {
      $('approveSite').replaceChildren(...trNodes('approvalAllowSite', { site: details.domain }));
      $('approveSite').hidden = false;
    }
    startCountdown();
  }

  function startCountdown() {
    const tick = () => {
      const left = Math.max(0, Math.round((Number(details?.expires_at) - Date.now()) / 1000));
      if (left > 0) {
        $('countdown').textContent = tr(details?.kind === 'autonomy' ? 'consentCountdown' : 'approvalCountdown', { seconds: left });
        return;
      }
      // Too late to approve; the service worker closes the window and answers « no answer ».
      clearInterval(countdownTimer);
      disarm();
      $('countdown').textContent = tr('approvalExpired');
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
    $('deny').focus();
    arm(0);
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      decide('deny');
      return;
    }
    // Return never approves, whichever button has the focus.
    if (event.key === 'Enter') event.preventDefault();
  }

  // Another window on top (a page's popup, another app): « Autoriser » waits for the
  // focus to come back, then for the minimum display time again.
  function onFocus() {
    if (details && document.visibilityState !== 'hidden') arm(details.min_display_ms ?? 0);
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') disarm();
    else onFocus();
  }

  $('approve').addEventListener('click', () => decide('approve'));
  $('approveSite').addEventListener('click', () => decide('approve_site'));
  $('deny').addEventListener('click', () => decide('deny'));
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('blur', disarm);
  window.addEventListener('focus', onFocus);

  async function start() {
    await Promise.resolve(globalThis.loadLangPreference?.()).catch(() => {});
    globalThis.applyTranslations?.();
    const response = await Promise.resolve(chrome.runtime.sendMessage({ type: 'TEAM_APPROVAL_GET', id })).catch(() => null);
    if (!response?.ok) {
      expired();
      return;
    }
    details = response.details;
    render();
  }

  start();
})();
