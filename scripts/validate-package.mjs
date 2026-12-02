import fs from 'node:fs';
import path from 'node:path';
import {
  CORE_PAIRING_API, CORE_PAIRING_SITE, LIMOVA_CONNECT, LIMOVA_MINIMUM_CHROME, LIMOVA_PERMISSIONS, LIMOVA_SITES, LOCAL_CONNECT, LOCAL_SITE, PAIR_CALLBACK
} from './limova-manifest-shape.mjs';

const target = path.resolve(process.argv[2] || process.cwd());
// DEL-2348: a build that reaches the person's machine (`--local`) or ships the « Limova »
// product (`--test-build` or `--local`) is valid only when the caller says so explicitly,
// so a package is never approved for the store because of its own build-config.js.
const explicitLocal = process.argv.includes('--local');
const explicitPairing = process.argv.includes('--pairing-only');
const explicitTestBuild = explicitLocal || process.argv.includes('--test-build');
const manifestPath = path.join(target, 'manifest.json');
const failures = [];

function requireFile(relativePath, source) {
  if (!relativePath || typeof relativePath !== 'string') return;
  if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) {
    failures.push(`${source}: unsafe path "${relativePath}"`);
    return;
  }
  const absolute = path.join(target, relativePath);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    failures.push(`${source}: missing file "${relativePath}"`);
  }
}

if (!fs.existsSync(manifestPath)) {
  console.error(`Package invalid: manifest.json is missing at ${target}`);
  process.exit(1);
}

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (error) {
  console.error(`Package invalid: manifest.json cannot be parsed (${error.message})`);
  process.exit(1);
}

// DEL-2348: a build ships the « Limova » product only when build-config.js says so (the
// build script rewrites it in build/ only), and only then does its manifest grow.
const buildConfig = fs.readFileSync(path.join(target, 'src/team/build-config.js'), 'utf8');
const localBuild = /allowLocal:\s*true/.test(buildConfig);
const limovaBuild = /limovaProduct:\s*true/.test(buildConfig);
const pairingBuild = /pairingOnly:\s*true/.test(buildConfig);
if (pairingBuild !== explicitPairing) {
  failures.push('The pairing-only candidate must be explicitly validated with --pairing-only');
}
if (pairingBuild && (limovaBuild || localBuild || explicitTestBuild || !/defaultEnvironment:\s*'production'/.test(buildConfig))) {
  failures.push('The pairing-only build must use Core production without the browser engine');
}
if (localBuild && !explicitLocal) failures.push('A local build (allowLocal: true) is valid only with --local: it must never be published');
if (limovaBuild && !explicitTestBuild) {
  failures.push('A build with the Limova product is valid only with --test-build or --local: it must never be published');
}

if (manifest.manifest_version !== 3) failures.push('manifest_version must be 3');
if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(manifest.version || '')) failures.push('version is invalid');
if (Number.parseInt(manifest.minimum_chrome_version, 10) < 114) {
  failures.push('minimum_chrome_version must cover the Side Panel API (114+)');
}
if (limovaBuild && manifest.minimum_chrome_version !== LIMOVA_MINIMUM_CHROME) {
  failures.push(`A build with the Limova product needs Chrome ${LIMOVA_MINIMUM_CHROME}`);
}

// DEL-2348: a build with the « Limova » product adds its own permissions (`downloads`
// included); the published manifest keeps Charly's, so it shows no new warning.
const expectedPermissions = ['activeTab', 'sidePanel', 'storage', 'scripting', 'webNavigation', ...(limovaBuild ? LIMOVA_PERMISSIONS : [])];
const actualPermissions = [...(manifest.permissions || [])].sort();
if (JSON.stringify(actualPermissions) !== JSON.stringify([...expectedPermissions].sort())) {
  failures.push(`permissions must stay least-privilege: ${expectedPermissions.join(', ')}`);
}
// Charly assists the page the user is on, on any site (<all_urls> is also what
// lets Chrome capture the visible tab for screenshots); the explicit Limova
// hosts stay listed so they keep working if the broad patterns are dropped.
const expectedHosts = [
  '<all_urls>',
  'https://new.limova.ai/*',
  'https://studio.limova.ai/*',
  'https://vercel.com/*',
  'https://pihloilpc5svuzjv.private.blob.vercel-storage.com/*',
  'https://limova-proxy-479c7fb78ccf.herokuapp.com/*'
];
const actualHosts = [...(manifest.host_permissions || [])].sort();
if (JSON.stringify(actualHosts) !== JSON.stringify([...expectedHosts].sort())) {
  failures.push(`host_permissions must be exactly: ${expectedHosts.join(', ')}`);
}
const extensionCsp = manifest.content_security_policy?.extension_pages || '';
if (!extensionCsp.includes("script-src 'self'")) failures.push("CSP must restrict scripts to 'self'");
if (!extensionCsp.includes('connect-src') || !extensionCsp.includes('https://vercel.com')) {
  failures.push('CSP must allow the Vercel Blob client upload API');
}
if (/unsafe-(?:eval|inline)/.test(extensionCsp)) failures.push('CSP must not allow unsafe-eval or unsafe-inline');
if (!extensionCsp.includes('https://api.openai.com')) failures.push('CSP must allow GPT Live WebRTC negotiation');
// DEL-2348: the Limova api (and, in a local build, the local api) is reachable only from a
// build with the product; the pairing callback page only from the Limova site.
const storeConnect = [
  'https://api.openai.com',
  'https://limova-proxy-479c7fb78ccf.herokuapp.com',
  'https://studio.limova.ai',
  'https://vercel.com',
  'https://pihloilpc5svuzjv.private.blob.vercel-storage.com',
  'https://generativelanguage.googleapis.com',
  'wss://generativelanguage.googleapis.com'
];
const connectDirectives = extensionCsp.split(';')
  .map(directive => directive.trim().split(/\s+/))
  .filter(([name]) => name.toLowerCase() === 'connect-src');
