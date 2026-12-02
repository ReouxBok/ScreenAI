// Direct Core association entry, loaded only by the pairing-only package.
(function limovaPairingEntry() {
  const translate = key => globalThis.t(key);
  let connection = null;
  let errorKey = null;
  let busy = true;
  let views = [];
  let generation = 0;

  async function send(type) {
    try {
      return await chrome.runtime.sendMessage({ type });
    } catch {
      return null;
    }
  }

  function render() {
    const action = connection ? 'limovaDisconnect' : 'limovaConnect';
    const status = errorKey || (connection && (connection.verified ? 'limovaPairingAssociated' : 'limovaPairingStored'));
    for (const view of views) {
      view.button.dataset.i18n = action;
      view.button.textContent = translate(action);
      view.button.disabled = busy;
      view.button.title = connection?.email || '';
      view.status.hidden = !status;
      if (status) view.status.dataset.i18n = status;
      else delete view.status.dataset.i18n;
      view.status.textContent = status ? translate(status) : '';
    }
  }

  async function refresh() {
    const revision = ++generation;
    const state = await send('TEAM_GET_STATE');
    if (revision !== generation) return;
    if (state?.ok) connection = state.connection;
    render();
  }

  async function onClick() {
    if (busy) return;
    const disconnecting = Boolean(connection);
    if (disconnecting && !window.confirm(translate('limovaPairingDisconnectConfirm'))) return;
    errorKey = null;
    busy = true;
    render();
    const response = await send(disconnecting ? 'TEAM_DISCONNECT' : 'TEAM_CONNECT');
    if (disconnecting) {
      if (!response?.revoked) errorKey = 'limovaPairingDisconnectFailed';
      await refresh();
    } else if (!response?.ok) {
      errorKey = 'limovaConnectFailed';
    }
    busy = false;
    render();
  }

  function createView(className, buttonClass) {
    const root = document.createElement('div');
    root.className = className;
    root.dataset.limovaPairing = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = buttonClass;
    button.addEventListener('click', onClick);
    const status = document.createElement('span');
    status.className = 'limova-banner-text';
    status.setAttribute('role', 'status');
    root.append(button, status);
    return { root, button, status };
  }

  async function init() {
    const authCard = document.querySelector('#authPanel .auth-card');
    const header = document.querySelector('.header');
    if (!authCard || !header) return;
    const signedOut = createView('limova-pairing-auth', 'auth-secondary');
    const signedIn = createView('limova-banner limova-pairing-row', 'limova-banner-btn');
    authCard.append(signedOut.root);
    header.after(signedIn.root);
    views = [signedOut, signedIn];
    render();
    chrome.runtime.onMessage.addListener(message => {
      if (message?.type === 'TEAM_PAIRING_STATE_CHANGED') void refresh();
    });
    await refresh();
    busy = false;
    render();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else void init();
})();
