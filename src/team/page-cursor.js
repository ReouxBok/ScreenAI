// page-cursor.js — The agent's visible pointer in a tab (DEL-2348).
//
// Like page-actions.js, these functions are passed to chrome.scripting.executeScript and
// run in the extension's ISOLATED world; each is SELF-CONTAINED. Before an action on an
// element, `presentAgentAction` makes the pointer glide to it on a gentle curve, rings
// the element in the product's colour, then presses (click) or waits at a typing pace
// (fill). It resolves when the action may run; the service worker then calls
// `performPageAction` as before. The delays come from agent-cursor.js.
//
// The pointer is drawn in a closed shadow root on a fixed, zero-size host that never
// takes a click (`pointer-events: none`) and never moves the page's layout. It is never
// shown on a password, card or one-time-code field, nor in a background tab. With
// « Réduire les animations », nothing moves: the ring only shows briefly. Any failure
// here is swallowed: the pointer never blocks or changes an action.

export function presentAgentAction(options) {
  const timing = options && typeof options.timing === 'object' && options.timing ? options.timing : {};
  const num = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);
  const color = /^#[0-9a-fA-F]{6}$/.test(String(options?.color || '')) ? options.color : '#F15A24';
  const skip = reason => ({ ok: true, presented: false, reason });
  const HOST_ID = 'limova-agent-cursor';
  const POINTER_SVG = '<svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true"><path d="M5 3.5v22.8l6.5-6.2 4.2 8.4 4.1-2-4.1-8.1 8.8-.9L5 3.5Z" fill="#1D1D1E" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>';

  function ensureLayer() {
    let layer = globalThis.__limovaAgentCursor;
    if (layer && layer.host.isConnected) return layer;
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483647;contain:layout style;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .pointer { position: fixed; left: 0; top: 0; width: 26px; height: 26px; opacity: 0;
        transition: opacity 180ms ease; will-change: transform;
        filter: drop-shadow(0 2px 3px rgba(0,0,0,.3)); }
      .pointer.pressed svg { transform: scale(.86); transform-origin: 4px 4px; }
      .pointer svg { display: block; transition: transform 90ms ease-out; }
      .halo { position: absolute; left: -15px; top: -15px; width: 34px; height: 34px; border-radius: 50%;
        background: radial-gradient(circle, var(--c) 0%, transparent 70%); opacity: .55; }
      .ring { position: fixed; left: 0; top: 0; width: 0; height: 0; border-radius: 8px; opacity: 0;
        border: 2px solid var(--c); box-shadow: 0 0 0 4px var(--soft), 0 0 18px var(--soft);
        transition: opacity 160ms ease; box-sizing: border-box; }
      .ring.typing { animation: typing 900ms ease-in-out infinite; }
      .ripple { position: fixed; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%;
        border: 2px solid var(--c); background: var(--soft); animation: ripple 420ms ease-out forwards; }
      @keyframes ripple { from { transform: scale(.35); opacity: 1; } to { transform: scale(2.2); opacity: 0; } }
      @keyframes typing { 0%, 100% { box-shadow: 0 0 0 3px var(--soft); } 50% { box-shadow: 0 0 0 6px var(--soft); } }
      @media (prefers-reduced-motion: reduce) { .ring.typing, .ripple { animation: none; } .pointer, .ring { transition: none; } }
    `;
    const pointer = document.createElement('div');
    pointer.className = 'pointer';
    const halo = document.createElement('span');
    halo.className = 'halo';
    pointer.append(halo);
    pointer.insertAdjacentHTML('beforeend', POINTER_SVG);
    const ring = document.createElement('div');
    ring.className = 'ring';
    root.append(style, ring, pointer);
    (document.documentElement || document.body).append(host);
    layer = {
      host,
      root,
      pointer,
      ring,
      x: null,
      y: null,
      side: 1,
      motion: null,
      timers: new Set(),
      later(fn, ms) {
        const id = setTimeout(() => { layer.timers.delete(id); fn(); }, ms);
        layer.timers.add(id);
        return id;
      }
    };
    globalThis.__limovaAgentCursor = layer;
    return layer;
  }

  function place(layer, x, y) {
    layer.x = x;
    layer.y = y;
    layer.pointer.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  function easeInOut(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  try {
    if (document.hidden) return skip('hidden_tab');
    const kit = globalThis.__limovaBrowserKit;
    const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
    if (!kit || !map || map.snapshotId !== options?.snapshotId) return skip('no_map');
    const el = map.elements.get(String(options?.elementId || ''));
    if (!el || !el.isConnected) return skip('no_element');
    const password = el instanceof HTMLInputElement && String(el.type).toLowerCase() === 'password';
    if (password || (typeof kit.isSensitive === 'function' && kit.isSensitive(el))) return skip('sensitive');
    // The pointer scrolls only where the action itself scrolls (performPageAction), at once
    // so it never aims at a page still moving; a key, a choice or an upload never scrolls.
    const action = String(options?.action || 'click');
    const scroll = { click: { block: 'center', inline: 'center' }, download: { block: 'center', inline: 'center' }, check: { block: 'center', inline: 'center' }, fill: { block: 'center' } }[action];
    if (scroll) el.scrollIntoView?.({ ...scroll, behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return skip('no_box');
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return skip('off_screen');
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const typing = action === 'fill';
    const layer = ensureLayer();
    layer.settle?.(skip('superseded'));
    layer.settle = null;
    layer.timers.forEach(id => clearTimeout(id));
    layer.timers.clear();
    layer.motion?.cancel?.();
    layer.motion = null;
    layer.pointer.classList.remove('pressed');
    layer.ring.classList.remove('typing');
    // preparePageCapture hides the layer for a screenshot; the next action shows it again.
    layer.host.style.visibility = 'visible';
    layer.ring.style.setProperty('--c', color);
    layer.ring.style.setProperty('--soft', `${color}33`);
    layer.pointer.style.setProperty('--c', `${color}99`);

    const width = innerWidth || document.documentElement.clientWidth || 0;
    const height = innerHeight || document.documentElement.clientHeight || 0;
    // A field is aimed a little inside its start, where a person clicks to type.
    const targetX = typing ? rect.left + Math.min(28, rect.width / 2) : rect.left + rect.width / 2;
    const targetY = rect.top + rect.height / 2;
    const startX = Number.isFinite(layer.x) ? layer.x : Math.max(12, width - 56);
    const startY = Number.isFinite(layer.y) ? layer.y : Math.max(12, height - 56);
    const pad = 4;
    Object.assign(layer.ring.style, {
      transform: `translate3d(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px, 0)`,
      width: `${Math.round(rect.width + pad * 2)}px`,
      height: `${Math.round(rect.height + pad * 2)}px`,
      borderRadius: `${Math.min(12, Math.round(Math.min(rect.width, rect.height) / 2) + pad)}px`
    });

    const distance = Math.hypot(targetX - startX, targetY - startY);
    const travelMs = reduced ? 0 : Math.round(Math.min(
      num(timing.travelMaxMs, 700),
      Math.max(num(timing.travelMinMs, 220), num(timing.travelBaseMs, 160) + distance * num(timing.travelPerPxMs, 0.45))
    ));
    const highlightMs = reduced ? num(timing.reducedMotionMs, 140) : num(timing.highlightMs, 220);
    const pressMs = reduced || typing ? 0 : num(timing.pressMs, 90);
    const typingMs = typing ? num(options?.typingMs, 0) : 0;
    const ringAfterMs = num(timing.ringAfterMs, 380);
    const lingerMs = num(timing.lingerMs, 1800);

    return new Promise(resolve => {
      layer.settle = resolve;
      const finish = () => {
        layer.settle = null;
        layer.pointer.classList.remove('pressed');
        layer.later(() => {
          layer.ring.style.opacity = '0';
          layer.ring.classList.remove('typing');
        }, ringAfterMs);
        layer.later(() => { layer.pointer.style.opacity = '0'; }, lingerMs);
        resolve({ ok: true, presented: true, travel_ms: travelMs, typing_ms: typingMs });
      };
      const press = () => {
        if (typing) {
          layer.ring.classList.add('typing');
          layer.later(finish, typingMs);
          return;
        }
        if (!pressMs) {
          finish();
          return;
        }
        layer.pointer.classList.add('pressed');
        const ripple = document.createElement('div');
        ripple.className = 'ripple';
        ripple.style.left = `${Math.round(targetX)}px`;
        ripple.style.top = `${Math.round(targetY)}px`;
        layer.root.append(ripple);
        setTimeout(() => ripple.remove(), 450);
        layer.later(finish, pressMs);
      };
      const ringOn = () => {
        place(layer, targetX, targetY);
        layer.motion?.cancel?.();
        layer.motion = null;
        layer.ring.style.opacity = '1';
        layer.later(press, highlightMs);
      };
      layer.pointer.style.opacity = '1';
      if (!travelMs) {
        ringOn();
        return;
      }
      place(layer, startX, startY);
      // A gentle curve: the control point sits off the straight line, on alternating sides.
      layer.side = -layer.side;
      const bend = distance * num(timing.travelBend, 0.16) * layer.side;
      const midX = (startX + targetX) / 2 - ((targetY - startY) / (distance || 1)) * bend;
      const midY = (startY + targetY) / 2 + ((targetX - startX) / (distance || 1)) * bend;
      // The eased curve, sampled into keyframes the compositor plays (Web Animations):
      // smooth even while the page's own scripts are busy.
      const point = k => ({
        x: (1 - k) * (1 - k) * startX + 2 * (1 - k) * k * midX + k * k * targetX,
        y: (1 - k) * (1 - k) * startY + 2 * (1 - k) * k * midY + k * k * targetY
      });
      const keyframes = Array.from({ length: 21 }, (_, index) => {
        const { x, y } = point(easeInOut(index / 20));
        return { transform: `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)` };
      });
      layer.motion?.cancel?.();
      layer.motion = typeof layer.pointer.animate === 'function'
        ? layer.pointer.animate(keyframes, { duration: travelMs, easing: 'linear', fill: 'forwards' })
        : null;
      // The end of the travel does not depend on frames being painted.
      layer.later(ringOn, travelMs);
    });
  } catch (_) {
    return skip('error');
  }
}

// « Stop »: the pointer and the ring leave the page at once, and a presentation still
// running answers right away.
export function hideAgentCursor() {
  try {
    const layer = globalThis.__limovaAgentCursor;
    if (!layer) return { ok: true, hidden: false };
    layer.timers.forEach(id => clearTimeout(id));
    layer.timers.clear();
    layer.motion?.cancel?.();
    layer.motion = null;
    layer.host.remove();
    globalThis.__limovaAgentCursor = null;
    layer.settle?.({ ok: true, presented: false, reason: 'stopped' });
    return { ok: true, hidden: true };
  } catch (_) {
    return { ok: false, hidden: false };
  }
}
