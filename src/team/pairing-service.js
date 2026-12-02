// The pairing-only package installs this service in place of team-service.js.
import { createConnectionStore, fetchDeviceOwner, revokeConnection } from './connections.js';
import { createPairing, pairingFailure } from './pairing.js';
import { getEnvironment } from './products.js';

export const APPROVAL_PAGE = null;
const PRODUCT = 'limova';
const ENVIRONMENT = 'production';
const CORE_API = getEnvironment(PRODUCT, ENVIRONMENT).api;
const PANEL = 'src/sidebar/sidebar.html';
const CALLBACK = 'src/team/pair-callback.html';

export function isTeamMessage(type) {
  return typeof type === 'string' && type.startsWith('TEAM_');
}

export function createTeamService({
  chromeApi = globalThis.chrome,
  fetchImpl = (...args) => globalThis.fetch(...args)
} = {}) {
  const store = createConnectionStore({ storage: chromeApi.storage.local });
  const coreFetch = (url, options) => {
    if (new URL(url).origin !== CORE_API) throw new Error('Unsupported pairing origin');
    return fetchImpl(url, { ...options, redirect: 'error' });
  };
  const pairing = createPairing({
    session: chromeApi.storage.session,
    tabs: chromeApi.tabs,
    runtime: chromeApi.runtime,
    store,
    fetchImpl: coreFetch
  });
  let mutations = Promise.resolve();

  function serial(mutate) {
    const result = mutations.then(mutate);
    mutations = result.catch(() => {});
    return result;
  }

  async function productionConnection() {
    const current = await store.get(PRODUCT);
    return current?.environment === ENVIRONMENT ? current : null;
  }

  async function getState() {
    const connection = await productionConnection();
    if (!connection) return { ok: true, connection: null };
    const owner = await fetchDeviceOwner(store, connection, { fetchImpl: coreFetch });
    const current = await productionConnection();
    if (!current) return { ok: true, connection: null };
    const verified = Boolean(owner && !owner.revoked && current.device_token === connection.device_token);
    return { ok: true, connection: { verified, email: verified ? owner.email : null } };
  }

  function notifyPanel() {
    void chromeApi.runtime.sendMessage({ type: 'TEAM_PAIRING_STATE_CHANGED' }).catch(() => {});
  }

  async function complete(request) {
    const pending = await pairing.readPending();
    if (pending && (pending.product !== PRODUCT || pending.environment !== ENVIRONMENT)) {
      return pairingFailure('invalid_callback');
    }
    try {
      await pairing.complete({ code: request.code, state: request.state });
      notifyPanel();
      return { ok: true, product: 'Limova', pairingOnly: true };
    } catch (error) {
      return pairingFailure(error?.code);
    }
  }

  async function handleMessage(request, sender = {}) {
    const callback = request.type === 'TEAM_PAIR_CALLBACK';
    const senderPage = typeof sender.url === 'string' ? sender.url.split(/[?#]/, 1)[0] : '';
    if (senderPage !== chromeApi.runtime.getURL(callback ? CALLBACK : PANEL)) {
      return callback ? pairingFailure('invalid_callback') : { ok: false, error: 'unknown_message' };
    }
    if ((request.productId !== undefined && request.productId !== PRODUCT) ||
        (request.environment !== undefined && request.environment !== ENVIRONMENT)) {
      return { ok: false, error: 'invalid_environment' };
    }
    switch (request.type) {
      case 'TEAM_GET_STATE':
        return getState();
      case 'TEAM_CONNECT':
        return serial(async () => {
          try {
            const started = await pairing.start({ productId: PRODUCT, environment: ENVIRONMENT });
            return { ok: true, tabId: started.tabId };
          } catch (error) {
            return pairingFailure(error?.code);
          }
        });
      case 'TEAM_PAIR_CALLBACK':
        return serial(() => complete(request));
      case 'TEAM_DISCONNECT':
        return serial(async () => {
          if (!(await productionConnection())) return { ok: true, revoked: true };
          const result = await revokeConnection(store, PRODUCT, { fetchImpl: coreFetch });
          notifyPanel();
          return { ok: true, ...result };
        });
      default:
        return { ok: false, error: 'unsupported' };
    }
  }

  return { init() {}, isAgentTab: async () => false, handleMessage };
}
