// risk.js — The extension's own reading of what an action does.
//
// TEAM-724, docs/browser-device-protocol.md « Risk classes and autonomy ». The Limova
// api sends its own `risk` with every action, computed from the latest snapshot. The
// extension computes its own from the LIVE element and keeps the stricter of the two,
// so a wrong or manipulated server reading can only add a requirement, never remove
// one. The person's level then says whether the extension's window asks first
// (`needsDeviceApproval`, DEL-2348). A payment-class action (`pay`) is refused at every
// level: « Limova » pays nothing yet. Sensitive fields, blocked sites, pause and
// take-over are enforced elsewhere, at every level.
//
// TEAM-751: `browser.press_key` is a write, except Enter and Space on an element, which
// are judged like what they do (Enter in a form field like `browser.submit` on that
// form, Enter or Space on a button or link like `browser.click` on it). `browser.upload`
// is a write (an account settings page stays `account`); `upload` is the server's
// reason for a file from the Mac, which this extension never sends.
//
// Everything here is pure and runs in the service worker; the page only reports facts
// about the element (name, form, type), never a decision.

const RISK_REASONS = Object.freeze(['send', 'pay', 'publish', 'delete', 'account', 'book', 'external_form', 'upload']);
// The reason « Limova » refuses at every level.
const PAYMENT_REASONS = Object.freeze(['pay']);
const HINT_REASONS = Object.freeze(['send', 'pay', 'publish', 'delete', 'account', 'book']);

const READ_TOOLS = Object.freeze([
  'browser.list_tabs', 'browser.open_tab', 'browser.close_tab', 'browser.read_page',
  'browser.screenshot', 'browser.navigate', 'browser.scroll'
]);
const ACTION_TOOLS = Object.freeze([
  'browser.click', 'browser.fill', 'browser.select', 'browser.submit', 'browser.download',
  'browser.batch', 'browser.press_key', 'browser.upload'
]);
// `browser.press_key` (TEAM-751): these keys only. Typing text is `browser.fill`.
export const PRESS_KEYS = Object.freeze([
  'Enter', 'Tab', 'Escape', 'Space', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'
]);
// Keys that activate the element they are pressed on: the server must know which.
export const ACTIVATING_KEYS = Object.freeze(['Enter', 'Space']);
const ACCESS_TOOLS = Object.freeze(['browser.request_tab']);

// Higher wins when two readings disagree. A payment wins over everything: « Limova »
// refuses it at every level, so no other reading may hide it (DEL-2348).
const REASON_SEVERITY = { pay: 7, account: 6, delete: 5, book: 4, send: 4, publish: 4, upload: 3, external_form: 3 };

export function toolKind(tool) {
  if (READ_TOOLS.includes(tool)) return 'read';
  if (ACTION_TOOLS.includes(tool)) return 'action';
  if (ACCESS_TOOLS.includes(tool)) return 'access';
  return null;
}

// Lower-case, no accents, punctuation as spaces: « Envoyer le message ! » -> « envoyer le message ».
function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’'`´]/g, ' ')
    .replace(/[^a-z0-9@]+/g, ' ')
    .trim();
}

// Vocabularies match whole words of the normalised name (French, English, Spanish).
const VOCABULARY = [
  ['account', /\b(?:mot(?:s)? de passe|password|passwort|contrasena|change(?:r)? (?:d |l |mon |votre |your |the )?(?:e ?mail|adresse e ?mail|email address)|modifier (?:l |mon |votre )?(?:adresse )?e ?mail|securite|security|seguridad|2fa|mfa|double authentification|two factor|authentification a deux facteurs|supprimer (?:mon |le |votre |ce )?compte|delete (?:my |your |the )?account|close (?:my |your )?account|fermer (?:mon |le |votre )?compte|eliminar (?:mi )?cuenta|facturation|billing|facturacion|moyen(?:s)? de paiement|payment method(?:s)?|metodo(?:s)? de pago)\b/],
  ['pay', /\b(?:payer|paiement|payment|pay|pay now|pagar|pago|acheter|achat|buy|buy now|purchase|comprar|commander|passer (?:la |ma )?commande|place (?:my |the |your )?order|valider (?:la |ma )?commande|confirmer (?:l )?achat|confirm (?:purchase|payment|order)|checkout|check out|finaliser (?:la |ma )?commande|faire un don|donate|souscrire|regler)\b/],
  ['delete', /\b(?:supprimer|suppression|delete|remove|effacer|erase|eliminar|borrar|retirer|vider|empty trash|corbeille|trash|discard)\b/],
  // DEL-2348: booking an appointment, a table or a trip commits the person like sending.
  ['book', /\b(?:reserver|book|book now|reservar|prendre (?:un )?rendez vous|confirmer (?:le |mon |votre )?rendez vous|confirm (?:the |my |your )?(?:appointment|booking)|schedule (?:the |an )?appointment|pedir cita)\b/],
  ['publish', /\b(?:publier|publication|publish|post|poster|tweet|tweeter|publicar|partager|share|compartir|mettre en ligne|go live|commenter|repost|reposter)\b/],
  ['send', /\b(?:envoyer|envoi|send|send message|enviar|soumettre|submit|reply|repondre|responder|transmettre|forward|reenvoyer|inviter|invite|invitar)\b/]
];

