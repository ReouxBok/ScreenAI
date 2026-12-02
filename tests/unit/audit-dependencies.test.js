import { describe, expect, it } from 'vitest';
import { decideAudit, evaluateAudit, picomatchException, severityLabel, summaryMarkdown } from '../../scripts/audit-dependencies.mjs';

import { bracesAdvisory } from '../../scripts/verify-braces-remediation.mjs';
const verified = new Set(['node_modules/braces']);
function fixture() {
  return {
    report: {
      auditReportVersion: 2,
      vulnerabilities: {
        braces: { name: 'braces', severity: 'high', nodes: ['node_modules/braces'], via: [{ dependency: 'braces', severity: 'high', url: bracesAdvisory, range: '<=3.0.3' }] },
        micromatch: { name: 'micromatch', severity: 'high', nodes: ['node_modules/micromatch'], via: ['braces'] },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 } },
    },
    lock: { packages: { 'node_modules/braces': { version: '3.0.3' } } },
  };
}
describe('verified advisory-scoped local remediation', () => {
  it('accepts only the byte-verified advisory and its inherited chains', () => {
    const { report, lock } = fixture();
    expect(evaluateAudit(report, lock, verified)).toMatchObject({ ok: true, remediated: [bracesAdvisory] });
  });
  it.each(['high', 'critical'])('rejects another %s advisory on the same package', (severity) => {
    const { report, lock } = fixture();
    report.vulnerabilities.braces.via.push({ dependency: 'braces', severity, url: 'https://github.com/advisories/GHSA-other' });
    expect(evaluateAudit(report, lock, verified).ok).toBe(false);
  });
  it('rejects the original unpatched package, with no date-based allowance', () => {
    const { report, lock } = fixture();
    expect(evaluateAudit(report, lock).ok).toBe(false);
  });
  it('requires every reported nested copy to be verified', () => {
    const { report, lock } = fixture();
    report.vulnerabilities.braces.nodes.push('node_modules/other/node_modules/braces');
    expect(evaluateAudit(report, lock, verified).ok).toBe(false);
  });
  it('rejects a different installed version', () => {
    const { report, lock } = fixture();
    lock.packages['node_modules/braces'].version = '3.0.2';
    expect(evaluateAudit(report, lock, verified).ok).toBe(false);
  });
  it('rejects unknown dependency nodes', () => {
    const { report, lock } = fixture();
    report.vulnerabilities.micromatch.via.push('unknown');
    expect(() => evaluateAudit(report, lock, verified)).toThrow('Missing audit dependency');
  });
  it('rejects cyclic blocking chains', () => {
    const { report, lock } = fixture();
    report.vulnerabilities.braces.via.push('micromatch');
    expect(() => evaluateAudit(report, lock, verified)).toThrow('Cyclic');
  });
  it('rejects incomplete counts and npm error responses', () => {
    const { report, lock } = fixture();
    expect(() => evaluateAudit({ ...report, error: { code: 'NETWORK' } }, lock, verified)).toThrow('Invalid or failed');
    report.metadata.vulnerabilities.high = 0;
    expect(() => evaluateAudit(report, lock, verified)).toThrow('count mismatch');
  });
  it('rejects malformed reports or missing lockfiles', () => {
    expect(() => evaluateAudit({}, {}, verified)).toThrow();
  });
});

