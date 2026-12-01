// page-actions.js — Functions injected in a tab to act on it (TEAM-724).
//
// Like page-snapshot.js, each function is passed to chrome.scripting.executeScript and
// runs in the extension's ISOLATED world; each is SELF-CONTAINED. They act only on an
// element of the map that `pageSnapshot` stored in that world, named by its id and
// snapshot id. No selector, script or coordinate ever comes from the server: clicks
// target the mapped element itself, at its own centre.
//
// Before acting, `performPageAction` re-checks that the map is the asked snapshot, that
// the page did not navigate, that the element is still there, visible and enabled, and
// that its name is still the one the service worker approved. It then starts a
// MutationObserver so `collectPageVerification` can say whether the page changed.
//
// TEAM-751 adds two actions:
// - `key` (`browser.press_key`). A key event a script creates (`isTrusted: false`) has
//   no default action: a synthetic Tab moves no focus, a synthetic Backspace deletes
//   nothing. So the page gets keydown, keypress (Enter, Space) and keyup, as a person's
//   key would, and when it did not cancel them the action performs what the browser
//   would have done (move the focus, submit, click, edit the text, pick the next option,
//   scroll, close a dialog). Without an element the key goes to the focused element.
// - `upload` (`browser.upload`). The files come as base64 and become `File`s in a
//   `DataTransfer`, assigned to the file input (`input` and `change` follow), or dropped
//   on a drop area (`dragenter`, `dragover`, `drop`). Nothing of them is kept here.