const connectSrc = connectDirectives[0]?.slice(1).sort() || [];
const expectedConnect = [
  ...storeConnect,
  ...(pairingBuild ? [CORE_PAIRING_API] : limovaBuild ? LIMOVA_CONNECT : []),
  ...(localBuild ? LOCAL_CONNECT : [])
].sort();
if (connectDirectives.length !== 1 || JSON.stringify(connectSrc) !== JSON.stringify(expectedConnect)) {
  failures.push(limovaBuild || pairingBuild
    ? 'CSP must allow exactly the Limova api and the Store connections'
    : 'A build without the Limova product must not reach the Limova api and must use the exact Store connections');
}
if (!localBuild) {
  const LOCAL_MENTION_PATTERN = /(?:https?|wss?):\/\/(?:localhost|[^/:"\s]+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])/i;
  const localMention = LOCAL_MENTION_PATTERN.exec(JSON.stringify(manifest));
  if (localMention) failures.push(`A published build must never reference a local host (${localMention[0]})`);
}
const pairingSites = pairingBuild ? [CORE_PAIRING_SITE] : [...LIMOVA_SITES, ...(localBuild ? [LOCAL_SITE] : [])];
const expectedAccessible = JSON.stringify(limovaBuild || pairingBuild
  ? [{ resources: [PAIR_CALLBACK], matches: pairingSites }]
  : []);
if (JSON.stringify(manifest.web_accessible_resources || []) !== expectedAccessible) {
  failures.push(limovaBuild || pairingBuild
    ? 'web_accessible_resources must expose only src/team/pair-callback.html to the Limova site'
    : 'A build without the Limova product exposes no web-accessible resource');
}
const sidebarHtml = fs.readFileSync(path.join(target, 'src/sidebar/sidebar.html'), 'utf8');
for (const script of ['voice.js', 'voice-openai.js', 'voice-thread.js']) {
  if (!sidebarHtml.includes(`src="${script}"`)) failures.push(`GPT Live release must load ${script}`);
}
// DEL-2348: a build without the « Limova » product never loads its menu entry.
if (!limovaBuild && sidebarHtml.includes('limova-entry.js')) {
  failures.push('A build without the Limova product must not load src/team/limova-entry.js');
}
if (sidebarHtml.includes('pairing-entry.js') !== pairingBuild) {
  failures.push('The direct Core pairing entry must be loaded only in the pairing-only build');
}
if (pairingBuild) {
  const expectedFiles = [
    'build-config.js', 'connections.js', 'pair-callback.html', 'pair-callback.js',
    'pairing-entry.js', 'pairing.js', 'product-api.js', 'products.js', 'team-pages.css', 'team-service.js'
  ];
  if (JSON.stringify(fs.readdirSync(path.join(target, 'src/team')).sort()) !== JSON.stringify(expectedFiles)) {
    failures.push('The pairing-only package must omit the browser engine and its controls');
  }
  if (/id="limova(?:Banner|ConnectBtn|ReconnectBtn|MenuDivider)"/.test(sidebarHtml)) {
    failures.push('The pairing-only panel must omit browser controls and the test menu');
  }
}


Object.values(manifest.icons || {}).forEach(file => requireFile(file, 'icons'));
requireFile(manifest.action?.default_icon, 'action.default_icon');
requireFile(manifest.background?.service_worker, 'background.service_worker');
requireFile(manifest.side_panel?.default_path, 'side_panel.default_path');
for (const [index, script] of (manifest.content_scripts || []).entries()) {
  for (const file of script.js || []) requireFile(file, `content_scripts[${index}].js`);
  for (const file of script.css || []) requireFile(file, `content_scripts[${index}].css`);
}
for (const [index, group] of (manifest.web_accessible_resources || []).entries()) {
  for (const file of group.resources || []) {
    if (!file.includes('*')) requireFile(file, `web_accessible_resources[${index}]`);
  }
}

const htmlFiles = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(absolute);
    else if (entry.name.endsWith('.html')) htmlFiles.push(absolute);
    if (/^(\.env|.*\.(pem|key|p12|map))$/i.test(entry.name)) {
      failures.push(`forbidden release artifact: ${path.relative(target, absolute)}`);
    }
  }
}
for (const directory of ['src', 'assets']) {
  const absolute = path.join(target, directory);
  if (fs.existsSync(absolute)) walk(absolute);
}

for (const htmlFile of htmlFiles) {
  const html = fs.readFileSync(htmlFile, 'utf8');
  const attributePattern = /<(script|link|img)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi;
  for (const match of html.matchAll(attributePattern)) {
    const [, tag, reference] = match;
    if (/^https?:/i.test(reference)) {
      failures.push(`${path.relative(target, htmlFile)}: remote ${tag} resource is forbidden (${reference})`);
      continue;
    }
    if (/^(?:data:|blob:|#)/i.test(reference)) continue;
    const resolved = path.resolve(path.dirname(htmlFile), reference);
    const relative = path.relative(target, resolved);
    requireFile(relative, path.relative(target, htmlFile));
  }

  for (const match of html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (match[1].trim()) failures.push(`${path.relative(target, htmlFile)}: inline script is forbidden`);
  }
}

if (failures.length) {
  console.error('Package invalid:');
  failures.forEach(failure => console.error(`- ${failure}`));
  process.exit(1);
}

console.log(`Package valid: ${manifest.name} v${manifest.version}`);
console.log(`Side panel verified: ${manifest.side_panel.default_path}`);