describe('temporary picomatch exception (GHSA-fc5q-39xc-vjpf, no patched release)', () => {
  const inWindow = new Date('2026-11-20T00:00:00Z');
  function pico(version = '4.0.5') {
    return {
      report: {
        auditReportVersion: 2,
        vulnerabilities: {
          picomatch: { name: 'picomatch', severity: 'high', nodes: ['node_modules/picomatch'], via: [{ dependency: 'picomatch', severity: 'high', url: picomatchException.url, range: '<=4.0.7' }] },
          tinyglobby: { name: 'tinyglobby', severity: 'high', nodes: ['node_modules/tinyglobby'], via: ['picomatch'] },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 } },
      },
      lock: { packages: { 'node_modules/picomatch': { version } } },
    };
  }
  it.each(['2.3.2', '4.0.5', '4.0.7'])('accepts the exact advisory on reviewed version %s and its inherited chains', (version) => {
    const { report, lock } = pico(version);
    expect(evaluateAudit(report, lock, new Set(), inWindow)).toMatchObject({ ok: true, excepted: [picomatchException.url], rejected: [] });
  });
  it('expires on 2026-12-01 and is not active before review', () => {
    const { report, lock } = pico();
    expect(evaluateAudit(report, lock, new Set(), new Date('2026-12-01T00:00:00Z')).ok).toBe(false);
    expect(evaluateAudit(report, lock, new Set(), new Date('2026-11-17T23:59:59Z')).ok).toBe(false);
    expect(evaluateAudit(report, lock, new Set(), new Date('invalid')).ok).toBe(false);
  });
  it('rejects an unreviewed installed version', () => {
    const { report, lock } = pico('4.0.6');
    expect(evaluateAudit(report, lock, new Set(), inWindow).ok).toBe(false);
  });
  it('requires every reported copy to be a reviewed version', () => {
    const { report, lock } = pico();
    report.vulnerabilities.picomatch.nodes.push('node_modules/x/node_modules/picomatch');
    lock.packages['node_modules/x/node_modules/picomatch'] = { version: '3.0.1' };
    expect(evaluateAudit(report, lock, new Set(), inWindow).ok).toBe(false);
  });
  it('rejects a widened range or another advisory on picomatch', () => {
    const widened = pico();
    widened.report.vulnerabilities.picomatch.via[0].range = '<=4.0.9';
    expect(evaluateAudit(widened.report, widened.lock, new Set(), inWindow).ok).toBe(false);
    const other = pico();
    other.report.vulnerabilities.picomatch.via.push({ dependency: 'picomatch', severity: 'critical', url: 'https://github.com/advisories/GHSA-other' });
    expect(evaluateAudit(other.report, other.lock, new Set(), inWindow).ok).toBe(false);
  });
  it('never applies to another package carrying the same advisory url', () => {
    const { report, lock } = pico();
    report.vulnerabilities.tinyglobby.via = [{ dependency: 'tinyglobby', severity: 'high', url: picomatchException.url, range: '<=4.0.7' }];
    expect(evaluateAudit(report, lock, new Set(), inWindow).ok).toBe(false);
  });
});