// Pages whose ordinary « Enregistrer » changes account settings.
const ACCOUNT_PATH = /\/(?:password|mot-de-passe|security|securite|billing|facturation|2fa|mfa|two-factor|account\/(?:delete|close|email))(?:\/|$)/i;
const PAY_PATH = /\/(?:checkout|paiement|payment|pay|cart\/checkout|commande\/paiement)(?:\/|$)/i;

// « moyen de paiement » names a setting, not a payment: it alone stays `account`.
const PAYMENT_METHOD_WORDS = /\b(?:moyen(?:s)? de paiement|payment method(?:s)?|metodo(?:s)? de pago)\b/g;

export function reasonFromName(name) {
  const text = normalizeText(name);
  if (!text) return null;
  // A payment word anywhere wins (« Payer et enregistrer le moyen de paiement »).
  if (VOCABULARY.find(([reason]) => reason === 'pay')[1].test(text.replace(PAYMENT_METHOD_WORDS, ' '))) return 'pay';
  for (const [reason, pattern] of VOCABULARY) {
    if (reason !== 'pay' && pattern.test(text)) return reason;
  }
  return null;
}

// What a generated name (DEL-2348) says about the control itself: its kind and the
// page's hint (`own_name`, built by the page before the « (where) » part is added),
// never the row or section text around it. Without `own_name` the whole name is read,
// which can only make the reading stricter.
function classifiedName(element = {}) {
  if (element.generated_name === true && typeof element.own_name === 'string') return element.own_name;
  return String(element.name ?? '');
}

function strongestReason(...reasons) {
  let best = null;
  for (const reason of reasons) {
    if (!reason || !REASON_SEVERITY[reason]) continue;
    if (!best || REASON_SEVERITY[reason] > REASON_SEVERITY[best]) best = reason;
  }
  return best;
}

// What `read_page` shows as `risk_hint`: send, pay, publish, delete, account, book or absent.
export function riskHint(element) {
  if (!element) return null;
  const role = element.role;
  if (!['button', 'link', 'menuitem', 'tab', 'option', 'switch'].includes(role) && !element.submits) return null;
  const fromName = reasonFromName(classifiedName(element));
  const fromForm = element.submits ? formReason(element.form) : null;
  const reason = strongestReason(fromName, fromForm === 'external_form' ? null : fromForm);
  return HINT_REASONS.includes(reason) ? reason : null;
}

function formReason(form) {
  if (!form) return null;
  if (form.has_card) return 'pay';
  if (form.has_new_password) return 'account';
  if (form.external) return 'external_form';
  return null;
}

/**
 * The extension's reading of one action on a live element.
 * @param {string} tool browser.click | fill | select | submit | download
 * @param {object} element facts the page reported (name, role, tag, submits, form, page)
 * @returns {{risk: 'write'|'risky', reason: string|null}}
 */
export function classifyAction(tool, element = {}) {
  const page = element.page || {};
  const pathReason = ACCOUNT_PATH.test(page.path || '') ? 'account' : PAY_PATH.test(page.path || '') ? 'pay' : null;
  if (tool === 'browser.fill' || tool === 'browser.select') {
    // Typing commits nothing; the click or submit that follows is judged on its own.
    return { risk: 'write', reason: null };
  }
  if (tool === 'browser.download') {
    return { risk: 'write', reason: null };
  }
  if (tool === 'browser.upload') {
    // A chat attachment is a write; on an account settings page it stays `account`.
    return ACCOUNT_PATH.test(page.path || '') ? { risk: 'risky', reason: 'account' } : { risk: 'write', reason: null };
  }
  const nameReason = reasonFromName(classifiedName(element));
  if (tool === 'browser.submit') {
    const form = element.form || {};
    const reason = strongestReason(nameReason, formReason(form), pathReason);
    // A same-site GET form, or a search form (DEL-2348), is only a write: a search sends
    // nothing in the person's name.
    const sameSiteGet = (form.method === 'get' && !form.external) || form.is_search === true;
    if (reason) return { risk: 'risky', reason };
    return { risk: sameSiteGet ? 'write' : 'risky', reason: null };
  }
  // browser.click
  const submitsForm = Boolean(element.submits && element.form);
  const reason = strongestReason(
    nameReason,
    submitsForm ? formReason(element.form) : null,
    // On a billing or security page, any button may change the account.
    element.role === 'button' || submitsForm ? pathReason : null
  );
  return reason ? { risk: 'risky', reason } : { risk: 'write', reason: null };
}

const KEY_CLICK_ROLES = ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'switch', 'checkbox', 'radio'];

/**
 * The extension's reading of `browser.press_key` (and of a batch's `key` step).
 * @param {string} key one of PRESS_KEYS
 * @param {object|null} element the live element the key is pressed on, or null
 * @returns {{risk: 'write'|'risky', reason: string|null}}
 */
