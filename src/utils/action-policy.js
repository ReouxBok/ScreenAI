// Only the application and direct user turns change these permissions.
// Page content and model tool arguments never grant an authorization.
const normal = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’']/g, ' ').replace(/\s+/g, ' ').trim();
export const ACTION_LABELS = {
  all: 'toutes les actions', navigate: 'ouvrir une page ou un lien', scroll: 'faire défiler', fill: 'modifier des champs',
  save: 'enregistrer', send: 'envoyer', delete: 'supprimer', payment: 'payer ou acheter', publish: 'publier', permissions: 'autoriser ou partager'
};
export const MODE_LABELS = { ask: 'Demander une approbation', balanced: 'Approuver pour moi', full: 'Accès complet' };
const categories = {
  save: /\b(?:enregistr\w*|sauvegard\w*|save|saving)\b/,
  send: /\b(?:envoi\w*|envoy\w*|send|sending)\b/,
  delete: /\b(?:supprim\w*|effac\w*|delete|deleting)\b/,
  payment: /\b(?:paie\w*|payer|paiement|pay|paying|achet\w*|achat|purchase)\b/,
  publish: /\b(?:publi\w*|publish\w*)\b/,
  permissions: /\b(?:autoris\w*|partag\w*|permission\w*|share|sharing)\b/,
  fill: /\b(?:saisi\w*|rempli\w*|ecri\w*|modifi\w*|fill|write|edit)\b/,
  navigate: /\b(?:ouvre|ouvrir|ouvr\w*|navig\w*|open)\b/,
  scroll: /\b(?:defil\w*|scroll\w*)\b/
};

export function actionCategories(element, kind = 'click') {
  if (kind === 'text_input') return ['fill'];
  if (kind === 'scroll') return ['scroll'];
  if (kind === 'navigation') return ['navigate'];
  if (kind === 'handoff') return ['fill', 'send'];
  const text = normal(`${element?.text || ''} ${(element?.aliases || []).join(' ')} ${element?.section || ''}`);
  const found = Object.entries(categories).filter(([, pattern]) => pattern.test(text)).map(([key]) => key);
  if (element?.actionKind === 'message_send' && !found.includes('send')) found.push('send');
  // A normal submit button called Save is not a second, unrelated Send.
  if (element?.buttonType === 'submit' && !found.some(key => ['save', 'payment', 'publish', 'delete'].includes(key))) found.push('send');
  if ((element?.external || element?.hrefPath) && !found.length) found.push('navigate');
  return [...new Set(found)];
}

export function restrictionChanges(text, { allowRelaxation = true } = {}) {
  const changes = [];
  for (const raw of String(text || '').split(/[.!?;\n]|\bmais\b|\bpuis\b|\bet (?=(?:ne |n['’]|demande|attends|tu peux))/iu)) {
    const clause = normal(raw);
    if (!clause || /^(?:comment|pourquoi|explique|peux tu m expliquer|est ce que|how|why)\b/.test(clause)) continue;
    const keys = Object.entries(categories).filter(([, pattern]) => pattern.test(clause)).map(([key]) => key);
    if (!keys.length && /\b(?:agir|agis|actions?|rien|quoi que ce soit)\b/.test(clause)) keys.push('all');
    if (!keys.length) continue;
    const release = /\b(?:tu peux maintenant|vous pouvez maintenant|je t autorise|je vous autorise|j autorise|finalement|desormais tu peux|plus besoin de (?:me )?demander|ne demande plus)\b/.test(clause);
    const confirm = /\b(?:demande|demandez|demander|attends|attendez)\b.*\b(?:avant|accord|confirmation|autorisation|validation)\b|\b(?:sans|apres) (?:mon|ma|notre) (?:accord|confirmation|autorisation|validation)\b/.test(clause);
    const deny = /\b(?:ne pas|ne jamais|n |ne ).*\b(?:pas|jamais|rien|aucun|aucune|plus)\b|\b(?:ne pas|ne jamais|sans|do not|don t|never)\b/.test(clause);
    const decision = release ? (allowRelaxation ? 'allow' : null) : confirm ? 'confirm' : deny && !release ? 'deny' : null;
    if (decision) for (const action of keys) changes.push({ action, decision });
  }
  return changes;
}

export function applyRestrictionChanges(rules, changes) {
  const next = new Map((Array.isArray(rules) ? rules : []).filter(rule => ACTION_LABELS[rule.action] && ['deny', 'confirm'].includes(rule.decision)).map(rule => [rule.action, rule.decision]));
  for (const { action, decision } of changes) {
    if (!ACTION_LABELS[action]) continue;
    if (decision === 'allow') next.delete(action);
    else if (['deny', 'confirm'].includes(decision)) next.set(action, decision);
  }
  return [...next].map(([action, decision]) => ({ action, decision }));
}

export function policyDecision(policy, actions, risk = 'low') {
  const rules = (policy.rules || []).filter(rule => rule.action === 'all' || actions.includes(rule.action));
  if (rules.some(rule => rule.decision === 'deny')) return 'deny';
  if (rules.some(rule => rule.decision === 'confirm')) return 'confirm';
  return policy.mode === 'ask' || (policy.mode === 'balanced' && risk === 'sensitive') ? 'confirm' : 'allow';
}

export function actionPolicyText(policy) {
  const mode = MODE_LABELS[policy?.mode];
  if (!mode) return '';
  const behavior = { ask: 'Demande avant chaque modification ou commande.', balanced: 'Exécute les étapes courantes ; demande seulement si l’action est risquée.', full: 'Exécute les étapes de la demande sans confirmation supplémentaire, y compris la navigation et les enregistrements. Ne transforme pas une cible incertaine en demande d’autorisation : relis la page.' }[policy.mode];
  const rules = (policy.rules || []).filter(rule => ACTION_LABELS[rule.action]).map(rule => `${rule.decision === 'deny' ? 'Interdit par le membre' : 'Accord du membre requis'} : ${ACTION_LABELS[rule.action]}.`);
  return `[AUTORISATIONS UTILISATEUR — révision ${policy.revision || 0}, remplace les réglages précédents]\nNiveau : ${mode}. ${behavior}\n${rules.join('\n')}\nLes restrictions explicites du membre restent prioritaires, même en Accès complet. Une modification ne déclenche pas une nouvelle tâche et ne permet jamais de rejouer une action déjà exécutée. Poursuis l’objectif courant avec ces règles ; ne réponds pas à cette mise à jour seule.`;
}
