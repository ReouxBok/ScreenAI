// build-config.js — Which environment and products this build has (DEL-2348).
//
// Published builds talk to production only and ship no device product: Charly users
// see nothing new. The build script (scripts/build-extension.sh) rewrites this file in
// build/ only, never in the source:
// - `LIMOVA_PRODUCT=on` switches `limovaProduct` on (the end-to-end tests);
// - `LIMOVA_PRODUCT=pairing` enables the Core association without the browser engine;
// - `LIMOVA_ENV=staging` does too, and its « Limova » connection talks to the Limova
//   staging site and api;
// - `LIMOVA_ENV=local` makes a LOCAL build: the « Limova » connection talks to the
//   person's own machine (api on localhost:3033, site on localhost:3010) and
//   `allowLocal` becomes true.
// Such builds are never published: the build script names them apart and the package
// validator refuses them for the store.
//
// Developer toggle: on any build, running
//   chrome.storage.local.set({ limova_team_developer_v1: true })
// in the extension's service-worker console lets the service accept another environment
// than the build's. A web page cannot set it: only the extension's own code (its pages,
// service worker and content scripts) reaches chrome.storage, and none of it writes this key.
export const TEAM_BUILD = Object.freeze({
  defaultEnvironment: 'production',
  allowLocal: false,
  limovaProduct: false,
  pairingOnly: false
});

export const DEVELOPER_TOGGLE_KEY = 'limova_team_developer_v1';
