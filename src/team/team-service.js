// team-service.js — Wires the « Limova » connection into the service worker (TEAM-724, DEL-2348).
//
// background.js creates one service and forwards every `TEAM_*` runtime message to it.
// For each stored connection (connections.js) of a product this build ships, the
// service runs:
//   DeviceSocket (device-socket.js) -> TeamController (team-controller.js)
//     -> product scope of the BrowserEngine (browser-engine.js)
// and keeps, in memory only, what Charly's side panel shows (limova-entry.js): status,
// owner e-mail, whether Limova drives Chrome or is paused. It also owns the global action
// badge (« IA » while a call runs, « ⏸ » while the person took over), the approval
// window (approvals.js) and a chrome.alarms alarm that reconnects every minute after
// Chrome restarts the service worker.
//
// Every TEAM_* message must come from the extension's own pages, never from a web page;
// the approval window's two messages only from the approval page, and an answer only from
// the window opened for that request.
//
// Published builds connect to production only. The environment is the build's
// (build-config.js); another one is only accepted when the developer toggle is on.

import { DeviceSocket } from './device-socket.js';
import { createConnectionStore, fetchDeviceOwner, revokeConnection } from './connections.js';
import { createPairing } from './pairing.js';
import { createBrowserEngine } from './browser-engine.js';
import { createTeamController } from './team-controller.js';
import { getEnvironment, getProduct, isProductInBuild, listProducts } from './products.js';
import { socketUrl } from './product-api.js';
import { DEVELOPER_TOGGLE_KEY, TEAM_BUILD } from './build-config.js';
import { APPROVAL_PAGE, APPROVALS_CAPABILITY, createApprovalManager } from './approvals.js';
import { createSiteGrants } from './site-grants.js';

export const RECONNECT_ALARM = 'limova-team-reconnect';
const HOLDS_SESSION_KEY = 'limova_socket_holds_v1';
const ACTIVITY_LIMIT = 20;

const TEAM_MESSAGE_TYPES = Object.freeze([
  'TEAM_GET_STATE', 'TEAM_CONNECT', 'TEAM_DISCONNECT', 'TEAM_PAIR_CALLBACK',
  'TEAM_RECONNECT', 'TEAM_RESUME', 'TEAM_STOP_ALL', 'TEAM_TAKE_OVER', 'TEAM_HAND_BACK',
  // The approval window (approvals.js).
  'TEAM_APPROVAL_GET', 'TEAM_APPROVAL_DECIDE'
]);

export function isTeamMessage(type) {
  return TEAM_MESSAGE_TYPES.includes(type);
}

const PAIRING_ERRORS = {
  invalid_callback: 'Le lien de connexion est incomplet. Relance la connexion depuis le panneau Charly.',
  no_pending_pairing: 'Aucune connexion n’est en cours dans ce navigateur, ou elle a expiré. Relance-la depuis le panneau Charly.',
  state_mismatch: 'Ce lien de connexion ne correspond pas à la demande de ce navigateur. Relance la connexion depuis le panneau Charly.',
  network: 'Impossible de joindre {product}. Vérifie ta connexion puis réessaie.',
  disabled: 'La connexion de Chrome n’est pas encore ouverte pour ton espace {product}.',
  rejected: '{product} a refusé ce code : il a peut-être expiré. Relance la connexion depuis le panneau Charly.',
  invalid_response: 'Réponse inattendue de {product}. Réessaie dans un instant.'
};

// The message names the product being connected.
function pairingMessage(code, productLabel) {
  const text = PAIRING_ERRORS[code] || PAIRING_ERRORS.invalid_response;
  return text.replace('{product}', productLabel || 'Limova');
}

