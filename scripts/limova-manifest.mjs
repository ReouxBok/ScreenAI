#!/usr/bin/env node
// DEL-2348: turns a build's manifest into the manifest of a build that ships the
// « Limova » product (LIMOVA_PRODUCT=on, never published). The published manifest stays
// exactly Charly's. This adds:
// - `tabGroups` (Limova's own tab group), `alarms` (reconnect after a service-worker
//   restart), `downloads` (report the files an action downloads) and `debugger` (the agent's input as a person's), and Chrome 116+ (the service worker stays alive while the WebSocket talks);
// - the Limova api (production and staging) in connect-src;
// - the pairing callback page, reachable only from the Limova site (production and
//   staging).
// With `--local` (LIMOVA_ENV=local) it also lets the product reach the local api
// (http/ws localhost:3033) and the local site (localhost:3010) open the callback.
// validate-package.mjs checks both shapes.
// With `--pairing-only` only the Core HTTPS API and its callback site are added.
import fs from 'node:fs';
import {
  CORE_PAIRING_API, CORE_PAIRING_SITE, LIMOVA_CONNECT, LIMOVA_MINIMUM_CHROME, LIMOVA_PERMISSIONS, LIMOVA_SITES, LOCAL_CONNECT, LOCAL_SITE, PAIR_CALLBACK
} from './limova-manifest-shape.mjs';

const [file, ...flags] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/limova-manifest.mjs <build>/manifest.json [--local | --pairing-only]');
  process.exit(1);
}
const local = flags.includes('--local');
const pairingOnly = flags.includes('--pairing-only');
if (local && pairingOnly) {
  console.error('ERROR: the pairing-only build uses Core production');
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
const csp = manifest.content_security_policy?.extension_pages || '';
if (!/(?:^|;)\s*connect-src /.test(csp)) {
  console.error('ERROR: the manifest has no connect-src to extend');
  process.exit(1);
}
const connect = pairingOnly ? [CORE_PAIRING_API] : [...LIMOVA_CONNECT, ...(local ? LOCAL_CONNECT : [])];
if (!pairingOnly) {
  manifest.minimum_chrome_version = LIMOVA_MINIMUM_CHROME;
  manifest.permissions = [...(manifest.permissions || []), ...LIMOVA_PERMISSIONS];
}
manifest.content_security_policy.extension_pages = csp.replace(
  /((?:^|;)\s*connect-src [^;]*)/,
  match => `${match} ${connect.join(' ')}`
);
manifest.web_accessible_resources = [
  ...(manifest.web_accessible_resources || []),
  { resources: [PAIR_CALLBACK], matches: pairingOnly ? [CORE_PAIRING_SITE] : [...LIMOVA_SITES, ...(local ? [LOCAL_SITE] : [])] }
];
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
if (pairingOnly) console.log('    Limova manifest: Core pairing only, same permissions as Charly');
else console.log(`    Limova manifest: tabGroups, alarms, downloads, debugger, Chrome 116, Limova api and site${local ? ', localhost:3033 and localhost:3010' : ''}`);
