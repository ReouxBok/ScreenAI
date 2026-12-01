// page-trusted.js — Read the page after a trusted action (DEL-2348).
//
// Injected like page-actions.js (ISOLATED world, self-contained). After Chrome typed or
// pressed a key through the debugger, it says what the person would see: which element
// has the focus (role and name, never its value), the field's state, and whether the
// field kept the typed text. The value itself never leaves the page.

export function trustedFollowUp(options) {
  const kit = globalThis.__limovaBrowserKit;
  if (!kit) return { ok: false };
  let node = document.activeElement;
  while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
  const focused = node && node !== document.body && node !== document.documentElement
    ? { role: kit.roleOf(node), name: kit.clean(kit.nameOf(node), 120) }
    : null;
  const expected = globalThis.__limovaBrowserWatch?.expected;
  const field = options?.fill && expected?.el?.isConnected ? expected.el : null;
  const stateOf = field || (node && kit.isEditable(node) ? node : null);
  return {
    ok: true,
    focused,
    field_state: stateOf ? kit.fieldState(stateOf) : null,
    kept: field ? String(field.value ?? '') === String(expected.value) : null
  };
}