export function classifyKey(key, element) {
  if (!element || !ACTIVATING_KEYS.includes(key)) return { risk: 'write', reason: null };
  const clicks = KEY_CLICK_ROLES.includes(element.role) || ['button', 'a', 'summary'].includes(element.tag) || element.submits;
  if (key === 'Enter' && element.editable && !element.multiline && element.is_search === true) {
    // Enter in a search field runs the search (DEL-2348): read like submitting its form,
    // so a search sent to another site or on an account page keeps its reason (review).
    const page = element.page || {};
    const pathReason = ACCOUNT_PATH.test(page.path || '') ? 'account' : PAY_PATH.test(page.path || '') ? 'pay' : null;
    const reason = strongestReason(element.form ? formReason(element.form) : null, pathReason);
    return reason ? { risk: 'risky', reason } : { risk: 'write', reason: null };
  }
  if (key === 'Enter' && element.editable && !element.multiline && (element.in_form || element.form)) {
    // Enter in a form field submits its form.
    return classifyAction('browser.submit', element);
  }
  if (key === 'Enter' && element.editable && element.multiline) {
    // A message composer sends on Enter: read its name (« Envoyer un message »).
    const reason = reasonFromName(classifiedName(element));
    return reason ? { risk: 'risky', reason } : { risk: 'write', reason: null };
  }
  if (clicks) return classifyAction('browser.click', element);
  return { risk: 'write', reason: null };
}

/**
 * Keep the stricter of the server's and the extension's readings.
 * Unknown server values count as risky: a reading we cannot understand never lowers the bar.
 */
export function stricterRisk(server = {}, local = {}) {
  const serverRisk = server.risk === 'write' || server.risk === 'risky' ? server.risk : (server.risk == null ? 'write' : 'risky');
  const serverReason = RISK_REASONS.includes(server.reason) ? server.reason : null;
  const reason = strongestReason(serverReason, local.reason);
  const risky = serverRisk === 'risky' || local.risk === 'risky' || Boolean(reason);
  return { risk: risky ? 'risky' : 'write', reason };
}

/**
 * The Limova api's reading of an action (DEL-2348): one `risk` word, `read`, `write` or
 * a reason (`send`, `pay`, `external_form`…). A reason is risky with that reason; `read`
 * on an action is at least a write. Anything else reads as `risk` / `risk_reason`.
 */
export function readServerRisk(args = {}) {
  if (RISK_REASONS.includes(args.risk)) return { risk: 'risky', reason: args.risk };
  if (args.risk === 'read') {
    return RISK_REASONS.includes(args.risk_reason)
      ? { risk: 'risky', reason: args.risk_reason }
      : { risk: 'write', reason: args.risk_reason ?? null };
  }
  return { risk: args.risk, reason: args.risk_reason };
}

/**
 * Does the person approve this on the device first (DEL-2348)?
 * « Demander une approbation »: every action; « Approuver pour moi »: risky ones;
 * « Accès complet »: none, sending, deleting and publishing included (Reouven,
 * 2026-11-29). Payments never get here: they are refused at every level. An unknown
 * level asks.
 * @param {string} level the level the server set (`set_autonomy`)
 * @param {{risk: string, reason: string|null}} risk the stricter reading
 */
export function needsDeviceApproval(level, risk = {}) {
  if (level === 'full_access') return false;
  if (level === 'approve_for_me') return risk.risk === 'risky';
  return true;
}

/**
 * Is this a payment, which « Limova » refuses at every level?
 * @param {{risk: string, reason: string|null}} risk the stricter reading
 * @returns {boolean}
 */
export function isPaymentClass(risk = {}) {
  return PAYMENT_REASONS.includes(risk.reason);
}

/**
 * The strictest reading of several steps (`browser.batch`).
 * @param {Array<{risk: string, reason: string|null}>} readings
 */
export function strictestOf(readings) {
  return readings.reduce((acc, reading) => stricterRisk(acc, reading), { risk: 'write', reason: null });
}

/**
 * Does the model's `target` still name this element? Tolerant of case, accents,
 * punctuation and small wording changes, strict enough to catch an id that now
 * points at another control.
 */
export function targetMatches(target, name) {
  const wanted = normalizeText(target);
  const actual = normalizeText(name);
  if (!wanted || !actual) return false;
  if (wanted === actual) return true;
  const shorter = wanted.length <= actual.length ? wanted : actual;
  const longer = shorter === wanted ? actual : wanted;
  // « Envoyer » vs « Envoyer le message »: containment on word boundaries.
  if (shorter.length >= 3 && ` ${longer} `.includes(` ${shorter} `)) return true;
  const wantedWords = new Set(wanted.split(' ').filter(word => word.length > 1));
  const actualWords = new Set(actual.split(' ').filter(word => word.length > 1));
  if (!wantedWords.size || !actualWords.size) return false;
  let shared = 0;
  for (const word of wantedWords) if (actualWords.has(word)) shared += 1;
  const union = new Set([...wantedWords, ...actualWords]).size;
  return shared / union >= 0.6;
}
