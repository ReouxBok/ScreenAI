import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bracesAdvisory, verifyBracesRemediation } from './verify-braces-remediation.mjs';

/**
 * Temporary, advisory-scoped exception: GHSA-fc5q-39xc-vjpf (picomatch ReDoS through
 * repeated extglobs in the PATTERN) has no patched release yet (<=4.0.7, updated 2026-11-17).
 * picomatch is mostly reached through build, lint and test tooling (some copies sit under production
 * dependencies); no repository code path passes a customer- or request-controlled glob pattern. Exact versions only, hard expiry, any other advisory still fails.
 */
export const picomatchException = Object.freeze({
  url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf',
  dependency: 'picomatch',
  range: '<=4.0.7',
  severity: 'high',
  versions: Object.freeze(['2.3.2', '4.0.5', '4.0.7']),
  reviewedAt: '2026-11-18T00:00:00Z',
  expiresAt: '2026-12-01T00:00:00Z',
  owner: 'Ugo Le Bras',
});

const severities = new Set(['info', 'low', 'moderate', 'high', 'critical']);
const blocking = (severity) => severity === 'high' || severity === 'critical';

/** Fail closed: a verified local remediation applies to an advisory, never an entire dependency tree. */
export function evaluateAudit(report, lock, remediatedLocations = new Set(), now = new Date()) {
  if (report?.error || report?.auditReportVersion !== 2 || !report.vulnerabilities
    || typeof report.vulnerabilities !== 'object' || Array.isArray(report.vulnerabilities)
    || !report.metadata?.vulnerabilities || !lock?.packages) {
    throw new Error('Invalid or failed npm audit / lockfile');
  }
  const nodes = report.vulnerabilities;
  const counts = Object.fromEntries([...severities].map((severity) => [severity, 0]));
  for (const [name, node] of Object.entries(nodes)) {
    if (node?.name !== name || !severities.has(node.severity) || !Array.isArray(node.via)
      || node.via.length === 0 || !Array.isArray(node.nodes) || node.nodes.length === 0) {
      throw new Error(`Invalid audit node: ${name}`);
    }
    counts[node.severity]++;
    for (const via of node.via) {
      if (typeof via === 'string') {
        if (!Object.hasOwn(nodes, via)) throw new Error(`Missing audit dependency: ${via}`);
      } else if (!via || !severities.has(via.severity) || typeof via.url !== 'string'
        || typeof via.dependency !== 'string') throw new Error(`Invalid advisory: ${name}`);
    }
  }
  for (const severity of severities) {
    if (counts[severity] !== report.metadata.vulnerabilities[severity]) {
      throw new Error(`Audit count mismatch: ${severity}`);
    }
  }
  const rejected = new Set();
  const remediated = new Set();
  const excepted = new Set();
  const visit = (name, ancestry = new Set()) => {
    if (ancestry.has(name)) throw new Error(`Cyclic blocking audit chain: ${name}`);
    const node = nodes[name];
    const next = new Set([...ancestry, name]);
    let found = false;
    for (const via of node.via) {
      if (typeof via === 'string') {
        if (blocking(nodes[via].severity)) found = visit(via, next) || found;
      } else if (blocking(via.severity)) {
        found = true;
        const corrected = name === 'braces' && via.dependency === 'braces'
          && via.url === bracesAdvisory && via.severity === 'high'
          && node.severity === 'high' && via.range === '<=3.0.3'
          && node.nodes.every(location => lock.packages[location]?.version === '3.0.3' && remediatedLocations.has(location));
        const temporarilyExcepted = !corrected && name === picomatchException.dependency
          && via.dependency === picomatchException.dependency && via.url === picomatchException.url
          && via.severity === picomatchException.severity && node.severity === 'high'
          && via.range === picomatchException.range
          && node.nodes.every(location => picomatchException.versions.includes(lock.packages[location]?.version))
          && Number.isFinite(now.getTime())
          && now >= new Date(picomatchException.reviewedAt) && now < new Date(picomatchException.expiresAt);
        (corrected ? remediated : temporarilyExcepted ? excepted : rejected).add(via.url);
      }
    }
    if (!found) throw new Error(`Blocking audit node has no blocking advisory: ${name}`);
    return found;
  };
  for (const [name, node] of Object.entries(nodes)) if (blocking(node.severity)) visit(name);
  return { counts, remediated: [...remediated], excepted: [...excepted], rejected: [...rejected], ok: rejected.size === 0 };
}

