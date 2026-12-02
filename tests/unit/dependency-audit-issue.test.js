import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dueDate, issueBody, issueTitle, readDecisions, syncIssue } from '../../scripts/dependency-audit-issue.mjs';

const ws = { url: 'https://github.com/advisories/GHSA-37g9-w4hg-h9qr', severity: 'high', title: 'ws pong DoS', packages: ['ws'], production: true };
const tracked = [{ scope: 'proxy', blocking: [], tracked: [ws] }, { scope: '.', blocking: [], tracked: [] }];
const clean = [{ scope: 'proxy', blocking: [], tracked: [] }];

function fakeGh(openIssues) {
  const calls = [];
  const run = (args, input) => {
    calls.push({ args, input });
    return args[1] === 'list' ? JSON.stringify(openIssues) : '';
  };
  return { calls, run };
}

describe('SAV-184: one GitHub issue for the advisories to fix within 7 days', () => {
  it('creates the issue with a due date 7 days later when none is open', () => {
    const { calls, run } = fakeGh([]);
    expect(syncIssue(tracked, { now: new Date('2026-12-02T10:00:00Z'), run })).toEqual({ action: 'created', number: null, closedDuplicates: [] });
    const create = calls.find(call => call.args[1] === 'create');
    expect(create.args).toEqual(['issue', 'create', '--title', issueTitle, '--body-file', '-']);
    expect(create.input).toContain('**Avis « à traiter » : avant le 2026-12-09.**');
    expect(create.input).toContain('### proxy');
    expect(create.input).toContain('- [ ] à traiter — high en production — ws : ws pong DoS');
    expect(create.input).not.toContain('### racine');
  });
  it('updates the oldest open issue with the exact title and keeps its original due date', () => {
    const { calls, run } = fakeGh([
      { number: 12, title: issueTitle, createdAt: '2026-12-01T08:00:00Z' },
      { number: 9, title: issueTitle, createdAt: '2026-11-30T08:00:00Z' },
      { number: 3, title: `${issueTitle} (copie)`, createdAt: '2026-11-01T08:00:00Z' },
    ]);
    expect(syncIssue(tracked, { now: new Date('2026-12-05T00:00:00Z'), run })).toEqual({ action: 'updated', number: 9, closedDuplicates: [12] });
    const edit = calls.find(call => call.args[1] === 'edit');
    expect(edit.args.slice(0, 3)).toEqual(['issue', 'edit', '9']);
    expect(edit.input).toContain('**Avis « à traiter » : avant le 2026-12-07.**');
    expect(calls.some(call => call.args[1] === 'create')).toBe(false);
    const closes = calls.filter(call => call.args[1] === 'close');
    expect(closes.map(call => call.args[2])).toEqual(['12']);
    expect(closes[0].args).toContain('Doublon de #9, qui reste l\'issue unique : fermeture automatique.');
  });
  it('closes duplicates too when nothing is left, keeping the oldest as the closed reference', () => {
    const { calls, run } = fakeGh([
      { number: 12, title: issueTitle, createdAt: '2026-12-01T08:00:00Z' },
      { number: 9, title: issueTitle, createdAt: '2026-11-30T08:00:00Z' },
    ]);
    expect(syncIssue(clean, { run })).toEqual({ action: 'closed', number: 9, closedDuplicates: [12] });
    expect(calls.filter(call => call.args[1] === 'close').map(call => call.args[2])).toEqual(['12', '9']);
  });
  it('mixed audit (one scope blocking, one tracked, one clean): the issue lists both', () => {
    const mixed = [
      { scope: '.', blocking: [], tracked: [] },
      { scope: 'proxy', blocking: [], tracked: [ws] },
      { scope: 'studio', blocking: [{ ...ws, url: 'https://github.com/advisories/GHSA-crit', severity: 'critical', packages: ['tar'] }], tracked: [] },
    ];
    const { calls, run } = fakeGh([]);
    expect(syncIssue(mixed, { now: new Date('2026-12-02T10:00:00Z'), run }).action).toBe('created');
    const body = calls.find(call => call.args[1] === 'create').input;
    expect(body).toContain('### proxy');
    expect(body).toContain('- [ ] à traiter — high en production — ws');
    expect(body).toContain('### studio');
    expect(body).toContain('- [ ] bloquant — critical en production — tar');
  });
  it('the CI issue step also runs after a red audit on main (not cancelled, implicit success() lifted)', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const step = workflow.slice(workflow.indexOf('- name: One GitHub issue for the advisories to fix within 7 days'));
    const condition = step.split('\n').find(line => line.trim().startsWith('if:'));
    expect(condition).toContain("!cancelled()");
    expect(condition).toContain("steps.audit.outcome == 'failure'");
    expect(condition).toContain("github.ref == 'refs/heads/main'");
  });
  it('closes the open issue once nothing is left, and does nothing when none is open', () => {
    const open = fakeGh([{ number: 9, title: issueTitle, createdAt: '2026-11-30T08:00:00Z' }]);
    expect(syncIssue(clean, { run: open.run })).toEqual({ action: 'closed', number: 9, closedDuplicates: [] });
    expect(open.calls.find(call => call.args[1] === 'close').args.slice(0, 3)).toEqual(['issue', 'close', '9']);
    const none = fakeGh([]);
    expect(syncIssue(clean, { run: none.run })).toEqual({ action: 'none', number: null, closedDuplicates: [] });
    expect(none.calls).toHaveLength(1);
  });
  it('marks a blocking advisory as blocking in the body', () => {
    const body = issueBody([{ scope: 'studio', blocking: [{ ...ws, severity: 'critical' }], tracked: [] }], '2026-12-09', 'https://example.test/run/1');
    expect(body).toContain('- [ ] bloquant — critical en production — ws');
    expect(body).toContain('Dernier audit : https://example.test/run/1');
  });
  it('states the 7-day deadline only for advisories to fix, and the blocking rule only when one blocks', () => {
    const due = '2026-12-09';
    const toFix = issueBody([{ scope: 'proxy', blocking: [], tracked: [ws] }], due);
    expect(toFix).toContain('**Avis « à traiter » : avant le 2026-12-09.** Ils ne bloquent pas la CI.');
    expect(toFix).not.toContain('« bloquant »');
    const blockingOnly = issueBody([{ scope: 'studio', blocking: [{ ...ws, severity: 'critical' }], tracked: [] }], due);
    expect(blockingOnly).toContain('**Avis « bloquant » : faille critique dans les dépendances de production.** Ils bloquent la CI');
    expect(blockingOnly).not.toContain('ne bloquent pas');
    expect(blockingOnly).not.toContain(due);
    const mixed = issueBody([{ scope: 'proxy', blocking: [], tracked: [ws] }, { scope: 'studio', blocking: [{ ...ws, severity: 'critical' }], tracked: [] }], due);
    expect(mixed).toContain('« à traiter » : avant le 2026-12-09');
    expect(mixed).toContain('« bloquant »');
  });
  it('shows each severity with its own scope (high in production, critical only in dev)', () => {
    const scoped = { ...ws, severity: 'critical', severityByScope: { production: 'high', dev: 'critical' } };
    const body = issueBody([{ scope: 'studio', blocking: [], tracked: [scoped] }], '2026-12-09');
    expect(body).toContain('- [ ] à traiter — high en production, critical en dev — ws : ws pong DoS');
    expect(body).not.toContain('critical en production');
  });
  it('refuses missing, malformed or absent result files and invalid dates', () => {
    expect(() => readDecisions([])).toThrow('No audit result file');
    const dir = mkdtempSync(path.join(tmpdir(), 'audit-issue-'));
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ scope: 'proxy' }));
    expect(() => readDecisions([bad])).toThrow('Invalid audit result');
    expect(() => readDecisions([path.join(dir, 'missing.json')])).toThrow();
    const good = path.join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(tracked[0]));
    expect(readDecisions([good])).toEqual([tracked[0]]);
    expect(() => dueDate('not a date')).toThrow('Invalid issue opening date');
  });
});
