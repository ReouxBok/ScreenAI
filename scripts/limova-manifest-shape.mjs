// DEL-2348: what a build that ships the « Limova » product adds to Charly's manifest
// (scripts/limova-manifest.mjs writes it, scripts/validate-package.mjs checks it).
export const LIMOVA_PERMISSIONS = Object.freeze(['tabGroups', 'alarms']);
// The service worker stays alive while the WebSocket talks from Chrome 116.
export const LIMOVA_MINIMUM_CHROME = '116';
export const LIMOVA_CONNECT = Object.freeze(['https://api.new.limova.ai', 'wss://api.new.limova.ai', 'https://api.staging.new.limova.ai', 'wss://api.staging.new.limova.ai']);
export const LIMOVA_SITES = Object.freeze(['https://new.limova.ai/*', 'https://staging.new.limova.ai/*']);
export const LOCAL_CONNECT = Object.freeze(['http://localhost:3033', 'ws://localhost:3033']);
export const LOCAL_SITE = 'http://localhost:3010/*';
export const PAIR_CALLBACK = 'src/team/pair-callback.html';