const severityRank = Object.freeze({ info: 0, low: 1, moderate: 2, high: 3, critical: 4 });
const higher = (a, b) => (severityRank[b] > severityRank[a] ? b : a);

function* advisoryEntries(report) {
  for (const [name, node] of Object.entries(report.vulnerabilities)) {
    for (const via of node.via) if (typeof via !== 'string') yield { url: via.url, name, severity: via.severity };
  }
}

/** Each severity with the scope it was reported in, e.g. "high en production, critical en dev". */
export function severityLabel(advisory) {
  const scoped = advisory.severityByScope ?? { [advisory.production ? 'production' : 'dev']: advisory.severity };
  return ['production', 'dev'].filter(scope => scoped[scope]).map(scope => `${scoped[scope]} en ${scope}`).join(', ');
}

/**
 * Every advisory npm reports directly on a package, once per url, with the packages it reaches.
 * The severity kept is the highest of all its entries, whatever the order npm lists them in.
 */
export function listAdvisories(report) {
  const advisories = new Map();
  for (const [name, node] of Object.entries(report.vulnerabilities)) {
    for (const via of node.via) {
      if (typeof via === 'string') continue;
      const known = advisories.get(via.url) ?? {
        url: via.url, severity: via.severity, title: typeof via.title === 'string' ? via.title : '', range: via.range ?? '', packages: [],
      };
      known.severity = higher(known.severity, via.severity);
      if (!known.packages.includes(name)) known.packages.push(name);
      advisories.set(via.url, known);
    }
  }
  return [...advisories.values()];
}

/**
 * SAV-184: the audit is its own CI job and blocks only a critical advisory reachable from production
 * dependencies. Every other high or critical advisory (production or dev) is listed to be fixed within 7 days.
 * Both reports are still validated strictly: an unreadable or failed audit throws, it never passes silently.
 */
export function decideAudit(productionReport, fullReport, lock, remediatedLocations = new Set(), now = new Date()) {
  const production = evaluateAudit(productionReport, lock, remediatedLocations, now);
  const full = evaluateAudit(fullReport, lock, remediatedLocations, now);
  const productionUrls = new Set(production.rejected);
  const flagged = new Set([...production.rejected, ...full.rejected]);
  // The blocking decision reads every production entry first; deduplication below only shapes the display.
  const productionCritical = new Set(listAdvisories(productionReport)
    .filter(advisory => productionUrls.has(advisory.url) && advisory.severity === 'critical')
    .map(advisory => advisory.url));
  const merged = new Map();
  for (const advisory of [...listAdvisories(productionReport), ...listAdvisories(fullReport)]) {
    if (!flagged.has(advisory.url)) continue;
    const known = merged.get(advisory.url);
    if (known) {
      known.severity = higher(known.severity, advisory.severity);
      for (const name of advisory.packages) if (!known.packages.includes(name)) known.packages.push(name);
    } else merged.set(advisory.url, { ...advisory, packages: [...advisory.packages], production: productionUrls.has(advisory.url) });
  }
  const severityByScope = (url) => {
    const scoped = {};
    const productionPackages = new Set();
    for (const entry of advisoryEntries(productionReport)) {
      if (entry.url !== url) continue;
      productionPackages.add(entry.name);
      scoped.production = scoped.production ? higher(scoped.production, entry.severity) : entry.severity;
    }
    for (const entry of advisoryEntries(fullReport)) {
      if (entry.url !== url || productionPackages.has(entry.name)) continue;
      scoped.dev = scoped.dev ? higher(scoped.dev, entry.severity) : entry.severity;
    }
    return scoped;
  };
  const advisories = [...merged.values()].map(advisory => ({ ...advisory, severityByScope: severityByScope(advisory.url) }));
  const blocking = advisories.filter(advisory => productionCritical.has(advisory.url));
  const tracked = advisories.filter(advisory => !blocking.includes(advisory));
  return {
    counts: { production: production.counts, all: full.counts },
    remediated: [...new Set([...production.remediated, ...full.remediated])],
    excepted: [...new Set([...production.excepted, ...full.excepted])],
    blocking,
    tracked,
    ok: blocking.length === 0,
  };
}

