// products.js — The fixed list of Limova products the extension can connect to (DEL-2348).
//
// « Limova » (the Limova app's agent, not Charly) connects to this Chrome as a device,
// on the browser engine that comes from Limova Team's Chrome work (TEAM-724). It gets its
// own connection, device token, tab group and colour. It speaks the Limova api
// (product-api.js). Its `local` environment exists only in local builds
// (`TEAM_BUILD.allowLocal`), and the product itself only in builds that switch it on
// (`buildFlag`, build-config.js): a published build has no product at all.
//
// Origins are a FIXED allowlist: the extension never talks to an API or a site that is
// not listed here, whatever a page, a message or a stored value says.

import { TEAM_BUILD } from './build-config.js';

// The hosts of a local build's Limova (api and site on the person's machine).
const LOCAL_HOSTS = Object.freeze(['localhost', '127.0.0.1']);

export const PRODUCTS = Object.freeze({
  limova: Object.freeze({
    id: 'limova',
    label: 'Limova',
    // Badge and window accent. Chrome tab groups only accept named colours.
    color: '#F15A24',
    groupColor: 'orange',
    groupTitle: 'Limova',
    groupBusyTitle: 'Limova · en cours',
    defaultEnvironment: 'production',
    environments: Object.freeze({
      production: Object.freeze({
        id: 'production',
        label: 'Production',
        api: 'https://api.new.limova.ai',
        dashboard: 'https://new.limova.ai'
      }),
      staging: Object.freeze({
        id: 'staging',
        label: 'Staging',
        api: 'https://api.staging.new.limova.ai',
        dashboard: 'https://staging.new.limova.ai'
      }),
      local: Object.freeze({
        id: 'local',
        label: 'Local',
        api: 'http://localhost:3033',
        dashboard: 'http://localhost:3010',
        localOnly: true
      })
    }),
    // The Limova app and api: the agent never drives them (the chat and the access
    // level live there). Covers new.limova.ai, api.new.limova.ai and their staging hosts.
    ownHosts: Object.freeze(['new.limova.ai']),
    // Off unless the build switches it on (build-config.js).
    buildFlag: 'limovaProduct'
  })
});

// Sites Limova never drives in a person's browser. LinkedIn goes through the
// LinkUp and DataForB2B tools on the server instead.
export const ALWAYS_BLOCKED_HOSTS = Object.freeze(['linkedin.com', 'lnkd.in']);

// Pages Chrome does not let extensions script, or that hold the person's
// extensions and settings.
const UNSCRIPTABLE_HOSTS = Object.freeze(['chromewebstore.google.com', 'chrome.google.com']);

export const AUTONOMY_LEVELS = Object.freeze(['ask_every_time', 'approve_for_me', 'full_access']);
// A new connection asks before every action until the server sends the person's level.
export const DEFAULT_AUTONOMY = 'ask_every_time';

export function getProduct(productId) {
  return Object.prototype.hasOwnProperty.call(PRODUCTS, productId) ? PRODUCTS[productId] : null;
}

export function listProducts() {
  return Object.values(PRODUCTS);
}

// Whether this build ships the product (a product without `buildFlag` always does).
export function isProductInBuild(product, build = TEAM_BUILD) {
  return Boolean(product) && (!product.buildFlag || build?.[product.buildFlag] === true);
}

// A local-only environment does not exist outside a local build.
export function getEnvironment(productId, environmentId, build = TEAM_BUILD) {
  const product = getProduct(productId);
  if (!product) return null;
  if (!Object.prototype.hasOwnProperty.call(product.environments, environmentId)) return null;
  const env = product.environments[environmentId];
  return env.localOnly && build?.allowLocal !== true ? null : env;
}

export function isAutonomyLevel(value) {
  return AUTONOMY_LEVELS.includes(value);
}

function hostMatches(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

// Parse an http(s) URL, or return null. Rejects credentials in the URL too.
export function parseWebUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url;
}

// origin + pathname only: query strings and fragments often carry tokens.
export function safeUrl(value) {
  const url = parseWebUrl(value);
  return url ? `${url.origin}${url.pathname}` : null;
}

// « example.com » for https://www.example.com/a, or null.
export function domainOf(value) {
  const url = parseWebUrl(value);
  if (!url) return null;
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

// The own hosts of every product this build ships; a local build adds localhost, where
// its Limova runs.
function ownHostSuffixes(build = TEAM_BUILD) {
  return [
    ...listProducts().filter(product => isProductInBuild(product, build)).flatMap(product => product.ownHosts),
    ...(build?.allowLocal === true ? LOCAL_HOSTS : [])
  ];
}

// Hosts no product may drive: LinkedIn and the own origins of every product this build ships.
export function isBlockedHost(hostname, build = TEAM_BUILD) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (ALWAYS_BLOCKED_HOSTS.some(blocked => hostMatches(host, blocked))) return true;
  return ownHostSuffixes(build).some(own => hostMatches(host, own));
}

// The host suffixes isBlockedHost refuses, for the page functions that must check a
// frame's own host themselves (TEAM-751: a blocked frame is never read).
export function blockedHostSuffixes(build = TEAM_BUILD) {
  return [...ALWAYS_BLOCKED_HOSTS, ...ownHostSuffixes(build)];
}

/**
 * Classify a URL the agent asks to open or a page it wants to act on.
 * @returns {{ok: true, url: URL} | {ok: false, code: string}}
 *   `invalid_args` when it is not http(s) (only for URLs the agent sent),
 *   `blocked_site` for LinkedIn or the Limova site and api,
 *   `page_unavailable` for pages Chrome does not let extensions script.
 */
export function classifyUrl(value, { fromAgent = false } = {}) {
  const url = parseWebUrl(value);
  if (!url) return { ok: false, code: fromAgent ? 'invalid_args' : 'page_unavailable' };
  const host = url.hostname.toLowerCase();
  if (isBlockedHost(host)) return { ok: false, code: 'blocked_site' };
  if (UNSCRIPTABLE_HOSTS.some(blocked => hostMatches(host, blocked))) {
    return { ok: false, code: fromAgent ? 'blocked_site' : 'page_unavailable' };
  }
  // Chrome's PDF viewer cannot be scripted; a URL ending in .pdf usually lands there.
  if (!fromAgent && /\.pdf$/i.test(url.pathname)) return { ok: false, code: 'page_unavailable' };
  return { ok: true, url };
}

// Only https favicons: never data:, chrome: or http: URLs.
export function safeFavicon(value) {
  if (typeof value !== 'string' || !value.startsWith('https://') || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}
