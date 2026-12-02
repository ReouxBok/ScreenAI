// DEL-2348: what a build that ships the « Limova » product adds to Charly's manifest
// (scripts/limova-manifest.mjs writes it, scripts/validate-package.mjs checks it).
// `downloads` lets the agent report a file its action downloaded (Reouven, 2026-11-29); it
// is only in builds with the product, so Charly's published manifest gains no warning.
// `debugger` sends the agent's clicks and keys as a person's (`isTrusted`), so anti-bot
// services do not flag them (Reouven, 2026-11-30, after Leboncoin restricted his account);
// Chrome shows its « … a commencé à déboguer ce navigateur » bar while the agent acts.
export const LIMOVA_PERMISSIONS = Object.freeze(['tabGroups', 'alarms', 'downloads', 'debugger']);
// The service worker stays alive while the WebSocket talks from Chrome 116.
export const LIMOVA_MINIMUM_CHROME = '116';
export const CORE_PAIRING_API = 'https://api.new.limova.ai';
export const CORE_PAIRING_SITE = 'https://new.limova.ai/*';
export const LIMOVA_CONNECT = Object.freeze([CORE_PAIRING_API, 'wss://api.new.limova.ai', 'https://api.staging.new.limova.ai', 'wss://api.staging.new.limova.ai']);
export const LIMOVA_SITES = Object.freeze([CORE_PAIRING_SITE, 'https://staging.new.limova.ai/*']);
export const LOCAL_CONNECT = Object.freeze(['http://localhost:3033', 'ws://localhost:3033']);
export const LOCAL_SITE = 'http://localhost:3010/*';
export const PAIR_CALLBACK = 'src/team/pair-callback.html';