const annotation = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const describeAdvisory = (advisory) => `${severityLabel(advisory)} — ${advisory.packages.join(', ')}: ${advisory.title || advisory.url} (${advisory.url})`;

export function summaryMarkdown(scope, decision) {
  const lines = [`### Audit des dépendances : ${scope}`, ''];
  lines.push(decision.ok
    ? '- Aucune faille critique dans les dépendances de production : ce contrôle ne bloque pas.'
    : `- **Bloquant** : ${decision.blocking.length} faille(s) critique(s) dans les dépendances de production.`);
  for (const advisory of decision.blocking) lines.push(`  - ${describeAdvisory(advisory)}`);
  lines.push(`- À traiter sous 7 jours (non bloquant) : ${decision.tracked.length}.`);
  for (const advisory of decision.tracked) lines.push(`  - ${describeAdvisory(advisory)}`);
  return `${lines.join('\n')}\n`;
}

function npmAudit(cwd, productionOnly) {
  const args = ['audit', '--json', ...(productionOnly ? ['--omit=dev'] : [])];
  const audit = spawnSync('npm', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (audit.error || ![0, 1].includes(audit.status)) throw new Error('npm audit could not complete');
  return JSON.parse(audit.stdout);
}

export function runAudit(prefix = '.', outFile = '') {
  const cwd = path.resolve(prefix);
  const lock = JSON.parse(readFileSync(path.join(cwd, 'package-lock.json'), 'utf8'));
  const verified = verifyBracesRemediation(cwd, lock);
  const decision = decideAudit(npmAudit(cwd, true), npmAudit(cwd, false), lock, verified);
  console.log(JSON.stringify({ scope: prefix, ...decision }, null, 2));
  console.log(JSON.stringify({ verifiedLocalBracesCopies: verified.size, temporaryExceptions: decision.excepted.length }));
  for (const advisory of decision.blocking) console.log(`::error title=Faille critique en production (${prefix})::${annotation(describeAdvisory(advisory))}`);
  for (const advisory of decision.tracked) console.log(`::warning title=Faille à traiter sous 7 jours (${prefix})::${annotation(describeAdvisory(advisory))}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(prefix, decision));
  if (outFile) writeFileSync(outFile, `${JSON.stringify({ scope: prefix, ...decision }, null, 2)}\n`);
  if (!decision.ok) process.exitCode = 1;
  return decision;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const outAt = args.indexOf('--out');
    const outFile = outAt === -1 ? '' : args[outAt + 1];
    if (outAt !== -1 && !outFile) throw new Error('Usage: --out <file>');
    const scopes = outAt === -1 ? args : args.filter((_, index) => index !== outAt && index !== outAt + 1);
    if (scopes.length > 1 || (scopes[0] && !['.', 'proxy', 'studio'].includes(scopes[0]))) throw new Error('Usage: node scripts/audit-dependencies.mjs [.|proxy|studio] [--out file]');
    runAudit(scopes[0], outFile);
  } catch (error) {
    console.error(`Dependency audit failed: ${error.message}`);
    process.exitCode = 1;
  }
}
