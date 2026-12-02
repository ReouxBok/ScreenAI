import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { severityLabel } from './audit-dependencies.mjs';

/**
 * SAV-184: keeps exactly one open GitHub issue listing the non-blocking dependency advisories
 * (high or critical, production or dev) to fix within 7 days. Runs on pushes to main only.
 * Reads the --out files of scripts/audit-dependencies.mjs; a missing or unreadable file fails the step.
 */
export const issueTitle = 'Audit des dépendances : failles à traiter sous 7 jours';
const DAY_MS = 24 * 60 * 60 * 1000;

export function readDecisions(files) {
  if (files.length === 0) throw new Error('No audit result file given');
  return files.map((file) => {
    const decision = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof decision?.scope !== 'string' || !Array.isArray(decision.tracked) || !Array.isArray(decision.blocking)) {
      throw new Error(`Invalid audit result: ${file}`);
    }
    return decision;
  });
}

export function dueDate(openedAt) {
  const opened = new Date(openedAt);
  if (!Number.isFinite(opened.getTime())) throw new Error('Invalid issue opening date');
  return new Date(opened.getTime() + 7 * DAY_MS).toISOString().slice(0, 10);
}

export function issueBody(decisions, due, runUrl = '') {
  const lines = [
    'Issue ouverte et tenue à jour automatiquement par la CI (job `dependency-audit`, SAV-184).',
    '',
  ];
  if (decisions.some(decision => decision.tracked.length > 0)) {
    lines.push(`**Avis « à traiter » : avant le ${due}.** Ils ne bloquent pas la CI.`);
  }
  if (decisions.some(decision => decision.blocking.length > 0)) {
    lines.push('**Avis « bloquant » : faille critique dans les dépendances de production.** Ils bloquent la CI jusqu\'à leur correction.');
  }
  lines.push('');
  for (const decision of decisions) {
    const advisories = [...decision.blocking, ...decision.tracked];
    if (advisories.length === 0) continue;
    lines.push(`### ${decision.scope === '.' ? 'racine' : decision.scope}`);
    for (const advisory of advisories) {
      const kind = decision.blocking.includes(advisory) ? 'bloquant' : 'à traiter';
      lines.push(`- [ ] ${kind} — ${severityLabel(advisory)} — ${advisory.packages.join(', ')} : ${advisory.title || 'sans titre'} — ${advisory.url}`);
    }
    lines.push('');
  }
  if (runUrl) lines.push(`Dernier audit : ${runUrl}`);
  return `${lines.join('\n')}\n`;
}

export const hasFindings = (decisions) => decisions.some((decision) => decision.tracked.length + decision.blocking.length > 0);

function gh(args, input) {
  const result = spawnSync('gh', args, { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`gh ${args[0]} ${args[1]} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
}

export function syncIssue(decisions, { runUrl = '', now = new Date(), run = gh } = {}) {
  const open = JSON.parse(run(['issue', 'list', '--state', 'open', '--limit', '100', '--search', `"${issueTitle}" in:title`, '--json', 'number,title,createdAt']))
    .filter((issue) => issue.title === issueTitle)
    .sort((a, b) => a.number - b.number);
  const [current, ...duplicates] = open;
  for (const duplicate of duplicates) {
    run(['issue', 'close', String(duplicate.number), '--comment', `Doublon de #${current.number}, qui reste l'issue unique : fermeture automatique.`]);
  }
  if (!hasFindings(decisions)) {
    if (current) run(['issue', 'close', String(current.number), '--comment', 'Plus aucune faille élevée ou critique dans le dernier audit : fermeture automatique.']);
    return { action: current ? 'closed' : 'none', number: current?.number ?? null, closedDuplicates: duplicates.map(issue => issue.number) };
  }
  const body = issueBody(decisions, dueDate(current?.createdAt ?? now), runUrl);
  if (current) {
    run(['issue', 'edit', String(current.number), '--body-file', '-'], body);
    return { action: 'updated', number: current.number, closedDuplicates: duplicates.map(issue => issue.number) };
  }
  run(['issue', 'create', '--title', issueTitle, '--body-file', '-'], body);
  return { action: 'created', number: null, closedDuplicates: [] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
    const runUrl = GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : '';
    console.log(JSON.stringify(syncIssue(readDecisions(process.argv.slice(2)), { runUrl })));
  } catch (error) {
    console.error(`Dependency audit issue failed: ${error.message}`);
    process.exitCode = 1;
  }
}
