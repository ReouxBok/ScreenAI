import { test as base, chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = process.env.EXTENSION_PATH
  ? path.resolve(process.env.EXTENSION_PATH)
  : path.resolve(here, '..', '..', 'build');

// DEL-2348: whether the build under test ships the « Limova » product (LIMOVA_PRODUCT=on).
// The e2e script runs the suite on the shipped build (off), then on a build with it.
const buildConfig = fs.readFileSync(path.join(extensionPath, 'src/team/build-config.js'), 'utf8');
export const LIMOVA_PRODUCT_IN_BUILD = /limovaProduct:\s*true/.test(buildConfig);
export const LIMOVA_PAIRING_IN_BUILD = /pairingOnly:\s*true/.test(buildConfig);

// DEL-2348: test runs must never reach the Limova api: a paired test connection would open
// a real socket with a fake token. Playwright cannot route a service worker's WebSocket,
// so the api hosts do not resolve; pages still get them through `context.route`.
export const NO_LIMOVA_API = '--host-resolver-rules=MAP api.new.limova.ai ~NOTFOUND, MAP api.staging.new.limova.ai ~NOTFOUND';
const offlineLimovaHosts = LIMOVA_PAIRING_IN_BUILD
  ? `${NO_LIMOVA_API}, MAP new.limova.ai ~NOTFOUND, MAP staging.new.limova.ai ~NOTFOUND`
  : NO_LIMOVA_API;

// Test runs must never reach the production usage analytics.
async function blockUsageAnalytics(context) {
  await context.route('https://limova-proxy-479c7fb78ccf.herokuapp.com/api/events', route => route.fulfill({
    status: 202,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, count: 0 })
  }));
}

/**
 * Playwright fixture that launches a persistent Chromium with the Limova
 * extension loaded in --disable-extensions-except mode. Exposes:
 *   - context: the BrowserContext
 *   - extensionId: the MV3 extension ID (parsed from the service worker URL)
 *   - serviceWorker: the extension service worker (already registered)
 */
export const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--enable-unsafe-extension-debugging',
        '--use-fake-device-for-media-stream',
        '--no-sandbox',
        offlineLimovaHosts
      ]
    });
    await blockUsageAnalytics(context);
    await use(context);
    await context.close();
  },

  serviceWorker: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await use(worker);
  },

  extensionId: async ({ serviceWorker }, use) => {
    const id = new URL(serviceWorker.url()).host;
    await use(id);
  },

  mediaContext: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--enable-unsafe-extension-debugging',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--no-sandbox',
        offlineLimovaHosts
      ]
    });
    await blockUsageAnalytics(context);
    await use(context);
    await context.close();
  },

  mediaExtensionId: async ({ mediaContext }, use) => {
    let [worker] = mediaContext.serviceWorkers();
    if (!worker) worker = await mediaContext.waitForEvent('serviceworker');
    await use(new URL(worker.url()).host);
  }
});

export const expect = test.expect;

export async function analyzePageManually(page) {
  if (!(await page.locator('#screenshotBtn').isVisible())) await page.locator('#menuBtn').click();
  await page.locator('#screenshotBtn').click();
}