export function createTeamService({
  chromeApi = globalThis.chrome,
  fetchImpl = (...args) => globalThis.fetch(...args),
  WebSocketImpl = globalThis.WebSocket,
  renderCapture,
  timers = globalThis,
  now = () => Date.now(),
  build = TEAM_BUILD,
  onAgentTab
} = {}) {
  const store = createConnectionStore({ storage: chromeApi.storage.local });
  const pairing = createPairing({
    session: chromeApi.storage.session, tabs: chromeApi.tabs, runtime: chromeApi.runtime, store, fetchImpl
  });
  const engine = createBrowserEngine({ chromeApi, renderCapture, onAgentTab });
  const approvals = createApprovalManager({
    windowsApi: chromeApi.windows,
    getUrl: path => chromeApi.runtime.getURL(path),
    timers,
    now
  });
  // « Autoriser pour ce site pendant cette tâche » (DEL-2348), kept in storage.session.
  const grants = createSiteGrants({ session: chromeApi.storage?.session, now });
  const links = new Map();
  let holds = null;
  let broadcastTimer = null;
  let initialized = null;

  function extensionPage(path) {
    return chromeApi.runtime.getURL(path);
  }

  async function loadHolds() {
    if (holds) return holds;
    const data = await Promise.resolve(chromeApi.storage.session?.get(HOLDS_SESSION_KEY)).catch(() => ({}));
    holds = data?.[HOLDS_SESSION_KEY] && typeof data[HOLDS_SESSION_KEY] === 'object' ? { ...data[HOLDS_SESSION_KEY] } : {};
    return holds;
  }

  function persistHold(productId, hold) {
    holds = holds || {};
    if (hold) holds[productId] = hold;
    else delete holds[productId];
    Promise.resolve(chromeApi.storage.session?.set({ [HOLDS_SESSION_KEY]: holds })).catch(() => {});
  }

  let developerMode = false;

  async function loadDeveloperMode() {
    const data = await Promise.resolve(chromeApi.storage.local.get(DEVELOPER_TOGGLE_KEY)).catch(() => ({}));
    developerMode = data?.[DEVELOPER_TOGGLE_KEY] === true;
    return developerMode;
  }

  function buildEnvironment(product) {
    return getEnvironment(product.id, build.defaultEnvironment) ? build.defaultEnvironment : product.defaultEnvironment;
  }

  function panelState() {
    return {
      products: listProducts().filter(product => isProductInBuild(product, build)).map(product => {
        const link = links.get(product.id);
        const state = link?.controller.getState();
        const counts = link?.controller.counts();
        return {
          id: product.id,
          label: product.label,
          color: product.color,
          connection: link ? {
            environment: link.connection.environment,
            device_name: link.connection.device_name,
            status: link.status,
            email: link.email,
            autonomy: state.autonomy,
            paused: state.paused,
            control: state.control,
            running: counts.running,
            held: counts.held
          } : null
        };
      })
    };
  }

  function scheduleBroadcast() {
    if (broadcastTimer) return;
    broadcastTimer = timers.setTimeout(() => {
      broadcastTimer = null;
      Promise.resolve(chromeApi.runtime.sendMessage?.({ type: 'TEAM_STATE', state: panelState() })).catch(() => {});
    }, 50);
  }

  function refreshIndicator() {
    let owner = null;
    let busy = null;
    for (const link of links.values()) {
      if (link.controller.getState().control === 'owner') owner = owner || link.product;
      if (link.controller.counts().running > 0) busy = busy || link.product;
    }
    const text = owner ? '⏸' : busy ? 'IA' : '';
    const color = (owner || busy)?.color;
    Promise.resolve(chromeApi.action?.setBadgeText?.({ text })).catch(() => {});
    if (color) {
      Promise.resolve(chromeApi.action?.setBadgeBackgroundColor?.({ color })).catch(() => {});
      Promise.resolve(chromeApi.action?.setBadgeTextColor?.({ color: '#FFFFFF' })).catch(() => {});
    }
    scheduleBroadcast();
  }

  function teardown(productId) {
    const link = links.get(productId);
    if (!link) return;
    links.delete(productId);
    link.socket.stop();
    link.controller.dispose();
    void engine.releaseInput?.();
    refreshIndicator();
  }

  function finishRevocation(link) {
    if (links.get(link.productId) !== link) return;
    teardown(link.productId);
    persistHold(link.productId, null);
    scheduleBroadcast();
  }

  async function forget(link) {
    if (links.get(link.productId) !== link) return;
    const forgotten = await store.forget(link.productId, link.connection.device_token).catch(() => false);
    if (forgotten) finishRevocation(link);
  }

  async function refreshOwner(link) {
    const owner = await fetchDeviceOwner(store, link.connection, { fetchImpl });
    if (owner?.revoked) {
      finishRevocation(link);
      return;
    }
    if (owner && links.get(link.productId) === link) {
      link.email = owner.email;
      scheduleBroadcast();
    }
  }

  function createLink(connection) {
    const product = getProduct(connection.product);
    const env = getEnvironment(connection.product, connection.environment);
    if (!product || !env) return null;
    const browser = engine.forProduct(product);
    const link = { productId: product.id, product, connection, browser, status: 'connecting', email: null, ownerFetched: false };
    const controller = createTeamController({
      product,
      initial: connection,
      store,
      browser,
      approvals,
      grants,
      timers,
      now,
      onStateChange: scheduleBroadcast,
      onBusyChange: refreshIndicator
    });
    const socket = new DeviceSocket({
      url: socketUrl(env),
      getToken: () => link.connection.device_token,
      getState: controller.getState,
      appVersion: chromeApi.runtime.getManifest?.().version || '0.0.0',
      handlers: {
        onCall: controller.handleCall,
        onSetAutonomy: controller.handleSetAutonomy,
        onBrowserControl: controller.handleBrowserControl
      },
      onStatus: status => {
        link.status = status;
        if (status === 'online' && !link.ownerFetched) {
          link.ownerFetched = true;
          refreshOwner(link);
        }
        scheduleBroadcast();
      },
      onRevoked: () => { void forget(link); },
      onHold: hold => {
        // Held (another Chrome took over, or the api turned devices off): the tabs the
        // person handed over go back to them, as on « Déconnecter ».
        if (hold) void Promise.resolve(browser.releaseHandedTabs?.()).catch(() => {});
        persistHold(product.id, hold);
      },
      WebSocketImpl,
      timers,
      now,
      hold: holds?.[product.id] || null,
      extraCapabilities: [APPROVALS_CAPABILITY]
    });
    link.controller = controller;
    link.socket = socket;
    controller.attachSocket(socket);
    links.set(product.id, link);
    socket.start();
    if (socket.status === 'idle') link.status = socket.isHeld() ? (socket.hold?.reason === 'replaced' ? 'replaced' : 'disabled') : 'offline';
    return link;
  }

  // Start a socket for every stored connection; drop links whose connection is gone.
  async function ensureAll() {
    await loadHolds();
    const connections = await store.list().catch(() => []);
    const wanted = new Set(connections.map(connection => connection.product));
    for (const productId of [...links.keys()]) {
      if (!wanted.has(productId)) teardown(productId);
    }
    for (const connection of connections) {
      // A connection of a product this build does not ship stays stored but never connects.
      if (!isProductInBuild(getProduct(connection.product), build)) continue;
      const link = links.get(connection.product);
      if (!link) createLink(connection);
      else link.socket.start();
    }
    scheduleBroadcast();
  }

  function init() {
    if (initialized) return initialized;
    // A build without « Limova » has no device: nothing to listen to or reconnect.
    if (!listProducts().some(product => isProductInBuild(product, build))) {
      initialized = Promise.resolve();
      return initialized;
    }
    chromeApi.windows?.onRemoved?.addListener?.(windowId => approvals.windowClosed(windowId));
    chromeApi.windows?.onFocusChanged?.addListener?.(windowId => approvals.windowFocused(windowId));
    chromeApi.alarms?.onAlarm?.addListener?.(alarm => {
      if (alarm?.name === RECONNECT_ALARM) ensureAll().catch(() => {});
    });
    Promise.resolve(chromeApi.alarms?.create?.(RECONNECT_ALARM, { periodInMinutes: 1 })).catch(() => {});
    chromeApi.storage.onChanged?.addListener?.((changes, area) => {
      if (area === 'local' && DEVELOPER_TOGGLE_KEY in changes) loadDeveloperMode().then(scheduleBroadcast);
    });
    initialized = Promise.all([loadDeveloperMode(), ensureAll()]).catch(() => {});
    return initialized;
  }

  function fromExtensionPage(sender, path = '') {
    return typeof sender?.url === 'string' && sender.url.startsWith(extensionPage(path));
  }

  function controllerFor(productId) {
    return links.get(productId)?.controller || null;
  }

  async function handleMessage(request, sender = {}) {
    await (initialized || init());
    // Only the extension's own pages, never a web page.
    if (sender?.tab && !fromExtensionPage(sender)) return { ok: false, error: 'unknown_message' };
    const productId = typeof request.productId === 'string' ? request.productId : 'limova';
    switch (request.type) {
      case 'TEAM_GET_STATE':
        return { ok: true, state: panelState() };

      case 'TEAM_CONNECT': {
        const product = getProduct(productId);
        if (!product || !isProductInBuild(product, build)) return { ok: false, error: 'invalid_environment' };
        // Without the developer toggle, only the build's environment is accepted.
        const environment = request.environment === undefined ? buildEnvironment(product) : request.environment;
        if (!getEnvironment(productId, environment)) return { ok: false, error: 'invalid_environment' };
        if (!developerMode && environment !== buildEnvironment(product)) return { ok: false, error: 'invalid_environment' };
        const started = await pairing.start({ productId, environment });
        return { ok: true, tabId: started.tabId };
      }

      case 'TEAM_PAIR_CALLBACK': {
        // Only our own callback page may finish a pairing.
        if (typeof sender.url !== 'string' || !sender.url.startsWith(extensionPage('src/team/pair-callback.html'))) {
          return { ok: false, error: 'invalid_callback', message: pairingMessage('invalid_callback') };
        }
        // The callback page names the product being connected and its group.
        const pending = getProduct((await pairing.readPending().catch(() => null))?.product);
        const pendingProduct = pending?.label || 'Limova';
        // A pairing left over from a build that shipped another product never connects here.
        if (pending && !isProductInBuild(pending, build)) {
          return { ok: false, error: 'invalid_callback', message: pairingMessage('invalid_callback'), product: pendingProduct };
        }
        try {
          const connection = await pairing.complete({ code: request.code, state: request.state });
          teardown(connection.product);
          persistHold(connection.product, null);
          createLink(connection);
          const paired = getProduct(connection.product);
          return { ok: true, product: paired?.label || '', product_id: paired?.id || '', group: paired?.groupTitle || '' };
        } catch (error) {
          const code = PAIRING_ERRORS[error?.code] ? error.code : 'invalid_response';
          return { ok: false, error: code, message: pairingMessage(code, pendingProduct), product: pendingProduct };
        }
      }

      case 'TEAM_DISCONNECT': {
        teardown(productId);
        persistHold(productId, null);
        const outcome = await revokeConnection(store, productId, { fetchImpl });
        scheduleBroadcast();
        return { ok: true, ...outcome };
      }

      case 'TEAM_RECONNECT': {
        // After a 4409 (another Chrome took this connection over) the socket stays held:
        // only the person brings it back, from Charly's menu.
        const link = links.get(productId);
        if (!link) return { ok: false, error: 'not_connected' };
        persistHold(productId, null);
        link.socket.start({ force: true });
        scheduleBroadcast();
        return { ok: true };
      }

      case 'TEAM_RESUME': {
        const controller = controllerFor(productId);
        if (!controller) return { ok: false, error: 'not_connected' };
        controller.resume();
        return { ok: true };
      }

      case 'TEAM_STOP_ALL':
        for (const link of links.values()) link.controller.stopAll();
        return { ok: true };

      case 'TEAM_TAKE_OVER': {
        const controller = controllerFor(productId);
        if (!controller) return { ok: false, error: 'not_connected' };
        controller.takeOver();
        return { ok: true };
      }

      case 'TEAM_HAND_BACK': {
        const controller = controllerFor(productId);
        if (!controller) return { ok: false, error: 'not_connected' };
        controller.handBack();
        return { ok: true };
      }

      // Only the extension's approval window reads and answers a request.
      case 'TEAM_APPROVAL_GET': {
        if (!fromExtensionPage(sender, APPROVAL_PAGE)) return { ok: false, error: 'unknown_message' };
        const details = approvals.get(String(request.id || ''));
        return details ? { ok: true, details } : { ok: false };
      }

      case 'TEAM_APPROVAL_DECIDE':
        if (!fromExtensionPage(sender, APPROVAL_PAGE)) return { ok: false, error: 'unknown_message' };
        // Only the window opened for this request answers it.
        return await approvals.decide(String(request.id || ''), request.decision, { windowId: sender.tab?.windowId });

      default:
        return { ok: false, error: 'unknown_message' };
    }
  }

  // Whether a connected agent drives this tab (its group), for Charly's tab lock. With no
  // connection, nothing is read.
  const isAgentTab = tabId => engine.isAgentTab(tabId, [...links.keys()]);
  return { init, ensureAll, handleMessage, panelState, links, store, isAgentTab, approvals };
}
