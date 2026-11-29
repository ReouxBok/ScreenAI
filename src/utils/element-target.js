// Re-identify a replaced DOM node only within the same semantic scope.
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim();
const generic = /^(ouvrir|open|voir|view|continuer|continue|choisir|choose|select|selectionner|button|bouton|link|lien|tab|menuitem|checkbox|radio|switch|input|clickable|cursor pointer|pointer|submit|main|nav|navigation|toolbar|true|false|[0-9]+)$/;

export function matchingElementEntries(original, elements) {
  if (!original) return [];
  const labels = element => [element.text, ...(element.aliases || [])].map(normalize).filter(Boolean);
  const scope = [...elements.entries()].filter(([, candidate]) => {
    if (candidate.disabled || candidate.sensitive) return false;
    if (candidate.type !== original.type) return false;
    for (const key of ['zone', 'section', 'hrefPath', 'inputType', 'actionKind']) {
      if (key === 'hrefPath' && (candidate[key] || '') !== (original[key] || '')) return false;
      if (normalize(candidate[key]) !== normalize(original[key])) return false;
    }
    return true;
  });
  const primary = normalize(original.text);
  const exact = scope.filter(([, candidate]) => primary && normalize(candidate.text) === primary);
  const informative = label => label.length >= 3 && !generic.test(label);
  const oldLabels = labels(original).filter(informative);
  // An exact visible label takes precedence over every alias, regardless of
  // how many other controls share a generic role or an attribute hint.
  let candidates = exact.length ? exact : scope.filter(([, candidate]) =>
    labels(candidate).some(label => informative(label) && oldLabels.includes(label)));
  // Repeated labels such as start/end dates remain distinct after a render.
  // The stable key is only a tie-breaker among otherwise matching controls.
  const key = original.fieldKey || original.controlKey;
  if (key) {
    const keyed = candidates.filter(([, candidate]) => (candidate.fieldKey || candidate.controlKey) === key);
    if (keyed.length) return keyed;
  }
  if (candidates.length > 1) {
    const aliases = (original.aliases || []).map(normalize).filter(informative);
    const precise = candidates.filter(([, candidate]) => (candidate.aliases || []).map(normalize)
      .some(label => informative(label) && aliases.includes(label)));
    if (precise.length) return precise;
  }
  return candidates;
}
