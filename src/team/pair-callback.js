// pair-callback.js — The page the Limova site sends the tab to after the person
// approved this browser (TEAM-724, DEL-2348).
//
// It is a web_accessible_resources entry reachable only from the Limova site origins.
// It hands `code` and `state` to the service worker, which checks `state` against the
// pairing this browser started and redeems the code with its PKCE verifier. The code is
// removed from the address bar at once. On success the tab closes itself after a few
// seconds.
(function pairCallback() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code') || '';
  const state = params.get('state') || '';
  history.replaceState(null, '', location.pathname);
  const $ = elementId => document.getElementById(elementId);
  let tabId = null;

  chrome.tabs.getCurrent(tab => {
    tabId = tab?.id ?? null;
  });

  function closeTab() {
    if (tabId !== null) chrome.tabs.remove(tabId).catch(() => window.close());
    else window.close();
  }

  $('closeTab').addEventListener('click', closeTab);

  // The page names the product the service worker says is being connected.
  function showProduct(label) {
    if (typeof label !== 'string' || !label) return;
    $('productName').textContent = label;
    document.title = `Connexion à ${label}`;
  }

  function show(ok, title, message) {
    $('title').textContent = title;
    $('message').textContent = message;
    $('message').className = ok ? 'status-ok' : 'status-error';
    $('closeTab').hidden = false;
  }

  chrome.runtime.sendMessage({ type: 'TEAM_PAIR_CALLBACK', code, state }).then(response => {
    showProduct(response?.product || 'Limova');
    if (response?.ok) {
      if (response.pairingOnly) {
        show(true, 'Chrome est associé à Limova', 'Ce navigateur est associé à ton espace Limova. Cet onglet va se fermer.');
      } else {
        show(true, `${response.product || 'Limova'} est connecté à ce navigateur`,
          `Limova peut maintenant agir dans le groupe d’onglets « ${response.group || 'Limova'} », selon l’autonomie choisie dans l’app Limova. Cet onglet va se fermer.`);
      }
      setTimeout(closeTab, 6000);
    } else {
      show(false, 'La connexion n’a pas abouti', response?.message || 'Relance la connexion depuis le panneau Charly.');
    }
  }).catch(() => {
    show(false, 'La connexion n’a pas abouti', 'Charly ne répond pas. Recharge l’extension puis relance la connexion.');
  });
})();