export function performPageAction(options) {
  const kit = globalThis.__limovaBrowserKit;
  const action = options?.action;
  // A key without an element goes to whatever has the focus in this frame.
  const focusedOnly = action === 'key' && !options?.elementId;
  const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
  if (!kit) return { ok: false, code: 'stale_snapshot' };
  if (!focusedOnly && (!map || map.snapshotId !== options?.snapshotId || map.path !== kit.pagePath())) {
    return { ok: false, code: 'stale_snapshot' };
  }
  function deepActive() {
    let node = document.activeElement;
    while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
    return node;
  }
  let el;
  if (focusedOnly) {
    el = deepActive() || document.body || document.documentElement;
  } else {
    el = map.elements.get(String(options?.elementId || ''));
    // A hidden file input is reachable through its label or button (TEAM-751), a hidden
    // checkbox through its styled box (DEL-2348).
    const shown = el && (action === 'upload' && kit.isFileInput(el) ? kit.fileReachable(el)
      : kit.isCheckableInput?.(el) ? kit.checkableReachable(el) : kit.isRendered(el));
    if (!el || !el.isConnected || !shown || kit.isDisabled(el)) return { ok: false, code: 'element_not_found' };
    // The name read_page gave (DEL-2348: a generated one for an unnamed control).
    const liveName = typeof kit.displayNameOf === 'function' ? kit.displayNameOf(el) : kit.nameOf(el);
    if (kit.normalize(liveName) !== kit.normalize(options?.expectName)) return { ok: false, code: 'stale_snapshot' };
  }

  function startWatch() {
    const previous = globalThis.__limovaBrowserWatch;
    // A batch keeps one watcher across its steps, so the final verification sees
    // every change, not only the last step's.
    if (options?.keepWatch && previous?.observer) return;
    try { previous?.observer?.disconnect(); } catch (_) { /* ignore */ }
    // The messages already shown, by element: the same element showing the same text
    // again after the action (« Modifications enregistrées » twice) still counts.
    const before = new Map();
    document.querySelectorAll('[role="alert"], [role="alertdialog"], [role="status"], [aria-live]:not([aria-live="off"]), output').forEach(node => {
      const text = kit.clean(node.textContent);
      if (text) before.set(node, text);
    });
    const touched = new WeakSet();
    // DEL-2348: the controls shown before the action, so the next read can point at
    // the ones it revealed (a menu, a pop-up).
    const shownBefore = new WeakSet();
    if (kit.INTERACTIVE_SELECTOR) {
      let scanned = 0;
      for (const node of document.querySelectorAll(kit.INTERACTIVE_SELECTOR)) {
        if (scanned++ >= 3000) break;
        if (kit.reachable(node)) shownBefore.add(node);
      }
    }
    const watch = {
      mutations: 0, structural: 0, lastAt: 0, startedAt: Date.now(), before, touched, shownBefore, observer: null,
      resources: performance.getEntriesByType?.('resource')?.length || 0
    };
    watch.observer = new MutationObserver(records => {
      watch.mutations += records.length;
      let meaningful = false;
      for (const record of records) {
        // A message region the page rewrote during the action, even with the same words.
        if (record.type !== 'attributes') {
          const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
          const region = node?.closest?.('[role="alert"], [role="alertdialog"], [role="status"], [aria-live]:not([aria-live="off"]), output');
          if (region) touched.add(region);
        }
        if (record.type === 'childList' && (record.addedNodes.length || record.removedNodes.length)) watch.structural += 1;
        // An animation rewrites `style` many times a second: it is not the page
        // answering (DEL-2348), so it does not keep the page from being quiet.
        if (record.type !== 'attributes' || record.attributeName !== 'style') meaningful = true;
      }
      if (meaningful) watch.lastAt = Date.now();
    });
    watch.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    globalThis.__limovaBrowserWatch = watch;
  }

  function fire(target, type, init = {}) {
    const rect = target.getBoundingClientRect();
    const base = {
      bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, ...init
    };
    if (type.startsWith('pointer') && typeof PointerEvent === 'function') {
      target.dispatchEvent(new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    } else if (!type.startsWith('pointer')) {
      target.dispatchEvent(new MouseEvent(type, base));
    }
  }

  function clickElement(node) {
    // A checkbox the page hides behind a styled box is clicked where a person clicks it
    // (DEL-2348); if that box does not toggle it, the checkbox itself is clicked.
    if (kit.isCheckableInput?.(node) && !kit.isRendered(node)) {
      const box = kit.checkableWrapperOf(node);
      const before = node.checked;
      if (box) clickAt(box);
      if (!box || node.checked === before) clickAt(node);
      return;
    }
    clickAt(node);
  }

  // The way a browser moves the pointer onto a node: « out »/« leave » on what it leaves,
  // « over » on the node, and the non-bubbling « enter » on every element it enters,
  // outermost first (DEL-2348). A calendar that keeps a day only after its own
  // `mouseenter` (Air France's range picker listens on the day, not on its inner label)
  // never sees one fired on the label alone, so the day was « clicked » but not kept.
  function composedChain(node) {
    const chain = [];
    for (let current = node; current && current.nodeType === 1; current = current.parentElement || current.getRootNode?.()?.host || null) {
      chain.push(current);
    }
    return chain;
  }
  function hoverInto(node, pointerOn, mouseOn) {
    const previous = globalThis.__limovaHovered?.isConnected ? globalThis.__limovaHovered : null;
    const entering = composedChain(node);
    const leaving = previous && previous !== node ? composedChain(previous) : [];
    const kept = new Set(entering.filter(element => leaving.includes(element)));
    if (previous && previous !== node) {
      pointerOn(previous, 'pointerout');
      mouseOn(previous, 'mouseout');
      for (const element of leaving) {
        if (kept.has(element)) break;
        pointerOn(element, 'pointerleave', { bubbles: false });
        mouseOn(element, 'mouseleave', { bubbles: false });
      }
    }
    pointerOn(node, 'pointerover');
    mouseOn(node, 'mouseover');
    for (const element of entering.filter(element => !kept.has(element)).reverse()) {
      pointerOn(element, 'pointerenter', { bubbles: false });
      mouseOn(element, 'mouseenter', { bubbles: false });
    }
    pointerOn(node, 'pointermove');
    mouseOn(node, 'mousemove');
    globalThis.__limovaHovered = node;
  }

  // Charly's dispatchCompletePointerClick (content.js): the browser's event order,
  // hover first, aimed at the deepest node under the centre when it belongs to the
  // target (a calendar day's inner span holds the handler), then one click event so a
  // framework's delegated onClick runs exactly once.
  function clickAt(target) {
    target.scrollIntoView?.({ block: 'center', inline: 'center' });
    const rect = target.getBoundingClientRect();
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    const point = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(clientX, clientY) : null;
    const eventTarget = point instanceof HTMLElement && target.contains(point) ? point : target;
    const shared = { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 0, buttons: 1, detail: 1 };
    const PointerCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    const pointerOn = (node, type, overrides = {}) => node.dispatchEvent(new PointerCtor(type, { ...shared, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...overrides }));
    const mouseOn = (node, type, overrides = {}) => node.dispatchEvent(new MouseEvent(type, { ...shared, buttons: 0, ...overrides }));
    const pointer = type => pointerOn(eventTarget, type, { buttons: type === 'pointerup' ? 0 : 1 });
    const mouse = (type, overrides = {}) => mouseOn(eventTarget, type, { buttons: 1, ...overrides });
    hoverInto(eventTarget, pointerOn, mouseOn);
    pointer('pointerdown');
    mouse('mousedown');
    const focusTarget = target.matches?.('input, textarea, select, [contenteditable="true"]') ? target : eventTarget;
    try { focusTarget.focus?.({ preventScroll: true }); } catch (_) { /* ignore */ }
    pointer('pointerup');
    mouse('mouseup', { buttons: 0 });
    // A click event with the pointer's position and `detail: 1`, as a person's click
    // has — not `element.click()`, whose event has no position and `detail: 0`: Air
    // France's calendar ignores that one, so the day never stayed picked (DEL-2348).
    // A dispatched click still runs the element's default action (a link, a checkbox,
    // a submit button), once.
    mouse('click', { buttons: 0 });
  }

  // DEL-2348 (trusted input): where a person's pointer lands on the element, in the top
  // frame's viewport (CSS pixels, what Chrome's Input.dispatchMouseEvent takes). Null
  // when the service worker should keep page events: a checkbox behind its styled box,
  // an element off screen or with something else under its centre.
  function locatePoint(node) {
    if (kit.isCheckableInput?.(node) && !kit.isRendered(node)) return null;
    node.scrollIntoView?.({ block: 'center', inline: 'center' });
    const rect = node.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    const host = node.getRootNode?.()?.host;
    if (hit && hit !== node && !node.contains(hit) && hit !== host) return null;
    return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
  }

  // DEL-2348 (navigation): something on top of the element (a cookie banner, a dialog,
  // an open calendar) would take a person's click. Say what, never click through it.
  function occluded(node) {
    node.scrollIntoView?.({ block: 'center', inline: 'center' });
    const cover = typeof kit.occluderOf === 'function' ? kit.occluderOf(node) : null;
    if (!cover) return null;
    const popup = typeof kit.transientPopup === 'function' ? kit.transientPopup() : null;
    // An open calendar or menu often lays a bare, invisible backdrop over the page so a
    // click outside closes it (Air France's date picker, DEL-2348). That backdrop is the
    // open popup's, not a layer of its own: say so, and let the batch close it.
    // The layer holding that popup counts as the popup too (a click on it lands outside
    // the calendar, which closes it).
    const backdrop = Boolean(popup) && !popup.popup.contains(cover) && (cover.contains?.(popup.popup)
      || (!kit.visibleText(cover) && !cover.querySelector?.('a[href], button, input, select, textarea, [role]')));
    const name = backdrop
      ? kit.clean(popup.popup.getAttribute?.('aria-label') || '', 60) || 'une fenêtre ouverte'
      : kit.clean(cover.getAttribute?.('aria-label') || kit.visibleText(cover) || cover.tagName.toLowerCase(), 60);
    return {
      ok: false,
      code: 'target_occluded',
      message: `« ${name} » est au-dessus de cet élément.`,
      popup: backdrop || Boolean(popup && (popup.popup === cover || popup.popup.contains(cover)))
    };
  }

  function isDatePick(node) {
    if (kit.isCalendarCell?.(node)) return true;
    const name = typeof kit.displayNameOf === 'function' ? kit.displayNameOf(node) : kit.nameOf(node);
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(name)) return true;
    if (/\b\d{1,2}(?:er)?\s+(?:janv|févr|fevr|mars|avr|mai|juin|juil|août|aout|sept|oct|nov|déc|dec|jan|feb|mar|apr|may|jun|jul|aug|sep)[a-zéû]*\.?\s+\d{4}\b/i.test(name)) return true;
    if (/\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+\d{4}\b/i.test(name)) return true;
    return /^\d{1,2}\b/.test(name) && Boolean(node.closest('[role="grid"], table, [class*="calendar" i], [class*="datepicker" i]'));
  }

  function inCalendar(node) {
    // A calendar's own button (« Confirmer », « Mois suivant »): some ancestor a few levels
    // up holds day cells. Its nearest « calendar » wrapper may be only its footer.
    for (let current = node.parentElement, level = 0; current && current !== document.body && level < 8; current = current.parentElement, level += 1) {
      for (const cell of current.querySelectorAll('button, [role="gridcell"], td')) {
        if (cell !== node && isDatePick(cell)) return true;
      }
    }
    return false;
  }

  // The fields that show a calendar's dates: the controls that opened it, then the
  // date-like fields outside it (a date input, « Dates de voyage », « Départ »).
  function dateFieldsNear(node) {
    const DATE_HINT = /(date|départ|depart|retour|aller|arriv|check.?in|check.?out|séjour|sejour|quand|when)/i;
    const found = [];
    const add = field => {
      if (field && !found.includes(field) && found.length < 4 && !kit.isSensitive(field)) found.push(field);
    };
    const popup = node.closest('[role="dialog"], [role="grid"], [popover], [class*="calendar" i], [class*="datepicker" i]');
    if (popup?.id && typeof CSS !== 'undefined' && CSS.escape) {
      document.querySelectorAll(`[aria-controls~="${CSS.escape(popup.id)}"]`).forEach(add);
    }
    document.querySelectorAll('[aria-expanded="true"][aria-haspopup]').forEach(field => { if (!popup || !popup.contains(field)) add(field); });
    for (const field of document.querySelectorAll('input, button, [role="combobox"], [role="button"]')) {
      if (found.length >= 4) break;
      if ((popup && popup.contains(field)) || !kit.isRendered(field)) continue;
      const type = kit.inputType(field);
      const hay = [kit.nameOf(field), field.getAttribute('name'), field.id, field.getAttribute('placeholder')].join(' ');
      if (type === 'date' || type === 'datetime-local' || (field.matches('input, [aria-haspopup]') && DATE_HINT.test(hay))) add(field);
    }
    return found;
  }

  function dispatchValueEvents(target, data) {
    const InputEventCtor = typeof InputEvent === 'function' ? InputEvent : Event;
    target.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, inputType: 'insertText', data }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ------------------------------------------------------------------ keys (TEAM-751)

  const KEYS = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    // The DOM calls the space bar ' ' (KeyboardEvent.key) and 'Space' (code).
    Space: { key: ' ', code: 'Space', keyCode: 32 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
  };
  const NO_SELECTION_TYPES = ['email', 'number', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range'];

  function textControl(node) {
    return node instanceof HTMLTextAreaElement || (node instanceof HTMLInputElement && kit.isEditable(node));
  }

  function editableRootOf(node) {
    if (!node?.isContentEditable) return null;
    let root = node;
    while (root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
    return root;
  }

  function hasSelection(node) {
    if (node instanceof HTMLInputElement && NO_SELECTION_TYPES.includes(kit.inputType(node))) return false;
    try { return typeof node.selectionStart === 'number'; } catch (_) { return false; }
  }

  function setNativeValue(node, value) {
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(node, value); else node.value = value;
  }

  function inputEvent(node, type, inputType, data) {
    const Ctor = typeof InputEvent === 'function' ? InputEvent : Event;
    return node.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: type === 'beforeinput', composed: true, inputType, data }));
  }

  // Replace [start, end) of a text field with `text`, the way typing does: beforeinput
  // (the page may refuse), the change, then input.
  function editText(node, text, start, end, inputType) {
    if (node.readOnly) return false;
    if (!inputEvent(node, 'beforeinput', inputType, text || null)) return false;
    if (hasSelection(node)) {
      if (text && node.maxLength > 0 && node.value.length - (end - start) + text.length > node.maxLength) return false;
      node.setRangeText(text, start, end, 'end');
    } else {
      // email, number…: no caret to read, so edit at the end.
      const value = String(node.value || '');
      const next = text ? value + text : value.slice(0, Math.max(0, value.length - (end - start)));
      if (text && node.maxLength > 0 && next.length > node.maxLength) return false;
      setNativeValue(node, next);
    }
    inputEvent(node, 'input', inputType, text || null);
    return true;
  }

  function caretRange(node) {
    if (!hasSelection(node)) {
      const length = String(node.value || '').length;
      return { start: length, end: length };
    }
    return { start: node.selectionStart, end: node.selectionEnd };
  }

  function moveCaret(node, to, extend) {
    if (!hasSelection(node)) return;
    const length = node.value.length;
    const position = Math.max(0, Math.min(length, to));
    if (!extend) {
      node.setSelectionRange(position, position);
      return;
    }
    const anchor = node.selectionDirection === 'backward' ? node.selectionEnd : node.selectionStart;
    if (position < anchor) node.setSelectionRange(position, anchor, 'backward');
    else node.setSelectionRange(anchor, position, 'forward');
  }

  function focusPoint(node) {
    if (!hasSelection(node)) return 0;
    return node.selectionDirection === 'backward' ? node.selectionStart : node.selectionEnd;
  }

  function modifySelection(extend, direction, granularity) {
    const selection = document.getSelection?.();
    if (selection && typeof selection.modify === 'function') selection.modify(extend ? 'extend' : 'move', direction, granularity);
  }

  function scrollerOf(node) {
    for (let current = node instanceof Element ? node : null; current && current !== document.body && current !== document.documentElement; current = current.parentElement) {
      const style = getComputedStyle(current);
      const scrollsY = /(auto|scroll|overlay)/.test(style.overflowY || '') && current.scrollHeight > current.clientHeight + 1;
      const scrollsX = /(auto|scroll|overlay)/.test(style.overflowX || '') && current.scrollWidth > current.clientWidth + 1;
      if (scrollsY || scrollsX) return current;
    }
    return null;
  }

  function scrollBy(node, dx, dy) {
    const box = scrollerOf(node);
    if (box) box.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    else window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  }

  function scrollEdge(node, toEnd) {
    const box = scrollerOf(node);
    if (box) box.scrollTo({ top: toEnd ? box.scrollHeight : 0, behavior: 'instant' });
    else window.scrollTo({ top: toEnd ? (document.scrollingElement || document.documentElement).scrollHeight : 0, behavior: 'instant' });
  }

  function viewportOf(node) {
    const box = scrollerOf(node);
    return box ? box.clientHeight : innerHeight;
  }

  function radioGroup(node) {
    if (!(node instanceof HTMLInputElement) || kit.inputType(node) !== 'radio' || !node.name) return null;
    const scope = node.form || node.getRootNode?.() || document;
    return [...scope.querySelectorAll('input[type="radio"]')]
      .filter(radio => radio.name === node.name && (radio.form || null) === (node.form || null) && !kit.isDisabled(radio) && kit.isRendered(radio));
  }

  function stepRadio(node, forward) {
    const group = radioGroup(node);
    if (!group || group.length < 2) return false;
    const index = group.indexOf(node);
    const next = group[(index + (forward ? 1 : group.length - 1)) % group.length];
    next.focus({ preventScroll: true });
    // A click checks it and fires input and change, as the arrow key would.
    next.click();
    return true;
  }

  function stepSelect(node, how) {
    if (!(node instanceof HTMLSelectElement) || node.multiple) return false;
    const options = [...node.options];
    const enabled = options.map((option, index) => ({ option, index })).filter(item => !item.option.disabled);
    if (!enabled.length) return false;
    let target;
    if (how === 'first') target = enabled[0];
    else if (how === 'last') target = enabled.at(-1);
    else if (how === 'next') target = enabled.find(item => item.index > node.selectedIndex);
    else target = [...enabled].reverse().find(item => item.index < node.selectedIndex);
    if (!target || target.index === node.selectedIndex) return false;
    node.selectedIndex = target.index;
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // Tab order: shown, enabled, tabindex >= 0; positive tabindex first (ascending), then
  // document order; one radio per group; inside an open modal dialog when there is one.
  // Frames are skipped: Limova acts in each frame by its own ids.
  function tabbables(current) {
    let scope = document;
    try {
      const modal = [...document.querySelectorAll('dialog[open]')].filter(node => node.matches(':modal')).at(-1);
      if (modal) scope = modal;
    } catch (_) { /* no :modal support */ }
    const nodes = scope.querySelectorAll('a[href], area[href], button, input, select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"])');
    const list = [];
    const radios = new Map();
    for (const node of nodes) {
      if (node instanceof HTMLInputElement && kit.inputType(node) === 'hidden') continue;
      if (node.isContentEditable && node.parentElement?.isContentEditable) continue;
      if (node.tabIndex < 0 || node.disabled || node.closest?.('[inert]')) continue;
      if (!kit.isRendered(node)) continue;
      if (node instanceof HTMLInputElement && kit.inputType(node) === 'radio' && node.name) {
        const key = `${node.form ? 'form' : 'doc'}:${node.name}`;
        const chosen = radios.get(key);
        if (!chosen) {
          radios.set(key, node);
          list.push(node);
        } else if ((node.checked || node === current) && !chosen.checked && chosen !== current) {
          list[list.indexOf(chosen)] = node;
          radios.set(key, node);
        }
        continue;
      }
      list.push(node);
    }
    const positive = list.filter(node => node.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...positive, ...list.filter(node => node.tabIndex === 0)];
  }

  function moveFocus(current, backwards) {
    const order = tabbables(current);
    if (!order.length) return null;
    let index = order.indexOf(current);
    if (index < 0) {
      // Not tabbable itself (the body, a div): continue from where it sits in the page.
      const after = order.findIndex(node => current && current !== document.body
        && (current.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
      index = backwards ? (after < 0 ? order.length : after) : (after < 0 ? -1 : after - 1);
    }
    const next = order[(index + (backwards ? -1 : 1) + order.length) % order.length];
    next.focus();
    if (next instanceof HTMLInputElement && hasSelection(next)) next.select();
    return next;
  }

  function defaultButton(form) {
    for (const control of form.elements) {
      if (kit.submitsForm(control)) return control;
    }
    return null;
  }

  // What a browser does with Enter in a form field: click the default button, or
  // submit when the form has none and only one field that blocks implicit submission.
  function implicitSubmit(field) {
    const form = field.form;
    if (!form) return false;
    const button = defaultButton(form);
    if (button) {
      if (!kit.isDisabled(button)) button.click();
      return true;
    }
    const blocking = [...form.elements].filter(control => control instanceof HTMLInputElement
      && ['text', 'search', 'url', 'tel', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number'].includes(kit.inputType(control)));
    if (blocking.length > 1) return false;
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
    return true;
  }

  function enterActivates(node) {
    if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement || node instanceof HTMLElement && node.tagName === 'SUMMARY') return true;
    if (node instanceof HTMLInputElement && ['submit', 'button', 'reset', 'image'].includes(kit.inputType(node))) return true;
    return ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes((node.getAttribute?.('role') || '').trim());
  }

  function spaceActivates(node) {
    if (node instanceof HTMLButtonElement || node instanceof HTMLElement && node.tagName === 'SUMMARY') return true;
    if (node instanceof HTMLInputElement && ['submit', 'button', 'reset', 'image', 'checkbox', 'radio'].includes(kit.inputType(node))) return true;
    return ['button', 'checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes((node.getAttribute?.('role') || '').trim());
  }

  function closeDialog(node) {
    let dialog = null;
    try {
      dialog = [...document.querySelectorAll('dialog[open]')].filter(item => item.matches(':modal')).at(-1) || null;
    } catch (_) { dialog = null; }
    dialog = dialog || node?.closest?.('dialog[open]') || null;
    if (dialog) {
      if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
      return true;
    }
    try {
      const popover = [...document.querySelectorAll('[popover]')].filter(item => item.matches(':popover-open')
        && (item.getAttribute('popover') || 'auto') !== 'manual').at(-1);
      if (popover) {
        popover.hidePopover();
        return true;
      }
    } catch (_) { /* no popover support */ }
    return false;
  }

  function focusedFacts() {
    const node = deepActive();
    if (!node || node === document.body || node === document.documentElement) return null;
    return { role: kit.roleOf(node), name: kit.clean(kit.nameOf(node), 120) };
  }

  // The browser's own action for the key, run only when the page did not cancel it.
  function keyDefault(node, key, shift) {
    const field = textControl(node) ? node : null;
    const rich = field ? null : editableRootOf(node);
    switch (key) {
      case 'Tab':
        moveFocus(node, shift);
        return;
      case 'Enter':
        if (node instanceof HTMLTextAreaElement) {
          const { start, end } = caretRange(node);
          editText(node, '\n', start, end, 'insertLineBreak');
        } else if (rich) {
          if (!document.execCommand?.('insertParagraph')) document.execCommand?.('insertLineBreak');
        } else if (field) {
          implicitSubmit(field);
        } else if (enterActivates(node)) {
          node.click();
        }
        return;
      case 'Space':
        if (field) {
          const { start, end } = caretRange(field);
          editText(field, ' ', start, end, 'insertText');
        } else if (rich) {
          document.execCommand?.('insertText', false, ' ');
        }
        // A button or a checkbox is clicked after keyup (below), as a browser does.
        return;
      case 'Backspace':
      case 'Delete': {
        const backward = key === 'Backspace';
        if (field) {
          const { start, end } = caretRange(field);
          const value = String(field.value || '');
          if (start !== end) {
            editText(field, '', start, end, backward ? 'deleteContentBackward' : 'deleteContentForward');
          } else if (backward && start > 0) {
            const width = start > 1 && /[\uDC00-\uDFFF]/.test(value[start - 1]) && /[\uD800-\uDBFF]/.test(value[start - 2]) ? 2 : 1;
            editText(field, '', start - width, start, 'deleteContentBackward');
          } else if (!backward && end < value.length && hasSelection(field)) {
            const width = /[\uD800-\uDBFF]/.test(value[end]) && /[\uDC00-\uDFFF]/.test(value[end + 1] || '') ? 2 : 1;
            editText(field, '', end, end + width, 'deleteContentForward');
          }
        } else if (rich) {
          document.execCommand?.(backward ? 'delete' : 'forwardDelete');
        }
        return;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        const down = key === 'ArrowDown';
        if (node instanceof HTMLSelectElement) stepSelect(node, down ? 'next' : 'previous');
        else if (radioGroup(node)) stepRadio(node, down);
        else if (field) moveCaret(field, down ? field.value.length : 0, shift);
        else if (rich) modifySelection(shift, down ? 'forward' : 'backward', 'line');
        else scrollBy(node, 0, down ? 40 : -40);
        return;
      }
      case 'ArrowLeft':
      case 'ArrowRight': {
        const right = key === 'ArrowRight';
        if (node instanceof HTMLSelectElement) return;
        if (radioGroup(node)) stepRadio(node, right);
        else if (field) {
          const { start, end } = caretRange(field);
          if (!shift && start !== end) moveCaret(field, right ? end : start, false);
          else moveCaret(field, focusPoint(field) + (right ? 1 : -1), shift);
        } else if (rich) modifySelection(shift, right ? 'forward' : 'backward', 'character');
        else scrollBy(node, right ? 40 : -40, 0);
        return;
      }
      case 'Home':
      case 'End':
      case 'PageUp':
      case 'PageDown': {
        const toEnd = key === 'End' || key === 'PageDown';
        if (node instanceof HTMLSelectElement) {
          if (key === 'Home' || key === 'End') stepSelect(node, toEnd ? 'last' : 'first');
        } else if (field) moveCaret(field, toEnd ? field.value.length : 0, shift);
        else if (rich) modifySelection(shift, toEnd ? 'forward' : 'backward', key.startsWith('Page') ? 'documentboundary' : 'lineboundary');
        else if (key === 'Home' || key === 'End') scrollEdge(node, toEnd);
        else scrollBy(node, 0, (toEnd ? 1 : -1) * viewportOf(node));
        return;
      }
      case 'Escape':
        closeDialog(node);
        return;
      default:
    }
  }

  function pressKey(target) {
    const spec = KEYS[options?.key];
    if (!spec) return { ok: false, code: 'invalid_args', message: 'Touche inconnue.' };
    const shift = options?.shift === true;
    // Deleting or typing a space edits the field: never in a password, card or code field.
    if (['Backspace', 'Delete', 'Space'].includes(options.key) && kit.isSensitive(target)) {
      return { ok: false, code: 'sensitive_field' };
    }
    if (!focusedOnly) {
      target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      if (deepActive() !== target && typeof target.focus === 'function') {
        target.focus({ preventScroll: true });
        // A field focused by a script gets its caret at the start; a person who clicks
        // into it to edit lands at the end of the text. A field already focused keeps
        // its caret and selection (earlier keys may have set them).
        if (textControl(target) && hasSelection(target)) {
          const length = String(target.value || '').length;
          target.setSelectionRange(length, length);
        }
      }
    }
    startWatch();
    // DEL-2348 (trusted input): the element has the focus; Chrome presses the key, and
    // runs its own default action.
    if (options?.locate) return { ok: true, locate: true, field_state: null };
    const init = {
      key: spec.key, code: spec.code, keyCode: spec.keyCode, which: spec.keyCode,
      shiftKey: shift, bubbles: true, cancelable: true, composed: true
    };
    let cancelled = !target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (options.key === 'Enter' || options.key === 'Space') {
      if (!target.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: spec.keyCode }))) cancelled = true;
    }
    if (!cancelled && target.isConnected) keyDefault(target, options.key, shift);
    // keyup goes where the focus is now (after a Tab, the next field), as with a real key.
    const upTarget = deepActive() && deepActive() !== document.body ? deepActive() : target;
    const upCancelled = !upTarget.dispatchEvent(new KeyboardEvent('keyup', init));
    if (options.key === 'Space' && !cancelled && !upCancelled && target.isConnected && spaceActivates(target)
      && !textControl(target) && !editableRootOf(target)) {
      target.click();
    }
    const fieldNode = textControl(target) || editableRootOf(target) ? target : null;
    return {
      ok: true,
      cancelled,
      focused: focusedFacts(),
      field_state: fieldNode && fieldNode.isConnected ? kit.fieldState(fieldNode) : null
    };
  }

  // ------------------------------------------------------------------ files (TEAM-751)

  function uploadFiles(target) {
    const list = Array.isArray(options?.files) ? options.files : [];
    if (!list.length || list.length > 10) return { ok: false, code: 'invalid_args', message: 'Entre 1 et 10 fichiers.' };
    const input = kit.fileInputFor(target);
    if (input && (kit.isDisabled(input) || !input.isConnected)) return { ok: false, code: 'element_not_found' };
    if (input && list.length > 1 && !input.multiple) {
      return { ok: false, code: 'invalid_args', message: 'Ce champ n’accepte qu’un seul fichier.' };
    }
    const transfer = new DataTransfer();
    for (const item of list) {
      const binary = atob(String(item?.data || ''));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      transfer.items.add(new File([bytes], String(item?.name || 'fichier'), { type: String(item?.mime || '') }));
      // The base64 copy is not needed any more.
      if (item && typeof item === 'object') item.data = null;
    }
    const held = [...transfer.files].map(file => ({ name: file.name, size: file.size }));
    if (input) {
      startWatch();
      input.files = transfer.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const now = [...(input.files || [])].map(file => ({ name: file.name, size: file.size }));
      return { ok: true, files: now, field_state: now.length ? 'filled' : 'empty' };
    }
    // A drop area: it says it takes files by cancelling dragenter or dragover.
    const rect = target.getBoundingClientRect();
    const point = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const drag = type => {
      const event = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...point });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    startWatch();
    const entered = drag('dragenter');
    const over = drag('dragover');
    if (!entered && !over) {
      drag('dragleave');
      return { ok: false, code: 'invalid_args', message: 'Cet élément ne prend pas de fichiers : ni champ de fichier, ni zone de dépôt.' };
    }
    drag('drop');
    return { ok: true, files: held, field_state: null };
  }

  try {
    if (action === 'key') return pressKey(el);
    if (action === 'upload') return uploadFiles(el);

    if (action === 'click' || action === 'download') {
      const blocked = occluded(el);
      if (blocked) return blocked;
      startWatch();
      // DEL-2348 (live test, Air France): a day picked in a calendar. The fields that
      // show the chosen dates are read back after the click (`value_after`), so the
      // agent sees whether the page kept the date before it searches.
      // A calendar's own buttons (« Confirmer », « Mois suivant ») are read back too: some
      // pickers write the dates into the field only when the range is confirmed.
      if (isDatePick(el) || inCalendar(el)) globalThis.__limovaBrowserWatch.dateFields = dateFieldsNear(el);
      // DEL-2348 (trusted input): the service worker clicks there through Chrome.
      const point = options?.locate ? locatePoint(el) : null;
      if (point) return { ok: true, locate: point, field_state: kit.isEditable(el) ? kit.fieldState(el) : null };
      clickElement(el);
      return { ok: true, field_state: kit.isEditable(el) ? kit.fieldState(el) : null };
    }

    if (action === 'fill') {
      if (kit.isSensitive(el)) return { ok: false, code: 'sensitive_field' };
      if (!kit.isEditable(el)) return { ok: false, code: 'invalid_args', message: 'Cet élément n’est pas un champ de saisie.' };
      const value = String(options?.value ?? '');
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.readOnly) return { ok: false, code: 'element_not_found', message: 'Ce champ est en lecture seule.' };
        if (el.maxLength > 0 && value.length > el.maxLength) {
          return { ok: false, code: 'invalid_args', message: `Ce champ accepte au plus ${el.maxLength} caractères.` };
        }
        // A date or time field only takes its own format: a detached copy tells (Charly's probe).
        const DATE_TYPES = { date: 'AAAA-MM-JJ', 'datetime-local': 'AAAA-MM-JJTHH:MM', month: 'AAAA-MM', week: 'AAAA-Www', time: 'HH:MM' };
        const format = DATE_TYPES[kit.inputType(el)];
        if (format && value) {
          const probe = el.cloneNode(false);
          probe.value = value;
          if (probe.value !== value) return { ok: false, code: 'invalid_args', message: `Ce champ attend une date au format ${format}.` };
        }
        startWatch();
        el.scrollIntoView?.({ block: 'center' });
        el.focus({ preventScroll: true });
        // DEL-2348 (trusted input): the service worker clicks into the field and types
        // through Chrome; the verification compares what the page kept.
        const point = options?.locate && !format ? locatePoint(el) : null;
        if (point) {
          // A one-line field drops line breaks (the browser's value sanitization), so the
          // text Chrome types never holds one: no Enter, no submission (DEL-2348 review).
          const multiline = el instanceof HTMLTextAreaElement;
          const typed = multiline ? String(value ?? '') : String(value ?? '').replace(/[\r\n]/g, '');
          const watching = globalThis.__limovaBrowserWatch;
          if (watching) watching.expected = { el, value: typed };
          return { ok: true, locate: point, replace: String(el.value || '').length > 0, multiline, text: typed };
        }
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const setValue = next => { if (setter) setter.call(el, next); else el.value = next; };
        // An autocomplete field (an airport, a city) reacts to keystrokes: the text goes in
        // one character at a time, as a person types it, so its suggestions open.
        const suggests = el.getAttribute('role') === 'combobox' || el.hasAttribute('aria-autocomplete')
          || el.hasAttribute('list') || /listbox|true/.test(el.getAttribute('aria-haspopup') || '');
        if (suggests && value && value.length <= 120) {
          setValue('');
          dispatchValueEvents(el, null);
          let typed = '';
          const InputEventCtor = typeof InputEvent === 'function' ? InputEvent : Event;
          for (const char of value) {
            el.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true, cancelable: true, composed: true }));
            typed += char;
            setValue(typed);
            el.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, inputType: 'insertText', data: char }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true, cancelable: true, composed: true }));
          }
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          setValue(value);
          dispatchValueEvents(el, value);
        }
        // Kept here only, never returned: the verification says whether the page kept it.
        const watch = globalThis.__limovaBrowserWatch;
        if (watch) watch.expected = { el, value };
      } else {
        startWatch();
        el.scrollIntoView?.({ block: 'center' });
        el.focus({ preventScroll: true });
        const selection = document.getSelection?.();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(el);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        const inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, value);
        if (!inserted) {
          el.textContent = value;
          dispatchValueEvents(el, value);
        }
      }
      return { ok: true, field_state: kit.fieldState(el) };
    }

    if (action === 'select') {
      if (!(el instanceof HTMLSelectElement)) {
        return { ok: false, code: 'invalid_args', message: 'Cet élément n’est pas une liste de choix ; utilise un clic.' };
      }
      const wanted = kit.normalize(options?.option);
      const all = [...el.options];
      // An exact label, else the only option containing the words (Charly asks one match).
      const partial = wanted ? all.filter(opt => kit.normalize(opt.label || opt.text).includes(wanted)) : [];
      const option = all.find(opt => kit.normalize(opt.label || opt.text) === wanted)
        || (partial.length === 1 ? partial[0] : null)
        || all.find(opt => opt.value === options?.option);
      if (!option && partial.length > 1) return { ok: false, code: 'invalid_args', message: 'Plusieurs options correspondent : donne le libellé exact.' };
      if (!option) return { ok: false, code: 'invalid_args', message: 'Option introuvable dans cette liste.' };
      if (option.disabled) return { ok: false, code: 'invalid_args', message: 'Cette option est désactivée.' };
      startWatch();
      el.focus({ preventScroll: true });
      option.selected = true;
      dispatchValueEvents(el, null);
      return { ok: true, field_state: kit.fieldState(el), selected: kit.clean(option.label || option.text, 80) };
    }

    if (action === 'check') {
      const want = options?.checked === true;
      const native = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(kit.inputType(el));
      const role = el.getAttribute('role') || '';
      if (!native && !['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(role)) {
        return { ok: false, code: 'invalid_args', message: 'Cet élément n’est pas une case à cocher.' };
      }
      const read = () => (native ? el.checked : el.getAttribute('aria-checked') === 'true');
      if (!want && (native ? kit.inputType(el) === 'radio' : role === 'radio' || role === 'menuitemradio') && read()) {
        return { ok: false, code: 'invalid_args', message: 'Un bouton radio se décoche en choisissant une autre option.' };
      }
      startWatch();
      if (read() !== want) clickElement(el);
      if (read() !== want) return { ok: false, code: 'internal', message: 'La case n’a pas changé d’état.' };
      return { ok: true, field_state: kit.fieldState(el) ?? (want ? 'filled' : 'empty') };
    }

    if (action === 'submit') {
      const form = kit.formOf(el);
      if (!form) return { ok: false, code: 'invalid_args', message: 'Cet élément n’appartient à aucun formulaire.' };
      startWatch();
      const submitter = kit.submitsForm(el) ? el : undefined;
      if (typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit(submitter);
        } catch (_) {
          form.requestSubmit();
        }
      } else if (submitter) {
        submitter.click();
      } else {
        form.submit();
      }
      return { ok: true, field_state: null };
    }
  } catch (error) {
    return { ok: false, code: 'internal', message: String(error?.message || 'action failed').slice(0, 200) };
  }
  return { ok: false, code: 'invalid_args' };
}

