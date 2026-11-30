// site-grants.js — « Autoriser pour ce site pendant cette tâche » (DEL-2348).
//
// One yes in the approval window can cover the following actions on the same site for
// the rest of the agent's current task, so a search on one site does not open a window
// per step (Reouven, 2026-11-30). A grant is keyed by the connection, the task and the
// site (its registrable domain: « doctolib.fr » covers « www.doctolib.fr » and
// « partners.doctolib.fr »).
//
// The task is the agent's turn: the Limova api sends `turn_id` with every browser call.
// A call with another `turn_id` ends the grants of the previous one. Without `turn_id`
// (an api that does not send it yet), a grant ends after GRANT_IDLE_MS without a call it
// covers. Every grant ends after GRANT_MAX_MS, on « Tout arrêter », when the connection
// goes away and when the level is lowered.
//
// Never covered: the reasons that always ask (send, publish, delete, book; a payment is
// refused anyway), `browser.request_tab` (it hands the person's own tab) and a raise of
// the level. Grants live in chrome.storage.session: a service worker restart keeps
// them, closing Chrome forgets them.

export const SITE_GRANTS_SESSION_KEY = 'limova_site_grants_v1';
export const GRANT_IDLE_MS = 10 * 60_000;
export const GRANT_MAX_MS = 30 * 60_000;
// The reasons a grant never covers: each one asks every time.
export const UNGRANTED_REASONS = Object.freeze(['pay', 'send', 'publish', 'delete', 'book']);
// The calls a site grant may cover.
const GRANTED_KINDS = Object.freeze(['action', 'read']);
// Second-level public suffixes common for Limova's people; others count as the last label.
const TWO_LABEL_SUFFIXES = Object.freeze([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.za',
  'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.hk', 'com.sg', 'co.in', 'co.il', 'co.kr',
  'gouv.fr', 'asso.fr', 'nom.fr', 'com.es', 'gob.es', 'org.es', 'co.it', 'com.pt', 'com.be'
]);
const NO_TURN = '';

/** The site a grant covers: the registrable domain of a host (« www.doctolib.fr » -> « doctolib.fr »). */
export function siteOf(host) {
  const name = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) return name;
  const labels = name.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  const keep = TWO_LABEL_SUFFIXES.includes(lastTwo) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** Can the window offer a grant for this request? */
export function isGrantable({ kind, domain, reason } = {}) {
  return GRANTED_KINDS.includes(kind) && Boolean(siteOf(domain)) && !UNGRANTED_REASONS.includes(reason);
}

function turnOf(turnId) {
  return typeof turnId === 'string' && turnId.trim() ? turnId.trim().slice(0, 200) : NO_TURN;
}

export function createSiteGrants({ session = globalThis.chrome?.storage?.session, now = () => Date.now() } = {}) {
  // productId -> { turn, sites: { [site]: { at, last } } }
  let grants = null;
  let loading = null;

  async function load() {
    if (grants) return grants;
    if (!loading) {
      loading = Promise.resolve(session?.get?.(SITE_GRANTS_SESSION_KEY))
        .catch(() => ({}))
        .then(data => {
          const stored = data?.[SITE_GRANTS_SESSION_KEY];
          grants = grants || (stored && typeof stored === 'object' ? { ...stored } : {});
          return grants;
        });
    }
    return await loading;
  }

  function persist() {
    Promise.resolve(session?.set?.({ [SITE_GRANTS_SESSION_KEY]: grants || {} })).catch(() => {});
  }

  function isLive(grant, turn) {
    const at = now();
    if (!grant || at - grant.at >= GRANT_MAX_MS) return false;
    return turn !== NO_TURN || at - grant.last < GRANT_IDLE_MS;
  }

  // A call of another task ends the grants of the previous one.
  async function noteTurn(productId, turnId) {
    const all = await load();
    const turn = turnOf(turnId);
    const entry = all[productId];
    if (entry && entry.turn !== turn) {
      delete all[productId];
      persist();
    }
  }

  return {
    noteTurn,

    /**
     * Does a grant cover this request? A covered call refreshes the idle time.
     * @param {string} productId the connection
     * @param {{turnId?: string, kind: string, domain: string, reason: string|null}} request
     */
    async covers(productId, { turnId, kind, domain, reason }) {
      if (!isGrantable({ kind, domain, reason })) return false;
      const all = await load();
      const entry = all[productId];
      const turn = turnOf(turnId);
      if (!entry || entry.turn !== turn) return false;
      const site = siteOf(domain);
      const grant = entry.sites?.[site];
      if (!isLive(grant, turn)) {
        if (grant) {
          delete entry.sites[site];
          persist();
        }
        return false;
      }
      grant.last = now();
      persist();
      return true;
    },

    /** The person chose « Autoriser pour ce site pendant cette tâche ». */
    async grant(productId, { turnId, domain }) {
      const site = siteOf(domain);
      if (!site) return null;
      const all = await load();
      const turn = turnOf(turnId);
      if (!all[productId] || all[productId].turn !== turn) all[productId] = { turn, sites: {} };
      const at = now();
      all[productId].sites[site] = { at, last: at };
      persist();
      return site;
    },

    /** The sites granted for this task, for the approval window. */
    async activeSite(productId, { turnId, domain }) {
      const all = await load();
      const entry = all[productId];
      const turn = turnOf(turnId);
      const site = siteOf(domain);
      return entry && entry.turn === turn && isLive(entry.sites?.[site], turn) ? site : null;
    },

    /** « Tout arrêter », a lower level, the connection going away. */
    async clear(productId) {
      const all = await load();
      if (all[productId]) {
        delete all[productId];
        persist();
      }
    }
  };
}
