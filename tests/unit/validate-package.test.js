import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

// DEL-2348: the package validator never approves for the store a build that reaches the
// person's machine or ships the « Limova » product, unless the caller says so, and keeps
// the store manifest exactly Charly's.

const ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/validate-package.mjs');
const LIMOVA_MANIFEST = path.join(ROOT, 'scripts/limova-manifest.mjs');
const LOCAL_ONLY = 'A local build (allowLocal: true) is valid only with --local';
const LIMOVA_ONLY = 'A build with the Limova product is valid only with --test-build or --local';

describe('validate-package.mjs', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-package-'));
    fs.copyFileSync(path.join(ROOT, 'manifest.json'), path.join(dir, 'manifest.json'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'assets'), path.join(dir, 'assets'), { recursive: true });
    // Bundled by build-extension.sh, absent from the source tree.
    fs.writeFileSync(path.join(dir, 'src/sidebar/training-recording-upload.js'), '');
    // build-extension.sh leaves the Limova menu entry out of a build without the product.
    const sidebar = path.join(dir, 'src/sidebar/sidebar.html');
    fs.writeFileSync(sidebar, fs.readFileSync(sidebar, 'utf8').replace(/\s*<script src="..\/team\/limova-entry.js"><\/script>/, ''));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const validate = (...flags) => {
    const run = spawnSync(process.execPath, [SCRIPT, dir, ...flags], { encoding: 'utf8' });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  const setConfig = (from, to) => {
    const file = path.join(dir, 'src/team/build-config.js');
    const source = fs.readFileSync(file, 'utf8');
    expect(source).toContain(from);
    fs.writeFileSync(file, source.replace(from, to));
  };
  const editManifest = edit => {
    const file = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(manifest);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  };

  it('accepts the store build as it is in the source tree', () => {
    const run = validate();
    expect(run.output).toContain('Package valid');
    expect(run.status).toBe(0);
  });

  it('refuses a build without the « Limova » product that still loads its menu entry', () => {
    const sidebar = path.join(dir, 'src/sidebar/sidebar.html');
    const html = fs.readFileSync(sidebar, 'utf8');
    fs.writeFileSync(sidebar, html.replace('</body>', '  <script src="../team/limova-entry.js"></script>\n</body>'));
    const refused = validate();
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('A build without the Limova product must not load src/team/limova-entry.js');
    setConfig('limovaProduct: false', 'limovaProduct: true');
    expect(validate('--test-build').output).not.toContain('limova-entry.js');
  });

  // What build-extension.sh does to the manifest of a build with the product.
  const limovaManifest = (...flags) => {
    const run = spawnSync(process.execPath, [LIMOVA_MANIFEST, path.join(dir, 'manifest.json'), ...flags], { encoding: 'utf8' });
    expect(run.status).toBe(0);
  };

  it('keeps the store manifest exactly Charly\'s: no tab groups, no alarms, no downloads, no Limova api, nothing web-accessible', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.permissions).not.toContain('tabGroups');
    expect(manifest.permissions).not.toContain('alarms');
    expect(manifest.permissions).not.toContain('downloads');
    expect(manifest.permissions).not.toContain('debugger');
    expect(manifest.minimum_chrome_version).toBe('114');
    expect(manifest.content_security_policy.extension_pages).not.toContain('api.new.limova.ai');
    expect(manifest.web_accessible_resources).toBeUndefined();
    editManifest(next => {
      next.content_security_policy.extension_pages = next.content_security_policy.extension_pages.replace('connect-src ', 'connect-src https://api.new.limova.ai ');
    });
    const run = validate();
    expect(run.status).toBe(1);
    expect(run.output).toContain('A build without the Limova product must not reach the Limova api');
  });

  it('refuses a store manifest that asks for downloads', () => {
    editManifest(next => { next.permissions = [...next.permissions, 'downloads']; });
    const run = validate();
    expect(run.status).toBe(1);
    expect(run.output).toContain('permissions must stay least-privilege');
  });

  it.each(['https://*.new.limova.ai', 'https:', 'https://api.new.limova.ai:443'])(
    'refuses a Store connect-src containing %s',
    source => {
      editManifest(manifest => {
        manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages
          .replace('connect-src ', `connect-src ${source} `);
      });

      expect(validate().status).toBe(1);
    }
  );

  it('refuses a store manifest that asks for the debugger', () => {
    editManifest(next => { next.permissions = [...next.permissions, 'debugger']; });
    const run = validate();
    expect(run.status).toBe(1);
    expect(run.output).toContain('permissions must stay least-privilege');
  });

  it('refuses a build with the « Limova » product unless --test-build or --local is given', () => {
    setConfig('limovaProduct: false', 'limovaProduct: true');
    limovaManifest();
    const refused = validate();
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(LIMOVA_ONLY);
    const testBuild = validate('--test-build');
    expect(testBuild.output).toContain('Package valid');
    expect(testBuild.status).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.permissions).toEqual(expect.arrayContaining(['tabGroups', 'alarms']));
    expect(manifest.minimum_chrome_version).toBe('116');
    expect(manifest.web_accessible_resources).toEqual([{ resources: ['src/team/pair-callback.html'], matches: ['https://new.limova.ai/*', 'https://staging.new.limova.ai/*'] }]);
  });

  it('refuses a build with the product whose manifest was not extended', () => {
    setConfig('limovaProduct: false', 'limovaProduct: true');
    const run = validate('--test-build');
    expect(run.status).toBe(1);
    expect(run.output).toContain('A build with the Limova product needs Chrome 116');
    expect(run.output).toContain('permissions must stay least-privilege');
    expect(run.output).toContain('CSP must allow exactly the Limova api');
    expect(run.output).toContain('web_accessible_resources must expose only src/team/pair-callback.html to the Limova site');
  });

  it('refuses a local build unless --local is given, and a local build reaches exactly the local api and site', () => {
    setConfig('allowLocal: false', 'allowLocal: true');
    setConfig('limovaProduct: false', 'limovaProduct: true');
    limovaManifest('--local');
    const refused = validate();
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(LOCAL_ONLY);
    expect(validate('--test-build').output).toContain(LOCAL_ONLY);
    const local = validate('--local');
    expect(local.output).toContain('Package valid');
    expect(local.status).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.content_security_policy.extension_pages).toContain('http://localhost:3033 ws://localhost:3033');
    expect(manifest.web_accessible_resources[0].matches).toContain('http://localhost:3010/*');
  });

  it('refuses a test build that cannot reach the Limova staging api or hand back pairing from the staging site', () => {
    setConfig('limovaProduct: false', 'limovaProduct: true');
    limovaManifest();
    editManifest(manifest => {
      manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace(' wss://api.staging.new.limova.ai', '');
    });
    const noSocket = validate('--test-build');
    expect(noSocket.status).toBe(1);
    expect(noSocket.output).toContain('CSP must allow exactly the Limova api');
    editManifest(manifest => {
      manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace('connect-src ', 'connect-src wss://api.staging.new.limova.ai ');
      manifest.web_accessible_resources[0].matches = manifest.web_accessible_resources[0].matches.filter(match => match !== 'https://staging.new.limova.ai/*');
    });
    const noCallback = validate('--test-build');
    expect(noCallback.status).toBe(1);
    expect(noCallback.output).toContain('web_accessible_resources must expose only src/team/pair-callback.html');
  });

  it('refuses every local host in a build that is not local: 0.0.0.0, [::1], *.localhost, 127.x', () => {
    setConfig('limovaProduct: false', 'limovaProduct: true');
    limovaManifest();
    const extended = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    for (const origin of ['http://0.0.0.0:3033', 'ws://[::1]:3033', 'http://api.localhost:3033', 'http://127.4.5.6:3033', 'http://LOCALHOST:3033']) {
      editManifest(manifest => {
        manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace('connect-src ', `connect-src ${origin} `);
      });
      const run = validate('--test-build');
      expect(run.status, origin).toBe(1);
      expect(run.output, origin).toContain('A published build must never reference a local host');
      fs.writeFileSync(path.join(dir, 'manifest.json'), extended);
    }
    editManifest(manifest => { manifest.web_accessible_resources[0].matches.push('http://0.0.0.0:3010/*'); });
    expect(validate('--test-build').output).toContain('A published build must never reference a local host (http://0.0.0.0');
  });
});
