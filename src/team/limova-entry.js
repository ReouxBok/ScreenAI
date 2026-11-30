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
    replaced: 'limovaStatusOffline',
    revoked: 'limovaStatusOffline'
  };
  const tr = key => (typeof globalThis.t === 'function' ? globalThis.t(key) : key);
  let connection = null;
  let busy = false;
  // The last « Connecter » could not start (no pairing tab): said under the item.
  let failed = false;

  function send(message) {
    try {
      return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  function render() {
    const item = document.getElementById('limovaConnectBtn');
    const label = document.getElementById('limovaConnectLabel');
    const status = document.getElementById('limovaConnectStatus');
    if (!item || !label || !status) return;
    // data-i18n keeps the texts right when the language changes (applyTranslations).
    const replaced = connection?.status === 'replaced';
    label.dataset.i18n = replaced ? 'limovaReconnect' : connection ? 'limovaDisconnect' : 'limovaConnect';
    label.textContent = tr(label.dataset.i18n);
    status.dataset.i18n = connection ? (STATUS_KEYS[connection.status] || 'limovaStatusOffline') : 'limovaConnectFailed';
    status.textContent = tr(status.dataset.i18n);
    status.hidden = !connection && !failed;
    item.title = connection?.email || '';
    item.disabled = busy;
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
    connection = product?.connection || null;
    render();
    renderBanner(product);
  }

  async function refresh() {
    const response = await send({ type: 'TEAM_GET_STATE' });
    if (response?.ok) apply(response.state);
  }

  async function onClick() {
    if (busy) return;
    const reconnecting = connection?.status === 'replaced';
    const disconnecting = Boolean(connection) && !reconnecting;
    if (disconnecting && !window.confirm(tr('limovaDisconnectConfirm'))) return;
    const headerMenu = document.getElementById('headerMenu');
    if (headerMenu) headerMenu.hidden = true;
    busy = true;
    failed = false;
    render();
    const type = reconnecting ? 'TEAM_RECONNECT' : disconnecting ? 'TEAM_DISCONNECT' : 'TEAM_CONNECT';
    const response = await send({ type, productId: PRODUCT_ID });
    failed = type === 'TEAM_CONNECT' && !response?.ok;
    busy = false;
    await refresh();
  }

  function onStateMessage(message) {
    if (message?.type === 'TEAM_STATE' && message.state) apply(message.state);
  }

  function init() {
    const item = document.getElementById('limovaConnectBtn');
    if (!item) return;
    item.addEventListener('click', onClick);
    chrome.runtime.onMessage.addListener(onStateMessage);
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
