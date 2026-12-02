import { createHash } from 'node:crypto';
import { test, expect, LIMOVA_PAIRING_IN_BUILD } from './fixtures.js';

const CORE_SITE = 'https://new.limova.ai';
const CORE_API = 'https://api.new.limova.ai';
const DEVICE_ID = 'd3f0c1aa-0000-4000-8000-000000000042';
const DEVICE_TOKEN = 'lmd_rc_fixture_0001';
const CODE = 'pc_rc_fixture';
const CONNECT = /^(Connecter Limova à Chrome|Connect Limova to Chrome)$/;
const DISCONNECT = /^(Déconnecter Limova de Chrome|Disconnect Limova from Chrome)$/;
const PAIRED = /^(Associé|Paired)$/;
const SIDEBAR = 'src/sidebar/sidebar.html';
const CALLBACK = 'src/team/pair-callback.html';

async function openPanel(context, extensionId) {
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/${SIDEBAR}`);
  await expect(panel.locator('#authPanel')).toBeVisible();
  return panel;
}

test.describe('Core pairing-only candidate', () => {
  test.skip(!LIMOVA_PAIRING_IN_BUILD, 'The package under test is not the pairing-only candidate.');

  test('pairs by PKCE from the direct CTA, shows the association and revokes it without browser control', async ({
    context, extensionId, serviceWorker
  }) => {
    const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
    expect(manifest.permissions.sort()).toEqual(['activeTab', 'sidePanel', 'storage', 'scripting', 'webNavigation'].sort());
    expect(manifest.web_accessible_resources).toEqual([{ resources: [CALLBACK], matches: [CORE_SITE + '/*'] }]);
    expect(manifest.content_security_policy.extension_pages).toContain(CORE_API);
    expect(manifest.content_security_policy.extension_pages).not.toContain('wss://api.new.limova.ai');
    expect(manifest.content_security_policy.extension_pages).not.toContain('api.staging.new.limova.ai');

    await serviceWorker.evaluate(({ api, deviceId, token }) => {
      const originalFetch = globalThis.fetch;
      globalThis.pairingRequests = [];
      globalThis.fetch = async (target, options) => {
        const url = new URL(target);
        if (url.origin !== api) return originalFetch(target, options);
        const method = options.method;
        globalThis.pairingRequests.push({
          path: url.pathname, method, redirect: options.redirect,
          deviceAuthMatches: options.headers.Authorization === `Device ${token}`,
          body: options.body ? JSON.parse(options.body) : null
        });
        if (method === 'POST' && url.pathname === '/devices/pair') {
          return new Response(JSON.stringify({ data: { deviceToken: token, device: { id: deviceId } } }), { status: 201 });
        }
        if (method === 'GET' && url.pathname === '/devices/me') {
          return new Response(JSON.stringify({ data: { user: { email: 'qa@limova.local' } } }), { status: 200 });
        }
        if (method === 'DELETE' && url.pathname === '/devices/me') return new Response(null, { status: 204 });
        return new Response(null, { status: 404 });
      };
    }, { api: CORE_API, deviceId: DEVICE_ID, token: DEVICE_TOKEN });
    await context.route(url => url.origin === CORE_SITE && url.pathname === '/desktop/pair', route => {
      const url = new URL(route.request().url());
      const callback = `chrome-extension://${extensionId}/${CALLBACK}?code=${CODE}&amp;state=${url.searchParams.get('state')}`;
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><a href="${callback}">Associer le navigateur</a>` });
    });

    const panel = await openPanel(context, extensionId);
    expect(await panel.locator('#limovaBanner, #limovaConnectBtn').count()).toBe(0);
    const signedOut = panel.locator('#authPanel [data-limova-pairing]');
    const action = signedOut.getByRole('button', { name: CONNECT });
    await expect(action).toBeVisible();
    const browserTab = context.waitForEvent('page');
    await action.click();
    const pair = await browserTab;
    const link = pair.getByRole('link', { name: 'Associer le navigateur' });
    await expect(link).toBeVisible();
    const pairUrl = new URL(pair.url());
    expect(pairUrl.origin).toBe(CORE_SITE);
    expect(pairUrl.pathname).toBe('/desktop/pair');
    expect(pairUrl.searchParams.get('platform')).toBe('chrome');
    expect(pairUrl.searchParams.get('extension_id')).toBe(extensionId);
    await link.click();
    await expect(pair.locator('#title')).toHaveText('Chrome est associé à Limova');
    await expect(pair.locator('#message')).not.toContainText('groupe');
    expect(new URL(pair.url()).search).toBe('');
    await expect(signedOut.getByRole('status')).toHaveText(PAIRED);

    const sent = await serviceWorker.evaluate(() => globalThis.pairingRequests);
    const redemption = sent.find(request => request.method === 'POST');
    expect(redemption).toMatchObject({ path: '/devices/pair', redirect: 'error', body: { code: CODE } });
    expect(createHash('sha256').update(redemption.body.codeVerifier).digest('base64url'))
      .toBe(pairUrl.searchParams.get('code_challenge'));
    expect(sent.find(request => request.method === 'GET')).toMatchObject({
      path: '/devices/me', deviceAuthMatches: true, redirect: 'error'
    });

    const reopenedPanel = await openPanel(context, extensionId);
    await expect(reopenedPanel.locator('#authPanel [data-limova-pairing]').getByRole('status')).toHaveText(PAIRED);
    await reopenedPanel.evaluate(() => { document.getElementById('authPanel').hidden = true; });
    const direct = reopenedPanel.locator('.limova-pairing-row');
    const disconnect = direct.getByRole('button', { name: DISCONNECT });
    await expect(disconnect).toBeVisible();
    expect(await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'TEAM_STOP_ALL' })))
      .toEqual({ ok: false, error: 'unsupported' });
    reopenedPanel.once('dialog', dialog => dialog.accept());
    await disconnect.click();
    await expect(direct.getByRole('button', { name: CONNECT })).toBeVisible();
    expect(await serviceWorker.evaluate(() => globalThis.pairingRequests.find(request => request.method === 'DELETE')))
      .toMatchObject({ path: '/devices/me', deviceAuthMatches: true, redirect: 'error' });
  });

  test('ignores a previous QA device and rejects another product or environment', async ({ context, extensionId, serviceWorker }) => {
    await serviceWorker.evaluate(({ deviceId, token }) => chrome.storage.local.set({
      limova_team_developer_v1: true,
      limova_connections_v1: {
        version: 1,
        connections: {
          limova: {
            product: 'limova', environment: 'staging', device_id: deviceId, device_token: token,
            machine_id: deviceId, device_name: 'Old QA device'
          }
        }
      }
    }), { deviceId: DEVICE_ID, token: DEVICE_TOKEN });
    const panel = await openPanel(context, extensionId);
    await expect(panel.locator('#authPanel [data-limova-pairing]').getByRole('button', { name: CONNECT })).toBeEnabled();
    const attempts = await panel.evaluate(async () => Promise.all([
      chrome.runtime.sendMessage({ type: 'TEAM_CONNECT', environment: 'staging' }),
      chrome.runtime.sendMessage({ type: 'TEAM_CONNECT', productId: 'team' }),
      chrome.runtime.sendMessage({ type: 'TEAM_APPROVAL_DECIDE', decision: 'approve' })
    ]));
    expect(attempts).toEqual([
      { ok: false, error: 'invalid_environment' },
      { ok: false, error: 'invalid_environment' },
      { ok: false, error: 'unsupported' }
    ]);

    await serviceWorker.evaluate(async () => {
      await chrome.storage.session.set({
        limova_pairing_v1: { product: 'limova', environment: 'staging', state: 'old_state', created_at: Date.now() }
      });
      const original = globalThis.fetch;
      globalThis.qaDeviceFetches = 0;
      globalThis.fetch = (...args) => {
        if (new URL(args[0]).pathname.startsWith('/devices/')) globalThis.qaDeviceFetches += 1;
        return original(...args);
      };
    });
    const callback = await context.newPage();
    await callback.goto(`chrome-extension://${extensionId}/${CALLBACK}?code=old_code&state=old_state`);
    await expect(callback.locator('#message')).toHaveClass('status-error');
    expect(await serviceWorker.evaluate(() => globalThis.qaDeviceFetches)).toBe(0);

  });
});
