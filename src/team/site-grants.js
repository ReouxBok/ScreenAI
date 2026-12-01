// site-grants.js — « Autoriser pour ce site pendant cette tâche » (DEL-2348).
//
// One yes in the approval window can cover the following actions on the same site for
// the rest of the agent's current task, so a search on one site does not open a window
// per step (Reouven, 2026-11-30). A grant is keyed by the connection, the task and the
// exact host shown in the window (« www.doctolib.fr » covers only « www.doctolib.fr »:
// widening to a registrable domain would let « docs.google.com » cover
// « mail.google.com », or « alice.github.io » cover every github.io site).
//
// The task is the agent's turn: the Limova api sends `turn_id` with every browser call.
// A call with another `turn_id` ends the grants of the previous one. Without `turn_id`
// (an api that does not send it yet), a grant ends after GRANT_IDLE_MS without a call it
// covers. Every grant ends after GRANT_MAX_MS, on « Tout arrêter », when the connection
// goes away and when the level is lowered.
//
// Covered: only plain steps, read or written with no risk reason. Never covered: any
// step with a reason (send, publish, delete, book, account, external form, upload…;
// a payment is refused anyway), `browser.request_tab` (it hands the person's own tab)
// and a raise of the level. Grants live in chrome.storage.session: a service worker restart keeps
// them, closing Chrome forgets them.

export const SITE_GRANTS_SESSION_KEY = 'limova_site_grants_v1';
export const GRANT_IDLE_MS = 10 * 60_000;
export const GRANT_MAX_MS = 30 * 60_000;
// The calls a site grant may cover.
const GRANTED_KINDS = Object.freeze(['action', 'read']);
const NO_TURN = '';

/** The site a grant covers: the exact host, lowercased (« www.doctolib.fr »). */
export function siteOf(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

/** Can the window offer a grant for this request? Only a step with no risk reason. */
export function isGrantable({ kind, domain, reason } = {}) {
  return GRANTED_KINDS.includes(kind) && Boolean(siteOf(domain)) && (reason === null || reason === undefined);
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
    if (!Number.isFinite(grant?.at) || !Number.isFinite(grant?.last) || at - grant.at >= GRANT_MAX_MS) return false;
    return turn !== NO_TURN || at - grant.last < GRANT_IDLE_MS;
  }

  function ownGrant(sites, site) {
    return sites && Object.hasOwn(sites, site) ? sites[site] : undefined;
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
      const grant = ownGrant(entry.sites, site);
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
      all[productId].sites = { ...all[productId].sites, [site]: { at, last: at } };
      persist();
      return site;
    },

    /** The sites granted for this task, for the approval window. */
    async activeSite(productId, { turnId, domain }) {
      const all = await load();
      const entry = all[productId];
      const turn = turnOf(turnId);
      const site = siteOf(domain);
      return entry && entry.turn === turn && isLive(ownGrant(entry.sites, site), turn) ? site : null;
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
