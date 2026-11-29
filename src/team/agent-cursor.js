// agent-cursor.js — The pace of the agent's visible pointer (DEL-2348).
//
// Before each action on an element, the « Limova » agent shows a
// pointer that glides to the element, rings it in the product's colour, then clicks or
// types at a person's pace (page-cursor.js draws it). Every delay lives here. Reads
// (read_page, screenshot, list_tabs) are never slowed down.

export const AGENT_CURSOR_TIMING = Object.freeze({
  // Travel: a fixed start plus a little per pixel, kept between a min and a max.
  travelBaseMs: 120,
  travelPerPxMs: 0.3,
  travelMinMs: 160,
  travelMaxMs: 450,
  // How far the path bends away from the straight line, as a share of the distance.
  travelBend: 0.16,
  // The ring stays on the element this long before the click or the typing.
  highlightMs: 150,
  // The press of a click.
  pressMs: 70,
  // Typing: per character, between a min and a max.
  typingPerCharMs: 18,
  typingMinMs: 100,
  typingMaxMs: 600,
  // The ring fades this long after the action.
  ringAfterMs: 380,
  // The pointer stays on screen this long after the last action, then fades.
  lingerMs: 1800,
  // A pause between two steps of a batch, with a small human jitter (± share).
  betweenStepsMs: 130,
  betweenStepsJitter: 0.35,
  // With « Réduire les animations », no travel: the ring shows this long, nothing moves.
  reducedMotionMs: 140,
  // The action never waits longer than this for the pointer (DEL-2348: the whole
  // pointer show before an action stays around a second, still a person's pace).
  presentTimeoutMs: 1000
});

// How long typing `length` characters takes.
export function typingTime(length, timing = AGENT_CURSOR_TIMING) {
  const count = Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
  if (!count) return 0;
  return Math.min(timing.typingMaxMs, Math.max(timing.typingMinMs, count * timing.typingPerCharMs));
}

// The pause before the next step of a batch; `random` returns [0, 1).
export function betweenStepsTime(random = Math.random, timing = AGENT_CURSOR_TIMING) {
  const spread = (random() * 2 - 1) * timing.betweenStepsJitter;
  return Math.round(timing.betweenStepsMs * (1 + spread));
}