// What the page shows after an action. Works on a new document too (after a
// navigation the map and the watcher are gone; messages are still read).
export function collectPageVerification(options) {
  function clean(text, max) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return max && value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }
  function shown(el) {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkVisibilityCSS: true });
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }
  const watch = globalThis.__limovaBrowserWatch || null;
  // At most this many shown message regions are read, and at most this many regions
  // are looked at in all (each hidden one still costs a visibility check).
  const MESSAGE_REGIONS_MAX = 120;
  const MESSAGE_REGIONS_VISITED_MAX = 2000;
  // DEL-2348: only what the page said after the action. A message already there before
  // (a badge count, an old banner) is not the page answering; neither is a bare number.
  const fresh = [];
  let scanned = 0;
  let visited = 0;
  for (const node of document.querySelectorAll('[role="alert"], [role="alertdialog"], [role="status"], [aria-live]:not([aria-live="off"]), output')) {
    if (fresh.length >= 5 || scanned >= MESSAGE_REGIONS_MAX || visited >= MESSAGE_REGIONS_VISITED_MAX) break;
    visited += 1;
    if (!shown(node)) continue;
    scanned += 1;
    const text = clean(typeof node.innerText === 'string' ? node.innerText : node.textContent, 200);
    if (!text || !/\p{L}/u.test(text)) continue;
    if (fresh.includes(text)) continue;
    // Already there, untouched by the action: not the page answering.
    const earlier = watch?.before instanceof Map ? watch.before.get(node) : undefined;
    if (earlier !== undefined && earlier === clean(node.textContent) && !watch?.touched?.has(node)) continue;
    fresh.push(text);
  }
  const messages = fresh;
  let fieldState = null;
  const kit = globalThis.__limovaBrowserKit;
  const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
  if (kit && map && options?.elementId) {
    const el = map.elements.get(String(options.elementId));
    if (el && el.isConnected) fieldState = kit.fieldState(el);
  }
  // DEL-2348 (navigation): a region the page marks busy (results loading), the requests
  // the page made since the action, and whether a typed value stayed in its field.
  let busy = false;
  for (const node of document.querySelectorAll('[aria-busy="true"]')) {
    if (shown(node)) { busy = true; break; }
  }
  const requests = watch && Number.isFinite(watch.resources)
    ? Math.max(0, (performance.getEntriesByType?.('resource')?.length || 0) - watch.resources)
    : 0;
  // DEL-2348 (live test): what the date fields show now, after a day was picked.
  const valueAfter = [];
  // A field drawn as a button shows its value next to it, through the elements that
  // label it (Air France: « Dates de voyage » + « janv. 15 - janv. 22 »), not as text.
  // A typed field's value is read only when it is a date: a date input, or a calendar's
  // own field showing a date (digits and separators). Any other value stays in the page
  // (PRIVACY.md, DEL-2348 review).
  const DATE_TYPES = new Set(['date', 'datetime-local', 'month', 'week', 'time']);
  // A date, strictly: « 15/01/2027 », « 2027-01-15 », « 15 janv. 2027 », « janv. 15 »,
  // or a range of two. A whole month word only (« Marseille » is not « mars »).
  const MONTH = '(?:janvier|janv|février|fevrier|févr|fevr|mars|avril|avr|mai|juin|juillet|juil|août|aout|septembre|sept|octobre|oct|novembre|nov|décembre|decembre|déc|dec|january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|october|november)\\.?(?![a-zà-ÿ])';
  const NUMERIC = '\\d{1,4}[/.\\-]\\d{1,2}(?:[/.\\-]\\d{1,4})?';
  const WORDED = `(?:\\d{1,2}\\s*${MONTH}(?:\\s*\\d{4})?|${MONTH}\\s*\\d{1,2}(?:,?\\s*\\d{4})?)`;
  const DATE_PART = `(?:${NUMERIC}|${WORDED})`;
  const STRICT_DATE = new RegExp(`^${DATE_PART}(?:\\s*(?:-|–|au|to|→)\\s*${DATE_PART})?$`, 'i');
  const DATE_FIELD_HINT = /(date|départ|depart|retour|aller|arriv|check.?in|check.?out|séjour|sejour|quand|when)/i;
  const CONTAINS_DATE = new RegExp(`(?:^|[^\\d])${DATE_PART}`, 'i');
  const shownValueOf = field => {
    if (field instanceof HTMLTextAreaElement) return '';
    if (field instanceof HTMLInputElement) {
      const value = String(field.value || '').trim();
      if (DATE_TYPES.has(kit.inputType(field))) return value;
      const hay = [kit.nameOf(field), field.getAttribute('name'), field.id, field.getAttribute('placeholder')].join(' ');
      return DATE_FIELD_HINT.test(hay) && STRICT_DATE.test(value) ? value : '';
    }
    const own = kit.visibleText(field);
    if (own) return CONTAINS_DATE.test(own) ? own : '';
    const parts = (field.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map(id => document.getElementById(id)).filter(Boolean)
      .map(node => kit.visibleText(node) || node.textContent || '');
    const labelled = parts.length > 1 ? parts.slice(1).join(' ') : '';
    return CONTAINS_DATE.test(labelled) ? labelled : '';
  };
  if (kit && Array.isArray(watch?.dateFields)) {
    for (const field of watch.dateFields) {
      if (!field.isConnected || kit.isSensitive(field)) continue;
      const shownValue = shownValueOf(field);
      valueAfter.push({ field: clean(kit.nameOf(field), 60), value: clean(shownValue, 80) });
    }
  }
  let inputKept = null;
  if (watch?.expected?.el?.isConnected) inputKept = String(watch.expected.el.value ?? '') === String(watch.expected.value);
  const result = {
    ok: true,
    busy,
    requests,
    ...(inputKept === false ? { input_kept: false } : {}),
    ...(valueAfter.length ? { value_after: valueAfter } : {}),
    ...(kit?.blockedBySite?.() === 'captcha' ? { blocked_by_site: 'captcha' } : {}),
    same_document: Boolean(watch),
    mutations: watch ? watch.mutations : 0,
    structural: watch ? watch.structural : 0,
    quiet_ms: watch ? Date.now() - (watch.lastAt || watch.startedAt) : null,
    messages,
    field_state: fieldState,
    title: clean(document.title, 300),
    path: `${location.origin}${location.pathname}`
  };
  if (options?.finish && watch) {
    try { watch.observer?.disconnect(); } catch (_) { /* ignore */ }
    globalThis.__limovaBrowserWatch = null;
    // The next read_page marks the controls this action revealed (DEL-2348).
    if (watch.shownBefore && kit) {
      globalThis.__limovaLastAction = {
        productKey: String(options?.productKey || ''), path: kit.pagePath(), at: Date.now(), shownBefore: watch.shownBefore
      };
    }
  }
  return result;
}

