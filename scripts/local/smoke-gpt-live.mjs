// Opt-in real-provider smoke test. Runs only against the loopback proxy and
// a synthetic Limova page; never signs in to or changes a customer account.
import { chromium } from '@playwright/test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const extension = resolve(process.env.CHARLY_LOCAL_OUT_DIR || resolve(root, 'build/gpt-live'));
const manifest = JSON.parse(readFileSync(resolve(extension, 'manifest.json')));
const dynamic = process.env.CHARLY_SMOKE_SCENARIO === 'dynamic_calendar';
const changePolicy = process.env.CHARLY_SMOKE_POLICY_CHANGE === '1';
const health = await fetch('http://127.0.0.1:4317/healthz').then(response => response.json());
assert.equal(health.voiceModel, 'gpt-live-1.1');
assert.equal(health.voiceConfigured, true);
assert.equal(health.memoryConfigured, false, 'Use the isolated local proxy, with remote memory disabled.');
const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16)]
  .map(byte => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
const profile = mkdtempSync(resolve(tmpdir(), 'charly-live-smoke-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required']
});
const startedAt = Date.now();
let panel;
let worker;
try {
  const simplePage = '<main><h1>Formulaire de test local</h1><label for="company">Entreprise</label><input id="company"><button id="save">Enregistrer</button><p id="saved"></p></main><script>window.saves=0;document.querySelector("#save").onclick=()=>{if(document.querySelector("#company").value==="Limova"){window.saves++;document.querySelector("#saved").textContent="Enregistrement confirmé";}};</script>';
  const dynamicPage = `<main><h1>Calendrier de test local</h1><section id="slots"></section><label for="title">Titre</label><input id="title"><label for="start">Date de début</label><input id="start" type="date"><label for="end">Date de fin</label><input id="end" type="date"><label for="country">Pays</label><select id="country"><option value="fr">France</option><option value="be">Belgique</option></select><button id="save">Enregistrer</button><p id="saved"></p></main><script>
    window.saves=0;
    document.querySelector('#title').addEventListener('input',event=>{
      const replacement=event.target.cloneNode();replacement.removeAttribute('data-lid');replacement.value=event.target.value;event.target.replaceWith(replacement);
      document.querySelector('#slots').innerHTML=Array.from({length:146},(_,i)=>'<button class="button">Créneau '+i+'</button>').join('');
    });
    document.querySelector('#save').onclick=()=>{
      if(document.querySelector('#title').value==='Sport'&&document.querySelector('#start').value==='2026-12-01'&&document.querySelector('#end').value==='2026-12-02'&&document.querySelector('#country').value==='be'){
        window.saves++;document.querySelector('#saved').textContent='Enregistrement confirmé';
      }
    };
  </script>`;
  await context.route('https://new.limova.ai/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: dynamic ? dynamicPage : simplePage }));
  worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ limova_ai_processing_consent_v1: true, charly_usage_analytics_v1: false, limova_lang: 'fr', charly_autonomy_mode_v1: 'full' }));
  const web = await context.newPage(); await web.goto('https://new.limova.ai/local-smoke');
  panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/src/sidebar/sidebar.html`);
  await panel.waitForFunction(() => document.documentElement.dataset.sidebarReady === 'true');
  await web.bringToFront();
  await panel.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'SET_AUTONOMY_MODE', mode: 'full' });
    window.__liveSmokeCodes = [];
    const diagnostic = window.LimovaVoiceSession.prototype.diagnostic;
    window.LimovaVoiceSession.prototype.diagnostic = function(code, data) {
      window.__liveSmokeCodes.push({ code, upstreamCode: data?.upstreamCode, tool: data?.tool, status: data?.status });
      return diagnostic.call(this, code, data);
    };
    const handle = window.LimovaVoiceSession.prototype.handleToolCalls;
    window.LimovaVoiceSession.prototype.handleToolCalls = function(calls, execution) {
      for (const call of calls) if (call.name === 'verify_expected_result') window.__liveSmokeCodes.push({ code: 'SMOKE_VERIFY_INPUT', conditions: call.args?.conditions });
      return handle.call(this, calls, execution);
    };
    const onResult = window.LimovaVoiceSession.prototype.onToolResult;
    window.LimovaVoiceSession.prototype.onToolResult = function(call, response) {
      if (call.name === 'verify_expected_result') window.__liveSmokeCodes.push({ code: 'SMOKE_VERIFY_RESULT', status: response.status, reason: response.reason, verification: response.verification });
      return onResult.call(this, call, response);
    };
    await toggleVoice();
  });
  await panel.waitForFunction(() => voiceSession?.ready === true, null, { timeout: 45_000 });
  if (changePolicy) {
    await panel.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: 'SET_AUTONOMY_MODE', mode: 'ask' });
      await voiceSession.policyUpdate;
      await chrome.runtime.sendMessage({ type: 'SET_AUTONOMY_MODE', mode: 'full' });
      await voiceSession.policyUpdate;
    });
  }
  // A text command through the real Live backend isolates function execution
  // from ASR. Natural speech and microphone quality remain a separate trial.
  await panel.evaluate(async dynamic => {
    const instruction = dynamic
      ? 'Remplis ce formulaire de calendrier : titre Sport, date de début le 1 décembre 2026, date de fin le 2 décembre 2026, pays Belgique. Enregistre le formulaire maintenant, en accès complet.'
      : 'Remplis le champ Entreprise avec Limova puis clique sur Enregistrer. Vérifie que le texte Enregistrement confirmé est affiché. Exécute toute la demande maintenant, en accès complet.';
    voiceSession.handleLiveEvent({ type: 'session.input_transcript.delta', delta: instruction, start_ms: 0, end_ms: 100 });
    await voiceSession.taskUpdate;
    await voiceSession.sendBackendItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text: instruction }] });
    voiceSession.sendEvent({ type: 'response.create' });
  }, dynamic);
  await web.locator('#saved').waitFor({ state: 'visible', timeout: 90_000 });
  assert.equal(await web.locator('#saved').textContent(), 'Enregistrement confirmé');
  assert.equal(await web.evaluate(() => window.saves), 1);
  await panel.waitForFunction(() => voiceSession?.task?.phase === 'verified', null, { timeout: 30_000 });
  const diagnostics = await panel.evaluate(() => window.__liveSmokeCodes);
  assert.equal(diagnostics.filter(entry => entry.code === 'VOICE_COMMAND_ERROR').length, 0, 'The provider rejected a command.');
  console.log(JSON.stringify({ ok: true, scenario: dynamic ? 'dynamic_calendar' : 'simple_form', policyChangedWhileConnected: changePolicy, extensionVersion: manifest.version, voiceModel: health.voiceModel,
    proxyPromptRevision: health.promptRevision, elapsedMs: Date.now() - startedAt, saves: 1,
    tools: diagnostics.filter(entry => entry.code === 'VOICE_TOOL_COMPLETED').map(entry => ({ tool: entry.tool, status: entry.status })) }));
} catch (error) {
  const diagnostics = panel ? await panel.evaluate(() => window.__liveSmokeCodes || []).catch(() => []) : [];
  const runtime = worker ? await worker.evaluate(async () => {
    const data = await chrome.storage.session.get('charly_voice_runtime_v1'); const state = data.charly_voice_runtime_v1;
    return state ? { active: state.active, revision: state.revision, progress: state.progress } : null;
  }).catch(() => null) : null;
  const task = panel ? await panel.evaluate(() => ({ revision: voiceSession?.taskRevision, phase: voiceSession?.task?.phase })).catch(() => null) : null;
  console.error(JSON.stringify({ ok: false, errorType: error.name, elapsedMs: Date.now() - startedAt, diagnostics, runtime, task }));
  throw error;
} finally {
  if (panel) await panel.evaluate(() => stopVoiceSession()).catch(() => {});
  await context.close(); rmSync(profile, { recursive: true, force: true });
}