describe('SAV-184: only a critical advisory in production dependencies blocks', () => {
  const lock = { packages: {} };
  const advisory = (url, severity, dependency) => ({ dependency, severity, url, range: '<9.0.0', title: `${dependency} advisory` });
  function report(entries) {
    const vulnerabilities = {};
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    for (const [name, severity, url] of entries) {
      vulnerabilities[name] = { name, severity, nodes: [`node_modules/${name}`], via: [advisory(url, severity, name)] };
      counts[severity]++;
    }
    return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts } };
  }
  const critical = ['tar', 'critical', 'https://github.com/advisories/GHSA-crit'];
  const high = ['ws', 'high', 'https://github.com/advisories/GHSA-high'];
  const moderate = ['ip-address', 'moderate', 'https://github.com/advisories/GHSA-mod'];

  it('blocks a critical advisory reachable from production dependencies', () => {
    const decision = decideAudit(report([critical]), report([critical]), lock);
    expect(decision.ok).toBe(false);
    expect(decision.blocking).toEqual([expect.objectContaining({ url: critical[2], severity: 'critical', production: true, packages: ['tar'] })]);
    expect(decision.tracked).toEqual([]);
  });
  it('does not block a high advisory in production, but lists it to fix within 7 days', () => {
    const decision = decideAudit(report([high]), report([high]), lock);
    expect(decision).toMatchObject({ ok: true, blocking: [] });
    expect(decision.tracked).toEqual([expect.objectContaining({ url: high[2], severity: 'high', production: true, title: 'ws advisory' })]);
  });
  it('does not block a critical advisory that only reaches dev dependencies, but lists it', () => {
    const decision = decideAudit(report([]), report([critical]), lock);
    expect(decision).toMatchObject({ ok: true, blocking: [] });
    expect(decision.tracked).toEqual([expect.objectContaining({ url: critical[2], production: false })]);
  });
  it('ignores moderate advisories', () => {
    const decision = decideAudit(report([moderate]), report([moderate]), lock);
    expect(decision).toMatchObject({ ok: true, blocking: [], tracked: [] });
  });
  it('lists the expired picomatch exception instead of blocking on it', () => {
    const pico = report([['picomatch', 'high', picomatchException.url]]);
    const decision = decideAudit(pico, pico, { packages: { 'node_modules/picomatch': { version: '4.0.5' } } }, new Set(), new Date('2026-12-02T00:00:00Z'));
    expect(decision).toMatchObject({ ok: true, blocking: [], excepted: [] });
    expect(decision.tracked.map(item => item.url)).toEqual([picomatchException.url]);
  });
  it('still fails closed on a failed or malformed audit, production or full', () => {
    expect(() => decideAudit({ error: { code: 'NETWORK' } }, report([high]), lock)).toThrow('Invalid or failed');
    const broken = report([high]);
    broken.metadata.vulnerabilities.high = 0;
    expect(() => decideAudit(report([]), broken, lock)).toThrow('count mismatch');
  });
  describe('one advisory url on several packages (review: verdict must not depend on npm order)', () => {
    const url = 'https://github.com/advisories/GHSA-shared';
    function shared(first, second) {
      const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
      const vulnerabilities = {};
      for (const [name, severity] of [first, second]) {
        vulnerabilities[name] = { name, severity, nodes: [`node_modules/${name}`], via: [advisory(url, severity, name)] };
        counts[severity]++;
      }
      return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts } };
    }
    it.each([
      ['high then critical', ['pkg-a', 'high'], ['pkg-b', 'critical']],
      ['critical then high', ['pkg-a', 'critical'], ['pkg-b', 'high']],
    ])('blocks when a production entry is critical (%s)', (_, first, second) => {
      const both = shared(first, second);
      const decision = decideAudit(both, both, lock);
      expect(decision.ok).toBe(false);
      expect(decision.blocking).toEqual([expect.objectContaining({ url, severity: 'critical', production: true, packages: ['pkg-a', 'pkg-b'] })]);
      expect(decision.tracked).toEqual([]);
    });
    it('does not block when only the dev entry is critical, and shows the highest severity', () => {
      const production = shared(['pkg-a', 'high'], ['pkg-c', 'high']);
      const full = shared(['pkg-a', 'high'], ['pkg-b', 'critical']);
      const decision = decideAudit(production, full, lock);
      expect(decision).toMatchObject({ ok: true, blocking: [] });
      expect(decision.tracked).toEqual([expect.objectContaining({ url, severity: 'critical', production: true, severityByScope: { production: 'high', dev: 'critical' } })]);
      expect(severityLabel(decision.tracked[0])).toBe('high en production, critical en dev');
      const summary = summaryMarkdown('studio', decision);
      expect(summary).toContain('high en production, critical en dev — pkg-a, pkg-c, pkg-b');
      expect(summary).not.toContain('critical en production');
    });
    it('labels a critical production entry as production even when listed second', () => {
      const both = shared(['pkg-a', 'high'], ['pkg-b', 'critical']);
      expect(severityLabel(decideAudit(both, both, lock).blocking[0])).toBe('critical en production');
    });
  });
  it('summarises blocking and tracked advisories for the job summary', () => {
    const blocked = summaryMarkdown('studio', decideAudit(report([critical]), report([critical, high]), lock));
    expect(blocked).toContain('**Bloquant** : 1 faille(s) critique(s)');
    expect(blocked).toContain('À traiter sous 7 jours (non bloquant) : 1.');
    expect(blocked).toContain(high[2]);
    expect(summaryMarkdown('.', decideAudit(report([]), report([]), lock))).toContain('ce contrôle ne bloque pas');
  });
});