// Scroll the window, or one mapped element (a scrollable list, or into view).
export function scrollPage(options) {
  const direction = options?.direction;
  if (!['down', 'up', 'top', 'bottom'].includes(direction)) return { ok: false, code: 'invalid_args' };
  let target = null;
  if (options?.elementId || options?.snapshotId) {
    const kit = globalThis.__limovaBrowserKit;
    const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
    if (!kit || !map || map.snapshotId !== options?.snapshotId || map.path !== kit.pagePath()) {
      return { ok: false, code: 'stale_snapshot' };
    }
    target = map.elements.get(String(options?.elementId || ''));
    if (!target || !target.isConnected || !kit.isRendered(target)) return { ok: false, code: 'element_not_found' };
  }

  const previous = globalThis.__limovaBrowserWatch;
  try { previous?.observer?.disconnect(); } catch (_) { /* ignore */ }
  const watch = { mutations: 0, structural: 0, lastAt: 0, startedAt: Date.now(), before: new Map(), touched: new WeakSet(), observer: null };
  watch.observer = new MutationObserver(records => {
    watch.mutations += records.length;
    for (const record of records) {
      if (record.type === 'childList' && (record.addedNodes.length || record.removedNodes.length)) watch.structural += 1;
    }
    watch.lastAt = Date.now();
  });
  watch.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  globalThis.__limovaBrowserWatch = watch;

  function maxOf(box, isWindow) {
    return isWindow
      ? (document.scrollingElement || document.documentElement).scrollHeight - innerHeight
      : box.scrollHeight - box.clientHeight;
  }
  function positionOf(box, isWindow) {
    return isWindow ? scrollY : box.scrollTop;
  }
  function nextOf(box, isWindow) {
    const height = isWindow ? innerHeight : box.clientHeight;
    const max = maxOf(box, isWindow);
    const before = positionOf(box, isWindow);
    let next = before;
    if (direction === 'down') next = before + height * 0.85;
    if (direction === 'up') next = before - height * 0.85;
    if (direction === 'top') next = 0;
    if (direction === 'bottom') next = max;
    return { before, max, next: Math.max(0, Math.min(Math.max(0, max), next)) };
  }
  function scrollBox(box, isWindow) {
    const { before, max, next } = nextOf(box, isWindow);
    if (isWindow) scrollTo({ top: next, behavior: 'instant' }); else box.scrollTop = next;
    const after = positionOf(box, isWindow);
    return { moved: Math.abs(after - before) >= 1, at_top: after <= 1, at_bottom: after >= max - 1 };
  }
  // DEL-2348 (trusted input): with `locate`, the page does not scroll itself. It says
  // where the wheel goes (the middle of the visible part of the box) and how far, and
  // keeps the box so scrollReadback() tells what moved after Chrome's wheel.
  function locateWheel(box, isWindow, region) {
    if (!options?.locate || (direction !== 'down' && direction !== 'up')) return null;
    const rect = isWindow
      ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
      : box.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right - left < 8 || bottom - top < 8) return null;
    const x = Math.round((left + right) / 2);
    const y = Math.round((top + bottom) / 2);
    // The wheel must land in the box: something on top (a dialog, a banner) would take it.
    const hit = document.elementFromPoint(x, y);
    if (!hit || (!isWindow && !box.contains(hit))) return null;
    const { before, next } = nextOf(box, isWindow);
    // Nothing left to scroll that way: the page answers as before (moved: false).
    if (Math.abs(next - before) < 1) return null;
    globalThis.__limovaScrollProbe = { box: isWindow ? null : box, isWindow, region: Boolean(region), before };
    return { ok: true, locate: { x, y }, delta_y: Math.round(next - before), ...(region ? { region: true } : {}) };
  }

  if (target) {
    const style = getComputedStyle(target);
    const scrollable = target.scrollHeight > target.clientHeight + 1 && /(auto|scroll|overlay)/.test(style.overflowY || '');
    if (scrollable) return locateWheel(target, false, false) || { ok: true, ...scrollBox(target, false) };
    target.scrollIntoView({ block: 'center' });
    return { ok: true, moved: true, at_top: scrollY <= 1, at_bottom: false };
  }
  // DEL-2348 (navigation): a page that scrolls inside a region (a results list, a
  // dialog) rather than the window: Charly's primaryScrollContainer.
  const kit = globalThis.__limovaBrowserKit;
  const surface = typeof kit?.modalSurface === 'function' ? kit.modalSurface() : null;
  const windowMax = (document.scrollingElement || document.documentElement).scrollHeight - innerHeight;
  if ((surface || windowMax <= 1) && typeof kit?.primaryScrollContainer === 'function') {
    const region = kit.primaryScrollContainer();
    if (region) return locateWheel(region, false, true) || { ok: true, region: true, ...scrollBox(region, false) };
  }
  return locateWheel(null, true, false) || { ok: true, ...scrollBox(null, true) };
}

