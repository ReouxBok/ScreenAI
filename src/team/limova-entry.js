// limova-entry.js — « Connecter Limova à Chrome » in Charly's menu (DEL-2348).
//
// A classic script loaded after sidebar.js, only in builds that ship the « Limova »
// product (the build script leaves it out of the others). Charly is unchanged: this only
// adds one menu item that pairs the « Limova » product (the Limova app's agent) with
// this Chrome and, once paired, shows its status and disconnects it, and one banner
// while Limova drives a tab (« Prendre la main », « Tout arrêter »), the person took
// over (« Rendre la main ») or Limova is paused (« Reprendre »).
(function limovaEntry() {
  const PRODUCT_ID = 'limova';
  const STATUS_KEYS = {
    online: 'limovaStatusOnline',
    connecting: 'limovaStatusConnecting',
    offline: 'limovaStatusOffline',
    idle: 'limovaStatusOffline',
    disabled: 'limovaStatusOffline',
    replaced: 'limovaStatusReplaced',
    revoked: 'limovaStatusOffline'
  };
  const LEVEL_KEYS = {
    ask_every_time: 'limovaLevel_ask_every_time',
    approve_for_me: 'limovaLevel_approve_for_me',
    full_access: 'limovaLevel_full_access'
  };
  const tr = key => (typeof globalThis.t === 'function' ? globalThis.t(key) : key);
  let connection = null;
  let busy = false;
  // The last « Connecter » or « Reconnecter » could not start: said under the item.
  let failedKey = null;

  function send(message) {
    try {
      return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  function translatedText(key) {
    const text = document.createElement('span');
    text.dataset.i18n = key;
    text.textContent = tr(key);
    return text;
  }

  function render() {
    const item = document.getElementById('limovaConnectBtn');
    const label = document.getElementById('limovaConnectLabel');
    const status = document.getElementById('limovaConnectStatus');
    const reconnect = document.getElementById('limovaReconnectBtn');
    if (!item || !label || !status) return;
    // data-i18n keeps the texts right when the language changes (applyTranslations).
    // « Déconnecter » stays offered while another Chrome holds the connection; taking it
    // back is a separate item.
    label.dataset.i18n = connection ? 'limovaDisconnect' : 'limovaConnect';
    label.textContent = tr(label.dataset.i18n);
    const statusKey = failedKey || (connection ? (STATUS_KEYS[connection.status] || 'limovaStatusOffline') : null);
    // DEL-2348: the level Limova has in this Chrome, as set from the app and confirmed here.
    const levelKey = !failedKey && connection?.status === 'online' && LEVEL_KEYS[connection.autonomy];
    status.replaceChildren();
    if (statusKey) status.append(translatedText(statusKey));
    if (levelKey) status.append(' · ', translatedText(levelKey));
    status.hidden = !statusKey;
    item.title = connection?.email || '';
    item.disabled = busy;
    if (reconnect) {
      reconnect.hidden = item.hidden || connection?.status !== 'replaced';
      reconnect.disabled = busy;
    }
  }

  // The banner: what Limova is doing in Chrome, and what the person can do about it.
  function renderBanner(product) {
    const banner = document.getElementById('limovaBanner');
    if (!banner) return;
    const current = product?.connection;
    const owner = current?.control === 'owner';
    const paused = current?.paused === true;
    const driving = Boolean(current) && (current.running > 0 || current.held > 0);
    if (!current || (!owner && !paused && !driving)) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.style.setProperty('--product', product.color);
    const stateKey = paused ? 'limovaPaused' : owner ? 'limovaOwnerDriving' : 'limovaAgentDriving';
    document.getElementById('limovaBannerText').textContent = `${product.label} · ${tr(stateKey)}`;
    const control = document.getElementById('limovaBannerControl');
    const controlKey = paused ? 'limovaResume' : owner ? 'limovaHandBack' : 'limovaTakeOver';
    const controlType = paused ? 'TEAM_RESUME' : owner ? 'TEAM_HAND_BACK' : 'TEAM_TAKE_OVER';
    control.dataset.i18n = controlKey;
    control.textContent = tr(controlKey);
    control.onclick = () => send({ type: controlType, productId: PRODUCT_ID }).then(refresh);
    const stop = document.getElementById('limovaBannerStop');
    stop.hidden = paused;
    stop.onclick = () => send({ type: 'TEAM_STOP_ALL' }).then(refresh);
  }

  function apply(state) {
    const product = (state?.products || []).find(entry => entry.id === PRODUCT_ID);
    // A build without the « Limova » product keeps Charly's menu as it was.
    const item = document.getElementById('limovaConnectBtn');
    if (item) item.hidden = !product;
    const divider = document.getElementById('limovaMenuDivider');
    if (divider) divider.hidden = !product;
    connection = product?.connection || null;
    render();
    renderBanner(product);
  }

  async function refresh() {
    const response = await send({ type: 'TEAM_GET_STATE' });
    if (response?.ok) apply(response.state);
  }

  const FAILURE_KEYS = { TEAM_CONNECT: 'limovaConnectFailed', TEAM_RECONNECT: 'limovaReconnectFailed' };

  async function run(type) {
    const headerMenu = document.getElementById('headerMenu');
    if (headerMenu) headerMenu.hidden = true;
    busy = true;
    failedKey = null;
    render();
    const response = await send({ type, productId: PRODUCT_ID });
    failedKey = response?.ok ? null : FAILURE_KEYS[type] || null;
    busy = false;
    await refresh();
  }

  async function onClick() {
    if (busy) return;
    const disconnecting = Boolean(connection);
    if (disconnecting && !window.confirm(tr('limovaDisconnectConfirm'))) return;
    await run(disconnecting ? 'TEAM_DISCONNECT' : 'TEAM_CONNECT');
  }

  async function onReconnect() {
    if (busy || connection?.status !== 'replaced') return;
    await run('TEAM_RECONNECT');
  }

  function onStateMessage(message) {
    if (message?.type === 'TEAM_STATE' && message.state) apply(message.state);
  }

  function init() {
    const item = document.getElementById('limovaConnectBtn');
    if (!item) return;
    item.addEventListener('click', onClick);
    document.getElementById('limovaReconnectBtn')?.addEventListener('click', onReconnect);
    chrome.runtime.onMessage.addListener(onStateMessage);
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