// DEL-2348 (trusted input): after Chrome's wheel, where the box scrolled by
// scrollPage({ locate }) now stands.
export function scrollReadback() {
  const probe = globalThis.__limovaScrollProbe;
  globalThis.__limovaScrollProbe = null;
  if (!probe) return { ok: false };
  const box = probe.box;
  if (!probe.isWindow && (!box || !box.isConnected)) return { ok: false };
  const max = probe.isWindow
    ? (document.scrollingElement || document.documentElement).scrollHeight - innerHeight
    : box.scrollHeight - box.clientHeight;
  const after = probe.isWindow ? scrollY : box.scrollTop;
  return { ok: true, moved: Math.abs(after - probe.before) >= 1, at_top: after <= 1, at_bottom: after >= max - 1, ...(probe.region ? { region: true } : {}) };
}

// DEL-2348 (navigation): close the open menu, list or calendar that covers a target
// (Charly's dismissTransientPopup): Escape first, then a click on neutral space of the
// editor around it. Never Escape blindly, never a click on a control.
export async function dismissPopup() {
  const kit = globalThis.__limovaBrowserKit;
  const found = typeof kit?.transientPopup === 'function' ? kit.transientPopup() : null;
  if (!found) return { ok: true, dismissed: false };
  const { popup, trigger } = found;
  const gone = () => !popup.isConnected || !kit.isRendered(popup) || (trigger?.isConnected && trigger.getAttribute('aria-expanded') === 'false');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const target = popup.contains(document.activeElement) || document.activeElement === trigger ? document.activeElement : popup;
  for (const type of ['keydown', 'keyup']) {
    target.dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true }));
  }
  await wait(120);
  if (gone()) return { ok: true, dismissed: true, method: 'escape' };
  const editor = trigger?.closest('[role="dialog"], [aria-modal="true"], dialog[open]')
    || popup.parentElement?.closest('[role="dialog"], [aria-modal="true"], dialog[open]');
  const scope = editor || document.body;
  const rect = editor?.getBoundingClientRect() || { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const interactive = 'button, a, input, textarea, select, label, [contenteditable="true"], [role="button"], [role="option"], [role="menuitem"], [role="gridcell"], [onclick]';
  for (const fx of [0.1, 0.5, 0.9]) {
    for (const fy of [0.1, 0.5, 0.9]) {
      const x = Math.round(rect.left + rect.width * fx);
      const y = Math.round(rect.top + rect.height * fy);
      const hit = document.elementFromPoint?.(x, y);
      if (!(hit instanceof HTMLElement) || !scope.contains(hit) || popup.contains(hit) || hit.closest(interactive)) continue;
      const shared = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
      hit.dispatchEvent(new MouseEvent('mousedown', { ...shared, buttons: 1 }));
      hit.dispatchEvent(new MouseEvent('mouseup', shared));
      hit.click();
      await wait(120);
      return gone() ? { ok: true, dismissed: true, method: 'outside_click' } : { ok: false, code: 'popup_not_dismissed' };
    }
  }
  return { ok: false, code: 'popup_not_dismissed' };
}

// `browser.press_key` without an element (TEAM-751): which frame has the focus? Run in
// every frame; each says its own index chain and whether its focused element is a child
// frame (and which), so the service worker follows the chain from the top. Nothing of
// the page is read but the focused element's tag.
export function probeFocus(options) {
  const path = [];
  let win = window;
  for (let depth = 0; depth < 12 && win !== win.parent; depth += 1) {
    const parent = win.parent;
    let index = -1;
    try {
      for (let i = 0; i < parent.length; i += 1) {
        if (parent[i] === win) { index = i; break; }
      }
    } catch (_) { return { ok: true, path: null, child: null }; }
    if (index < 0) return { ok: true, path: null, child: null };
    path.unshift(index);
    win = parent;
  }
  // A frame on a blocked site is never looked into.
  let host = '';
  try { host = new URL(self.origin && self.origin !== 'null' ? self.origin : location.href).hostname.toLowerCase(); } catch (_) { host = ''; }
  if ((Array.isArray(options?.blockedHosts) ? options.blockedHosts : []).some(suffix => host === suffix || host.endsWith(`.${suffix}`))) {
    return { ok: true, path, child: null, blocked: true };
  }
  const active = document.activeElement;
  let child = null;
  if (active && (active.tagName === 'IFRAME' || active.tagName === 'FRAME')) {
    for (let i = 0; i < window.frames.length; i += 1) {
      try {
        if (window.frames[i] === active.contentWindow) { child = i; break; }
      } catch (_) { /* ignore */ }
    }
  }
  return { ok: true, path, child };
}
