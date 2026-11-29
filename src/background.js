// background.js — Central hub for Limova AI Onboarding Assistant
// Handles: Gemini API, DOM page analysis, URL change detection, tab locking,
//          modal detection, and sidebar communication.
// SECURITY: API keys are stored on the proxy server, never in the extension.

import Logger from './utils/logger.js';
import { createAnalytics } from './utils/analytics.js';
import { matchingElementEntries } from './utils/element-target.js';
import { actionCategories, actionPolicyText, applyRestrictionChanges, policyDecision, restrictionChanges } from './utils/action-policy.js';
import { buildSystemPrompt } from './prompts/system-prompt.js';
import { searchKB } from './knowledge-base/kb-search.js';
import { createOnboardingPlan, advanceStep } from './prompts/onboarding-plan.js';
import { createTeamService, isTeamMessage } from './team/team-service.js';
import { APPROVAL_PAGE } from './team/approvals.js';

// ============================================================================
// Config
// ============================================================================

const LIMOVA_DOMAIN = 'https://new.limova.ai';
// Staging runs features ahead of production with the same page paths, so
// trainings and tests recorded there must work unchanged on new.limova.ai.
const LIMOVA_STAGING_DOMAIN = 'https://staging.new.limova.ai';
const LIMOVA_APP_ORIGINS = [LIMOVA_DOMAIN, LIMOVA_STAGING_DOMAIN];
const LIMOVA_API_DOMAIN = 'https://api.new.limova.ai';
const PROXY_URL = 'https://limova-proxy-479c7fb78ccf.herokuapp.com';
const TRAINING_API_URL = 'https://studio.limova.ai/api/training/sessions';
const EVALUATION_API_URL = 'https://studio.limova.ai/api/evaluations/runs';
const GEMINI_MODEL = 'gemini-3.6-flash';
const MIN_API_INTERVAL = 2000;
const URL_CHANGE_DEBOUNCE = 500;
const AI_CONSENT_KEY = 'limova_ai_processing_consent_v1';
const CHARLY_AUTH_STORAGE_KEY = 'charly_auth_session_v1';
const TRAINING_STATE_STORAGE_KEY = 'charly_training_active_v1';
const TRAINING_STATE_MAX_AGE_MS = 70 * 60_000;
const PROXY_TOKEN_RENEWAL_MARGIN = 60_000;
const CONVERSATION_HISTORY_MAX_MESSAGES = 200;
const CONVERSATION_CONTEXT_MAX_CHARACTERS = 60_000;
const ACTION_INTENT_MAX_AGE_MS = 2 * 60_000;
const EXTERNAL_POPUP_STABILIZATION_MS = 3_000;
const VISUAL_CAPTURE_MAX_BASE64_CHARACTERS = 1_500_000;
const VISUAL_CAPTURE_JPEG_QUALITY = 55;
const DEFAULT_LANG = (chrome.i18n.getUILanguage() || 'en').split('-')[0].toLowerCase();
let currentLang = DEFAULT_LANG;

const analytics = createAnalytics({
  endpoint: `${PROXY_URL}/api/events`,
  localStorage: chrome.storage.local,
  sessionStorage: chrome.storage.session,
  getAccessToken: () => peekProxyAccessToken(),
  getCommonProperties: () => ({
    extension_version: chrome.runtime.getManifest().version,
    lang: currentLang,
    chrome_version: Number(/Chrome\/(\d+)/.exec(globalThis.navigator?.userAgent || '')?.[1]) || undefined,
    autonomy_mode: autonomyMode,
    ...(voiceAnalytics?.id ? { voice_session_id: voiceAnalytics.id, task_revision: voiceTaskRevision } : {})
  })
});
const SIDEBAR_OPENED_AT_KEY = 'charly_analytics_sidebar_opened_at';
// Messages extension pages may turn into analytics events; every other event
// is emitted by the service worker itself.
const SIDEBAR_ANALYTICS_EVENTS = new Set(['sidebar_opened', 'ui_clicked', 'link_clicked', 'voice_session_failed', 'voice_mic_muted', 'voice_reconnected']);
const UI_CLICK_TARGETS = new Set(['quick_links', 'copy_code', 'logs_download', 'diagnostics', 'language', 'tab_warning', 'next_step_link']);

function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

// Technical failures get a plain sentence in the chat; the raw message stays
// in the downloadable logs under the same code.
const TECHNICAL_ERROR_MESSAGES = [
  [/^(?:PROXY_NETWORK_FAILED|NETWORK_UNAVAILABLE)$/, 'Impossible de joindre le service Limova. Vérifie ta connexion internet puis réessaie.'],
  [/^(?:PROXY_REQUEST_TIMEOUT|REQUEST_TIMEOUT)$/, 'Charly met trop de temps à répondre. Réessaie dans un instant.'],
  [/^(?:GEMINI_HTTP_5XX|PROXY_RATE_LIMITED)$/, 'Le service est momentanément surchargé. Réessaie dans un instant.'],
  [/^(?:GEMINI_HTTP_\d+|GEMINI_REQUEST_FAILED|UNEXPECTED_ERROR|MESSAGE_HANDLER_FAILED|USER_MESSAGE_FAILED|PAGE_ANALYSIS_FAILED|NEXT_STEP_FAILED|INVALID_SERVICE_RESPONSE|COPILOT_ADK_FAILED|COPILOT_INVALID_RESPONSE)$/, 'Charly n’a pas pu répondre. Réessaie dans un instant.']
];

function userFacingErrorMessage(error, code) {
  return TECHNICAL_ERROR_MESSAGES.find(([pattern]) => pattern.test(code))?.[1]
    || String(error?.message || '').trim()
    || 'Charly n’a pas pu répondre. Réessaie dans un instant.';
}

// A request replaced by a newer one or stopped on purpose is not a failure.
function isCancellation(error) {
  return error?.name === 'AbortError' || error?.code === 'PROXY_REQUEST_ABORTED';
}

function errorCodeOf(error, fallback = 'UNEXPECTED_ERROR') {
  if (typeof error?.code === 'string' && /^[A-Z0-9_]{3,80}$/.test(error.code)) return error.code;
  if (error?.name === 'TimeoutError') return 'PROXY_REQUEST_TIMEOUT';
  if (isCancellation(error)) return 'PROXY_REQUEST_ABORTED';
  if (error?.name === 'SyntaxError') return 'INVALID_SERVICE_RESPONSE';
  const message = String(error?.message || '');
  if (/connecte-toi|non authentifi|session.*expir/i.test(message)) return 'AUTH_SESSION_MISSING';
  if (/microphone|micro\b/i.test(message)) return 'MIC_PERMISSION_FAILED';
  if (/timeout|expirée/i.test(message)) return 'REQUEST_TIMEOUT';
  if (/fetch|network|réseau/i.test(message)) return 'NETWORK_UNAVAILABLE';
  return fallback;
}

function isLimovaUrl(value) {
  try {
    return LIMOVA_APP_ORIGINS.includes(new URL(value).origin);
  } catch {
    return false;
  }
}

// Studio stores trainings and test traces under the production origin.
function productionLimovaUrls(value) {
  return value.replaceAll(LIMOVA_STAGING_DOMAIN, LIMOVA_DOMAIN);
}

function productionLimovaPayload(value) {
  return JSON.parse(productionLimovaUrls(JSON.stringify(value)));
}

function siteNameOf(value) {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return 'site inconnu';
  }
}

// Charly works on any web page the user brings it to. Chrome keeps its own
// pages (settings, Web Store) out of reach of every extension.
const UNSCRIPTABLE_HOSTS = new Set(['chromewebstore.google.com', 'chrome.google.com']);

function isWebPageUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !UNSCRIPTABLE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function isExternalSiteUrl(value) {
  return isWebPageUrl(value) && !isLimovaUrl(value);
}

function isAssistedUrl(value) {
  return isWebPageUrl(value);
}

// The page driver is only injected into tabs where Charly is actually used,
// never into every page the user browses.
async function ensureContentScript(tabId) {
  const reachable = await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTIC_PING' }).catch(() => null);
  if (reachable) return true;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'], injectImmediately: true });
  return (await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTIC_PING' }).catch(() => null))?.ok === true;
}

// ============================================================================
// Session State
// ============================================================================

let sessionState = {
  conversationHistory: [],
  remoteSessionId: null,
  resetContext: false,
  onboardingDocs: null,
  onboardingPlan: null,
  isActive: false,
  lastUrl: null,
  lastAnalysisTime: 0,
  lockedTabId: null
};
let actionPolicyRevision = 0;
let conversationActionRules = [];
let actionPolicyWrites = Promise.resolve();
const ACTION_POLICY_RUNTIME_KEY = 'charly_action_policy_v1';

function currentActionPolicy() {
  const policy = { revision: actionPolicyRevision, mode: autonomyMode, rules: conversationActionRules.map(rule => ({ ...rule })) };
  return { ...policy, instructions: actionPolicyText(policy) };
}

function changedActionPolicy() {
  return { ok: false, status: 'unexpected', failureCode: 'action_policy_changed', retryWithFreshContext: true,
    actionPolicy: currentActionPolicy(), error: 'Les autorisations du membre ont changé. Reprends avec les règles actuelles, sans rejouer une action déjà exécutée.' };
}

async function publishActionPolicy() {
  actionPolicyRevision += 1;
  const policy = currentActionPolicy();
  actionPolicyWrites = actionPolicyWrites.catch(() => {}).then(() => chrome.storage.session.set({ [ACTION_POLICY_RUNTIME_KEY]: policy })).catch(() => {});
  const tabs = new Set([sessionState.lockedTabId, voiceContextTabId, ...[...pendingActions.values()].map(action => action.operation.tabId)]);
  // The policy update enters the model's queue before a waiting tool resumes.
  broadcastToSidebar({ type: 'ACTION_POLICY_CHANGED', policy });
  for (const actionId of [...pendingActions.keys()]) cancelPendingAction(actionId, 'action_policy_changed');
  await Promise.allSettled([...tabs].filter(Number.isInteger).map(tabId => chrome.tabs.sendMessage(tabId, { type: 'ACTION_POLICY_REVISION', revision: policy.revision })));
  await actionPolicyWrites;
  Logger.event('settings', 'ACTION_POLICY_CHANGED', { revision: policy.revision, mode: policy.mode, ruleCount: policy.rules.length });
  return policy;
}

async function updateConversationRestrictions(text, allowRelaxation = true) {
  const next = applyRestrictionChanges(conversationActionRules, restrictionChanges(text, { allowRelaxation }));
  if (JSON.stringify(next) === JSON.stringify(conversationActionRules)) return;
  conversationActionRules = next;
  await publishActionPolicy();
}

function authorizationFor(actions, risk = 'low', userMessage = '') {
  const inline = normalizeActionLanguage(userMessage) === normalizeActionLanguage(lastUserTurn?.message) ? [] : restrictionChanges(userMessage, { allowRelaxation: false });
  const rules = applyRestrictionChanges(conversationActionRules, inline);
  return policyDecision({ mode: autonomyMode, rules }, actions, risk);
}

function deniedByUser() {
  return { ok: false, status: 'blocked', failureCode: 'user_restriction', error: 'Cette action est exclue par une restriction explicite du membre. Poursuis les autres étapes autorisées.' };
}

let urlChangeTimeout = null;
let activeAbortController = null;
let sessionGeneration = 0;
const voiceTranscriptControllers = new Set();
const voiceTokenControllers = new Set();
let proxyAccessToken = null;
let proxyAccessTokenExpiresAt = 0;
let pageContextVersion = 0;
let lastPageElements = new Map();
let lastPageContext = '';
const pageElementSnapshots = new Map();
// A batch can fill twelve fields while refreshing its map after each write.
const PAGE_ELEMENT_SNAPSHOT_LIMIT = 32;
let lastUserMessage = '';
let lastUserTurn = null;
let userTurnSequence = 0;
let voiceSessionActive = false;
let voiceSessionGeneration = 0;
let voiceContextWindowId = null;
let voiceContextTabId = null;
let voiceContextFailureReason = 'active_tab_missing';
let voicePermissionTabId = null;
let voiceTaskRevision = 0;
let voiceTaskInstruction = '';
let voiceTaskHasWrittenFields = false;
let voiceTaskProgress = { phase: 'not_started', stepCount: 0 };
const VOICE_RUNTIME_KEY = 'charly_voice_runtime_v1';
let voiceRuntimeWrites = Promise.resolve();

function saveVoiceRuntime(clear = false) {
  const snapshot = { updatedAt: Date.now(), active: voiceSessionActive, windowId: voiceContextWindowId,
    tabId: voiceContextTabId, permissionTabId: voicePermissionTabId, revision: voiceTaskRevision,
    instruction: voiceTaskInstruction, hasWrittenFields: voiceTaskHasWrittenFields, lastUserTurn, progress: voiceTaskProgress };
  // Ordered writes keep a delayed save from reviving a stopped conversation.
  voiceRuntimeWrites = voiceRuntimeWrites.catch(() => {}).then(() => clear
    ? chrome.storage.session.remove(VOICE_RUNTIME_KEY)
    : chrome.storage.session.set({ [VOICE_RUNTIME_KEY]: snapshot })).catch(() => {});
  return voiceRuntimeWrites;
}

async function restoreVoiceRuntime() {
  const data = (await chrome.storage.session.get(VOICE_RUNTIME_KEY).catch(() => ({})))?.[VOICE_RUNTIME_KEY];
  if (!data || !Number.isFinite(data.updatedAt) || Date.now() - data.updatedAt > 30 * 60_000) return;
  voiceContextWindowId = Number.isInteger(data.windowId) ? data.windowId : null;
  voiceContextTabId = Number.isInteger(data.tabId) ? data.tabId : null;
  voicePermissionTabId = Number.isInteger(data.permissionTabId) ? data.permissionTabId : null;
  voiceSessionActive = data.active === true;
  voiceTaskRevision = Number.isSafeInteger(data.revision) ? data.revision : 0;
  voiceTaskInstruction = typeof data.instruction === 'string' ? data.instruction : '';
  voiceTaskHasWrittenFields = data.hasWrittenFields === true;
  if (data.lastUserTurn?.source === 'voice') {
    lastUserTurn = data.lastUserTurn;
    lastUserMessage = data.lastUserTurn.message;
    userTurnSequence = Math.max(userTurnSequence, Number(String(lastUserTurn.id).split('-').at(-1)) || 0);
  }
  const savedAnalytics = (await chrome.storage.session.get(VOICE_ANALYTICS_KEY).catch(() => ({})))?.[VOICE_ANALYTICS_KEY];
  if (voiceSessionActive && savedAnalytics?.id) voiceAnalytics = savedAnalytics;
  // Never resume a mutation or an approval closure after worker suspension.
  voiceTaskProgress = { phase: 'needs_attention', stepCount: data.progress?.stepCount || 0 };
}
const userPageInteractionSequences = new Map();
let trainingState = { active: false, stopping: false, token: null, session: null };
let evaluationState = { active: false, token: null, run: null, testCase: null, content: null };
let trainingEventQueue = Promise.resolve();
const pendingTrainingOutcomeTasks = new Set();
const recentTrainingContextEvents = new Map();
const externalPopupTabs = new Map();
let externalPopupFlow = null;
let externalPopupCloseTimer = null;
const pendingActions = new Map();
const AUTONOMY_KEY = 'charly_autonomy_mode_v1';
const AUTONOMY_MODES = new Set(['ask', 'balanced', 'full']);
let autonomyMode = 'balanced';
const recentRejectedActionTargets = new Map();
const loadingRetries = new Map();
let onboardingTemplateCache = null;
let onboardingTemplateCacheExpiresAt = 0;
let copilotBootstrapCache = null;
let copilotBootstrapCacheExpiresAt = 0;
let lastSyncedProfileHash = '';

// ============================================================================
// Session Persistence (survives browser restarts via chrome.storage.local)
// ============================================================================

const SESSION_STORAGE_KEY = 'limova_session';

// Keys to persist (exclude transient/non-serializable state)
const PERSISTED_KEYS = ['conversationHistory', 'remoteSessionId', 'resetContext', 'onboardingPlan', 'isActive', 'lastUrl', 'lockedTabId'];

async function saveSession() {
  const data = {};
  for (const key of PERSISTED_KEYS) {
    data[key] = sessionState[key];
  }
  try {
    await chrome.storage.local.set({ [SESSION_STORAGE_KEY]: data });
  } catch (e) {
    Logger.warn('background', 'Session save failed', e);
  }
}

async function restoreSession() {
  try {
    const result = await chrome.storage.local.get(SESSION_STORAGE_KEY);
    const data = result[SESSION_STORAGE_KEY];
    if (data) {
      for (const key of PERSISTED_KEYS) {
        if (data[key] !== undefined) sessionState[key] = data[key];
      }
      sessionState.lastUrl = privacySafeUrl(sessionState.lastUrl) || null;
      Logger.log('background', `Session restored: ${sessionState.conversationHistory.length} messages, active=${sessionState.isActive}`);
    }
  } catch (e) {
    Logger.warn('background', 'Session restore failed', e);
  }
}

async function persistTrainingState() {
  try {
    if (!trainingState.active || !trainingState.token || !trainingState.session?.id) {
      await chrome.storage.session.remove(TRAINING_STATE_STORAGE_KEY);
      return;
    }
    await chrome.storage.session.set({
      [TRAINING_STATE_STORAGE_KEY]: {
        token: trainingState.token,
        session: trainingState.session,
        savedAt: Date.now()
      }
    });
  } catch (error) {
    Logger.warn('training', 'Training state persistence failed', { error: error?.name || 'unknown' });
  }
}

async function restoreTrainingState() {
  try {
    const result = await chrome.storage.session.get(TRAINING_STATE_STORAGE_KEY);
    const stored = result[TRAINING_STATE_STORAGE_KEY];
    const valid = typeof stored?.token === 'string'
      && stored.token.length >= 24
      && typeof stored?.session?.id === 'string'
      && Number.isFinite(stored?.savedAt)
      && Date.now() - stored.savedAt <= TRAINING_STATE_MAX_AGE_MS;
    if (!valid) {
      if (stored) await chrome.storage.session.remove(TRAINING_STATE_STORAGE_KEY);
      return;
    }
    trainingState = { active: true, stopping: false, token: stored.token, session: stored.session };
    Logger.event('training', 'TRAINING_STATE_RESTORED', { sessionId: stored.session.id });
  } catch (error) {
    Logger.warn('training', 'Training state restoration failed', { error: error?.name || 'unknown' });
  }
}

// Debounced save — avoid hammering storage on rapid events
let saveTimeout = null;
function scheduleSave() {
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(saveSession, 500);
}

// ============================================================================
// Initialization
// ============================================================================

// Chrome deliberately does not grant `activeTab` when the toolbar action is
// configured as an automatic side-panel toggle. Open the panel ourselves from
// the action click so the same user gesture grants the ephemeral screenshot
// permission without requesting broad `<all_urls>` access.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
chrome.action.onClicked.addListener(tab => {
  if (!Number.isInteger(tab?.id)) return;
  chrome.sidePanel.open({ tabId: tab.id }).catch(error => {
    Logger.warn('background', 'Side panel could not be opened', {
      name: error?.name || 'Error'
    }, 'SIDE_PANEL_OPEN_FAILED');
  });
});

// Restore every persisted dependency before processing extension messages.
const loggerInitializationPromise = Logger.initialize({
  storageArea: chrome.storage.session,
  metadata: {
    extensionVersion: chrome.runtime.getManifest().version,
    uiLanguage: DEFAULT_LANG
  }
});

const initializationPromise = loggerInitializationPromise.then(() => Promise.all([
  restoreSession(),
  restoreVoiceRuntime(),
  chrome.storage.session.get(ACTION_POLICY_RUNTIME_KEY).then(data => {
    const policy = data[ACTION_POLICY_RUNTIME_KEY];
    actionPolicyRevision = Number.isSafeInteger(policy?.revision) ? policy.revision : 0;
    conversationActionRules = applyRestrictionChanges(policy?.rules, []);
  }).catch(() => {}),
  chrome.storage.local.get(AUTONOMY_KEY).then(data => {
    if (AUTONOMY_MODES.has(data[AUTONOMY_KEY])) autonomyMode = data[AUTONOMY_KEY];
  }).catch(() => {}),
  restoreTrainingState(),
  analytics.initialize().then(syncUninstallUrl).catch(() => {}),
  // The pre-2.2 opt-in flag belonged to a removed analytics implementation;
  // usage analytics now uses its own opt-out preference.
  chrome.storage.local.remove('limova_analytics_consent').catch(() => {}),
  chrome.storage.local.get('limova_lang').then(result => {
    if (result.limova_lang) currentLang = result.limova_lang;
  }).catch(() => {}),
  chrome.storage.session.get('charly_evaluation_active').then(result => {
    const stored = result.charly_evaluation_active;
    if (stored?.token && stored?.run) evaluationState = { active: true, token: stored.token, run: stored.run, testCase: stored.testCase || null, content: stored.content || null };
  }).catch(() => {})
]));

Logger.onRecord = entry => {
  if (entry.level === 'ERROR') {
    analytics.trackError(entry.component, entry.code, {
      errorType: safeErrorType(entry.data?.name),
      failureReason: safeFailureReason(entry.data?.failureReason || entry.data?.failureCode || entry.data?.reason),
      upstream_code: entry.data?.upstreamCode,
      upstream_type: entry.data?.upstreamType,
      command: entry.data?.command,
      item_type: entry.data?.itemType,
      source: entry.data?.source
    });
  }
};

const SAFE_ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'AbortError', 'TimeoutError', 'NetworkError', 'NotAllowedError', 'NotFoundError', 'InvalidStateError', 'SecurityError', 'NotReadableError']);
const SAFE_FAILURE_REASONS = new Set([
  'framework_reverted_input', 'sensitive_field', 'ambiguous_field', 'unsupported_field_type',
  'stale_context', 'field_length_limit', 'missing_text', 'content_script_unavailable', 'field_unavailable', 'text_input_retry_failed',
  'no_relevant_article', 'knowledge_unavailable',
  'action_policy_changed', 'user_restriction', 'target_label_mismatch', 'intent_target_mismatch',
  'tab_closed', 'pdf_document', 'restricted_browser_page', 'host_permission_denied', 'navigation_race', 'injection_failed',
  'invalid_field_value', 'target_missing', 'target_hidden', 'target_disabled', 'target_not_actionable', 'target_occluded',
  'invalid_target', 'action_dispatch_failed', 'action_cancelled', 'control_state_unverified', 'content_action_failed',
  'active_tab_missing', 'window_unavailable', 'context_lookup_failed', 'unsupported_page',
  'not_signed_in', 'composer_not_found', 'send_unconfirmed', 'limova_unreachable'
]);

function safeErrorType(value) {
  return SAFE_ERROR_TYPES.has(value) ? value : null;
}

function safeFailureReason(value) {
  return SAFE_FAILURE_REASONS.has(value) ? value : null;
}

const SAFE_ACTION_FAILURE_CODES = new Set([
  'invalid_target', 'stale_context', 'target_missing', 'target_hidden',
  'target_disabled', 'target_not_actionable', 'target_occluded',
  'content_script_unavailable', 'action_dispatch_failed', 'action_cancelled',
  'control_state_unverified'
]);

function actionFailureCode(result) {
  if (result?.ok === true) return null;
  return SAFE_ACTION_FAILURE_CODES.has(result?.failureCode) ? result.failureCode : 'content_action_failed';
}

globalThis.addEventListener?.('unhandledrejection', event => {
  Logger.error('service_worker', 'Unhandled promise rejection', event.reason, 'UNHANDLED_REJECTION');
});
globalThis.addEventListener?.('error', event => {
  Logger.error('service_worker', 'Uncaught service worker error', event.error || event.message, 'UNCAUGHT_ERROR');
});

chrome.runtime.onInstalled.addListener((details) => {
  Logger.event('service_worker', 'EXTENSION_INSTALLED_OR_UPDATED', {
    reason: details?.reason || 'unknown',
    previousVersion: details?.previousVersion || null
  });
  initializationPromise.then(() => {
    if (details?.reason === 'install') analytics.track('extension_installed');
    else if (details?.reason === 'update' && details.previousVersion !== chrome.runtime.getManifest().version) {
      analytics.track('extension_updated', { previous_version: details.previousVersion || 'unknown' });
    }
  });
});

// DEL-2348: « Limova » connects to this browser as a device, in builds that ship it.
// The whole feature lives in src/team/; the screenshot renderer is shared with Charly.
const teamService = createTeamService({ renderCapture: renderSilentVisualCapture, onAgentTab: releaseAgentTab });
teamService.init();

function syncUninstallUrl() {
  // Chrome opens this page after removal; an empty URL disables it (opt-out).
  return Promise.resolve(chrome.runtime.setUninstallURL?.(
    analytics.uninstallUrl(PROXY_URL, chrome.runtime.getManifest().version)
  )).catch(() => {});
}

function classifyLink(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const linkId = host === 'bienvenue.limova.ai' ? 'webinar'
    : host === 'academy.limova.ai' ? 'academy'
      : host === 'new.limova.ai' ? 'limova_app'
        : host === 'limova.ai' || host.endsWith('.limova.ai') ? 'limova_other'
          : 'external';
  return { link_id: linkId, domain: host.slice(0, 100) };
}

function trackSidebarEvent(event, properties = {}) {
  if (!SIDEBAR_ANALYTICS_EVENTS.has(event)) return { ok: false };
  if (event === 'sidebar_opened') {
    chrome.storage.session.set({ [SIDEBAR_OPENED_AT_KEY]: Date.now() }).catch(() => {});
    analytics.track(event, { authenticated: properties.authenticated === true, has_history: properties.has_history === true });
  } else if (event === 'ui_clicked') {
    if (UI_CLICK_TARGETS.has(properties.target)) analytics.track(event, { target: properties.target });
  } else if (event === 'link_clicked') {
    const link = classifyLink(properties.url);
    const placement = ['welcome', 'menu', 'chat'].includes(properties.placement) ? properties.placement : 'other';
    if (link) analytics.track(event, { ...link, placement });
  } else if (event === 'voice_session_failed') {
    analytics.track(event, { code: String(properties.code || 'VOICE_SESSION_FAILED').toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 80),
      ...(safeFailureReason(properties.failure_reason) ? { failure_reason: properties.failure_reason } : {}) });
  } else if (event === 'voice_mic_muted') {
    analytics.track(event, { muted: properties.muted === true });
  } else if (event === 'voice_reconnected') {
    countVoiceAnalytics('reconnects');
  }
  return { ok: true };
}

async function trackSidebarClosed() {
  // The voice socket lives in the panel: closing it always ends the session.
  trackVoiceSessionState(false, 'panel_closed');
  const stored = await chrome.storage.session.get(SIDEBAR_OPENED_AT_KEY).catch(() => ({}));
  const openedAt = Number(stored?.[SIDEBAR_OPENED_AT_KEY]);
  if (!openedAt) return;
  await chrome.storage.session.remove(SIDEBAR_OPENED_AT_KEY).catch(() => {});
  analytics.track('sidebar_closed', { duration_ms: Math.max(0, Date.now() - openedAt) });
}

// Voice session bookkeeping for the duration and turn counts of
// voice_session_ended. Kept in session storage across worker restarts.
const VOICE_ANALYTICS_KEY = 'charly_analytics_voice_session';
let voiceAnalytics = null;

async function trackVoiceSessionState(active, reason) {
  if (active) {
    if (voiceAnalytics) return;
    voiceAnalytics = { id: crypto.randomUUID(), startedAt: Date.now(), userTurns: 0, assistantTurns: 0, toolsUsed: 0, reconnects: 0 };
    chrome.storage.session.set({ [VOICE_ANALYTICS_KEY]: voiceAnalytics }).catch(() => {});
    analytics.track('voice_session_started', {
      training_mode: trainingState.active,
      page_path: analyticsSafePath(sessionState.lastUrl || '')
    });
    return;
  }
  if (!voiceAnalytics) {
    const stored = await chrome.storage.session.get(VOICE_ANALYTICS_KEY).catch(() => ({}));
    voiceAnalytics = stored?.[VOICE_ANALYTICS_KEY] || null;
  }
  if (!voiceAnalytics) return;
  const session = voiceAnalytics;
  voiceAnalytics = null;
  chrome.storage.session.remove(VOICE_ANALYTICS_KEY).catch(() => {});
  analytics.track('voice_session_ended', {
    ...(session.id ? { voice_session_id: session.id } : {}),
    duration_ms: Math.max(0, Date.now() - session.startedAt),
    end_reason: ['user_stop', 'switched_to_text', 'panel_closed', 'error', 'reconnect_failed', 'reset'].includes(reason) ? reason : 'other',
    user_turns: session.userTurns,
    assistant_turns: session.assistantTurns,
    tools_used: session.toolsUsed,
    reconnects: session.reconnects
  });
}

function countVoiceAnalytics(field) {
  if (!voiceAnalytics) return;
  voiceAnalytics[field] += 1;
  chrome.storage.session.set({ [VOICE_ANALYTICS_KEY]: voiceAnalytics }).catch(() => {});
}

// ============================================================================
// URL Change Detection (automatic DOM analysis)
// ============================================================================

// Detect full page loads
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!sessionState.isActive && !trainingState.active && !evaluationState.active) return;
  if (sessionState.lockedTabId && tabId !== sessionState.lockedTabId) return;
  if (changeInfo.status !== 'complete') return;
  if (!isFollowedPageUrl(tabId, tab.url)) return;

  if (urlChangeTimeout) clearTimeout(urlChangeTimeout);
  urlChangeTimeout = setTimeout(() => handleUrlChange(tabId, tab.url), URL_CHANGE_DEBOUNCE);
});

// Detect SPA navigation (pushState / replaceState) — critical for Limova which is a SPA
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (!sessionState.isActive && !trainingState.active) return;
  if (details.frameId !== 0) return; // main frame only
  if (sessionState.lockedTabId && details.tabId !== sessionState.lockedTabId) return;
  if (!isFollowedPageUrl(details.tabId, details.url)) return;

  if (urlChangeTimeout) clearTimeout(urlChangeTimeout);
  urlChangeTimeout = setTimeout(() => handleUrlChange(details.tabId, details.url), URL_CHANGE_DEBOUNCE);
}, { url: [{ schemes: ['https', 'http'] }] });

// Limova pages are always followed; another site only once Charly works in that tab.
function isFollowedPageUrl(tabId, url) {
  return isLimovaUrl(url) || (tabId === sessionState.lockedTabId && isAssistedUrl(url));
}

// Tabs opened by another tab. A link with target="_blank" (an Instagram post,
// a search result) opens one and Charly follows it: that click succeeded and
// must not be reported as a cancelled or unverified action.
const openedChildTabs = new Map();
const OPENED_CHILD_TAB_MAX_AGE_MS = 60_000;

function recordOpenedChildTab(tab) {
  if (!tab?.id || !Number.isInteger(tab.openerTabId)) return;
  const now = Date.now();
  for (const [tabId, entry] of openedChildTabs) {
    if (now - entry.openedAt > OPENED_CHILD_TAB_MAX_AGE_MS) openedChildTabs.delete(tabId);
  }
  openedChildTabs.set(tab.id, { openerTabId: tab.openerTabId, openedAt: now });
}

function childTabOpenedSince(openerTabId, since) {
  let latest = null;
  for (const [tabId, entry] of openedChildTabs) {
    if (entry.openerTabId === openerTabId && entry.openedAt >= since && (!latest || entry.openedAt > latest.openedAt)) {
      latest = { tabId, openedAt: entry.openedAt };
    }
  }
  return latest?.tabId ?? null;
}

// The operation is only stale because Charly followed the tab the click
// opened; the session itself is unchanged.
function followedTabOpenedByClick(operation, since) {
  if (operation.generation !== sessionGeneration || operation.signal?.aborted) return null;
  if (operation.voiceGeneration !== undefined && operation.voiceGeneration !== voiceSessionGeneration) return null;
  if (operation.taskRevision !== undefined && operation.taskRevision !== voiceTaskRevision) return null;
  const openedTabId = childTabOpenedSince(operation.tabId, since);
  return openedTabId && openedTabId === sessionState.lockedTabId ? openedTabId : null;
}

chrome.tabs.onCreated.addListener((tab) => {
  recordOpenedChildTab(tab);
  trackExternalPopup(tab).catch(error => Logger.warn('popup', 'External popup tracking failed', error));
});

async function trackExternalPopup(tab) {
  if (!sessionState.isActive && !trainingState.active) return;
  if (!tab?.id || !tab.openerTabId || tab.openerTabId !== sessionState.lockedTabId) return;
  if (externalPopupTabs.has(tab.id)) return;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  // OAuth providers open a separate browser window. Do not mistake an ordinary
  // new tab for that authorization window, otherwise normal tab locking breaks.
  if (!opener || (Number.isInteger(tab.windowId) && Number.isInteger(opener.windowId) && tab.windowId === opener.windowId)) return;
  if (externalPopupTabs.has(tab.id)) return;
  if (externalPopupCloseTimer) {
    clearTimeout(externalPopupCloseTimer);
    externalPopupCloseTimer = null;
  }
  const startsFlow = externalPopupTabs.size === 0 && !externalPopupFlow;
  externalPopupFlow ||= { openerTabId: tab.openerTabId, openedAt: Date.now(), popupCount: 0 };
  externalPopupFlow.popupCount += 1;
  externalPopupTabs.set(tab.id, { openerTabId: tab.openerTabId, openedAt: Date.now() });
  const path = sessionState.lastUrl || LIMOVA_DOMAIN;
  if (startsFlow && trainingState.active) {
    await recordTrainingEvent({ kind: 'page_context', path, label: 'Fenêtre d’autorisation externe ouverte', payload: { phase: 'opened', contentAccessible: false } });
  }
  Logger.event('popup', 'EXTERNAL_AUTH_POPUP_OPENED', {
    popupTabId: tab.id,
    openerTabId: tab.openerTabId,
    popupCount: externalPopupFlow.popupCount,
    userNotificationSent: startsFlow
  });
  if (startsFlow) broadcastToSidebar({ type: 'EXTERNAL_POPUP_STATUS', phase: 'opened' });
}

async function handleExternalPopupClosed(tabId) {
  const tracked = externalPopupTabs.get(tabId);
  if (!tracked) return;
  externalPopupTabs.delete(tabId);
  Logger.event('popup', 'EXTERNAL_AUTH_POPUP_TAB_CLOSED', {
    popupTabId: tabId,
    durationMs: Date.now() - tracked.openedAt,
    remainingPopupCount: externalPopupTabs.size
  });
  if (externalPopupTabs.size > 0) return;
  if (externalPopupCloseTimer) clearTimeout(externalPopupCloseTimer);
  externalPopupCloseTimer = setTimeout(() => {
    externalPopupCloseTimer = null;
    if (externalPopupTabs.size > 0 || !externalPopupFlow) return;
    finalizeExternalPopupFlow(externalPopupFlow).catch(error => Logger.warn('popup', 'External popup finalization failed', error));
    externalPopupFlow = null;
  }, EXTERNAL_POPUP_STABILIZATION_MS);
}

async function finalizeExternalPopupFlow(flow) {
  const path = sessionState.lastUrl || LIMOVA_DOMAIN;
  if (trainingState.active) {
    await recordTrainingEvent({ kind: 'page_context', path, label: 'Fenêtre d’autorisation externe fermée', payload: { phase: 'closed', durationMs: Date.now() - flow.openedAt, popupCount: flow.popupCount } });
  }
  Logger.event('popup', 'EXTERNAL_AUTH_POPUP_CLOSED', { durationMs: Date.now() - flow.openedAt, popupCount: flow.popupCount });
  broadcastToSidebar({ type: 'EXTERNAL_POPUP_STATUS', phase: 'closed' });
  const tab = await chrome.tabs.get(flow.openerTabId).catch(() => null);
  if (tab?.url && isLimovaUrl(tab.url)) {
    if (trainingState.active) {
      const context = await getPageContext(tab.id).catch(() => '');
      await recordTrainingContext(context, tab.url);
    }
    if (sessionState.isActive) setTimeout(() => handleUrlChange(tab.id, tab.url, { force: true }), 500);
  }
}

async function handleUrlChange(tabId, url, { force = false } = {}) {
  const generation = sessionGeneration;
  const pageUrl = url;
  if (trainingState.active) {
    await sendContentMessage(tabId, { type: 'TRAINING_STATE', active: true }).catch(() => {});
    const context = await getPageContext(tabId).catch(() => '');
    await recordTrainingEvent({ kind: 'navigation', path: privacySafeUrl(url), label: `Navigation vers ${privacySafeUrl(url)}`, payload: { context: context.slice(0, 8000) } });
    await recordTrainingContext(context, url);
  }
  if (!sessionState.isActive) return;
  if (!(await isSidebarOpen())) return;
  if (!(await hasAIProcessingConsent())) return;
  if (generation !== sessionGeneration) return;
  const externalSite = isExternalSiteUrl(url);
  url = privacySafeUrl(url);
  if (!force && url === sessionState.lastUrl) return;
  sessionState.lastUrl = url;

  if (textTurnsInFlight > 0 && !voiceSessionActive) {
    pageChangedDuringTurn = { tabId, url: pageUrl, generation };
    await getPageContext(tabId).catch(() => '');
    Logger.event('background', 'PAGE_ANALYSIS_DEFERRED_DURING_TURN', { url });
    return;
  }

  Logger.logTurnStart('url_change', {
    url,
    hasPageContext: true,
    historyLength: sessionState.conversationHistory.length
  });

  if (activeAbortController) activeAbortController.abort();

  if (!voiceSessionActive && !externalSite) {
    broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Nouvelle page détectée...', ponderingText: 'ponderingNewPage' });
  }

  try {
    const pageContext = await getPageContext(tabId);
    if (generation !== sessionGeneration) return;
    // On other sites the written chat only refreshes the page map: Charly
    // comments a page when the user asks, not on every navigation.
    if (externalSite && !voiceSessionActive) return;
    const pageAnalysis = await capturePageAnalysis(tabId);
    if (generation !== sessionGeneration) return;
    if (voiceSessionActive) {
      broadcastToSidebar({
        type: 'VOICE_PAGE_CONTEXT',
        pageContext,
        contextVersion: pageContextVersion,
        source: 'navigation',
        visualCapture: pageAnalysis
      });
      Logger.event('voice', 'VOICE_NAVIGATION_CONTEXT_PUBLISHED', {
        contextVersion: pageContextVersion,
        characterCount: pageContext.length,
        elementCount: lastPageElements.size
      });
      return;
    }
    const consoleLogs = await getConsoleLogs(tabId);

    await sendToGemini({
      pageAnalysis,
      url,
      pageContext,
      consoleLogs,
      trigger: 'url_change',
      _sessionGeneration: generation
    });
  } catch (error) {
    if (generation !== sessionGeneration || isCancellation(error)) return;
    // Nobody asked for this automatic analysis: its failure goes to the logs only.
    Logger.error('background', 'URL change handling failed', error, errorCodeOf(error, 'PAGE_ANALYSIS_FAILED'));
    if (!voiceSessionActive) broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
  }
}

// ============================================================================
// Tab Locking
// ============================================================================

chrome.tabs.onActivated.addListener(({ tabId }) => {
  handleTabActivated(tabId).catch(error => Logger.warn('tabs', 'Active tab handling failed', error));
});

async function handleTabActivated(tabId) {
  if (!sessionState.lockedTabId && !leftTabToAgent) return;
  if (tabId === voicePermissionTabId) return;
  if (tabId === sessionState.lockedTabId) {
    broadcastToSidebar({ type: 'CORRECT_TAB' });
    return;
  }
  if (externalPopupTabs.has(tabId)) {
    return;
  }
  // Keep the normal tab-lock warning silent for the complete OAuth lifecycle,
  // including the grace period between two short-lived provider windows.
  if (externalPopupFlow) return;
  // Chrome can activate an OAuth window a few milliseconds before onCreated
  // has finished classifying it. Give that event a short head start so the UI
  // never flashes a false "mauvais onglet" warning.
  await new Promise(resolve => setTimeout(resolve, 250));
  if (externalPopupTabs.has(tabId) || externalPopupFlow) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.openerTabId === sessionState.lockedTabId) {
    await trackExternalPopup(tab);
    if (externalPopupTabs.has(tabId)) return;
  }
  if (tabId === sessionState.lockedTabId) return;
  if (tabId === voicePermissionTabId) return;
  // DEL-2348: the device's approval window is the extension's own, not a « wrong » tab.
  if (tab?.url?.startsWith(chrome.runtime.getURL(APPROVAL_PAGE))) return;
  if (await followActivatedTab(tabId)) return;
  // After letting its tab go to an agent, Charly has no tab: nothing is « wrong ».
  if (!sessionState.lockedTabId) return;
  broadcastToSidebar({ type: 'WRONG_TAB' });
}

// Like the Claude and ChatGPT side panels, Charly works on the tab in front:
// switching to another web page moves it there and refreshes what it sees.
// Training and flow tests stay bound to their Limova tab.
async function followActivatedTab(tabId) {
  if (voiceContextWindowId != null) {
    const candidate = await chrome.tabs.get(tabId).catch(() => null);
    if (candidate && candidate.windowId !== voiceContextWindowId) return true;
  }
  if (trainingState.active || evaluationState.active) return false;
  // A tab opened by a handoff or open_page is driven by that operation; an
  // automatic page analysis there would talk over the chat being sent.
  if (tabOpeningsInProgress > 0) return true;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.id || !tab.active || !isAssistedUrl(tab.url)) return false;
  // DEL-2348: a tab in the « Limova » agent's group is the agent's.
  if (await teamService.isAgentTab(tab.id).catch(() => false)) return false;
  if (!(await isSidebarOpen())) return false;
  const previousTabId = sessionState.lockedTabId;
  if (isExternalSiteUrl(tab.url)) await ensureContentScript(tab.id).catch(() => {});
  if (previousTabId && previousTabId !== tab.id) {
    hideAgentPresence(previousTabId);
    chrome.tabs.sendMessage(previousTabId, { type: 'SESSION_STATE', active: false }).catch(() => {});
  }
  lockTab(tab.id);
  chrome.tabs.sendMessage(tab.id, { type: 'SESSION_STATE', active: true }).catch(() => {});
  broadcastToSidebar({ type: 'CORRECT_TAB' });
  Logger.event('tabs', 'ASSISTANT_FOLLOWED_ACTIVE_TAB', { external: isExternalSiteUrl(tab.url) });
  await handleUrlChange(tab.id, tab.url, { force: true });
  return true;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === voicePermissionTabId) voicePermissionTabId = null;
  handleExternalPopupClosed(tabId).catch(error => Logger.warn('popup', 'External popup close handling failed', error));
  if (tabId === sessionState.lockedTabId) {
    sessionState.lockedTabId = null;
    broadcastToSidebar({ type: 'LOCKED_TAB_CLOSED' });
  }
  // The tab Charly left to an agent is gone: Charly goes back to its usual behaviour.
  if (tabId === releasedAgentTabId) forgetAgentTabRelease();
});

// DEL-2348: forget that Charly left a tab to an agent (session reset, sign-out).
function forgetAgentTabRelease() {
  leftTabToAgent = false;
  releasedAgentTabId = null;
}

// DEL-2348: when « Limova » takes the tab Charly is on, Charly lets go of it, so the
// two never drive the same tab; Charly follows the next tab the person opens.
let leftTabToAgent = false;
let releasedAgentTabId = null;

// DEL-2348: a tab in the « Limova » agent's group is the agent's; no Charly entry point
// (text, voice, page opening, handoff) picks it.
async function isAgentDrivenTab(tabId) {
  return Boolean(tabId) && await teamService.isAgentTab(tabId).catch(() => false);
}
function releaseAgentTab(tabId) {
  if (!tabId || tabId !== sessionState.lockedTabId) return;
  hideAgentPresence(tabId);
  sendContentMessage(tabId, { type: 'SESSION_STATE', active: false }).catch(() => {});
  sessionState.lockedTabId = null;
  leftTabToAgent = true;
  releasedAgentTabId = tabId;
  scheduleSave();
  Logger.event('tabs', 'ASSISTANT_RELEASED_AGENT_TAB', {});
}

function lockTab(tabId, { activateAssistant = true } = {}) {
  sessionState.lockedTabId = tabId;
  forgetAgentTabRelease();
  if (activateAssistant) sessionState.isActive = true;
  sendContentMessage(tabId, { type: 'SESSION_STATE', active: sessionState.isActive }).catch(() => {});
  scheduleSave();
  Logger.log('background', `Tab locked: ${tabId}`);
}

// ============================================================================
// Message Handler
// ============================================================================

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!isTrustedMessageSource(request, sender)) {
    Logger.warn('background', 'Rejected message from an untrusted source', {
      type: request?.type || 'unknown',
      senderId: sender?.id || 'missing',
      senderUrl: privacySafeUrl(sender?.url || sender?.tab?.url) || 'missing'
    });
    sendResponse({ error: 'Unauthorized message source' });
    return false;
  }
  handleMessage(request, sender).then(sendResponse).catch(err => {
    const code = errorCodeOf(err, 'MESSAGE_HANDLER_FAILED');
    if (!isCancellation(err)) Logger.error('background', 'Message handler error', err, code);
    sendResponse({ ok: false, error: userFacingErrorMessage(err, code), code,
      ...(safeFailureReason(err?.failureReason) ? { failureReason: err.failureReason } : {}) });
  });
  return true;
});

const CONTENT_SCRIPT_MESSAGE_TYPES = new Set([
  'GET_SESSION_STATE', 'MODAL_DETECTED', 'TRAINING_EVENT', 'LIMOVA_PROFILE', 'USER_PAGE_INTERACTION', 'STOP_AGENT'
]);
// Other sites run the same page driver, but only these messages are accepted
// from them: profile, training and modal analysis stay bound to Limova.
const EXTERNAL_SITE_MESSAGE_TYPES = new Set(['USER_PAGE_INTERACTION', 'STOP_AGENT', 'GET_SESSION_STATE']);

function isTrustedMessageSource(request, sender) {
  if (!request || typeof request.type !== 'string') return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;

  const extensionRoot = chrome.runtime.getURL('');
  if (typeof sender.url === 'string' && sender.url.startsWith(extensionRoot)) return true;

  const pageUrl = sender.tab?.url || sender.url;
  if (!CONTENT_SCRIPT_MESSAGE_TYPES.has(request.type)) return false;
  if (isLimovaUrl(pageUrl)) return true;
  return EXTERNAL_SITE_MESSAGE_TYPES.has(request.type) && isExternalSiteUrl(pageUrl);
}

async function handleMessage(request, sender) {
  await initializationPromise;
  if (isTeamMessage(request.type)) return teamService.handleMessage(request, sender);
  if (request.taskRevision !== undefined && request.taskRevision !== voiceTaskRevision) return cancelledOperation();
  if (request.policyRevision !== undefined && request.policyRevision !== actionPolicyRevision && [
    'VOICE_ACTION_REQUEST', 'VOICE_CONTROL_STATE_REQUEST', 'VOICE_SELECT_CONTROL_REQUEST', 'VOICE_TEXT_INPUT_REQUEST',
    'VOICE_SCROLL_REQUEST', 'VOICE_DISMISS_POPUP_REQUEST', 'VOICE_OPEN_PAGE', 'VOICE_CREATE_IN_LIMOVA'
  ].includes(request.type)) return changedActionPolicy();
  if (trainingState.active && [
    'USER_MESSAGE', 'ANALYZE_PAGE', 'TAKE_SCREENSHOT', 'NEXT_STEP',
    'VOICE_ACTION_REQUEST', 'VOICE_CONTROL_STATE_REQUEST', 'VOICE_SELECT_CONTROL_REQUEST', 'VOICE_TEXT_INPUT_REQUEST', 'VOICE_SCROLL_REQUEST', 'VOICE_KB_SEARCH',
    'CONFIRM_ACTION'
  ].includes(request.type)) {
    return { ok: false, trainingMode: true, error: 'Mode formateur actif : Charly observe sans agir.' };
  }
  switch (request.type) {
    case 'USER_MESSAGE':
      return handleUserMessage(request.text);

    case 'ANALYZE_PAGE':
    case 'TAKE_SCREENSHOT': // Backward compatibility with 2.1.x sidebar sessions.
      return handleTakeScreenshot();

    case 'NEXT_STEP':
      return handleNextStep();

    case 'MODAL_DETECTED':
      return handleModalDetected(sender, request.modal || {});

    case 'USER_PAGE_INTERACTION':
      return handleUserPageInteraction(request.interaction || {}, sender);

    case 'GET_STATE':
      return {
        conversationHistory: sessionState.conversationHistory,
        isActive: sessionState.isActive,
        onboardingPlan: sessionState.onboardingPlan,
        training: trainingState.active ? trainingState.session : null,
        evaluation: evaluationState.active ? { run: evaluationState.run, testCase: evaluationState.testCase, content: evaluationState.content } : null,
        extensionVersion: chrome.runtime.getManifest().version,
        auth: await getCharlyAuthState(false),
        copilot: await getCopilotBootstrap(false).catch(() => ({ available: false, enabled: false })),
        usageAnalytics: analytics.isEnabled(),
        capabilities: { training: true, realEvaluation: true, longTrainingRecording: true, domPopups: true, externalPopupLifecycle: true, charlyOtp: true }
      };

    case 'AUTH_GET_STATE':
      return getCharlyAuthState(request.validate === true);

    case 'AUTH_REQUEST_OTP':
      return requestCharlyOtp(request.email);

    case 'AUTH_VERIFY_OTP':
      return verifyCharlyOtp(request.challenge, request.code);

    case 'AUTH_LOGOUT':
      analytics.track('signed_out');
      await clearCharlyAuthSession(false);
      await chrome.storage.local.remove(USER_FIRST_NAME_KEY).catch(() => {});
      handleResetSession();
      await analytics.reset();
      syncUninstallUrl();
      return { ok: true, authenticated: false };

    case 'LIMOVA_PROFILE':
      return syncLimovaProfile(request.profile);

    case 'GET_SESSION_STATE':
      return { active: sessionState.isActive, training: trainingState.active };

    case 'GET_SETTINGS':
      return { hasApiKey: true, autonomyMode };

    case 'GET_ACTION_POLICY':
      return { ok: true, policy: currentActionPolicy() };

    case 'SET_AUTONOMY_MODE':
      if (!AUTONOMY_MODES.has(request.mode)) return { ok: false, error: 'Niveau d’autonomie invalide.' };
      autonomyMode = request.mode;
      const policy = await publishActionPolicy();
      await chrome.storage.local.set({ [AUTONOMY_KEY]: autonomyMode });
      Logger.event('settings', 'AUTONOMY_MODE_CHANGED', { mode: autonomyMode });
      broadcastToSidebar({ type: 'AUTONOMY_MODE_CHANGED', mode: autonomyMode, policy });
      return { ok: true, autonomyMode }; // Keys are on the proxy server

    case 'SAVE_SETTINGS':
      return { ok: true }; // Keys are managed server-side now

    case 'GET_LOGS':
    case 'RUN_DIAGNOSTICS':
      return runDiagnostics(request.client || {});

    case 'DIAGNOSTIC_EVENT':
      return recordClientDiagnostic(request);

    case 'RESET_SESSION':
      analytics.track('conversation_reset', { history_length: sessionState.conversationHistory.length });
      return handleResetSession();

    case 'STOP_AGENT':
      return stopAgent();

    case 'HANDOFF_TO_LIMOVA':
      analytics.track('handoff_to_limova', { channel: 'text' });
      return handoffToLimova(request.text);

    case 'SWITCH_TO_LOCKED_TAB':
      if (sessionState.lockedTabId) {
        await chrome.tabs.update(sessionState.lockedTabId, { active: true });
      }
      return { ok: true };

    case 'DISMISS_ONBOARDING':
      if (sessionState.onboardingPlan) {
        analytics.track('onboarding_dismissed', {
          step_index: sessionState.onboardingPlan.activeIndex,
          total_steps: sessionState.onboardingPlan.steps.length
        });
      }
      sessionState.onboardingPlan = null;
      await chrome.storage.local.set({ limova_onboarding_dismissed: true });
      scheduleSave();
      Logger.log('background', 'Onboarding dismissed by user');
      return { ok: true };

    case 'SET_LANG':
      if (request.lang) {
        currentLang = request.lang;
        Logger.log('background', `Language switched to: ${currentLang}`);
      }
      return { ok: true };

    case 'AI_PROCESSING_CONSENT':
      await chrome.storage.local.set({ [AI_CONSENT_KEY]: !!request.granted });
      analytics.track('ai_consent_decided', { granted: !!request.granted });
      return { ok: true };

    case 'GET_PRIVACY_STATE': {
      const state = await chrome.storage.local.get(AI_CONSENT_KEY);
      const memory = await getCopilotBootstrap(false).catch(() => null);
      return {
        aiProcessing: state[AI_CONSENT_KEY] === true,
        aiProcessingDecided: state[AI_CONSENT_KEY] !== undefined,
        memoryEnabled: memory?.enabled !== false,
        memoryAvailable: memory?.available === true,
        usageAnalytics: analytics.isEnabled()
      };
    }

    case 'SET_USAGE_ANALYTICS': {
      const enabled = await analytics.setEnabled(request.enabled === true);
      await syncUninstallUrl();
      return { ok: true, enabled };
    }

    case 'TRACK_EVENT':
      return trackSidebarEvent(String(request.event || ''), request.properties || {});

    case 'SET_MEMORY_PREFERENCE':
      return trackedResult(setCopilotMemoryPreference(request.enabled === true), 'memory_preference_changed', { enabled: request.enabled === true });

    case 'EXPORT_COPILOT_DATA':
      return trackedResult(exportCopilotData(), 'copilot_data_exported');

    case 'DELETE_COPILOT_DATA':
      return trackedResult(deleteCopilotData(), 'copilot_data_deleted');

    case 'CONFIRM_ACTION':
      analytics.track('action_confirmation', { decision: 'confirmed', risk: pendingActions.get(request.actionId)?.risk });
      return confirmPendingAction(request.actionId);

    case 'CANCEL_ACTION':
      analytics.track('action_confirmation', { decision: 'cancelled', risk: pendingActions.get(request.actionId)?.risk });
      return cancelPendingAction(request.actionId);

    case 'VOICE_PERMISSION_TAB_OPENED': {
      if (!Number.isInteger(request.tabId)) return { ok: false };
      const tab = await chrome.tabs.get(request.tabId).catch(() => null);
      if (!tab || (voiceContextWindowId != null && tab.windowId !== voiceContextWindowId)) return { ok: false };
      voicePermissionTabId = tab.id;
      await saveVoiceRuntime();
      return { ok: true };
    }

    case 'GET_VOICE_PAGE_CONTEXT':
    case 'GET_LOCAL_VOICE_PAGE_CONTEXT': // Compatibility with the local lab.
      return prepareVoicePageContext(request);

    case 'GET_LIVE_SESSION':
      return getLiveToken({ ...(request.context || {}), sdp: request.sdp });

    case 'GET_LIVE_TOKEN':
      return getLiveToken(request.context || {});

    case 'VOICE_CONTEXT_REQUEST':
      return runEvaluatedVoiceTool(
        ['inspect_current_page', 'verify_expected_result', 'capture_current_view'].includes(request.toolName)
          ? request.toolName
          : 'inspect_current_page',
        '',
        () => request.toolName === 'verify_expected_result'
          ? verifyVoiceResult(request.conditions)
          : getFreshVoiceContext(null, { capture: request.capture === true, operation: captureVoiceOperation() })
      );

    case 'VOICE_TASK_BEGIN':
    case 'VOICE_TASK_UPDATE':
      if (request.type === 'VOICE_TASK_UPDATE' && (!Number.isSafeInteger(request.revision) || request.revision <= voiceTaskRevision)) return { ok: false };
      clearPendingActions();
      voiceTaskRevision = request.type === 'VOICE_TASK_BEGIN' ? voiceTaskRevision + 1 : request.revision;
      voiceTaskInstruction = '';
      if (request.continuation !== true) voiceTaskHasWrittenFields = false;
      voiceTaskProgress = { phase: request.type === 'VOICE_TASK_BEGIN' ? 'not_started' : 'listening', stepCount: 0 };
      await saveVoiceRuntime();
      for (const tabId of [...presenceTabs]) hideAgentPresence(tabId, { stop: true });
      if (sessionState.lockedTabId) await chrome.tabs.sendMessage(sessionState.lockedTabId, { type: 'VOICE_TASK_REVISION', revision: voiceTaskRevision }).catch(() => {});
      Logger.event('voice', 'VOICE_TASK_UPDATED', { revision: voiceTaskRevision });
      return { ok: true, revision: voiceTaskRevision };

    case 'VOICE_TASK_PROGRESS':
      if (request.taskRevision !== voiceTaskRevision) return cancelledOperation();
      if (!['executing', 'continuing', 'verified', 'needs_attention', 'cancelled'].includes(request.phase)) return { ok: false };
      voiceTaskProgress = { phase: request.phase, stepCount: Math.max(0, Math.min(100, Number(request.stepCount) || 0)) };
      await saveVoiceRuntime();
      return { ok: true };

    case 'VOICE_CONTROL_STATE_REQUEST':
      return runEvaluatedVoiceTool('set_control_state', request.targetLabel, () =>
        setVoiceControlState(request.elementId, request.checked, request.contextVersion, request.targetLabel)
      );

    case 'VOICE_SELECT_CONTROL_REQUEST':
      return runEvaluatedVoiceTool('select_control', request.targetLabel, () =>
        selectVoiceControl(request.targetLabel, request.checked)
      );

    case 'LOCAL_VOICE_TRANSCRIPT':
      return storeVoiceUtterance(request);

    case 'VOICE_TRANSCRIPT': {
      if (request.utteranceId) return storeVoiceUtterance(request);
      const role = request.role === 'assistant' ? 'assistant' : 'user';
      countVoiceAnalytics(role === 'assistant' ? 'assistantTurns' : 'userTurns');
      analytics.track('voice_turn', { role });
      return storeVoiceTranscript(request.role, request.text);
    }

    case 'VOICE_ACTION_REQUEST':
      return runEvaluatedVoiceTool(
        ['click_element', 'navigate_internal'].includes(request.toolName) ? request.toolName : 'click_element',
        request.targetLabel,
        () =>
        proposeVoiceAction(request.elementId, request.contextVersion, {
          explicitRequest: request.explicitRequest === true,
          targetLabel: request.targetLabel
        })
      );

    case 'VOICE_TEXT_INPUT_REQUEST':
      return runEvaluatedVoiceTool('fill_field', request.targetLabel, () =>
        typeVoiceText(request.elementId, request.text, request.contextVersion, request.targetLabel)
      );

    case 'VOICE_DISMISS_POPUP_REQUEST':
      return runEvaluatedVoiceTool('dismiss_popup', '', () => dismissVoicePopup(request.contextVersion));

    case 'VOICE_SCROLL_REQUEST':
      return runEvaluatedVoiceTool('scroll_page', '', () =>
        scrollVoicePage(request.direction, request.amount, request.elementId, request.contextVersion)
      );

    case 'VOICE_OPEN_PAGE': {
      const link = classifyLink(request.url);
      if (link) analytics.track('link_clicked', { ...link, placement: 'voice' });
      return runEvaluatedVoiceTool('open_page', request.url, () =>
        openPageForUser(request.url, { newTab: request.newTab === true })
      );
    }

    case 'VOICE_CREATE_IN_LIMOVA':
      analytics.track('handoff_to_limova', { channel: 'voice' });
      return runEvaluatedVoiceTool('create_in_limova', '', () => createInLimovaByVoice(request.request));

    case 'VOICE_KB_SEARCH':
      return runEvaluatedVoiceTool('search_knowledge_base', '', () => searchVoiceKnowledge(request.query));

    case 'VOICE_SESSION_STATE':
      if (request.active !== true || !voiceSessionActive) {
        voiceSessionGeneration += 1;
        if (request.active !== true) {
          clearPendingActions();
          voiceTaskInstruction = '';
          voiceTaskHasWrittenFields = false;
          voiceContextWindowId = null;
          voiceContextTabId = null;
          voicePermissionTabId = null;
        }
        for (const controller of voiceTokenControllers) controller.abort();
      }
      // Ending the conversation also stops a Limova message Charly is still writing.
      if (request.active !== true && voiceSessionActive) {
        for (const tabId of [...presenceTabs]) hideAgentPresence(tabId, { stop: true });
      }
      trackVoiceSessionState(request.active === true, String(request.reason || ''));
      voiceSessionActive = request.active === true;
      if (voiceSessionActive && activeAbortController) activeAbortController.abort();
      if (sessionState.lockedTabId) {
        sendContentMessage(sessionState.lockedTabId, {
          type: 'SESSION_STATE',
          active: sessionState.isActive || voiceSessionActive
        }).catch(() => {});
      }
      Logger.event('voice', voiceSessionActive ? 'VOICE_SESSION_MARKED_ACTIVE' : 'VOICE_SESSION_MARKED_INACTIVE');
      await saveVoiceRuntime(!voiceSessionActive);
      return { ok: true };

    case 'START_TRAINING':
      return trackedResult(startTraining(request.token), 'training_started', { internal_tool: true });

    case 'STOP_TRAINING':
      return trackedResult(stopTraining(request.token), 'training_stopped', { internal_tool: true });

    case 'CANCEL_TRAINING':
      return cancelTraining();

    case 'TRAINING_EVENT':
      return handleTrainingEvent(request.event || {}, sender);

    case 'START_EVALUATION':
      return startEvaluation(request.token);

    case 'COMPLETE_EVALUATION':
      analytics.track('evaluation_completed', { internal_tool: true, verdict: request.verdict === 'correct' ? 'correct' : 'problem' });
      return completeEvaluationRun(request.verdict);

    case 'CANCEL_EVALUATION':
      return cancelEvaluation();

    default:
      return { error: 'Unknown message type' };
  }
}

// Tracks `event` only when the wrapped operation reports success.
async function trackedResult(operation, event, properties = {}) {
  const result = await operation;
  if (result?.ok) analytics.track(event, properties);
  return result;
}

function recordClientDiagnostic(request) {
  const component = ['voice', 'sidebar', 'permission_page'].includes(request.component)
    ? request.component
    : 'extension_page';
  const code = String(request.code || 'CLIENT_EVENT').toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 80);
  const data = request.data || null;
  const expectedRefusal = code === 'VOICE_TEXT_INPUT_FAILED' && [
    'sensitive_field', 'ambiguous_field', 'unsupported_field_type', 'missing_text', 'field_length_limit'
  ].includes(data?.failureCode);
  const errorCode = !expectedRefusal && /(?:^|_)(?:FAILED|ERROR|TIMEOUT|DENIED|BLOCKED|UNAVAILABLE|INVALID)$/.test(code);
  const warningCode = /(?:^|_)(?:DISMISSED|RETRY|RECOVERY_SCHEDULED|MISMATCH)$/.test(code)
    || (code === 'LIVE_WS_CLOSED' && data?.clean === false);
  Logger.record(
    errorCode ? 'ERROR' : warningCode || expectedRefusal ? 'WARN' : 'INFO',
    component,
    code,
    code,
    data,
    request.operationId || null
  );
  return { ok: true };
}

async function startTraining(rawToken) {
  const token = String(rawToken || '').trim();
  if (token.length < 24) return { ok: false, error: 'Code d’entraînement invalide.' };
  if (evaluationState.active) return { ok: false, error: 'Termine d’abord le test en conditions réelles.' };
  const tab = await getActiveLimovaTab();
  if (!tab?.id) return { ok: false, error: 'Ouvre Limova avant de démarrer la démonstration.' };
  let response;
  try {
    response = await fetch(`${TRAINING_API_URL}/connect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  } catch (error) {
    Logger.warn('training', 'TRAINING_CONNECTION_FAILED', { error: error?.name || 'network' });
    return { ok: false, error: 'Le Studio est momentanément inaccessible. Réessaie dans quelques instants.' };
  }
  const session = await response.json().catch(() => ({}));
  if (!response.ok) return { ok: false, error: session.error || 'Démonstration introuvable.' };
  if (session.recordingReady) {
    const completed = await fetch(`${TRAINING_API_URL}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    }).catch(() => null);
    if (!completed?.ok) return { ok: false, error: 'La vidéo précédente est disponible dans le Studio. Finalise-la depuis la fiche du tutoriel.' };
    Logger.event('training', 'TRAINING_RECOVERED_ON_CONNECT', { sessionId: session.id });
    return { ok: true, recovered: true, session };
  }
  if (activeAbortController) activeAbortController.abort();
  sessionState.isActive = false;
  lastUserMessage = '';
  clearPendingActions();
  trainingEventQueue = Promise.resolve();
  pendingTrainingOutcomeTasks.clear();
  recentTrainingContextEvents.clear();
  trainingState = { active: true, stopping: false, token, session };
  await persistTrainingState();
  try {
    lockTab(tab.id, { activateAssistant: false });
    await sendContentMessage(tab.id, { type: 'SESSION_STATE', active: false }).catch(() => {});
    await sendContentMessage(tab.id, { type: 'TRAINING_STATE', active: true });
    const context = await getPageContext(tab.id).catch(() => '');
    await recordTrainingEvent({ kind: 'navigation', path: privacySafeUrl(tab.url), label: `Départ · ${session.title}`, payload: { context: context.slice(0, 8000) } });
    await recordTrainingContext(context, tab.url);
  } catch (error) {
    Logger.warn('training', 'TRAINING_START_ROLLBACK', { sessionId: session.id, error: error?.name || 'unknown' });
    await cancelTraining();
    return { ok: false, error: 'La page Limova n’a pas pu être préparée. L’essai a été archivé proprement : recommence depuis le Studio.' };
  }
  Logger.event('training', 'TRAINING_STARTED', { sessionId: session.id, agentKey: session.agentKey });
  broadcastToSidebar({ type: 'TRAINING_STATUS', active: true, session });
  return { ok: true, session };
}

async function recordTrainingContext(context, url) {
  if (!context) return;
  const path = privacySafeUrl(url) || '/';
  await recordTrainingEvent({ kind: 'page_context', path, label: 'Structure de page observée', payload: { context: context.slice(0, 8000) } });
  const network = context.match(/\[network\][\s\S]*?(?=\n\[[^\]]+\]|$)/)?.[0];
  if (network) await recordTrainingEvent({ kind: 'network', path, label: 'Requêtes techniques observées', payload: { summary: network.slice(0, 8000) } });
}

async function getPageNetworkTrace(tabId, since = 0) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (minimumTimestamp) => (window.__limova_network_events || [])
        .filter(event => Number(event.timestamp) >= minimumTimestamp)
        .slice(-20),
      args: [Number(since) || 0]
    });
    return Array.isArray(results?.[0]?.result) ? results[0].result : [];
  } catch (_) {
    return [];
  }
}

function scheduleTrainingOutcome(rawEvent, tabId) {
  if (!tabId || rawEvent.kind !== 'click') return;
  const payload = rawEvent.payload && typeof rawEvent.payload === 'object' ? rawEvent.payload : {};
  const task = new Promise(resolve => setTimeout(resolve, 700)).then(async () => {
    if (!trainingState.active) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || !isLimovaUrl(tab.url)) return;
    const [context, network] = await Promise.all([
      getPageContext(tabId).catch(() => ''),
      getPageNetworkTrace(tabId, Number(payload.capturedAt) || Date.now() - 2_000),
    ]);
    const networkSummary = network.map(event => {
      const status = Number(event.status) ? ` status:${Number(event.status)}` : '';
      return `${String(event.method || 'GET').slice(0, 10)} ${String(event.target || '').slice(0, 300)}${status} ${Math.max(0, Number(event.durationMs) || 0)}ms`;
    }).join('\n').slice(0, 8_000);
    await recordTrainingEvent({
      kind: 'page_context',
      path: privacySafeUrl(tab.url),
      label: `Résultat après clic · ${String(rawEvent.label || 'Contrôle').slice(0, 220)}`,
      payload: {
        phase: 'after_click',
        gestureId: String(payload.gestureId || '').slice(0, 100),
        actionLabel: String(rawEvent.label || '').slice(0, 240),
        context: context.slice(0, 8_000),
        networkSummary,
      }
    });
  }).catch(error => Logger.warn('training', 'Post-click outcome capture failed', { error: error?.name || 'unknown' }));
  pendingTrainingOutcomeTasks.add(task);
  task.finally(() => pendingTrainingOutcomeTasks.delete(task));
}

async function handleTrainingEvent(rawEvent, sender) {
  const result = await recordTrainingEvent(rawEvent);
  if (result?.ok && rawEvent?.kind === 'click') scheduleTrainingOutcome(rawEvent, sender?.tab?.id || sessionState.lockedTabId);
  return result;
}

async function recordTrainingEvent(rawEvent) {
  if (!trainingState.active || trainingState.stopping || !trainingState.token) return { ok: false, error: 'Aucun entraînement actif.' };
  const event = productionLimovaPayload({ kind: String(rawEvent.kind || ''), path: privacySafeUrl(rawEvent.path || sessionState.lastUrl || '') || '/', label: String(rawEvent.label || '').slice(0, 500), payload: rawEvent.payload && typeof rawEvent.payload === 'object' ? rawEvent.payload : {} });
  if (['page_context', 'network'].includes(event.kind)
    && !/^Fenêtre d’autorisation externe/.test(event.label)) {
    const signature = `${event.kind}|${event.path}|${event.label}`;
    const previousAt = recentTrainingContextEvents.get(signature) || 0;
    if (Date.now() - previousAt < 3_000) return { ok: true, deduplicated: true };
    recentTrainingContextEvents.set(signature, Date.now());
  }
  const token = trainingState.token;
  const queued = trainingEventQueue.then(async () => {
    const response = await fetch(`${TRAINING_API_URL}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(event) });
    if (!response.ok) Logger.warn('training', 'TRAINING_EVENT_REJECTED', { kind: event.kind, status: response.status });
    return { ok: response.ok };
  });
  trainingEventQueue = queued.then(() => undefined, () => undefined);
  return queued;
}

async function stopTraining(rawToken) {
  const token = trainingState.token || String(rawToken || '').trim();
  if (token.length < 24) return { ok: false, error: 'Code de démonstration indisponible.' };
  if (trainingState.active && sessionState.lockedTabId) {
    await sendContentMessage(sessionState.lockedTabId, { type: 'TRAINING_STATE', active: false }).catch(() => {});
  }
  if (trainingState.active) {
    await Promise.allSettled([...pendingTrainingOutcomeTasks]);
    trainingState.stopping = true;
    await trainingEventQueue;
  }
  let response;
  try {
    response = await fetch(`${TRAINING_API_URL}/complete`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  } catch (error) {
    trainingState.stopping = false;
    await persistTrainingState();
    Logger.warn('training', 'TRAINING_COMPLETION_RETRY_REQUIRED', { error: error?.name || 'network' });
    return { ok: false, error: 'Le Studio est momentanément inaccessible. Réessaie la finalisation.' };
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    trainingState.stopping = false;
    await persistTrainingState();
    Logger.event('training', 'TRAINING_COMPLETION_FAILED', { sessionId: trainingState.session?.id || null, status: response.status });
    return { ok: false, error: payload.error || 'La démonstration n’a pas pu être terminée.' };
  }
  Logger.event('training', 'TRAINING_COMPLETED', { sessionId: trainingState.session?.id || payload.id || null });
  trainingState = { active: false, stopping: false, token: null, session: null };
  await persistTrainingState();
  broadcastToSidebar({ type: 'TRAINING_STATUS', active: false, completed: true });
  return { ok: true };
}

async function cancelTraining() {
  const token = trainingState.token;
  if (sessionState.lockedTabId) {
    await sendContentMessage(sessionState.lockedTabId, { type: 'TRAINING_STATE', active: false }).catch(() => {});
  }
  const sessionId = trainingState.session?.id || null;
  const lockedTrainingTabId = trainingState.active ? sessionState.lockedTabId : null;
  trainingState = { active: false, stopping: false, token: null, session: null };
  if (lockedTrainingTabId) {
    sessionState.lockedTabId = null;
    scheduleSave();
  }
  await persistTrainingState();
  trainingEventQueue = Promise.resolve();
  pendingTrainingOutcomeTasks.clear();
  recentTrainingContextEvents.clear();
  let serverResult = null;
  if (token) {
    // Best effort, but awaited: the MV3 worker must stay alive long enough to
    // tell the Studio that this capture cannot be resumed. An already uploaded
    // recording remains recoverable server-side.
    const response = await fetch(`${TRAINING_API_URL}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    }).catch(error => Logger.warn('training', 'TRAINING_CANCELLATION_SYNC_FAILED', {
      error: error?.name || 'network'
    }));
    if (response?.ok) serverResult = await response.json().catch(() => null);
  }
  broadcastToSidebar({ type: 'TRAINING_STATUS', active: false, cancelled: true });
  Logger.event('training', 'TRAINING_CANCELLED_LOCALLY', { sessionId });
  return { ok: true, recovered: serverResult?.recovered === true, status: serverResult?.status || null };
}

async function evaluationFetch(path, options = {}) {
  if (!evaluationState.token && !options.token) return null;
  const token = options.token || evaluationState.token;
  return fetch(`${EVALUATION_API_URL}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(options.body || {})
  });
}

async function startEvaluation(rawToken) {
  const token = String(rawToken || '').trim();
  if (token.length < 24) return { ok: false, error: 'Code de test invalide.' };
  if (trainingState.active) return { ok: false, error: 'Termine d’abord la démonstration en cours.' };
  if (evaluationState.active) return { ok: false, error: 'Un test est déjà en cours. Termine-le avant d’en lancer un autre.' };
  const tab = await getActiveLimovaTab();
  if (!tab?.id) return { ok: false, error: 'Ouvre Limova avant de lancer le test.' };
  const response = await evaluationFetch('connect', { token, body: { extensionVersion: chrome.runtime.getManifest().version } });
  const data = await response?.json().catch(() => ({}));
  if (!response?.ok) return { ok: false, error: data?.error || 'Test introuvable ou expiré.' };
  if (activeAbortController) activeAbortController.abort();
  evaluationState = { active: true, token, run: data.run, testCase: data.case, content: { id: data.content?.id, title: data.content?.title, versionId: data.content?.versionId } };
  sessionState.conversationHistory = [];
  sessionState.remoteSessionId = null;
  sessionState.isActive = true;
  lockTab(tab.id, { activateAssistant: true });
  await chrome.storage.session.set({ charly_evaluation_active: { token, run: data.run, testCase: data.case, content: evaluationState.content } });
  scheduleSave();
  Logger.event('evaluation', 'REAL_EVALUATION_STARTED', { runId: data.run?.id || null, caseKind: data.case?.kind || null });
  return { ok: true, run: data.run, testCase: data.case, content: evaluationState.content };
}

async function recordEvaluationEvent(event) {
  if (!evaluationState.active || !evaluationState.token) return;
  await evaluationFetch('events', { body: productionLimovaPayload(event) }).catch(() => null);
}

async function runEvaluatedVoiceTool(toolName, targetLabel, operation) {
  const attemptId = crypto.randomUUID();
  const startedAt = Date.now();
  const correlation = { attempt_id: attemptId, task_revision: voiceTaskRevision,
    ...(voiceAnalytics?.id ? { voice_session_id: voiceAnalytics.id } : {}) };
  analytics.track('tool_attempt_started', { tool: toolName, channel: 'voice', ...correlation });
  let result;
  try { result = await operation(); }
  catch (error) {
    analytics.track('tool_executed', { tool: toolName, channel: 'voice', status: isCancellation(error) ? 'cancelled' : 'failed',
      duration_ms: Date.now() - startedAt, ...correlation,
      ...(safeFailureReason(error?.failureReason) ? { failure_reason: safeFailureReason(error.failureReason) } : {}) });
    throw error;
  }
  if (result?.cancelled) {
    analytics.track('tool_executed', { tool: toolName, channel: 'voice', status: 'cancelled', duration_ms: Date.now() - startedAt, ...correlation });
    return result;
  }
  if (result?.ok && voiceSessionActive && lastUserTurn?.source === 'voice' && Date.now() - lastUserTurn.createdAt <= ACTION_INTENT_MAX_AGE_MS) lastUserTurn.createdAt = Date.now();
  const status = result?.retryWithFreshContext === true
    ? 'not_found'
    : result?.status === 'not_found'
      ? 'not_found'
    : result?.status === 'unexpected'
      ? 'unexpected'
      : result?.ok
        ? 'ok'
        : result?.clarificationRequired
          ? 'ambiguous'
          : 'blocked';
  countVoiceAnalytics('toolsUsed');
  const failureReason = safeFailureReason(result?.failureCode);
  analytics.track('tool_executed', {
    tool: toolName, status, channel: 'voice',
    duration_ms: Date.now() - startedAt, ...correlation,
    ...(failureReason ? { failure_reason: failureReason } : {}),
    ...(result?.retryWithFreshContext ? { recovery_requested: true } : {})
  });
  if (evaluationState.active) {
    await recordEvaluationEvent({
      kind: 'tool_result',
      toolName,
      status,
      path: sessionState.lastUrl || '',
      targetLabel: String(targetLabel || '').slice(0, 300),
      contextVersion: Number(result?.contextVersion || pageContextVersion || 0)
    });
  }
  return result;
}

async function completeEvaluationRun(verdict) {
  if (!evaluationState.active || !['correct', 'problem'].includes(verdict)) return { ok: false, error: 'Aucun test actif.' };
  const response = await evaluationFetch('complete', { body: { verdict } });
  const data = await response?.json().catch(() => ({}));
  if (!response?.ok) return { ok: false, error: data?.error || 'Le résultat n’a pas pu être transmis.' };
  Logger.event('evaluation', data.run?.status === 'passed' ? 'REAL_EVALUATION_PASSED' : 'REAL_EVALUATION_FAILED', { runId: evaluationState.run?.id || null, score: data.run?.score ?? null });
  evaluationState = { active: false, token: null, run: null, testCase: null, content: null };
  await chrome.storage.session.remove('charly_evaluation_active');
  sessionState.conversationHistory = [];
  sessionState.remoteSessionId = null;
  scheduleSave();
  return { ok: true, run: data.run, suite: data.suite };
}

async function cancelEvaluation() {
  evaluationState = { active: false, token: null, run: null, testCase: null, content: null };
  await chrome.storage.session.remove('charly_evaluation_active');
  sessionState.conversationHistory = [];
  sessionState.remoteSessionId = null;
  scheduleSave();
  return { ok: true };
}

function summarizeRecentOperationalIssues(logs, now = Date.now(), windowMs = 15 * 60_000) {
  const recent = (Array.isArray(logs) ? logs : []).filter(entry => {
    const timestamp = Date.parse(entry?.timestamp || '');
    return Number.isFinite(timestamp) && timestamp <= now && now - timestamp <= windowMs;
  });
  const blockedCodes = new Set([
    'ACTION_SENSITIVE_BLOCKED',
    'ACTION_INTENT_MISMATCH',
    'ACTION_CONTEXT_CHANGED',
    'ACTION_EXECUTION_FAILED',
    'ACTION_EFFECT_UNVERIFIED',
    'TEXT_INPUT_TARGET_REJECTED',
    'TEXT_INPUT_RECOVERY_EXHAUSTED'
  ]);
  const blockedActions = recent.filter(entry => entry.component === 'action' && blockedCodes.has(entry.code));
  const popupOpened = recent.filter(entry => entry.code === 'EXTERNAL_AUTH_POPUP_OPENED');
  const popupClosed = recent.filter(entry => entry.code === 'EXTERNAL_AUTH_POPUP_CLOSED');
  const maxPopupCount = popupClosed.reduce((maximum, entry) => Math.max(maximum, Number(entry?.data?.popupCount || 0)), 0);
  const popupFlowStuck = Boolean(externalPopupFlow
    && now - Number(externalPopupFlow.openedAt || now) > 15_000);
  return {
    blockedActionCount: blockedActions.length,
    blockedActionCodes: [...new Set(blockedActions.map(entry => entry.code))],
    popupOpenedCount: popupOpened.length,
    popupClosedCount: popupClosed.length,
    maxPopupCount,
    popupFlowStuck,
    popupChurn: popupFlowStuck || maxPopupCount >= 2 || popupClosed.length >= 2 || popupOpened.length >= 3
  };
}

async function runDiagnostics(client = {}) {
  const incidentId = Logger.createOperationId('incident');
  const checks = [];
  const addCheck = (name, status, detail, code) => {
    checks.push({ name, status, detail, code });
    Logger.event('diagnostics', code, { status, detail }, incidentId);
  };

  addCheck(
    'extension',
    'ok',
    `Version ${chrome.runtime.getManifest().version}, service worker actif`,
    'DIAGNOSTIC_EXTENSION_OK'
  );

  try {
    await chrome.storage.session.set({ limova_diagnostic_probe: Date.now() });
    await chrome.storage.session.remove('limova_diagnostic_probe');
    addCheck('diagnosticStorage', 'ok', 'Journal de session disponible', 'DIAGNOSTIC_STORAGE_OK');
  } catch (error) {
    addCheck('diagnosticStorage', 'error', 'Journal de session indisponible', 'DIAGNOSTIC_STORAGE_FAILED');
    Logger.error('diagnostics', 'Diagnostic storage probe failed', error, 'DIAGNOSTIC_STORAGE_FAILED', incidentId);
  }

  const consent = await chrome.storage.local.get(AI_CONSENT_KEY).catch(() => ({}));
  addCheck(
    'aiConsent',
    consent[AI_CONSENT_KEY] === true ? 'ok' : 'info',
    consent[AI_CONSENT_KEY] === true ? 'Traitement IA autorisé' : 'Traitement IA non activé',
    'DIAGNOSTIC_CONSENT_STATE'
  );

  const tab = await getVoiceContextTab().catch(() => null);
  if (!tab?.id) {
    addCheck('activePage', 'error', 'Aucune page web accessible dans la fenêtre de Charly', 'DIAGNOSTIC_PAGE_MISSING');
    addCheck('contentScript', 'info', 'Pilote non vérifiable sans page web accessible', 'DIAGNOSTIC_CONTENT_SCRIPT_UNAVAILABLE');
  } else {
    addCheck('activePage', 'ok', 'Page web active détectée', 'DIAGNOSTIC_PAGE_OK');
    try {
      const pong = await Promise.race([
        sendContentMessage(tab.id, { type: 'DIAGNOSTIC_PING' }),
        new Promise((_, reject) => setTimeout(() => reject(codedError('CONTENT_SCRIPT_TIMEOUT', 'Content script timeout')), 2000))
      ]);
      addCheck(
        'contentScript',
        pong?.ok ? 'ok' : 'error',
        pong?.ok ? `Content script joignable (${pong.documentReadyState || 'ready'})` : 'Réponse content script invalide',
        pong?.ok ? 'DIAGNOSTIC_CONTENT_SCRIPT_OK' : 'DIAGNOSTIC_CONTENT_SCRIPT_INVALID'
      );
    } catch (error) {
      addCheck('contentScript', 'error', 'Content script absent ou non joignable', 'DIAGNOSTIC_CONTENT_SCRIPT_UNREACHABLE');
      Logger.error('diagnostics', 'Content script probe failed', error, 'DIAGNOSTIC_CONTENT_SCRIPT_UNREACHABLE', incidentId);
    }
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const response = await fetch(`${PROXY_URL}/healthz`, { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timeout);
    addCheck(
      'proxy',
      response.ok ? 'ok' : 'error',
      response.ok ? `Proxy joignable (${response.status})` : `Proxy indisponible (${response.status})`,
      response.ok ? 'DIAGNOSTIC_PROXY_OK' : 'DIAGNOSTIC_PROXY_HTTP_ERROR'
    );
  } catch (error) {
    addCheck('proxy', 'error', 'Proxy indisponible ou délai dépassé', 'DIAGNOSTIC_PROXY_UNREACHABLE');
    Logger.error('diagnostics', 'Proxy health probe failed', error, 'DIAGNOSTIC_PROXY_UNREACHABLE', incidentId);
  }

  const micState = ['granted', 'prompt', 'denied'].includes(client.microphonePermission)
    ? client.microphonePermission
    : 'unknown';
  const micStatus = client.mediaDevicesSupported === false || micState === 'denied' ? 'error' : micState === 'granted' ? 'ok' : 'info';
  addCheck(
    'microphone',
    micStatus,
    client.mediaDevicesSupported === false ? 'API microphone indisponible' : `Permission microphone : ${micState}`,
    micStatus === 'error' ? 'DIAGNOSTIC_MICROPHONE_BLOCKED' : 'DIAGNOSTIC_MICROPHONE_STATE'
  );

  const voiceEntries = Logger.getLogs().filter(entry => entry.component === 'voice');
  const latestVoiceSuccess = voiceEntries.findLast(entry => entry.code === 'LIVE_SETUP_COMPLETED');
  const latestVoiceFailure = voiceEntries.findLast(entry => {
    if (entry.code === 'VOICE_REPLY_FALLBACK_SHOWN') return true;
    if (entry.level !== 'ERROR') return false;
    return /^(LIVE_|VOICE_(SESSION|MICROPHONE|PERMISSION|AUDIO|SOCKET|CONNECTION))/.test(String(entry.code || ''));
  });
  const failureIsCurrent = latestVoiceFailure
    && (!latestVoiceSuccess || Date.parse(latestVoiceFailure.timestamp) > Date.parse(latestVoiceSuccess.timestamp))
    && Date.now() - Date.parse(latestVoiceFailure.timestamp) < 30 * 60_000;
  if (failureIsCurrent) {
    addCheck(
      'voice',
      'error',
      latestVoiceFailure.code === 'VOICE_REPLY_FALLBACK_SHOWN'
        ? 'Une réponse vocale récente n’est pas arrivée après deux relances'
        : `Dernière connexion vocale en échec (${latestVoiceFailure.code})`,
      'DIAGNOSTIC_VOICE_RECENT_FAILURE'
    );
  } else if (latestVoiceSuccess) {
    addCheck('voice', 'ok', 'Dernière connexion vocale établie', 'DIAGNOSTIC_VOICE_OK');
  } else {
    addCheck('voice', 'info', 'Aucune connexion vocale récente à évaluer', 'DIAGNOSTIC_VOICE_NOT_TESTED');
  }

  const operationalIssues = summarizeRecentOperationalIssues(Logger.getLogs());
  if (voiceTaskProgress.phase !== 'not_started') {
    addCheck('voiceTask', voiceTaskProgress.phase === 'verified' ? 'ok' : 'info',
      voiceTaskProgress.phase === 'verified' ? 'Dernière condition demandée vérifiée ; objectif global à confirmer dans la conversation'
        : `Résultat de la demande vocale non confirmé (${voiceTaskProgress.phase}, ${voiceTaskProgress.stepCount} étapes)`,
      'DIAGNOSTIC_VOICE_TASK_STATE');
  }
  addCheck(
    'pageActions',
    operationalIssues.blockedActionCount >= 2 ? 'error' : operationalIssues.blockedActionCount === 1 ? 'info' : 'ok',
    operationalIssues.blockedActionCount >= 2
      ? `${operationalIssues.blockedActionCount} actions bloquées ou échouées récemment`
      : operationalIssues.blockedActionCount === 1
        ? 'Une action a été bloquée récemment'
        : 'Aucun blocage d’action récent',
    operationalIssues.blockedActionCount >= 2 ? 'DIAGNOSTIC_ACTIONS_REPEATEDLY_BLOCKED' : 'DIAGNOSTIC_ACTIONS_STATE'
  );
  addCheck(
    'oauthStability',
    operationalIssues.popupChurn ? 'error' : operationalIssues.popupOpenedCount > 0 ? 'info' : 'ok',
    operationalIssues.popupFlowStuck
      ? 'Une fenêtre OAuth semble rester bloquée'
      : operationalIssues.popupChurn
        ? `${operationalIssues.popupOpenedCount} fenêtres OAuth détectées dans ${operationalIssues.popupClosedCount} cycle(s)`
        : operationalIssues.popupOpenedCount > 0
          ? 'Un cycle OAuth récent s’est terminé normalement'
          : 'Aucune instabilité OAuth récente',
    operationalIssues.popupChurn ? 'DIAGNOSTIC_OAUTH_POPUP_CHURN' : 'DIAGNOSTIC_OAUTH_STATE'
  );

  const failing = checks.filter(check => check.status === 'error');
  const probableCause = failing[0]?.detail || null;
  const diagnostic = {
    ok: failing.length === 0,
    status: failing.length === 0 ? 'healthy' : 'degraded',
    incidentId,
    checks,
    probableCause,
    client: Logger._sanitize({
      browser: client.browser || 'unknown',
      language: client.language || 'unknown'
    })
  };
  Logger.event('diagnostics', 'DIAGNOSTIC_COMPLETED', {
    status: diagnostic.status,
    failingChecks: failing.map(check => check.code)
  }, incidentId);
  await Logger.flush();
  return { ...diagnostic, logs: Logger.getLogsAsText(diagnostic) };
}

// ============================================================================
// User Message Handler
// ============================================================================

function rememberUserTurn(text, source = 'text') {
  const message = String(text || '').trim().slice(0, 8_000);
  if (!message) return null;
  if (source === 'text') clearPendingActions();
  userTurnSequence += 1;
  lastUserMessage = message;
  lastUserTurn = {
    id: `user-turn-${userTurnSequence}`,
    message,
    source,
    createdAt: Date.now()
  };
  if (source === 'voice') saveVoiceRuntime();
  return lastUserTurn;
}

// A page change during a written turn is read at once but analysed only once
// the turn has answered, so Charly's own click never cuts her request short.
let textTurnsInFlight = 0;
let pageChangedDuringTurn = null;

async function handleUserMessage(text) {
  textTurnsInFlight += 1;
  try {
    return await runUserMessage(text);
  } finally {
    textTurnsInFlight -= 1;
    if (textTurnsInFlight === 0) analyzePageChangedDuringTurn();
  }
}

function analyzePageChangedDuringTurn() {
  const change = pageChangedDuringTurn;
  pageChangedDuringTurn = null;
  if (!change || change.generation !== sessionGeneration) return;
  handleUrlChange(change.tabId, change.url, { force: true });
}

async function runUserMessage(text) {
  const generation = sessionGeneration;
  text = String(text || '').trim().slice(0, 8_000);
  if (!text) return { ok: false, error: 'Message vide.' };
  const turn = rememberUserTurn(text, 'text');
  await updateConversationRestrictions(text);
  activeAbortController?.abort();
  const isCurrentTurn = () => generation === sessionGeneration && turn === lastUserTurn;
  if (!(await hasAIProcessingConsent())) {
    if (!isCurrentTurn()) return { ok: true };
    broadcastToSidebar({ type: 'CONSENT_REQUIRED' });
    return { ok: false, consentRequired: true };
  }
  const tab = await getActiveAssistedTab();
  if (!isCurrentTurn()) return { ok: true };
  analytics.track('message_sent', {
    channel: 'text',
    history_length: sessionState.conversationHistory.length,
    page_path: tab?.url ? analyticsSafePath(tab.url) : '',
    is_limova_page: isLimovaUrl(tab?.url)
  });
  if (tab && isExternalSiteUrl(tab.url)) await ensureContentScript(tab.id).catch(() => false);
  if (!isCurrentTurn()) return { ok: true };
  if (tab && tab.id !== sessionState.lockedTabId) lockTab(tab.id);
  const operationId = Logger.createOperationId('chat');

  Logger.logTurnStart('user_message', {
    url: privacySafeUrl(tab?.url) || 'unknown',
    hasPageContext: !!tab,
    historyLength: sessionState.conversationHistory.length,
    operationId
  });
  Logger.logUserMessage(text, privacySafeUrl(tab?.url), operationId);

  broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Analyse...' });

  try {
    // Initialize onboarding inside the guarded request flow so an expired
    // Limova session produces the same actionable error as every AI request.
    const { limova_onboarding_dismissed } = await chrome.storage.local.get('limova_onboarding_dismissed');
    if (!isCurrentTurn()) return { ok: true };
    if (!sessionState.onboardingPlan && sessionState.conversationHistory.length === 0 && !limova_onboarding_dismissed) {
      const publishedTemplate = await getPublishedOnboardingTemplate();
      if (!isCurrentTurn()) return { ok: true };
      sessionState.onboardingPlan = createOnboardingPlan(publishedTemplate);
      analytics.track('onboarding_started', onboardingAnalytics(sessionState.onboardingPlan));
      const current = sessionState.onboardingPlan.steps[0];
      broadcastToSidebar({ type: 'STEP_UPDATE', step: current.name, progress: `1 / ${sessionState.onboardingPlan.steps.length}` });
      Logger.log('background', 'Onboarding plan initialized');
      scheduleSave();
    }
    const copilot = await getCopilotBootstrap(false).catch(() => null);
    if (!isCurrentTurn()) return { ok: true };
    if (copilot?.sessionId && !sessionState.remoteSessionId) {
      sessionState.remoteSessionId = copilot.sessionId;
      scheduleSave();
    }
    let pageAnalysis = null;
    let pageContext = '';
    let consoleLogs = '';

    if (tab) {
      pageContext = await getPageContext(tab.id);
      if (!isCurrentTurn()) return { ok: true };
      if (!copilot?.serverOrchestration) {
        pageAnalysis = await capturePageAnalysis(tab.id, operationId);
        if (!isCurrentTurn()) return { ok: true };
        consoleLogs = await getConsoleLogs(tab.id);
      }
    }
    if (!isCurrentTurn()) return { ok: true };

    if (copilot?.serverOrchestration) {
      await sendToCopilotV2({
        tab,
        userMessage: text,
        pageContext,
        operationId,
        _sessionGeneration: generation
      });
      return { ok: true };
    }

    await sendToGemini({
      pageAnalysis,
      url: privacySafeUrl(tab?.url),
      userMessage: text,
      pageContext,
      consoleLogs,
      trigger: sessionState.conversationHistory.length === 0 ? 'doc_load' : 'user_message',
      operationId,
      _sessionGeneration: generation
    });
  } catch (error) {
    if (!isCurrentTurn()) return { ok: true };
    if (isCancellation(error)) {
      Logger.event('background', 'USER_MESSAGE_SUPERSEDED', null, operationId);
      return { ok: true };
    }
    const code = errorCodeOf(error, 'USER_MESSAGE_FAILED');
    analytics.track('assistant_failed', { trigger: 'user_message', error_code: code });
    Logger.error('background', 'User message handling failed', error, code, operationId);
    broadcastToSidebar({ type: 'ERROR', content: userFacingErrorMessage(error, code), code });
  }

  return { ok: true };
}

// ============================================================================
// Page analysis handlers
// ============================================================================

async function handleTakeScreenshot() {
  const generation = sessionGeneration;
  if (!(await hasAIProcessingConsent())) {
    broadcastToSidebar({ type: 'CONSENT_REQUIRED' });
    return { ok: false, consentRequired: true };
  }
  const tab = await getActiveAssistedTab();
  if (generation !== sessionGeneration) return { ok: true };
  if (!tab) {
    broadcastToSidebar({ type: 'ERROR', content: 'Ouvre une page web pour que Charly puisse l’analyser.' });
    return { ok: false };
  }

  if (!sessionState.lockedTabId) lockTab(tab.id);
  const operationId = Logger.createOperationId('analysis');
  analytics.track('page_analysis_requested', { voice_active: voiceSessionActive });

  // The camera button is also useful during a Live conversation, but it must
  // never start the legacy text orchestrator in parallel with Gemini Live.
  // In voice mode it only refreshes the current DOM + ephemeral screenshot.
  if (voiceSessionActive) {
    try {
      const fresh = await getFreshVoiceContext(operationId, { capture: true });
      if (generation !== sessionGeneration) return { ok: true };
      broadcastToSidebar({
        type: 'VOICE_PAGE_CONTEXT',
        pageContext: fresh.pageContext,
        contextVersion: fresh.contextVersion,
        source: 'manual_inspection',
        visualCapture: fresh.visualCapture
      });
      Logger.event('voice', 'VOICE_MANUAL_CONTEXT_PUBLISHED', {
        contextVersion: fresh.contextVersion,
        characterCount: fresh.pageContext.length,
        elementCount: fresh.elementCount,
        hasVisualCapture: Boolean(fresh.visualCapture)
      }, operationId);
      return { ok: true, voiceSessionActive: true };
    } catch (error) {
      if (generation !== sessionGeneration) return { ok: true };
      Logger.warn('voice', 'Manual voice context refresh failed', {
        code: errorCodeOf(error, 'VOICE_CONTEXT_REFRESH_FAILED')
      }, 'VOICE_CONTEXT_REFRESH_FAILED', operationId);
      return { ok: false, voiceSessionActive: true, error: 'La page n’a pas pu être relue.' };
    }
  }

  Logger.logTurnStart('page_analysis_button', { url: privacySafeUrl(tab.url), hasPageContext: true, operationId });
  broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Capture...', ponderingText: 'ponderingCapture' });

  try {
    const pageContext = await getPageContext(tab.id);
    if (generation !== sessionGeneration) return { ok: true };
    const pageAnalysis = await capturePageAnalysis(tab.id, operationId);
    if (generation !== sessionGeneration) return { ok: true };
    const consoleLogs = await getConsoleLogs(tab.id);

    await sendToGemini({
      pageAnalysis,
      url: privacySafeUrl(tab.url),
      pageContext,
      consoleLogs,
      trigger: 'page_analysis_button',
      operationId,
      _sessionGeneration: generation
    });
  } catch (error) {
    if (generation !== sessionGeneration) return { ok: true };
    if (isCancellation(error)) {
      Logger.event('background', 'PAGE_ANALYSIS_CANCELLED', null, operationId);
      return { ok: true };
    }
    const code = errorCodeOf(error, 'PAGE_ANALYSIS_FAILED');
    analytics.track('assistant_failed', { trigger: 'page_analysis_button', error_code: code });
    Logger.error('background', 'Page analysis failed', error, code, operationId);
    broadcastToSidebar({ type: 'ERROR', content: userFacingErrorMessage(error, code), code });
  }

  return { ok: true };
}

async function handleNextStep() {
  const generation = sessionGeneration;
  if (!(await hasAIProcessingConsent())) {
    broadcastToSidebar({ type: 'CONSENT_REQUIRED' });
    return { ok: false, consentRequired: true };
  }
  const tab = await getActiveLimovaTab();
  if (generation !== sessionGeneration) return { ok: true };
  if (!tab) return { ok: false };

  const operationId = Logger.createOperationId('next-step');
  analytics.track('next_step_requested');
  Logger.logTurnStart('next_step', { url: privacySafeUrl(tab.url), hasPageContext: true, operationId });
  broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Étape suivante...' });

  try {
    const pageContext = await getPageContext(tab.id);
    if (generation !== sessionGeneration) return { ok: true };
    const pageAnalysis = await capturePageAnalysis(tab.id, operationId);
    if (generation !== sessionGeneration) return { ok: true };
    const consoleLogs = await getConsoleLogs(tab.id);

    await sendToGemini({
      pageAnalysis,
      url: privacySafeUrl(tab.url),
      userMessage: "Continue avec la prochaine étape.",
      pageContext,
      consoleLogs,
      trigger: 'user_message',
      operationId,
      _sessionGeneration: generation
    });
  } catch (error) {
    if (generation !== sessionGeneration) return { ok: true };
    if (isCancellation(error)) {
      Logger.event('background', 'NEXT_STEP_CANCELLED', null, operationId);
      return { ok: true };
    }
    const code = errorCodeOf(error, 'NEXT_STEP_FAILED');
    analytics.track('assistant_failed', { trigger: 'next_step', error_code: code });
    Logger.error('background', 'Next step failed', error, code, operationId);
    broadcastToSidebar({ type: 'ERROR', content: userFacingErrorMessage(error, code), code });
  }
  return { ok: true };
}

// ============================================================================
// Modal Detection
// ============================================================================

async function handleModalDetected(sender, modal = {}) {
  const generation = sessionGeneration;
  const tabId = sender?.tab?.id || sessionState.lockedTabId;
  if (!tabId) return { ok: false };

  if (trainingState.active) {
    const context = await getPageContext(tabId).catch(() => '');
    await recordTrainingEvent({
      kind: 'page_context',
      path: sessionState.lastUrl || sender?.tab?.url || '/',
      label: `Popup Limova · ${String(modal.title || 'Fenêtre détectée').slice(0, 180)}`,
      payload: {
        role: String(modal.role || 'dialog').slice(0, 40),
        controls: Array.isArray(modal.controls) ? modal.controls.join(' · ').slice(0, 1000) : '',
        context: context.slice(0, 8000)
      }
    });
  }
  if (!sessionState.isActive) return { ok: true };
  if (!(await isSidebarOpen())) return { ok: true, ignored: true };
  if (!(await hasAIProcessingConsent())) return { ok: false };
  if (generation !== sessionGeneration) return { ok: true };

  const now = Date.now();
  if (now - sessionState.lastAnalysisTime < MIN_API_INTERVAL) return { ok: false };

  const operationId = Logger.createOperationId('modal');
  Logger.logTurnStart('modal_detected', { url: sessionState.lastUrl, hasPageContext: true, operationId });
  if (!voiceSessionActive) {
    broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Popup détecté...', ponderingText: 'ponderingPopup' });
  }

  try {
    const pageContext = await getPageContext(tabId);
    if (generation !== sessionGeneration) return { ok: true };
    const pageAnalysis = await capturePageAnalysis(tabId, operationId);
    if (generation !== sessionGeneration) return { ok: true };

    if (voiceSessionActive) {
      broadcastToSidebar({
        type: 'VOICE_PAGE_CONTEXT',
        pageContext,
        contextVersion: pageContextVersion,
        source: 'modal',
        visualCapture: pageAnalysis
      });
      Logger.event('voice', 'VOICE_MODAL_CONTEXT_PUBLISHED', {
        contextVersion: pageContextVersion,
        characterCount: pageContext.length,
        elementCount: lastPageElements.size
      }, operationId);
      return { ok: true };
    }

    await sendToGemini({
      pageAnalysis,
      url: sessionState.lastUrl || '',
      pageContext,
      trigger: 'modal_detected',
      operationId,
      _sessionGeneration: generation
    });
  } catch (error) {
    if (generation !== sessionGeneration || isCancellation(error)) return { ok: true };
    Logger.error('background', 'Modal detection handling failed', error, errorCodeOf(error, 'MODAL_ANALYSIS_FAILED'), operationId);
  }

  return { ok: true };
}

// ============================================================================
// Gemini API
// ============================================================================

function copilotLocale() {
  return currentLang === 'es' ? 'es-ES' : currentLang === 'en' ? 'en-US' : 'fr-FR';
}

async function ensureRemoteCopilotSession(generation = sessionGeneration, signal, operation = { generation }) {
  if (!isCurrentOperation(operation)) return null;
  if (sessionState.remoteSessionId) return sessionState.remoteSessionId;
  const bootstrap = sessionState.resetContext ? null : await getCopilotBootstrap(true, signal);
  if (!isCurrentOperation(operation)) return null;
  if (bootstrap?.sessionId) {
    sessionState.remoteSessionId = bootstrap.sessionId;
    scheduleSave();
    return bootstrap.sessionId;
  }
  const response = await authorizedProxyFetch('/api/copilot/v2/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sessionState.resetContext ? { closePrevious: true } : {}),
    signal
  });
  const data = await response.json().catch(() => ({}));
  if (!isCurrentOperation(operation)) return null;
  if (!response.ok || !data.sessionId) throw codedError('COPILOT_SESSION_FAILED', data.error || 'Impossible d’ouvrir la session Charly.');
  sessionState.remoteSessionId = data.sessionId;
  scheduleSave();
  return data.sessionId;
}

async function currentCopilotPage(tab, pageContext = '') {
  const activeTab = tab?.id ? tab : await getActiveLimovaTab();
  const dom = pageContext || (activeTab?.id ? await getPageContext(activeTab.id) : '');
  return {
    url: privacySafeUrl(activeTab?.url || sessionState.lastUrl || '') || LIMOVA_DOMAIN,
    title: String(activeTab?.title || '').slice(0, 500),
    contextVersion: pageContextVersion,
    dom: String(dom || '').slice(0, 80_000)
  };
}

function normalizedCopilotStatus(result) {
  if (result?.status === 'unexpected' || result?.verificationRequired) return 'unexpected';
  if (result?.ok === true) return 'ok';
  if (result?.clarificationRequired) return /plusieurs|ambigu/i.test(String(result.error || '')) ? 'ambiguous' : 'not_found';
  if (result?.status === 'blocked') return 'blocked';
  return 'failed';
}

async function executeCopilotTool(call, userMessage, operationId, signal) {
  const operation = { ...captureVoiceOperation(), signal };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const args = call?.args || {};
  let result;
  if (!call?.id || typeof call.name !== 'string') {
    return { callId: String(call?.id || 'invalid'), status: 'failed', contextVersion: pageContextVersion, message: 'Commande invalide.' };
  }
  if (trainingState.active) {
    return { callId: call.id, status: 'blocked', contextVersion: pageContextVersion, message: 'Mode formateur actif : aucune action autorisée.' };
  }
  const requestedVersion = Number(args.contextVersion);
  if (Number.isInteger(requestedVersion)
    && !['inspect_current_page', 'capture_current_view', 'verify_expected_result', 'fill_field', 'scroll_page'].includes(call.name)
    && requestedVersion !== pageContextVersion) {
    result = { ok: false, status: 'unexpected', error: 'La version DOM a changé.' };
  } else if (call.name === 'inspect_current_page') {
    const page = await currentCopilotPage(null);
    return { callId: call.id, status: 'ok', contextVersion: page.contextVersion, page };
  } else if (call.name === 'capture_current_view') {
    const page = await currentCopilotPage(null);
    const capture = await capturePageAnalysis(sessionState.lockedTabId, operationId);
    return {
      callId: call.id,
      status: capture ? 'ok' : 'failed',
      contextVersion: page.contextVersion,
      page,
      ...(capture ? { capture } : { message: 'Capture indisponible ; le DOM reste accessible.' })
    };
  } else if (call.name === 'click_element' || call.name === 'navigate_internal') {
    result = await proposeOrExecuteAction(Number(args.elementId), userMessage, {
      toolExplicitRequest: call.name === 'click_element' && args.explicitRequest === true,
      targetLabel: args.targetLabel,
      requestedContextVersion: requestedVersion,
      operation
    });
  } else if (call.name === 'fill_field') {
    result = await typeVoiceText(Number(args.elementId), String(args.text || ''), requestedVersion, args.targetLabel, operation);
  } else if (call.name === 'scroll_page') {
    result = await scrollVoicePage(args.direction, args.amount, args.elementId, args.contextVersion, operation);
  } else if (call.name === 'verify_expected_result') {
    const page = await currentCopilotPage(null);
    const proof = await verifyVoiceResult(args.conditions, operation, { ok: true, pageContext: page.dom, contextVersion: page.contextVersion });
    if (!isCurrentOperation(operation)) return cancelledOperation();
    return {
      callId: call.id,
      status: proof.ok ? 'ok' : 'unexpected',
      contextVersion: page.contextVersion,
      page,
      message: proof.ok ? 'Les conditions attendues sont confirmées sur la page.' : proof.error
    };
  } else {
    return { callId: call.id, status: 'failed', contextVersion: pageContextVersion, message: 'Outil non pris en charge.' };
  }

  if (!isCurrentOperation(operation)) return cancelledOperation();
  const status = result?.status === 'unexpected' ? 'unexpected' : normalizedCopilotStatus(result);
  let pageContext = result?.pageContext || '';
  if (!pageContext && sessionState.lockedTabId) pageContext = await getPageContext(sessionState.lockedTabId).catch(() => '');
  const tab = sessionState.lockedTabId ? await chrome.tabs.get(sessionState.lockedTabId).catch(() => null) : null;
  const page = await currentCopilotPage(tab, pageContext);
  let capture = result?.visualCapture || null;
  if (status !== 'ok' && !capture && sessionState.lockedTabId) {
    // One silent visual recovery. No overlay, bubble or capture-specific status
    // is emitted to the sidebar; the image only lives until the run resumes.
    capture = await capturePageAnalysis(sessionState.lockedTabId, operationId);
  }
  return {
    callId: call.id,
    status,
    contextVersion: page.contextVersion,
    page,
    ...(result?.error ? { message: String(result.error).slice(0, 1_000) } : {}),
    ...(capture ? { capture } : {})
  };
}

async function sendToCopilotV2({ tab, userMessage, pageContext, operationId, _sessionGeneration: generation = sessionGeneration }) {
  if (generation !== sessionGeneration) return;
  const startedAt = Date.now();
  if (activeAbortController) activeAbortController.abort();
  const controller = new AbortController();
  activeAbortController = controller;
  const sessionId = await ensureRemoteCopilotSession(generation, controller.signal);
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();
  const idempotencyKey = `${operationId || 'text'}:${userTurnSequence}`;
  const page = await currentCopilotPage(tab, pageContext);
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();
  let response = await authorizedProxyFetch('/api/copilot/v2/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      ...(sessionState.resetContext ? { resetContext: true } : {}),
      ...(await userFirstNameField()),
      message: userMessage,
      source: 'text',
      locale: copilotLocale(),
      idempotencyKey,
      ...(evaluationState.active && evaluationState.token ? { evaluationCode: evaluationState.token } : {}),
      page,
      ...(sessionState.onboardingPlan ? {
        onboarding: {
          revision: String(sessionState.onboardingPlan.revision || sessionState.onboardingPlan.version || 'embedded'),
          activeStep: String(sessionState.onboardingPlan.steps?.[sessionState.onboardingPlan.activeIndex]?.id || ''),
          completedSteps: sessionState.onboardingPlan.steps
            .slice(0, sessionState.onboardingPlan.activeIndex)
            .map(step => String(step.id || ''))
            .filter(Boolean)
        }
      } : {})
    }),
    signal: controller.signal
  });
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();
  if ([404, 409, 503].includes(response.status)) {
    copilotBootstrapCache = null;
    copilotBootstrapCacheExpiresAt = 0;
    Logger.warn('copilot', 'ADK unavailable; legacy text fallback used', { status: response.status }, 'ADK_FALLBACK', operationId);
    const fallbackCapture = tab?.id ? await capturePageAnalysis(tab.id, operationId) : null;
    if (generation !== sessionGeneration) return;
    const consoleLogs = tab?.id ? await getConsoleLogs(tab.id) : '';
    controller.signal.throwIfAborted();
    return sendToGemini({
      pageAnalysis: fallbackCapture,
      url: privacySafeUrl(tab?.url),
      userMessage,
      pageContext,
      consoleLogs,
      trigger: sessionState.conversationHistory.length === 0 ? 'doc_load' : 'user_message',
      operationId,
      _suppressMemoryTurn: true,
      _sessionGeneration: generation
    });
  }
  let data = await response.json().catch(() => ({}));
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();
  if (!response.ok) throw codedError('COPILOT_ADK_FAILED', data.error || 'Charly est temporairement indisponible.');
  let actionCount = 0;
  const presenceTabId = tab?.id || sessionState.lockedTabId;
  try {
    while (data.type === 'tool_call') {
      actionCount += 1;
      if (actionCount > 6) throw codedError('COPILOT_ACTION_LIMIT', 'Charly s’est arrêtée pour éviter une boucle d’actions.');
      if (PAGE_ACTION_TOOLS.has(data.call?.name)) await showAgentPresence(presenceTabId);
      controller.signal.throwIfAborted();
      const result = await executeCopilotTool(data.call, userMessage, operationId, controller.signal);
      if (generation !== sessionGeneration) return;
      controller.signal.throwIfAborted();
      analytics.track('tool_executed', { tool: String(data.call?.name || 'unknown'), status: result.status, channel: 'text' });
      if (evaluationState.active) await recordEvaluationEvent({
        kind: 'tool_result',
        toolName: data.call?.name,
        status: result.status,
        path: result.page?.url,
        targetLabel: data.call?.args?.targetLabel,
        contextVersion: result.contextVersion
      });
      if (generation !== sessionGeneration) return;
      response = await authorizedProxyFetch(`/api/copilot/v2/runs/${encodeURIComponent(data.runId)}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result),
        signal: controller.signal
      });
      data = await response.json().catch(() => ({}));
      if (generation !== sessionGeneration) return;
      controller.signal.throwIfAborted();
      if (!response.ok) throw codedError(response.status === 410 ? 'COPILOT_RUN_EXPIRED' : 'COPILOT_RUN_FAILED', data.error || 'L’action de Charly a expiré. Réessaie.');
    }
  } finally {
    hideAgentPresence(presenceTabId);
  }
  if (data.type !== 'message' || typeof data.content !== 'string') throw codedError('COPILOT_INVALID_RESPONSE', 'Réponse Charly invalide.');
  const content = data.content.trim();
  if (!content) throw codedError('COPILOT_INVALID_RESPONSE', 'Charly n’a pas reçu de réponse. Réessaie dans un instant.');
  if (evaluationState.active) await recordEvaluationEvent({ kind: 'response', status: 'ok', contextVersion: page.contextVersion });
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();
  sessionState.conversationHistory.push({ role: 'user', content: userMessage });
  sessionState.conversationHistory.push({ role: 'assistant', content });
  if (sessionState.conversationHistory.length > CONVERSATION_HISTORY_MAX_MESSAGES) {
    sessionState.conversationHistory = sessionState.conversationHistory.slice(-CONVERSATION_HISTORY_MAX_MESSAGES);
  }
  scheduleSave();
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  broadcastToSidebar({ type: 'GEMINI_RESPONSE', content, hasPageAnalysis: Boolean(pageContext) });
  broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
  Logger.logGeminiResponse(content, { adk: true, actionCount }, operationId);
  analytics.track('assistant_replied', { engine: 'adk', trigger: 'user_message', duration_ms: Date.now() - startedAt, action_count: actionCount });
  return { ok: true };
}

async function sendToGemini({
  pageAnalysis,
  url,
  userMessage,
  pageContext,
  consoleLogs,
  trigger,
  operationId = null,
  _retryCount = 0,
  _contextVersion = pageContextVersion,
  _elementSnapshot = new Map(lastPageElements),
  _suppressMemoryTurn = false,
  _sessionGeneration: generation = sessionGeneration
}) {
  // A turn keeps the generation from its entry point, including fallbacks and retries.
  if (generation !== sessionGeneration) return;
  url = privacySafeUrl(url);
  const now = Date.now();
  if (trigger === 'url_change' && now - sessionState.lastAnalysisTime < MIN_API_INTERVAL) {
    Logger.warn('background', 'API call rate limited');
    broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
    return;
  }
  sessionState.lastAnalysisTime = now;

  if (activeAbortController) activeAbortController.abort();
  const controller = new AbortController();
  activeAbortController = controller;

  // API keys are stored on the proxy server, not in the extension

  // Search KB for relevant articles based on user message, page URL and context
  // Enrich with step-specific queries if onboarding plan is active
  let kbContext = sessionState.onboardingDocs || '';
  let searchQuery = userMessage || pageContext || '';
  if (sessionState.onboardingPlan) {
    const currentStep = sessionState.onboardingPlan.steps[sessionState.onboardingPlan.activeIndex];
    if (currentStep?.kbQueries?.length) {
      searchQuery = currentStep.kbQueries.join(' ') + ' ' + searchQuery;
    }
  }
  if (searchQuery || url) {
    const kbResults = await getKnowledgeContext(searchQuery, {
      url: url || '',
      consoleLogs: consoleLogs || '',
      maxResults: 5,
      maxChars: 8000,
      signal: controller.signal,
    });
    if (kbResults) {
      kbContext = (kbContext ? kbContext + '\n\n' : '') +
        '## Articles de la base de connaissances Limova\n\n' + kbResults;
    }
  }
  if (generation !== sessionGeneration) return;
  controller.signal.throwIfAborted();

  const systemPrompt = buildSystemPrompt({
    onboardingDocs: kbContext || null,
    pageContext: pageContext || `URL: ${url}`,
    consoleLogs: consoleLogs || '',
    trigger,
    onboardingPlan: sessionState.onboardingPlan,
    lang: currentLang
  }) + '\n\n' + actionPolicyText(currentActionPolicy());

  const userParts = [];
  if (userMessage) {
    userParts.push({ text: `[URL: ${url}]\n\n${userMessage}` });
  } else {
    userParts.push({ text: `[URL: ${url}]\n\nThe user navigated to this page. Analyze what you see and guide them.` });
  }
  if (pageAnalysis?.mimeType && pageAnalysis?.data) {
    userParts.push({
      inlineData: {
        mimeType: pageAnalysis.mimeType,
        data: pageAnalysis.data
      }
    });
    userParts.push({
      text: 'Contexte visuel temporaire de la zone visible. Les pastilles #N correspondent aux identifiants de la carte DOM. Les valeurs de formulaires sont masquées. Utilise l’image pour comprendre la disposition, mais utilise uniquement la carte DOM actuelle pour toute action.'
    });
  }

  // Sliding window: send only the last N messages to Gemini to control token usage.
  // Full history is kept in sessionState for the sidebar, but API calls are bounded.
  const recentHistory = boundedConversationHistory(
    sessionState.conversationHistory,
    CONVERSATION_HISTORY_MAX_MESSAGES,
    CONVERSATION_CONTEXT_MAX_CHARACTERS
  );

  const contents = [];
  for (const msg of recentHistory) {
    contents.push({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }]
    });
  }
  contents.push({ role: 'user', parts: userParts });

  Logger.logApiRequest({
    model: GEMINI_MODEL,
    messageCount: contents.length,
    hasPageContext: Boolean(pageContext),
    hasVisualCapture: Boolean(pageAnalysis?.data),
    systemPromptLength: systemPrompt.length,
    attempt: _retryCount + 1,
    operationId
  });

  const startTime = Date.now();

  try {
    const response = await authorizedProxyFetch('/api/gemini', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        ...(sessionState.resetContext ? { resetContext: true } : {}),
        ...(await userFirstNameField()),
        ...(userMessage && !_suppressMemoryTurn ? {
          memoryTurn: {
            user: userMessage,
            source: 'text',
            idempotencyKey: `${operationId || 'text'}:${userTurnSequence}`
          }
        } : {})
      }),
      signal: controller.signal
    });
    if (generation !== sessionGeneration) return;
    controller.signal.throwIfAborted();

    if (!response.ok) {
      // Retry on 429 (rate limit) or 503 (high demand) — up to 2 retries
      if ((response.status === 429 || response.status === 503) && _retryCount < 2) {
        const delay = (_retryCount + 1) * 3000;
        Logger.log('background', `Gemini ${response.status}, retry ${_retryCount + 1}/2 in ${delay}ms`);
        broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'analyzing', text: 'Charly réfléchit...' });
        await new Promise(r => setTimeout(r, delay));
        if (generation !== sessionGeneration) return;
        controller.signal.throwIfAborted();
        return sendToGemini({
          pageAnalysis,
          url,
          userMessage,
          pageContext,
          consoleLogs,
          trigger,
          operationId,
          _retryCount: _retryCount + 1,
          _contextVersion,
          _elementSnapshot,
          _suppressMemoryTurn,
          _sessionGeneration: generation
        });
      }
      let errorMessage = response.status === 429
        ? 'Trop de requêtes, veuillez patienter un moment.'
        : `Gemini Error: ${response.statusText}`;
      try {
        const errorData = await response.json();
        if (errorData?.error?.message) errorMessage = errorData.error.message;
        else if (errorData?.error) errorMessage = errorData.error;
      } catch (_) {}
      const code = response.status === 429
        ? 'PROXY_RATE_LIMITED'
        : response.status >= 500
          ? 'GEMINI_HTTP_5XX'
          : `GEMINI_HTTP_${response.status}`;
      throw codedError(code, errorMessage);
    }

    const json = await response.json();
    if (generation !== sessionGeneration) return;
    controller.signal.throwIfAborted();

    // A voice session may have started while the legacy request was already
    // returning. Do not let that stale response speak, mutate history or click
    // with the intent owned by the Live session.
    if (voiceSessionActive) {
      Logger.event('voice', 'LEGACY_RESPONSE_SUPPRESSED_DURING_VOICE', {
        trigger,
        responseTimeMs: Date.now() - startTime
      }, operationId);
      return;
    }

    if (!json.candidates?.length) {
      if (json.promptFeedback?.blockReason) {
        throw codedError('GEMINI_RESPONSE_BLOCKED', 'Charly ne peut pas répondre à cette demande. Essaie de la reformuler.');
      }
      throw codedError('GEMINI_EMPTY_RESPONSE', 'Charly n’a pas reçu de réponse. Réessaie dans un instant.');
    }

    const responseText = (json.candidates[0]?.content?.parts || [])
      .filter(part => typeof part.text === 'string' && part.thought !== true)
      .map(part => part.text).join('\n').trim();
    if (!responseText) throw codedError('GEMINI_EMPTY_RESPONSE', 'Charly n’a pas reçu de réponse. Réessaie dans un instant.');

    const responseTime = Date.now() - startTime;
    Logger.logApiResponse({ success: true, status: response.status, responseTime, attempt: _retryCount + 1, operationId });

    // Loading screen retry
    if (responseText.trim() === '[LOADING]') {
      const retryCount = (loadingRetries.get(url) || 0) + 1;
      loadingRetries.set(url, retryCount);
      if (retryCount > 3) {
        loadingRetries.delete(url);
        broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
        broadcastToSidebar({ type: 'GEMINI_RESPONSE', content: 'La page charge toujours. Relance l’analyse dès qu’elle est prête.', hasPageAnalysis: false });
        return;
      }
      Logger.log('background', `Loading screen detected, retry ${retryCount}/3 in 2s`);
      setTimeout(() => {
        if (generation !== sessionGeneration) return;
        if (sessionState.lockedTabId) handleUrlChange(sessionState.lockedTabId, url, { force: true });
      }, 2000);
      return;
    }
    loadingRetries.delete(url);

    // Onboarding step/complete markers
    let cleanResponse = responseText;

    // Step completion — advance to next step
    if (cleanResponse.includes('{{STEP_COMPLETE}}')) {
      cleanResponse = cleanResponse.replace(/\{\{STEP_COMPLETE\}\}/g, '').trim();
      if (sessionState.onboardingPlan && validateStepCompletion(sessionState.onboardingPlan, url, pageContext, userMessage)) {
        const completedPlan = sessionState.onboardingPlan;
        analytics.track('onboarding_step_completed', {
          ...onboardingAnalytics(completedPlan),
          step_id: String(completedPlan.steps[completedPlan.activeIndex]?.id || ''),
          step_index: completedPlan.activeIndex
        });
        const result = advanceStep(sessionState.onboardingPlan);
        if (result) {
          sessionState.onboardingPlan = result;
          const current = result.steps[result.activeIndex];
          Logger.log('background', `Onboarding: advanced to step ${result.activeIndex + 1} — ${current.name}`);
          broadcastToSidebar({ type: 'STEP_UPDATE', step: current.name, progress: `${result.activeIndex + 1} / ${result.steps.length}` });
        } else {
          Logger.log('background', 'Onboarding: all steps completed');
          analytics.track('onboarding_completed', onboardingAnalytics(completedPlan));
          sessionState.onboardingPlan = null;
          broadcastToSidebar({ type: 'ONBOARDING_COMPLETE' });
        }
      } else if (sessionState.onboardingPlan) {
        Logger.warn('background', 'Ignored unverified onboarding completion marker');
      }
    }

    // Full onboarding complete (fallback if Gemini emits this directly)
    if (cleanResponse.includes('{{ONBOARDING_COMPLETE}}')) {
      cleanResponse = cleanResponse.replace(/\{\{ONBOARDING_COMPLETE\}\}/g, '').trim();
      Logger.warn('background', 'Ignored direct onboarding completion marker; local step validation is required');
    }

    // Extract highlight commands (ID-based)
    const highlightCommands = [];
    cleanResponse = cleanResponse.replace(/\{\{HIGHLIGHT:(\d+)\}\}/g, (_, id) => {
      highlightCommands.push(parseInt(id));
      return '';
    });

    const actionCommands = [];
    cleanResponse = cleanResponse.replace(/\{\{ACTION:(\d+)\}\}/g, (_, id) => {
      actionCommands.push(Number.parseInt(id, 10));
      return '';
    });

    cleanResponse = cleanResponse.replace(/\n{3,}/g, '\n\n').trim();

    // Update conversation history
    if (userMessage) {
      sessionState.conversationHistory.push({ role: 'user', content: userMessage });
    }
    sessionState.conversationHistory.push({ role: 'assistant', content: cleanResponse });

    if (sessionState.conversationHistory.length > CONVERSATION_HISTORY_MAX_MESSAGES) {
      sessionState.conversationHistory = sessionState.conversationHistory.slice(-CONVERSATION_HISTORY_MAX_MESSAGES);
    }

    scheduleSave();
    Logger.logGeminiResponse(cleanResponse, {
      highlightCount: highlightCommands.length,
      actionCount: actionCommands.length
    }, operationId);
    analytics.track('assistant_replied', {
      engine: 'legacy',
      trigger,
      duration_ms: Date.now() - startTime,
      action_count: actionCommands.length
    });

    broadcastToSidebar({ type: 'GEMINI_RESPONSE', content: cleanResponse, hasPageAnalysis: Boolean(pageContext) });

    // Execute highlight commands — send each with a staggered delay
    if (highlightCommands.length > 0 && sessionState.lockedTabId) {
      const resolvedHighlights = highlightCommands
        .map(id => resolveElementCommand(id, _contextVersion, _elementSnapshot, 'highlight'))
        .filter(Boolean);
      Logger.log('background', `Highlight: ${resolvedHighlights.map(command => command.id).join(', ') || 'none'}`);
      resolvedHighlights.forEach((command, i) => {
        setTimeout(() => {
          if (generation !== sessionGeneration || controller.signal.aborted) return;
          highlightTabs.add(sessionState.lockedTabId);
          sendContentMessage(sessionState.lockedTabId, {
            type: 'HIGHLIGHT_ELEMENT',
            id: command.id,
            contextVersion: command.contextVersion
          }).catch(() => {});
        }, 500 + i * 1500);
      });
    }

    for (const elementId of actionCommands) {
      if (generation !== sessionGeneration) return;
      controller.signal.throwIfAborted();
      const command = resolveElementCommand(elementId, _contextVersion, _elementSnapshot, 'action');
      if (command) await proposeOrExecuteAction(command.id, userMessage || lastUserMessage, {
        operation: { generation, tabId: sessionState.lockedTabId, signal: controller.signal }
      });
    }

  } catch (error) {
    if (generation !== sessionGeneration) return;
    if (isCancellation(error)) {
      Logger.log('background', 'API call aborted (superseded)');
      return;
    }
    Logger.logApiResponse({
      success: false,
      code: errorCodeOf(error, 'GEMINI_REQUEST_FAILED'),
      error: error.message,
      responseTime: Date.now() - startTime,
      attempt: _retryCount + 1,
      operationId
    });
    throw error;
  }
}

// ============================================================================
// Ephemeral visual page analysis
// ============================================================================

async function renderSilentVisualCapture(dataUrl, preparation) {
  let visualStage = 'validate';
  try {
  const original = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!original) return null;

  const hasGeometry = Number(preparation?.viewportWidth) > 0
    && Number(preparation?.viewportHeight) > 0
    && Array.isArray(preparation?.masks)
    && Array.isArray(preparation?.markers);
  // Compatibility with a content script from the previous extension process:
  // it already rendered its privacy overlays before returning.
  if (!hasGeometry) return { mimeType: original[1], data: original[2] };
  if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return null;

  visualStage = 'decode-source';
  const sourceBinary = atob(original[2]);
  const sourceBytes = new Uint8Array(sourceBinary.length);
  for (let index = 0; index < sourceBinary.length; index += 1) sourceBytes[index] = sourceBinary.charCodeAt(index);
  const sourceBlob = new Blob([sourceBytes], { type: original[1] });
  const bitmap = await createImageBitmap(sourceBlob);
  try {
    visualStage = 'draw';
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);
    const scaleX = bitmap.width / preparation.viewportWidth;
    const scaleY = bitmap.height / preparation.viewportHeight;

    for (const mask of preparation.masks.slice(0, 120)) {
      const left = Math.max(0, Number(mask.left) * scaleX);
      const top = Math.max(0, Number(mask.top) * scaleY);
      const width = Math.max(0, Number(mask.width) * scaleX);
      const height = Math.max(0, Number(mask.height) * scaleY);
      if (!Number.isFinite(left + top + width + height) || width <= 0 || height <= 0) continue;
      context.fillStyle = '#e5e7eb';
      context.fillRect(left, top, width, height);
      context.strokeStyle = '#9ca3af';
      context.lineWidth = Math.max(1, scaleX);
      context.strokeRect(left, top, width, height);
    }

    context.textBaseline = 'middle';
    context.textAlign = 'center';
    context.font = `700 ${Math.max(10, Math.round(10 * scaleY))}px sans-serif`;
    for (const marker of preparation.markers.slice(0, 80)) {
      // `#fr1.e3`: an element of a child frame (the « Limova » device, TEAM-751).
      const label = typeof marker.label === 'string' && /^#(?:fr\d{1,2}\.)?e\d{1,4}$/.test(marker.label)
        ? marker.label
        : `#${Number(marker.id)}`;
      if (!/^#(?:(?:fr\d{1,2}\.)?e)?\d+$/.test(label)) continue;
      const left = Math.max(2, Number(marker.left) * scaleX);
      const top = Math.max(2, Number(marker.top) * scaleY);
      const width = Math.max(24, context.measureText(label).width + 10 * scaleX);
      const height = Math.max(16, 16 * scaleY);
      context.fillStyle = '#111827';
      context.fillRect(left, top, width, height);
      context.fillStyle = '#ffffff';
      context.fillText(label, left + width / 2, top + height / 2);
    }

    visualStage = 'encode';
    const outputBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: VISUAL_CAPTURE_JPEG_QUALITY / 100 });
    const bytes = new Uint8Array(await outputBlob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return { mimeType: 'image/jpeg', data: btoa(binary) };
  } finally {
    bitmap.close?.();
  }
  } catch (error) {
    error.visualStage = visualStage;
    throw error;
  }
}

async function capturePageAnalysis(tabId = sessionState.lockedTabId, operationId = null) {
  if (!tabId) return null;
  let prepared = false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.active || !isAssistedUrl(tab.url)) {
      Logger.event('visual', 'VISUAL_CAPTURE_SKIPPED_INACTIVE_TAB', null, operationId);
      return null;
    }
    const preparation = await sendContentMessage(tabId, {
      type: 'PREPARE_VISUAL_CAPTURE',
      contextVersion: pageContextVersion
    });
    if (!preparation?.ok) {
      Logger.warn('visual', 'Visual capture preparation rejected', {
        reason: preparation?.error || 'unknown'
      }, 'VISUAL_CAPTURE_PREPARATION_FAILED', operationId);
      return null;
    }
    prepared = true;
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: VISUAL_CAPTURE_JPEG_QUALITY
    });
    const capture = await renderSilentVisualCapture(dataUrl, preparation);
    if (!capture || capture.data.length > VISUAL_CAPTURE_MAX_BASE64_CHARACTERS) {
      Logger.warn('visual', 'Visual capture invalid or too large', {
        encodedCharacters: capture?.data?.length || 0
      }, 'VISUAL_CAPTURE_REJECTED', operationId);
      return null;
    }
    Logger.event('visual', 'VISUAL_CAPTURE_READY', {
      mimeType: capture.mimeType,
      encodedCharacters: capture.data.length,
      maskedCount: Number(preparation.maskedCount || 0),
      markerCount: Number(preparation.markerCount || 0),
      renderedOffscreen: Array.isArray(preparation.masks)
    }, operationId);
    return capture;
  } catch (error) {
    const rawMessage = String(error?.message || '');
    const reason = /activeTab|permission|permissions|not been invoked/i.test(rawMessage)
      ? 'permission_denied'
      : /visible tab|active tab|not active/i.test(rawMessage)
        ? 'tab_not_visible'
        : /cannot access|restricted|chrome:\/\//i.test(rawMessage)
          ? 'restricted_page'
          : 'capture_failed';
    Logger.warn('visual', 'Visual capture unavailable; DOM context retained', {
      name: error?.name || 'Error',
      reason,
      stage: error?.visualStage || 'capture'
    }, 'VISUAL_CAPTURE_UNAVAILABLE', operationId);
    return null;
  } finally {
    if (prepared) {
      await sendContentMessage(tabId, { type: 'CLEAR_VISUAL_CAPTURE' }, false).catch(() => {});
    }
  }
}


// ============================================================================
// Page Context Extraction
// ============================================================================

let pageContextReads = Promise.resolve();
let pageContextReadScope = '';
function getPageContext(tabId, operation = { generation: sessionGeneration }) {
  const scope = `${sessionGeneration}:${voiceSessionGeneration}:${voiceTaskRevision}`;
  if (scope !== pageContextReadScope) {
    pageContextReadScope = scope;
    pageContextReads = Promise.resolve();
  }
  const read = pageContextReads.catch(() => {}).then(() => extractPageContext(tabId, operation));
  pageContextReads = read;
  return read;
}

async function extractPageContext(tabId, operation) {
  if (!isCurrentOperation(operation)) return '';
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: (contextVersion, limovaOrigins) => {
        // Clean up previous IDs
        document.querySelectorAll('[data-lid]').forEach(el => el.removeAttribute('data-lid'));

        let idCounter = 1;
        const elementMap = [];

        // Helper: get zone from DOM position
        function getZone(el) {
          if (activeModalSurface?.contains(el)) return 'modal';
          if (el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]')) return 'modal';
          // Limova names its own overlays modal/dialog/drawer/popup. Elsewhere
          // such class names are layout wrappers (Drupal wraps whole sites in
          // .dialog-off-canvas-main-canvas) and only the detected surface counts.
          if (limovaOrigins.includes(window.location.origin)
            && el.closest('dialog, [class*="modal" i], [class*="dialog" i], [class*="drawer" i], [class*="popup" i]')) return 'modal';
          const nav = el.closest('nav, [role="navigation"], [class*="sidebar"], [class*="nav"]');
          if (nav) return 'nav';
          const header = el.closest('header, [class*="header"], [class*="topbar"]');
          if (header) return 'header';
          const form = el.closest('form, [class*="form"]');
          if (form) return 'form';
          const footer = el.closest('footer');
          if (footer) return 'footer';
          return 'main';
        }

        // Helper: get visual position description
        function getPosition(el) {
          const rect = el.getBoundingClientRect();
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const col = x < vw * 0.25 ? 'left' : x > vw * 0.75 ? 'right' : 'center';
          const row = y < vh * 0.25 ? 'top' : y > vh * 0.75 ? 'bottom' : 'middle';
          return `${row}-${col}`;
        }

        // Helper: check if element is visible in viewport
        function isVisible(el) {
          if (!el.offsetParent && el.tagName !== 'BODY' && window.getComputedStyle(el).position !== 'fixed') return false;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          if (activeModalSurface && !activeModalSurface.contains(el)) return false;
          return true;
        }

        // Styled native checkboxes can be transparent while their label or
        // painted wrapper is the actual surface a person activates.
        function selectionSurface(el) {
          for (let parent = el; parent && parent !== document.body; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (parent.hidden || parent.hasAttribute('inert') || parent.getAttribute('aria-hidden') === 'true'
              || style.display === 'none' || style.visibility === 'hidden' || (parent !== el && style.opacity === '0')) return null;
          }
          if (isVisible(el)) return el;
          if (!(el instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(el.type)
            || getComputedStyle(el).opacity !== '0') return null;
          const label = [...(el.labels || [])].find(candidate => isVisible(candidate));
          if (label) return label;
          const parent = el.parentElement;
          const labelled = el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby');
          const oneControl = parent?.querySelectorAll('input, [role="checkbox"], [role="radio"], [role="switch"]').length === 1;
          const painted = [...(parent?.children || [])].some(child => child !== el && isVisible(child));
          return labelled && oneControl && painted && isVisible(parent) ? parent : null;
        }

        function isLayeredAbovePage(element) {
          for (let current = element; current && current !== document.body; current = current.parentElement) {
            const style = window.getComputedStyle(current);
            if (style.position === 'fixed') return true;
            if (style.position === 'absolute' && (Number.parseInt(style.zIndex, 10) || 0) >= 10) return true;
          }
          return false;
        }

        function isModalSurfaceCandidate(element) {
          if (!(element instanceof HTMLElement)) return false;
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          const role = element.getAttribute('role');
          if (role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true') return true;
          if (element.tagName === 'DIALOG' && element.hasAttribute('open')) return true;
          // A class name alone is not enough (Le Monde's live form is "--overlay"):
          // the surface must also sit above the page and be on screen.
          const zIndex = Number.parseInt(style.zIndex, 10) || 0;
          const coversViewportCenter = rect.left <= window.innerWidth / 2
            && rect.right >= window.innerWidth / 2
            && rect.top <= window.innerHeight / 2
            && rect.bottom >= window.innerHeight / 2;
          const coverage = (rect.width * rect.height) / Math.max(1, window.innerWidth * window.innerHeight);
          // A class name alone is not enough on the open web (Le Monde's live form
          // is "--overlay", Le Figaro's mini video player "jw-overlays"): the
          // surface must sit above the page and block its centre, like a real popup.
          if (/(modal|dialog|overlay|popup|lightbox|drawer)/i.test(String(element.className || ''))
            && rect.width > 100 && rect.height > 100
            && coversViewportCenter
            && coverage > 0.12
            && isLayeredAbovePage(element)) return true;
          return style.position === 'fixed'
            && zIndex >= 10
            && coversViewportCenter
            && coverage > 0.12;
        }

        // A surface Charly cannot read (an iframe, an empty video layer) must not
        // hide the page: it would leave Charly with nothing to see or click.
        function hasReadableControls(element) {
          return element.tagName !== 'IFRAME'
            && Boolean(element.querySelector('a[href], button, input, select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])'));
        }

        function findActiveModalSurface() {
          if (!document.body) return null;
          const signaled = document.querySelectorAll(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], ' +
            '[class*="modal" i], [class*="dialog" i], [class*="overlay" i], [class*="popup" i], ' +
            '[class*="lightbox" i], [class*="drawer" i], [data-radix-portal] > *, [data-headlessui-portal] > *'
          );
          const shallow = [...document.body.children].flatMap(element => [element, ...element.children]);
          const candidates = [...new Set([...signaled, ...shallow])]
            .filter(element => isModalSurfaceCandidate(element) && hasReadableControls(element));
          if (!candidates.length) return null;
          const score = element => {
            const rect = element.getBoundingClientRect();
            const role = element.getAttribute('role');
            const semantic = role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true' || element.tagName === 'DIALOG';
            const modalClass = /(modal|dialog|popup|lightbox|drawer)/i.test(String(element.className || ''));
            const zIndex = Number.parseInt(window.getComputedStyle(element).zIndex, 10) || 0;
            let depth = 0;
            for (let current = element; current && current !== document.body; current = current.parentElement) depth += 1;
            return (semantic ? 100000 : 0)
              + (modalClass ? 10000 : 0)
              + zIndex * 10
              + depth
              - (rect.width * rect.height / Math.max(1, window.innerWidth * window.innerHeight)) * 100;
          };
          return candidates.sort((left, right) => score(right) - score(left))[0];
        }

        const activeModalSurface = findActiveModalSurface();
        const contextRoot = activeModalSurface || document;

        function sanitizeVisibleText(value, maxLength = 120) {
          return String(value || '')
            .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
            .replace(/\+?\d(?:[ .()-]?\d){7,}/g, '[phone]')
            .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[token]')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxLength);
        }

        function getExplicitLabel(el) {
          const labelledBy = String(el.getAttribute('aria-labelledby') || '')
            .split(/\s+/)
            .filter(Boolean)
            .map(id => document.getElementById(id)?.textContent || '')
            .join(' ');
          let associatedLabel = '';
          if (el.id) {
            try { associatedLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent || ''; } catch (_) {}
          }
          return el.getAttribute('aria-label')
            || labelledBy
            || associatedLabel
            || el.closest('label')?.textContent
            || el.getAttribute('title')
            || el.getAttribute('value')
            || el.querySelector('img')?.getAttribute('alt')
            || el.querySelector('svg title')?.textContent
            || '';
        }

        function uniqueTexts(values, maxLength = 120) {
          const seen = new Set();
          return values.map(value => sanitizeVisibleText(value, maxLength)).filter(value => {
            const key = value.toLocaleLowerCase('fr');
            if (!value || seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }

        function getSemanticScope(el) {
          const boundedScope = el.closest(
            '[role="listitem"], article, li, [class*="card"], [class*="tile"], ' +
            '[class*="item"], [class*="row"], fieldset'
          );
          if (boundedScope) return boundedScope;
          const testScope = el.closest('[data-testid]');
          if (testScope && testScope !== el) return testScope;
          const parent = el.parentElement;
          if (!parent || parent.matches('html, body, main') || parent.children.length > 20) return null;
          return parent;
        }

        function getScopeTitle(scope, control) {
          if (!scope) return '';
          const candidates = [
            ...scope.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, [class*="title"], [class*="name"]'),
            ...scope.querySelectorAll('img[alt]')
          ];
          for (const candidate of candidates) {
            if (candidate === control || candidate.contains(control)) continue;
            const value = candidate.matches('img[alt]')
              ? candidate.getAttribute('alt')
              : candidate.textContent;
            const title = sanitizeVisibleText(value, 80);
            if (title && title.length <= 80) return title;
          }
          return '';
        }

        function getNearbyText(el) {
          const candidates = [
            el.previousElementSibling,
            el.nextElementSibling,
            el.parentElement?.previousElementSibling,
            el.parentElement?.querySelector(':scope > label, :scope > span, :scope > p')
          ];
          for (const candidate of candidates) {
            if (!(candidate instanceof HTMLElement) || candidate === el || candidate.contains(el)) continue;
            const value = sanitizeVisibleText(candidate.textContent || candidate.getAttribute('aria-label'), 80);
            if (value && value.length >= 2 && value.length <= 80) return value;
          }
          return '';
        }

        function getRouteHint(el) {
          const raw = el.getAttribute('href');
          if (!raw) return '';
          try {
            const url = new URL(raw, window.location.href);
            if (url.origin !== window.location.origin) return url.hostname.replace(/^www\./, '');
            return url.pathname
              .split('/')
              .filter(Boolean)
              .slice(-3)
              .join(' ')
              .replace(/[-_]+/g, ' ');
          } catch (_) {
            return '';
          }
        }

        function getElementSemantics(el, rawLabel) {
          const scope = getSemanticScope(el);
          const section = getScopeTitle(scope, el);
          const nearbyText = getNearbyText(el);
          const routeHint = getRouteHint(el);
          const scopeControls = scope
            ? [...scope.querySelectorAll('button, [role="button"], a[href], [tabindex="0"], span, p')]
            : [];
          const actionPhrase = scopeControls
            .map(node => sanitizeVisibleText(node.textContent, 100))
            .find(value => /^(?:connecter|reconnecter|configurer|ajouter un compte|continuer avec|ouvrir|créer|lancer|démarrer)\b/i.test(value)) || '';
          const attributeHint = sanitizeVisibleText([
            el.getAttribute('data-testid'), el.getAttribute('data-cy'), el.getAttribute('data-qa'),
            el.getAttribute('data-action'), el.getAttribute('data-name'), el.getAttribute('data-title'),
            el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('role'),
            el.getAttribute('aria-label'), el.getAttribute('title')
          ].filter(Boolean).join(' '), 160);
          const connectionHint = `${actionPhrase} ${attributeHint}`;
          const isConnection = /(?:^|[\s_-])(?:connect(?:er|ez)?|reconnect(?:er|ez)?|connexion|connection|setup)(?:[\s_-]|$)/i.test(connectionHint)
            && !/(?:déconnect|deconnect|disconnect|remove|supprim)/i.test(connectionHint);
          const normalizedRaw = sanitizeVisibleText(rawLabel, 100);
          const actionHasSection = section && actionPhrase.toLocaleLowerCase('fr').includes(section.toLocaleLowerCase('fr'));
          const derivedConnectionLabel = isConnection && section
            ? (actionHasSection ? actionPhrase : `Connecter ${section}`)
            : '';
          const genericAction = /^(?:ouvrir|open|voir|view|continuer|continue|connecter|connect|choisir|choose|sélectionner|select|afficher|show)$/i.test(normalizedRaw);
          const contextualActionLabel = genericAction && (section || nearbyText)
            ? `${normalizedRaw} ${section || nearbyText}`
            : '';
          const primaryLabel = derivedConnectionLabel || normalizedRaw || actionPhrase || section || nearbyText || routeHint;
          const aliases = uniqueTexts([
            normalizedRaw,
            getExplicitLabel(el),
            actionPhrase,
            derivedConnectionLabel,
            contextualActionLabel,
            section && normalizedRaw && !normalizedRaw.toLocaleLowerCase('fr').includes(section.toLocaleLowerCase('fr'))
              ? `${normalizedRaw} ${section}`
              : '',
            nearbyText,
            nearbyText && normalizedRaw ? `${normalizedRaw} ${nearbyText}` : '',
            routeHint,
            attributeHint.replace(/[-_]+/g, ' ')
          ], 120).filter(value => value.toLocaleLowerCase('fr') !== primaryLabel.toLocaleLowerCase('fr'));
          return {
            primaryLabel,
            aliases: aliases.slice(0, 5),
            section,
            actionKind: isConnection ? 'connection_setup' : undefined
          };
        }

        function isInferredMessageSendButton(el) {
          if (!el.matches('button, [role="button"], input[type="submit"]')) return false;
          if (sanitizeVisibleText(getExplicitLabel(el), 80)) return false;
          if (sanitizeVisibleText(el.textContent, 80)) return false;

          let scope = el.parentElement;
          for (let depth = 0; scope && depth < 6; depth += 1, scope = scope.parentElement) {
            const editor = scope.querySelector('textarea, [contenteditable="true"], input[type="text"]');
            if (!editor) continue;
            const unlabeledButtons = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')]
              .filter(button => isVisible(button))
              .filter(button => !sanitizeVisibleText(getExplicitLabel(button), 80))
              .filter(button => !sanitizeVisibleText(button.textContent, 80));
            return unlabeledButtons.length === 1 && unlabeledButtons[0] === el;
          }
          return false;
        }

        // Limova 3 names its chat arrow "Envoyer" (aria-label only). On Limova,
        // an icon button named "Envoyer"/"Send" next to the chat editor is the
        // chat send button, so it gets the same name as the older interface.
        function isLimovaComposerSendButton(el) {
          if (!/^(?:staging\.)?new\.limova\.ai$/.test(window.location.hostname)) return false;
          if (!el.matches('button, [role="button"], input[type="submit"]')) return false;
          if (sanitizeVisibleText(el.textContent, 80)) return false;
          if (!/^(?:envoyer|send)$/i.test(sanitizeVisibleText(getExplicitLabel(el), 80))) return false;
          let scope = el.parentElement;
          for (let depth = 0; scope && depth < 6; depth += 1, scope = scope.parentElement) {
            if (scope.querySelector('textarea, [contenteditable="true"]')) return true;
          }
          return false;
        }

        // Helper: get meaningful label for an element
        function getLabel(el) {
          // Limova integration tiles are keyboard-clickable <div tabindex="0">
          // elements. Their actionable footer is nested inside the tile, so use
          // that concise instruction instead of the whole card description.
          const nestedAction = [...el.querySelectorAll('button, [role="button"], span, p, div')]
            .map(node => sanitizeVisibleText(node.textContent, 80))
            .find(value => /^(?:connecter|reconnecter|configurer|commencer|continuer|ouvrir|voir)\b/i.test(value));
          if (nestedAction) return nestedAction;

          // Direct text (first non-empty child text, not deep children to avoid nested noise)
          let text = '';
          for (const child of el.childNodes) {
            if (child.nodeType === 3) text += child.textContent;
            else if (child.nodeType === 1 && !['SVG', 'IMG', 'BUTTON', 'A'].includes(child.tagName)) {
              text += child.textContent;
            }
          }
          text = text.trim().replace(/\s+/g, ' ');
          if (text.length > 0 && text.length < 80) return text;
          // Fallback: aria-label, title, alt (for icon buttons)
          if (isLimovaComposerSendButton(el)) return 'Envoyer le message';
          return getExplicitLabel(el)
            || (isInferredMessageSendButton(el) ? 'Envoyer le message' : '')
            || (el.textContent || '').trim().replace(/\s+/g, ' ').substring(0, 80)
            || getIconLinkLabel(el)
            || '';
        }

        // Icon-only links (logo, house icon) have no text at all. Name them from
        // what they point to so the model can still answer "va à l'accueil".
        function getIconLinkLabel(el) {
          if (!(el instanceof HTMLAnchorElement) || !el.href) return '';
          const hints = `${el.className || ''} ${el.querySelector('img, svg')?.getAttribute('class') || ''} ${el.getAttribute('data-testid') || ''}`;
          let target;
          try { target = new URL(el.href, window.location.href); } catch (_) { return ''; }
          if (target.origin !== window.location.origin) return '';
          const segments = target.pathname.split('/').filter(Boolean);
          const isRoot = segments.length === 0 || /^(?:home|accueil|dashboard|feed)$/i.test(segments.at(-1) || '');
          if (/logo|brand|home/i.test(hints) || isRoot) return 'Accueil (logo)';
          return `Lien vers /${segments.slice(-2).join('/')}`;
        }

        // Helper: detect if element looks disabled
        function isDisabled(el) {
          return el.disabled || el.getAttribute('aria-disabled') === 'true'
            || el.classList.contains('disabled') || el.classList.contains('opacity-50');
        }

        // Helper: get parent context (breadcrumb-like path for nested items)
        function getParentContext(el) {
          const parent = el.closest('[class*="section"], [class*="group"], [class*="panel"], fieldset, details');
          if (!parent) return '';
          const heading = parent.querySelector('h1, h2, h3, h4, legend, summary, [class*="title"]');
          if (heading) {
            const t = heading.textContent.trim().replace(/\s+/g, ' ');
            if (t.length > 1 && t.length < 60) return sanitizeVisibleText(t, 60);
          }
          return '';
        }

        // 1. Clickable elements
        const clickables = contextRoot.querySelectorAll(
          'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="link"], ' +
          'input[type="submit"], input[type="button"], [class*="btn"], [tabindex="0"], ' +
          '[onclick], [class*="cursor-pointer"], [class*="clickable"]'
        );
        clickables.forEach(el => {
          if (!isVisible(el)) return;
          if (el.matches('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"]')) return;
          const nestedInteractive = el.querySelector('button, a[href], [role="button"], [role="link"], input[type="submit"], input[type="button"]');
          if (nestedInteractive && nestedInteractive !== el && isVisible(nestedInteractive)
            && !el.matches('button, a[href], [role="button"], [role="link"]')) return;
          const semantics = getElementSemantics(el, getLabel(el));
          const label = sanitizeVisibleText(semantics.primaryLabel, 100);
          if (!label || label.length < 1) return;
          const zone = getZone(el);

          const id = idCounter++;
          el.setAttribute('data-lid', id);
          const isActive = el.classList.contains('active')
            || el.getAttribute('aria-selected') === 'true'
            || el.getAttribute('aria-current') === 'page'
            || el.getAttribute('aria-expanded') === 'true';
          const entry = {
            id, type: 'clickable', tag: el.tagName.toLowerCase(), text: label,
            zone, pos: getPosition(el), active: isActive || false,
            buttonType: el.getAttribute('type') || undefined,
            inForm: Boolean(el.closest('form'))
          };
          if (semantics.aliases.length) entry.aliases = semantics.aliases;
          if (semantics.actionKind === 'connection_setup' || /^(?:connecter|reconnecter|configurer)\b/i.test(label)) {
            entry.actionKind = 'connection_setup';
            if (semantics.section) entry.section = semantics.section;
          }
          const actionVocabulary = `${label} ${(semantics.aliases || []).join(' ')}`;
          if (label === 'Envoyer le message'
            || /\b(?:envoyer|envoie|send|submit)[ -]?(?:le )?(?:message|chat|prompt)\b/i.test(actionVocabulary)
            || /\b(?:send-message|message-send|chat-submit|submit-message)\b/i.test(actionVocabulary.replace(/\s+/g, '-'))) {
            entry.actionKind = 'message_send';
          }
          if (el instanceof HTMLAnchorElement && el.href) {
            try {
              const target = new URL(el.href, window.location.href);
              if (target.origin === window.location.origin) entry.hrefPath = target.pathname;
              else entry.external = true;
            } catch (_) {}
          }
          if (isDisabled(el)) entry.disabled = true;
          const ctx = getParentContext(el);
          if (!entry.section && (ctx || semantics.section)) entry.section = ctx || semantics.section;
          // Detect icon-only buttons
          if (el.querySelector('svg, img') && label === el.getAttribute('aria-label')) {
            entry.icon = true;
          }
          elementMap.push(entry);
        });

        // 2. Input fields
        const inputs = contextRoot.querySelectorAll(
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), ' +
          'textarea, select, [contenteditable="true"]'
        );
        inputs.forEach(el => {
          if (!isVisible(el)) return;
          let label = '';
          if (el.id) {
            const lbl = document.querySelector(`label[for="${el.id}"]`);
            if (lbl) label = lbl.textContent.trim();
          }
          if (!label) {
            const parentLabel = el.closest('label');
            if (parentLabel) label = parentLabel.textContent.trim().replace(el.value || '', '').trim();
          }
          if (!label) label = el.getAttribute('aria-label') || el.placeholder || el.name || '';
          label = sanitizeVisibleText(label, 80);
          if (!label) return;

          const id = idCounter++;
          el.setAttribute('data-lid', id);
          const inputType = el.tagName === 'SELECT' ? 'select' : (el.type || 'text');
          const sensitive = /password|passcode|secret|token|api.?key|credit|card|payment|iban|cvv/i.test(
            `${inputType} ${el.name || ''} ${label}`
          );
          const entry = {
            id, type: 'input', inputType, text: label,
            zone: getZone(el), pos: getPosition(el), filled: Boolean(el.value), sensitive,
            fieldKey: el.id ? `id:${sanitizeVisibleText(el.id, 160)}` : el.name ? `name:${sanitizeVisibleText(el.name, 160)}` : undefined
          };
          if (el.required) entry.required = true;
          if (isDisabled(el)) entry.disabled = true;
          // For select, list options
          if (el.tagName === 'SELECT') {
            const opts = [...el.options].map(o => sanitizeVisibleText(o.text, 60)).filter(t => t).slice(0, 10);
            if (opts.length > 0) entry.options = opts;
          }
          const ctx = getParentContext(el);
          if (ctx) entry.section = ctx;
          elementMap.push(entry);
        });

        // 3. Checkboxes & toggles & radios
        const checks = contextRoot.querySelectorAll('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], [role="switch"]');
        checks.forEach(el => {
          const surface = selectionSurface(el);
          if (!surface || (activeModalSurface && !activeModalSurface.contains(surface))) return;
          let label = '';
          if (el.id) {
            const lbl = document.querySelector(`label[for="${el.id}"]`);
            if (lbl) label = lbl.textContent.trim();
          }
          if (!label) {
            const parentLabel = el.closest('label');
            if (parentLabel) label = parentLabel.textContent.trim();
          }
          if (!label) label = getExplicitLabel(el) || el.name || el.textContent || '';
          label = sanitizeVisibleText(label, 80);
          if (!label) return;

          const id = idCounter++;
          el.setAttribute('data-lid', id);
          const role = el.getAttribute('role');
          const state = el instanceof HTMLInputElement ? (el.indeterminate ? 'mixed' : el.checked) : el.getAttribute('aria-checked');
          elementMap.push({
            id, type: role === 'switch' ? 'toggle' : role || el.type, tag: el.tagName.toLowerCase(), text: label.substring(0, 80),
            zone: getZone(el), pos: getPosition(el),
            inForm: Boolean(el.closest('form')), disabled: Boolean(isDisabled(el)),
            section: getParentContext(el) || undefined,
            checked: typeof state === 'boolean' ? state : state === 'true' ? true : state === 'false' ? false : 'mixed'
          });
        });

        // 4. Headings (for structure)
        const headings = contextRoot.querySelectorAll('h1, h2, h3');
        headings.forEach(el => {
          if (!isVisible(el)) return;
          const text = sanitizeVisibleText(el.textContent, 120);
          if (text.length < 2 || text.length > 120) return;
          elementMap.push({ type: 'heading', tag: el.tagName.toLowerCase(), text, zone: getZone(el), pos: getPosition(el) });
        });

        // 5. Status messages, alerts, banners
        const alerts = contextRoot.querySelectorAll('[role="alert"], [role="status"], [class*="toast"], [class*="notification"], [class*="banner"], [class*="alert"]');
        alerts.forEach(el => {
          if (!isVisible(el)) return;
          const text = sanitizeVisibleText(el.textContent, 150);
          if (text.length < 3) return;
          const isError = el.classList.contains('error') || el.classList.contains('danger') || el.classList.contains('alert-error');
          const isSuccess = el.classList.contains('success');
          elementMap.push({
            type: 'alert',
            severity: isError ? 'error' : isSuccess ? 'success' : 'info',
            text, zone: getZone(el)
          });
        });

        // 6. Tables (data grids)
        const tables = contextRoot.querySelectorAll('table');
        tables.forEach(table => {
          if (!isVisible(table)) return;
          const headers = [...table.querySelectorAll('th')].map(th => sanitizeVisibleText(th.textContent, 60)).filter(t => t);
          const rowCount = table.querySelectorAll('tbody tr').length;
          if (headers.length > 0 || rowCount > 0) {
            elementMap.push({
              type: 'table', zone: getZone(table),
              columns: headers.slice(0, 10), rows: rowCount
            });
          }
        });

        // 7. Tabs & tab panels
        const tabLists = contextRoot.querySelectorAll('[role="tablist"]');
        tabLists.forEach(tl => {
          if (!isVisible(tl)) return;
          const tabs = [...tl.querySelectorAll('[role="tab"]')].map(tab => ({
            text: sanitizeVisibleText(tab.textContent, 60),
            active: tab.getAttribute('aria-selected') === 'true'
          })).filter(t => t.text);
          if (tabs.length > 0) {
            elementMap.push({ type: 'tablist', zone: getZone(tl), tabs });
          }
        });

        // 8. Empty states / no-data messages
        const empties = contextRoot.querySelectorAll('[class*="empty"], [class*="no-data"], [class*="placeholder"]');
        empties.forEach(el => {
          if (!isVisible(el)) return;
          const text = sanitizeVisibleText(el.textContent, 100);
          if (text.length > 5) {
            elementMap.push({ type: 'empty-state', text, zone: getZone(el) });
          }
        });

        // 9. Recent network performance metadata. Never include query strings,
        // fragments, request/response bodies, headers, or cross-origin paths.
        function generalizedPath(pathname) {
          return pathname.split('/').map(segment => {
            if (/^\d{4,}$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment) || segment.length > 48) return ':id';
            return segment;
          }).join('/');
        }
        const network = performance.getEntriesByType('resource').slice(-40).map(entry => {
          try {
            const resource = new URL(entry.name);
            return {
              target: resource.origin === window.location.origin
                ? generalizedPath(resource.pathname)
                : resource.origin,
              sameOrigin: resource.origin === window.location.origin,
              type: entry.initiatorType || 'resource',
              status: Number(entry.responseStatus) || undefined,
              durationMs: Math.round(entry.duration)
            };
          } catch (_) {
            return null;
          }
        }).filter(Boolean);

        // 10. On other sites the controls say little: Charly also needs the text
        // the user reads (article, post, message), on screen first, then below.
        function getReadableText(maxLength = 4000) {
          const root = activeModalSurface || document.querySelector('main, [role="main"], article') || document.body;
          const onScreen = [];
          const below = [];
          const seen = new Set();
          for (const block of root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, figcaption, dd, td, pre')) {
            if (block.closest('nav, footer, [aria-hidden="true"], [contenteditable="true"]')) continue;
            if (block.parentElement?.closest('p, li, blockquote, dd, td, pre')) continue;
            const rect = block.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || rect.bottom < 0) continue;
            const text = sanitizeVisibleText(block.innerText || block.textContent, 600);
            if (text.length < 2 || seen.has(text)) continue;
            seen.add(text);
            const line = /^H\d$/.test(block.tagName) ? `${block.tagName.toLowerCase()}: ${text}` : text;
            (rect.top < window.innerHeight ? onScreen : below).push(line);
          }
          const take = (lines, budget) => {
            const kept = [];
            for (const line of lines) {
              if (budget - line.length - 1 < 0) break;
              kept.push(line);
              budget -= line.length + 1;
            }
            return kept;
          };
          const visible = take(onScreen, maxLength);
          const rest = take(below, maxLength - visible.join('\n').length);
          return { visible, below: rest };
        }

        const pageMap = {
          title: sanitizeVisibleText(document.title, 120),
          url: `${window.location.origin}${generalizedPath(window.location.pathname)}`,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
          surface: activeModalSurface ? 'modal' : 'page',
          elements: elementMap,
          readable: limovaOrigins.includes(window.location.origin) ? null : getReadableText(),
          network
        };
        // Identical reads retain IDs and their version; network timings alone
        // do not invalidate controls that are still present on the page.
        const fingerprint = JSON.stringify({ ...pageMap, network: undefined });
        const previous = window.__limovaPageMapState;
        const version = previous?.version === contextVersion - 1 && previous.fingerprint === fingerprint
          ? previous.version : contextVersion;
        window.__limovaPageMapState = { fingerprint, version };
        document.documentElement.dataset.limovaContextVersion = String(version);
        return { ...pageMap, contextVersion: version };
      },
      args: [pageContextVersion + 1, LIMOVA_APP_ORIGINS]
    });

    if (!isCurrentOperation(operation)) return '';
    if (results?.[0]?.result) {
      const pc = results[0].result;
      pageContextVersion = Number.isSafeInteger(pc.contextVersion) ? pc.contextVersion : pageContextVersion + 1;
      lastPageElements = new Map(pc.elements.filter(el => el.id).map(el => [el.id, el]));
      pageElementSnapshots.set(pageContextVersion, new Map(lastPageElements));
      while (pageElementSnapshots.size > PAGE_ELEMENT_SNAPSHOT_LIMIT) {
        pageElementSnapshots.delete(pageElementSnapshots.keys().next().value);
      }
      const parts = [];
      // Stated first on every map so the voice model never mistakes a site for Limova.
      parts.push(isLimovaUrl(pc.url)
        ? 'Site: Limova'
        : `Site: ${siteNameOf(pc.url)} — site externe, ce n’est pas Limova`);
      parts.push(`Page: ${pc.title || '(no title)'} — ${pc.url}`);
      parts.push(`Viewport: ${pc.viewport}`);
      parts.push(`Surface active: ${pc.surface === 'modal' ? 'fenêtre au premier plan uniquement' : 'page entière'}`);
      if (pc.readable?.visible?.length) {
        parts.push('\n[contenu à l’écran]');
        parts.push(pc.readable.visible.map(line => `  ${line}`).join('\n'));
      }
      if (pc.readable?.below?.length) {
        parts.push('\n[suite de la page, plus bas]');
        parts.push(pc.readable.below.map(line => `  ${line}`).join('\n'));
      }
      if (pc.network?.length) {
        // Other sites load dozens of third-party resources: keep the page text in budget.
        const network = pc.readable ? pc.network.slice(-10) : pc.network;
        parts.push('\n[network]');
        parts.push(network.map(item => {
          const status = item.status ? ` status:${item.status}` : '';
          return `  ${item.type} ${item.target}${status} ${item.durationMs}ms`;
        }).join('\n'));
      }

      // Group elements by zone for readability
      const byZone = {};
      for (const el of pc.elements) {
        const zone = el.zone || 'page';
        if (!byZone[zone]) byZone[zone] = [];
        byZone[zone].push(el);
      }

      for (const [zone, elements] of Object.entries(byZone)) {
        const lines = elements.map(el => {
          if (el.type === 'heading') return `  ${el.tag}: "${el.text}" @${el.pos}`;
          if (el.type === 'alert') return `  ⚠ ${el.severity}: "${el.text}"`;
          if (el.type === 'table') return `  table: ${el.columns.join(' | ')} (${el.rows} rows)`;
          if (el.type === 'tablist') return `  tabs: ${el.tabs.map(t => t.active ? `[${t.text}]` : t.text).join(' | ')}`;
          if (el.type === 'empty-state') return `  (empty) "${el.text}"`;

          const id = `[${el.id}]`;
          const active = el.active ? ' ✓ACTIVE' : '';
          const disabled = el.disabled ? ' ✗DISABLED' : '';
          const checked = el.checked === true ? ' ☑ON' : el.checked === false ? ' ☐OFF' : '';
          const val = el.filled ? ' = [filled]' : '';
          const sensitive = el.sensitive ? ' [sensitive]' : '';
          const opts = el.options ? ` options:[${el.options.join(',')}]` : '';
          const req = el.required ? ' *required' : '';
          const sec = el.section ? ` in:"${el.section}"` : '';
          const aliases = Array.isArray(el.aliases) && el.aliases.length
            ? ` aliases:[${el.aliases.map(alias => `"${alias}"`).join(', ')}]`
            : '';
          const ico = el.icon ? ' (icon)' : '';
          const pos = el.pos ? ` @${el.pos}` : '';
          return `  ${id} ${el.type}(${el.tag || el.inputType || ''}) "${el.text}"${aliases}${active}${disabled}${checked}${val}${sensitive}${opts}${req}${sec}${ico}${pos}`;
        });
        parts.push(`\n[${zone}]`);
        parts.push(lines.join('\n'));
      }

      lastPageContext = parts.join('\n');
      return lastPageContext;
    }
  } catch (e) {
    Logger.warn('background', 'Page context extraction failed', e);
  }
  return '';
}

async function getConsoleLogs(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => window.__limova_console_logs || []
    });
    if (results?.[0]?.result?.length > 0) {
      return results[0].result
        .filter(log => ['warn', 'error'].includes(log.level))
        .slice(-20)
        .map(log => `[${log.level}] ${sanitizeDiagnostic(log.message)}`)
        .join('\n');
    }
  } catch (e) {}
  return '';
}

async function getPageTechnicalDiagnostics(tabId, since = 0) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: minimumTimestamp => ({
        console: (window.__limova_console_logs || [])
          .filter(entry => Number(entry.timestamp) >= minimumTimestamp)
          .filter(entry => ['warn', 'error'].includes(entry.level))
          .slice(-8),
        network: (window.__limova_network_events || [])
          .filter(entry => Number(entry.timestamp) >= minimumTimestamp)
          .slice(-12)
      }),
      args: [Number(since) || 0]
    });
    const data = results?.[0]?.result || {};
    const consoleEntries = Array.isArray(data.console) ? data.console.map(entry => ({
      level: entry.level === 'error' ? 'error' : 'warn',
      message: sanitizeDiagnostic(entry.message)
    })).filter(entry => entry.message) : [];
    const networkEntries = Array.isArray(data.network) ? data.network.map(entry => ({
      method: String(entry.method || 'GET').toUpperCase().slice(0, 10),
      target: sanitizeDiagnostic(entry.target).slice(0, 300),
      status: Math.max(0, Number(entry.status) || 0),
      durationMs: Math.max(0, Number(entry.durationMs) || 0)
    })).filter(entry => entry.target) : [];
    const summary = [
      ...consoleEntries.map(entry => `[console:${entry.level}] ${entry.message}`),
      ...networkEntries.map(entry => `[network] ${entry.method} ${entry.target} status:${entry.status || 'failed'} ${entry.durationMs}ms`)
    ].join('\n').slice(0, 4_000);
    return { console: consoleEntries, network: networkEntries, summary };
  } catch (_) {
    return { console: [], network: [], summary: '' };
  }
}

// ============================================================================
// Settings & Session
// ============================================================================

// API keys are managed server-side on the proxy — no local key storage needed

function handleResetSession() {
  const generation = ++sessionGeneration;
  forgetAgentTabRelease();
  conversationActionRules = [];
  publishActionPolicy();
  for (const controller of voiceTokenControllers) controller.abort();
  for (const controller of voiceTranscriptControllers) controller.abort();
  voiceTranscriptControllers.clear();
  const previousRemoteSessionId = sessionState.remoteSessionId;
  activeAbortController?.abort();
  activeAbortController = null;
  sessionState.conversationHistory = [];
  sessionState.remoteSessionId = null;
  // Keep a reset conversation isolated from account-wide memory, including
  // after voice reconnects or a service-worker restart. This does not delete it.
  sessionState.resetContext = true;
  sessionState.onboardingDocs = null;
  sessionState.onboardingPlan = null;
  sessionState.isActive = false;
  sessionState.lastUrl = null;
  sessionState.lastAnalysisTime = 0;
  pageChangedDuringTurn = null;
  recentRejectedActionTargets.clear();
  proxyAccessToken = null;
  proxyAccessTokenExpiresAt = 0;
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  pageContextVersion = 0;
  lastPageElements.clear();
  pageElementSnapshots.clear();
  lastPageContext = '';
  lastUserMessage = '';
  lastUserTurn = null;
  userTurnSequence = 0;
  userPageInteractionSequences.clear();
  voiceSessionActive = false;
  voiceSessionGeneration += 1;
  voiceTaskInstruction = '';
  voiceTaskHasWrittenFields = false;
  voiceContextWindowId = null;
  voiceContextTabId = null;
  voicePermissionTabId = null;
  externalPopupTabs.clear();
  saveVoiceRuntime(true);
  externalPopupFlow = null;
  if (externalPopupCloseTimer) clearTimeout(externalPopupCloseTimer);
  externalPopupCloseTimer = null;
  clearPendingActions();
  loadingRetries.clear();

  if (sessionState.lockedTabId) {
    chrome.tabs.sendMessage(sessionState.lockedTabId, { type: 'SESSION_STATE', active: false }).catch(() => {});
  }
  sessionState.lockedTabId = null;

  Logger.clearLogs();
  Logger.log('background', 'Session reset');
  saveSession(); // Immediate save on reset (not debounced)
  if (!previousRemoteSessionId) return { ok: true };
  return authorizedProxyFetch('/api/copilot/v2/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previousSessionId: previousRemoteSessionId, closePrevious: true })
  }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (generation !== sessionGeneration) return { ok: true };
    if (response.ok && data.sessionId) {
      sessionState.remoteSessionId = data.sessionId;
      await saveSession();
      return { ok: true, sessionId: data.sessionId };
    }
    return { ok: true, remoteResetPending: true };
  }).catch(error => {
    Logger.warn('memory', 'Remote session reset deferred', { code: errorCodeOf(error) });
    return { ok: true, remoteResetPending: true };
  });
}

// ============================================================================
// Helpers
// ============================================================================

async function hasAIProcessingConsent() {
  const stored = await chrome.storage.local.get(AI_CONSENT_KEY);
  return stored[AI_CONSENT_KEY] === true;
}

function privacySafeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${generalizePathname(url.pathname)}`;
  } catch (_) {
    return '';
  }
}

function boundedConversationHistory(history, maxMessages, maxCharacters) {
  const selected = [];
  let used = 0;
  for (let index = history.length - 1; index >= 0 && selected.length < maxMessages; index -= 1) {
    const message = history[index];
    const content = String(message?.content || '').slice(0, 8_000);
    if (!content) continue;
    if (used + content.length > maxCharacters) break;
    selected.unshift({ ...message, content });
    used += content.length;
  }
  return selected;
}

function analyticsSafePath(value) {
  try {
    return generalizePathname(new URL(value).pathname).slice(0, 100);
  } catch (_) {
    return '';
  }
}

function generalizePathname(pathname) {
  return String(pathname || '').split('/').map(segment => {
    if (/^\d{4,}$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment) || segment.length > 48) return ':id';
    return segment;
  }).join('/');
}

function sanitizeDiagnostic(value) {
  return String(value || '')
    .replace(/https?:\/\/[^\s"']+/gi, raw => {
      try {
        const url = new URL(raw);
        return `${url.origin}${url.pathname}`;
      } catch (_) {
        return '[url]';
      }
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt-redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email-redacted]')
    .replace(/\+?\d(?:[ .()-]?\d){7,}/g, (candidate, offset, source) => {
      const before = source[offset - 1] || '';
      const after = source[offset + candidate.length] || '';
      if (/[A-Za-z0-9_-]/.test(before) || /[A-Za-z0-9_-]/.test(after)) return candidate;
      const digitCount = candidate.replace(/\D/g, '').length;
      return digitCount >= 8 && digitCount <= 15 ? '[phone-redacted]' : candidate;
    })
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .slice(0, 500);
}

async function getProxyAccessToken(forceRefresh = false) {
  if (!forceRefresh && proxyAccessToken && Date.now() < proxyAccessTokenExpiresAt - PROXY_TOKEN_RENEWAL_MARGIN) {
    Logger.event('auth', 'AUTH_TOKEN_CACHE_HIT', { expiresInMs: proxyAccessTokenExpiresAt - Date.now() });
    return proxyAccessToken;
  }

  let stored;
  try {
    stored = await chrome.storage.local.get(CHARLY_AUTH_STORAGE_KEY);
  } catch (cause) {
    // A transient storage failure must never be interpreted as a logout. The
    // sidebar keeps its current authenticated UI while Chrome restores the
    // extension storage/service worker.
    throw codedError('AUTH_STATE_UNAVAILABLE', 'La session Charly est temporairement indisponible.', cause);
  }
  const session = stored[CHARLY_AUTH_STORAGE_KEY];
  if (typeof session?.token !== 'string' || session.token.length < 20 || Number(session.expiresAt) <= Date.now()) {
    await clearCharlyAuthSession(false);
    throw codedError('AUTH_SESSION_MISSING', 'Connecte-toi à Charly avec ton adresse Limova.');
  }
  proxyAccessToken = session.token;
  proxyAccessTokenExpiresAt = Number(session.expiresAt);
  Logger.event('auth', 'AUTH_SESSION_RESTORED', { expiresInMs: proxyAccessTokenExpiresAt - Date.now() });
  return proxyAccessToken;
}

// Token for analytics only: never clears or renews the session.
async function peekProxyAccessToken() {
  if (proxyAccessToken && Date.now() < proxyAccessTokenExpiresAt) return proxyAccessToken;
  const stored = await chrome.storage.local.get(CHARLY_AUTH_STORAGE_KEY).catch(() => ({}));
  const session = stored?.[CHARLY_AUTH_STORAGE_KEY];
  return typeof session?.token === 'string' && Number(session.expiresAt) > Date.now() ? session.token : null;
}

// Tells the proxy not to record server-side usage for this user either.
function analyticsOptOutHeader() {
  return analytics.isEnabled() ? {} : { 'X-Charly-Analytics': 'off' };
}

function onboardingAnalytics(plan) {
  return {
    total_steps: plan?.steps?.length || 0,
    revision: String(plan?.revision || plan?.version || 'embedded').slice(0, 100)
  };
}

async function clearCharlyAuthSession(notify = true) {
  proxyAccessToken = null;
  proxyAccessTokenExpiresAt = 0;
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  lastSyncedProfileHash = '';
  await chrome.storage.local.remove(CHARLY_AUTH_STORAGE_KEY).catch(() => {});
  if (notify) broadcastToSidebar({ type: 'AUTH_REQUIRED' });
}

async function requestCharlyOtp(email) {
  const response = await fetch(`${PROXY_URL}/api/auth/request-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: String(email || '').trim() })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    analytics.track('otp_failed', { error_code: 'AUTH_OTP_REQUEST_FAILED' });
    throw codedError('AUTH_OTP_REQUEST_FAILED', data.error || 'Impossible d’envoyer le code.');
  }
  analytics.track('otp_requested');
  return data;
}

async function verifyCharlyOtp(challenge, code) {
  const response = await fetch(`${PROXY_URL}/api/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...analyticsOptOutHeader() },
    body: JSON.stringify({ challenge, code: String(code || '').trim() })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.token !== 'string') {
    analytics.track('otp_failed', { error_code: 'AUTH_OTP_INVALID' });
    throw codedError('AUTH_OTP_INVALID', data.error || 'Code incorrect ou expiré.');
  }
  const expiresAt = Date.now() + Math.max(60, Number(data.expiresIn) || 0) * 1000;
  await chrome.storage.local.set({ [CHARLY_AUTH_STORAGE_KEY]: { token: data.token, expiresAt } });
  proxyAccessToken = data.token;
  proxyAccessTokenExpiresAt = expiresAt;
  Logger.event('auth', 'AUTH_OTP_VERIFIED', { expiresInMs: expiresAt - Date.now() });
  // Sent with the new token: the proxy links this install to the account.
  analytics.track('signed_in');
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  return { ok: true, authenticated: true };
}

async function getCharlyAuthState(validate = false) {
  try {
    const token = await getProxyAccessToken();
    if (!validate) return { authenticated: true };
    const response = await fetch(`${PROXY_URL}/api/auth/session`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });
    if (response.ok) return { authenticated: true };
    if (response.status === 401) {
      await clearCharlyAuthSession(false);
      return { authenticated: false };
    }
    return { authenticated: null, pending: true };
  } catch (error) {
    if (error?.code === 'AUTH_SESSION_MISSING') return { authenticated: false };
    return { authenticated: null, pending: true };
  }
}

async function getLimovaTabForAuthentication() {
  const activeTab = await getActiveLimovaTab();
  if (activeTab?.id) return activeTab;

  // The side panel can remain open while another tab or Chrome window has
  // focus. Authentication only needs a signed-in Limova page, so fall back to
  // the most recently accessed matching tab instead of claiming the session
  // is disconnected when Limova is already open in the background.
  const tabs = await chrome.tabs.query({ url: LIMOVA_APP_ORIGINS.map(origin => `${origin}/*`) });
  return tabs
    .filter(tab => tab?.id && isLimovaUrl(tab.url))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))[0] || null;
}

async function authorizedProxyFetch(path, options = {}, retry = true) {
  options.signal?.throwIfAborted();
  const operationId = Logger.createOperationId('proxy');
  const startedAt = Date.now();
  Logger.event('proxy', 'PROXY_REQUEST_STARTED', { path, method: options.method || 'GET', retryAllowed: retry }, operationId);
  const token = await getProxyAccessToken();
  options.signal?.throwIfAborted();
  let response;
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = path === '/api/live-token' ? 15_000 : 35_000;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forwardAbort = () => controller.abort(options.signal.reason);
  options.signal?.addEventListener?.('abort', forwardAbort, { once: true });
  try {
    response = await fetch(`${PROXY_URL}${path}`, {
      ...options,
      headers: { ...(options.headers || {}), ...analyticsOptOutHeader(), Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
  } catch (cause) {
    const deadlineExpired = timedOut || options.signal?.reason?.name === 'TimeoutError' || cause?.name === 'TimeoutError';
    const cancelled = options.signal?.aborted && !deadlineExpired;
    const code = deadlineExpired ? 'PROXY_REQUEST_TIMEOUT' : cancelled ? 'PROXY_REQUEST_ABORTED' : 'PROXY_NETWORK_FAILED';
    const error = codedError(code, deadlineExpired ? 'Le service Limova met trop de temps à répondre.' : cause?.message || 'Le proxy Limova est indisponible.', cause);
    if (!cancelled) {
      Logger.error('proxy', 'Proxy request failed before response', error, error.code, operationId);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener?.('abort', forwardAbort);
  }
  Logger.event('proxy', 'PROXY_RESPONSE_RECEIVED', {
    path,
    status: response.status,
    durationMs: Date.now() - startedAt
  }, operationId);
  if (response.status === 401 && retry) {
    Logger.warn('proxy', 'Proxy rejected Charly session', { path }, 'PROXY_TOKEN_EXPIRED', operationId);
    await clearCharlyAuthSession(true);
    throw codedError('AUTH_SESSION_MISSING', 'Ta session Charly a expiré. Reconnecte-toi pour continuer.');
  }
  return response;
}

async function getCopilotBootstrap(force = false, signal) {
  if (!force && copilotBootstrapCache && copilotBootstrapCacheExpiresAt > Date.now()) return copilotBootstrapCache;
  const response = await authorizedProxyFetch('/api/copilot/bootstrap', { method: 'GET', cache: 'no-store', signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw codedError('COPILOT_MEMORY_UNAVAILABLE', data.error || 'Mémoire temporairement indisponible.');
  copilotBootstrapCache = sessionState.resetContext ? {
    ...data,
    sessionId: sessionState.remoteSessionId,
    recentMessages: [],
    goals: [],
    greeting: null
  } : data;
  copilotBootstrapCacheExpiresAt = Date.now() + 30_000;
  return copilotBootstrapCache;
}

function sanitizeLimovaProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clean = (value, max) => typeof value === 'string'
    ? value.replace(/[\r\n<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
  const profile = {
    firstName: clean(raw.firstName, 80),
    lastName: clean(raw.lastName, 100),
    limovaUserId: clean(raw.limovaUserId || raw.id, 200),
    locale: clean(raw.locale, 12),
    timezone: clean(raw.timezone, 80)
  };
  Object.keys(profile).forEach(key => { if (!profile[key]) delete profile[key]; });
  return Object.keys(profile).length ? profile : null;
}

// The first name is who the user is, not conversation memory: it is kept
// across "new conversation" resets and sent with every turn, so Charly still
// knows it when the account-wide memory is set aside. Cleared on logout.
const USER_FIRST_NAME_KEY = 'limova_user_first_name_v1';

async function storedUserFirstName() {
  const stored = await chrome.storage.local.get(USER_FIRST_NAME_KEY).catch(() => ({}));
  return typeof stored?.[USER_FIRST_NAME_KEY] === 'string' ? stored[USER_FIRST_NAME_KEY].slice(0, 80) : '';
}

async function userFirstNameField() {
  const firstName = await storedUserFirstName();
  return firstName ? { userFirstName: firstName } : {};
}

async function syncLimovaProfile(rawProfile) {
  const profile = sanitizeLimovaProfile(rawProfile);
  if (!profile) return { ok: false, error: 'Profil invalide.' };
  if (profile.firstName) await chrome.storage.local.set({ [USER_FIRST_NAME_KEY]: profile.firstName }).catch(() => {});
  const serialized = JSON.stringify(profile);
  if (serialized === lastSyncedProfileHash) return { ok: true, unchanged: true };
  try {
    const response = await authorizedProxyFetch('/api/copilot/profile', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return { ok: false, unavailable: response.status >= 500 };
    lastSyncedProfileHash = serialized;
    copilotBootstrapCache = null;
    Logger.event('memory', 'COPILOT_PROFILE_SYNCED', { fields: Object.keys(profile).length });
    return data;
  } catch (error) {
    Logger.warn('memory', 'Copilot profile sync unavailable', { code: errorCodeOf(error) });
    return { ok: false, unavailable: true };
  }
}

async function setCopilotMemoryPreference(enabled) {
  const response = await authorizedProxyFetch('/api/copilot/preferences/memory', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !!enabled })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw codedError('COPILOT_MEMORY_PREFERENCE_FAILED', data.error || 'Impossible de modifier la personnalisation.');
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  return data;
}

async function exportCopilotData() {
  const response = await authorizedProxyFetch('/api/copilot/export', { method: 'GET', cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw codedError('COPILOT_EXPORT_FAILED', data.error || 'Export temporairement indisponible.');
  return { ok: true, data, filename: `charly-data-${new Date().toISOString().slice(0, 10)}.json` };
}

async function deleteCopilotData() {
  const response = await authorizedProxyFetch('/api/copilot/data', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw codedError('COPILOT_DELETE_FAILED', data.error || 'Suppression temporairement indisponible.');
  copilotBootstrapCache = null;
  copilotBootstrapCacheExpiresAt = 0;
  return { ok: true };
}

async function persistVoiceTranscript(role, content, generation = sessionGeneration, utteranceId = null) {
  if (generation !== sessionGeneration) return;
  const controller = new AbortController();
  voiceTranscriptControllers.add(controller);
  try {
    const sessionId = await ensureRemoteCopilotSession(generation, controller.signal);
    if (generation !== sessionGeneration || !sessionId) return;
    const response = await authorizedProxyFetch('/api/copilot/voice-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, text: content, sessionId, idempotencyKey: utteranceId ? `voice:${utteranceId}` : `voice:${crypto.randomUUID()}` }),
      signal: controller.signal
    });
    if (response.ok && generation === sessionGeneration) {
      copilotBootstrapCache = null;
      copilotBootstrapCacheExpiresAt = 0;
    }
  } catch (error) {
    if (generation === sessionGeneration) Logger.warn('memory', 'Voice transcript memory unavailable', { code: errorCodeOf(error) });
  } finally {
    voiceTranscriptControllers.delete(controller);
  }
}

async function getLiveToken(context) {
  // Not bound to the locked tab: starting voice moves Charly to the tab in
  // front. A stop or a reset still cancels it.
  const operation = { generation: sessionGeneration, voiceGeneration: voiceSessionGeneration };
  const controller = new AbortController();
  voiceTokenControllers.add(controller);
  try {
    if (!(await hasAIProcessingConsent())) return { ok: false, consentRequired: true };
    if (!isCurrentOperation(operation)) return cancelledOperation();
    const operationId = Logger.createOperationId('voice-token');
    Logger.event('voice', 'LIVE_TOKEN_REQUEST_STARTED', null, operationId);
    const trainingMode = context?.trainingMode === true && trainingState.active;
    const evaluationMode = evaluationState.active && Boolean(evaluationState.token);
    const sessionId = trainingMode || evaluationMode ? null : await ensureRemoteCopilotSession(operation.generation, controller.signal, operation);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    const freshContext = trainingMode
      ? { pageContext: '', contextVersion: pageContextVersion }
      : await getFreshVoiceContext(operationId, { operation });
    if (!isCurrentOperation(operation)) return cancelledOperation();
    const response = await authorizedProxyFetch(context.sdp ? '/api/live-session' : '/api/live-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        lang: currentLang,
        autonomyMode,
        actionPolicy: currentActionPolicy(),
        ...(context.sdp ? { sdp: context.sdp } : {}),
        trainingMode,
        // Tells the proxy this extension follows every site and handles
        // open_page and create_in_limova.
        capabilities: ['any_site', 'limova_handoff', 'browser_tasks', 'structured_verification', 'batch_fields', 'dismiss_popup'],
        ...(sessionState.resetContext ? { resetContext: true } : {}),
        ...(trainingMode || evaluationMode ? {} : await userFirstNameField()),
        ...(evaluationMode ? { evaluationCode: evaluationState.token } : {}),
        ...(sessionId ? { sessionId } : {}),
        pageContext: trainingMode ? '' : String(freshContext.pageContext || context.pageContext || lastPageContext),
        history: trainingMode || evaluationMode ? [] : boundedConversationHistory(
          sessionState.conversationHistory,
          CONVERSATION_HISTORY_MAX_MESSAGES,
          CONVERSATION_CONTEXT_MAX_CHARACTERS
        )
      })
    });
    if (!isCurrentOperation(operation)) return cancelledOperation();
    const data = await response.json().catch(() => ({}));
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (!response.ok) {
      const code = response.status === 429 ? 'LIVE_TOKEN_RATE_LIMITED' : response.status >= 500 ? 'LIVE_TOKEN_SERVICE_FAILED' : `LIVE_TOKEN_HTTP_${response.status}`;
      const error = codedError(code, data.error?.message || data.error || 'Session vocale indisponible.');
      Logger.error('voice', 'Live token request failed', error, code, operationId);
      throw error;
    }
    if (context.sdp && data.protocol !== 'gpt_live_webrtc_v1') {
      throw codedError('LIVE_SESSION_PROTOCOL_MISMATCH', 'Le service vocal doit être mis à jour pour cette version de Charly.');
    }
    Logger.event('voice', 'LIVE_TOKEN_REQUEST_SUCCEEDED', { model: data.model || 'unknown' }, operationId);
    return {
      ok: true,
      ...data,
      autonomyMode,
      actionPolicy: currentActionPolicy(),
      contextVersion: freshContext.contextVersion,
      visualCapture: trainingMode ? null : freshContext.visualCapture || null
    };
  } catch (error) {
    if (!isCurrentOperation(operation) || controller.signal.aborted) return cancelledOperation();
    throw error;
  } finally {
    voiceTokenControllers.delete(controller);
  }
}

async function getFreshVoiceContext(parentOperationId = null, { capture = false, operation = { generation: sessionGeneration } } = {}) {
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!(await hasAIProcessingConsent())) return { ok: false, consentRequired: true };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const operationId = parentOperationId || Logger.createOperationId('voice-context');
  const startedAt = Date.now();
  Logger.event('voice', 'VOICE_CONTEXT_REFRESH_STARTED', null, operationId);

  const tab = await getVoiceContextTab();
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!tab?.id) {
    const error = codedError('VOICE_CONTEXT_TAB_MISSING', 'Ouvre une page web pour que Charly puisse l’analyser et la piloter.');
    error.failureReason = voiceContextFailureReason;
    Logger.error('voice', 'Voice context tab missing', { name: error.name, failureReason: voiceContextFailureReason }, error.code, operationId);
    throw error;
  }

  if (isExternalSiteUrl(tab.url)) await ensureContentScript(tab.id).catch(() => {});
  if (sessionState.lockedTabId !== tab.id) lockTab(tab.id);
  const pageOperation = { ...operation, tabId: tab.id };
  const pageContext = await getPageContext(tab.id, pageOperation);
  if (!isCurrentOperation(pageOperation)) return cancelledOperation();
  if (!pageContext) {
    const error = codedError('VOICE_CONTEXT_UNAVAILABLE', 'Charly ne peut pas lire la page. Actualise l’onglet puis réessaie.');
    Logger.error('voice', 'Voice page context extraction failed', error, error.code, operationId);
    throw error;
  }

  const visualCapture = capture ? await capturePageAnalysis(tab.id, operationId) : null;
  if (!isCurrentOperation(pageOperation)) return cancelledOperation();
  const result = {
    ok: true,
    pageContext: pageContext,
    contextVersion: pageContextVersion,
    elementCount: lastPageElements.size,
    visualCapture
  };
  Logger.event('voice', 'VOICE_CONTEXT_REFRESH_SUCCEEDED', {
    durationMs: Date.now() - startedAt,
    contextVersion: result.contextVersion,
    characterCount: result.pageContext.length,
    elementCount: result.elementCount,
    hasNetworkMetadata: result.pageContext.includes('[network]'),
    hasVisualCapture: Boolean(visualCapture)
  }, operationId);
  return result;
}

async function handleUserPageInteraction(rawInteraction, sender) {
  if (evaluationState.active) {
    await recordEvaluationEvent({
      kind: 'manual_intervention',
      status: 'unexpected',
      path: sender?.tab?.url,
      targetLabel: String(rawInteraction?.label || '').slice(0, 160),
      manualIntervention: true,
      contextVersion: pageContextVersion
    });
  }
  if ((!sessionState.isActive && !voiceSessionActive) || trainingState.active) return { ok: true, ignored: true };
  if (!(await isSidebarOpen())) return { ok: true, ignored: true };
  const tabId = sender?.tab?.id;
  if (!tabId || (sessionState.lockedTabId && tabId !== sessionState.lockedTabId)) {
    return { ok: true, ignored: true };
  }
  const kind = ['click', 'input', 'scroll'].includes(rawInteraction?.kind) ? rawInteraction.kind : null;
  if (!kind) return { ok: false, error: 'Interaction invalide.' };
  const sequence = (userPageInteractionSequences.get(kind) || 0) + 1;
  userPageInteractionSequences.set(kind, sequence);
  await new Promise(resolve => setTimeout(resolve, kind === 'scroll' ? 220 : 320));
  if (sequence !== userPageInteractionSequences.get(kind) || (!sessionState.isActive && !voiceSessionActive)) {
    return { ok: true, deduplicated: true };
  }

  const label = String(rawInteraction?.label || '')
    .replace(/[\r\n<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  const zone = ['modal', 'nav', 'header', 'form', 'footer', 'main'].includes(rawInteraction?.zone)
    ? rawInteraction.zone
    : 'page';
  const operationId = Logger.createOperationId('user-interaction');
  try {
    const pageContext = await getPageContext(tabId);
    const interactionSummary = kind === 'click'
      ? `Interaction utilisateur observée : clic sur « ${label || 'contrôle sans libellé'} » (${zone}).`
      : kind === 'input'
        ? `Interaction utilisateur observée : champ « ${label || 'sans libellé'} » modifié (${zone}), sans lire sa valeur.`
        : 'Interaction utilisateur observée : la vue a été défilée.';
    const contextualUpdate = `${interactionSummary}\n${pageContext}`;
    const visualCapture = voiceSessionActive && kind !== 'input'
      ? await capturePageAnalysis(tabId, operationId)
      : null;

    if (voiceSessionActive) {
      broadcastToSidebar({
        type: 'VOICE_PAGE_CONTEXT',
        pageContext: contextualUpdate,
        contextVersion: pageContextVersion,
        source: `user_${kind}`,
        visualCapture
      });
    }
    Logger.event('observation', 'USER_PAGE_INTERACTION_OBSERVED', {
      kind,
      labelLength: label.length,
      zone,
      contextVersion: pageContextVersion,
      elementCount: lastPageElements.size,
      visualContextPushed: Boolean(visualCapture)
    }, operationId);
    return { ok: true, contextVersion: pageContextVersion };
  } catch (error) {
    Logger.warn('observation', 'User page interaction refresh failed', {
      kind,
      name: error?.name || 'Error'
    }, 'USER_PAGE_INTERACTION_REFRESH_FAILED', operationId);
    return { ok: false, error: 'Le contexte de page n’a pas pu être rafraîchi.' };
  }
}

async function storeVoiceUtterance({ role, text, utteranceId, final = true, taskInstruction, taskRevision, permissionBoundary = false }) {
  const generation = sessionGeneration;
  if (!['user', 'assistant'].includes(role) || !/^[a-zA-Z0-9:_-]{1,160}$/.test(utteranceId || '')) return { ok: false };
  if (!(await hasAIProcessingConsent()) || generation !== sessionGeneration) return { ok: false };
  if (taskRevision !== undefined && taskRevision !== voiceTaskRevision) return cancelledOperation();
  const content = String(text || '').trim().slice(0, 4000);
  if (!content) return { ok: false };
  if (trainingState.active || evaluationState.active) return final ? storeVoiceTranscript(role, content) : { ok: true };
  const previous = sessionState.conversationHistory.find(item => item.voiceUtteranceId === utteranceId);
  if (previous && previous.role !== role) return { ok: false };
  // Caption bubbles stay separate, but the intent guard must see the complete
  // current request (including a continuation after a pause). An idle caption
  // flush must not overwrite that request with one fragment or an old prefix.
  if (role === 'user') {
    const prefix = utteranceId.split(':')[0] + ':';
    const sequence = Number(utteranceId.split(':').at(-1));
    const newerUserExists = sessionState.conversationHistory.some(item => item.role === 'user'
      && item.voiceUtteranceId?.startsWith(prefix) && Number(item.voiceUtteranceId.split(':').at(-1)) > sequence);
    const sealed = final || permissionBoundary;
    if (!newerUserExists && (previous?.content !== content || (sealed && !previous?.voicePermissionSealed))) {
      await updateConversationRestrictions(content, sealed);
    }
    if (typeof taskInstruction === 'string' && taskRevision === voiceTaskRevision) voiceTaskInstruction = taskInstruction.trim();
    const instruction = voiceTaskInstruction || content;
    if (previous?.content !== content || lastUserTurn?.message !== instruction) rememberUserTurn(instruction, 'voice');
  }
  if (previous) previous.content = content;
  else {
    const sequence = Number(utteranceId.split(':').at(-1));
    const prefix = utteranceId.split(':')[0] + ':';
    const before = sessionState.conversationHistory.findIndex(item => item.voiceUtteranceId?.startsWith(prefix) && Number(item.voiceUtteranceId.split(':').at(-1)) > sequence);
    const item = { role, content, voiceUtteranceId: utteranceId };
    sessionState.conversationHistory.splice(before < 0 ? sessionState.conversationHistory.length : before, 0, item);
    countVoiceAnalytics(role === 'user' ? 'userTurns' : 'assistantTurns');
    analytics.track('voice_turn', { role });
  }
  sessionState.conversationHistory = sessionState.conversationHistory.slice(-CONVERSATION_HISTORY_MAX_MESSAGES);
  scheduleSave();
  const item = sessionState.conversationHistory.find(item => item.voiceUtteranceId === utteranceId);
  if (item && role === 'user') {
    item.voicePermissionSealed = final || permissionBoundary;
  }
  if (final && item && item.voicePersistedText !== content) {
    item.voicePersistedText = content;
    // Stable utterance ID prevents duplicate remote turns on delivery retries.
    await persistVoiceTranscript(role, content, generation, utteranceId);
  }
  return { ok: generation === sessionGeneration };
}

async function storeVoiceTranscript(role, text) {
  const generation = sessionGeneration;
  if (!(await hasAIProcessingConsent()) || !['user', 'assistant'].includes(role)) return { ok: false };
  if (generation !== sessionGeneration) return { ok: false };
  const content = String(text || '').trim().slice(0, 4_000);
  if (!content) return { ok: false };
  if (role === 'user' && !trainingState.active && !evaluationState.active) await updateConversationRestrictions(content);
  Logger.event('voice', 'VOICE_TRANSCRIPT_FINALIZED', { role, characterCount: content.length, contentExported: false });
  if (trainingState.active) {
    if (role === 'user') {
      await recordTrainingEvent({ kind: 'voice_note', path: sessionState.lastUrl || '/', label: content, payload: { source: 'microphone' } });
    }
    return { ok: role === 'user', trainingMode: true };
  }
  if (evaluationState.active) {
    if (role === 'user') rememberUserTurn(content, 'voice');
    if (role === 'assistant') {
      await recordEvaluationEvent({
        kind: 'response',
        status: 'ok',
        path: sessionState.lastUrl || '',
        contextVersion: pageContextVersion
      });
    }
    return { ok: true, evaluationMode: true };
  }
  if (role === 'user') rememberUserTurn(content, 'voice');
  sessionState.conversationHistory.push({ role, content });
  if (sessionState.conversationHistory.length > CONVERSATION_HISTORY_MAX_MESSAGES) {
    sessionState.conversationHistory = sessionState.conversationHistory.slice(-CONVERSATION_HISTORY_MAX_MESSAGES);
  }
  scheduleSave();
  await persistVoiceTranscript(role, content, generation);
  return { ok: true };
}

async function searchVoiceKnowledge(rawQuery) {
  if (!(await hasAIProcessingConsent())) return { ok: false, error: 'Consentement IA requis.' };
  const query = String(rawQuery || '').trim().slice(0, 500);
  if (query.length < 2) return { ok: false, error: 'Question trop courte.' };
  const { knowledge, status } = await getKnowledgeSearchResult(query, {
    url: sessionState.lastUrl || '',
    maxResults: 3,
    maxChars: 6_000
  });
  Logger.event('voice', 'VOICE_KB_SEARCH_COMPLETED', {
    queryLength: query.length,
    resultCharacters: knowledge.length,
    hasResults: Boolean(knowledge)
  });
  return knowledge
    ? { ok: true, knowledge }
    : status === 'not_found'
      ? { ok: false, status: 'not_found', failureCode: 'no_relevant_article', error: 'Aucun article pertinent trouvé.' }
      : { ok: false, failureCode: 'knowledge_unavailable', error: 'La documentation Limova est momentanément indisponible.' };
}

function formatLearnedActionHints(rawHints) {
  if (!Array.isArray(rawHints) || rawHints.length === 0) return '';
  const lines = [
    '#### Empreintes d’action démontrées',
    'Utilise ces signaux uniquement pour reconnaître une cible dans la carte DOM actuelle. L’identifiant numérique actuel reste obligatoire.',
  ];
  for (const step of rawHints.slice(0, 20)) {
    const target = step?.target && typeof step.target === 'object' ? step.target : {};
    const signals = [
      target.controlType && `type=${String(target.controlType).slice(0, 60)}`,
      target.role && `rôle=${String(target.role).slice(0, 50)}`,
      target.testId && `test-id=${String(target.testId).slice(0, 120)}`,
      target.domId && `id=${String(target.domId).slice(0, 120)}`,
      target.section && `section=${String(target.section).slice(0, 160)}`,
      target.hrefPath && `destination=${String(target.hrefPath).slice(0, 300)}`,
      target.occurrence && `occurrence=${Number(target.occurrence)}`,
    ].filter(Boolean).join(' · ');
    const expected = step?.expected && typeof step.expected === 'object' ? step.expected : {};
    lines.push(`${Number(step?.order) || lines.length - 1}. ${String(step?.action || 'action').slice(0, 30)} « ${String(step?.label || 'contrôle').slice(0, 240)} » sur ${String(step?.path || '/').slice(0, 300)}`);
    if (signals) lines.push(`   Cible apprise : ${signals}`);
    if (expected.path) lines.push(`   Page attendue : ${String(expected.path).slice(0, 300)}`);
    if (Array.isArray(expected.pageMarkers) && expected.pageMarkers.length) lines.push(`   État attendu : ${expected.pageMarkers.slice(0, 6).join(' · ')}`);
    if (Array.isArray(expected.network) && expected.network.length) lines.push(`   Effets techniques : ${expected.network.slice(0, 6).join(' · ')}`);
    if (expected.popup) lines.push('   Résultat attendu : fenêtre externe ouverte puis fermée.');
  }
  return lines.join('\n');
}

function formatRemoteKnowledge(results, maxChars) {
  if (!Array.isArray(results) || results.length === 0) return '';
  return results.map(result => {
    const learnedHints = formatLearnedActionHints(result.actionHints);
    return `### ${String(result.title || 'Article Limova')}\nSource: ${String(result.source || '')}\n${String(result.content || '')}${learnedHints ? `\n\n${learnedHints}` : ''}`;
  })
    .join('\n\n')
    .slice(0, maxChars);
}

async function getKnowledgeContext(rawQuery, options = {}) {
  return (await getKnowledgeSearchResult(rawQuery, options)).knowledge;
}

async function getKnowledgeSearchResult(rawQuery, options = {}) {
  const query = String(rawQuery || '').trim().slice(0, 2_000);
  const maxResults = Math.max(1, Math.min(10, Number(options.maxResults) || 5));
  const maxChars = Math.max(500, Math.min(12_000, Number(options.maxChars) || 8_000));
  let remoteAvailable = false;
  if (query.length >= 2) {
    options.signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(12_000);
    const controller = new AbortController();
    const forwardDeadline = () => controller.abort(deadline.reason);
    const forwardCancellation = () => controller.abort(options.signal.reason);
    deadline.addEventListener('abort', forwardDeadline, { once: true });
    options.signal?.addEventListener('abort', forwardCancellation, { once: true });
    try {
      const response = await authorizedProxyFetch('/api/knowledge/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, path: privacySafeUrl(options.url || sessionState.lastUrl || ''), locale: currentLang === 'fr' ? 'fr-FR' : currentLang === 'es' ? 'es-ES' : 'en-US', contentTypes: ['article', 'onboarding'], limit: maxResults }),
        signal: controller.signal
      });
      if (response.ok) {
        const data = await response.json();
        remoteAvailable = Array.isArray(data?.results);
        const formatted = formatRemoteKnowledge(data.results, maxChars);
        if (formatted) {
          Logger.event('knowledge', 'REMOTE_KB_SEARCH_SUCCEEDED', { revision: data.revision || null, articleIds: data.results.map(result => result.id), resultCount: data.results.length });
          return { knowledge: formatted, status: 'ok' };
        }
      }
      if (!remoteAvailable) Logger.warn('knowledge', 'Remote knowledge unavailable; embedded fallback used', { status: response.status }, 'REMOTE_KB_UNAVAILABLE');
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (String(error?.code || '').startsWith('AUTH_')) throw error;
      Logger.warn('knowledge', 'Remote knowledge request failed; embedded fallback used', { error: error?.name || 'unknown' }, 'REMOTE_KB_UNAVAILABLE');
    } finally {
      deadline.removeEventListener('abort', forwardDeadline);
      options.signal?.removeEventListener('abort', forwardCancellation);
    }
  }
  options.signal?.throwIfAborted();
  const knowledge = searchKB(query, { url: options.url || '', consoleLogs: options.consoleLogs || '', maxResults, maxChars });
  return { knowledge, status: knowledge ? 'ok' : remoteAvailable ? 'not_found' : 'unavailable' };
}

async function getPublishedOnboardingTemplate() {
  if (onboardingTemplateCacheExpiresAt > Date.now()) return onboardingTemplateCache;
  try {
    const response = await authorizedProxyFetch('/api/onboarding/template', { method: 'GET' });
    if (!response.ok) throw new Error(`ONBOARDING_TEMPLATE_HTTP_${response.status}`);
    const template = await response.json();
    if (template?.revision === 'onboarding_fallback' && template.template === null) {
      onboardingTemplateCache = null;
      onboardingTemplateCacheExpiresAt = Date.now() + 60_000;
      Logger.event('knowledge', 'ONBOARDING_TEMPLATE_NOT_PUBLISHED');
      return null;
    }
    if (!template || !Array.isArray(template.steps) || template.steps.length === 0) return null;
    onboardingTemplateCache = template;
    onboardingTemplateCacheExpiresAt = Date.now() + 60_000;
    Logger.event('knowledge', 'ONBOARDING_TEMPLATE_LOADED', {
      revision: String(template.revision || 'unknown'),
      version: Number(template.version || 0),
      stepCount: template.steps.length
    });
    return template;
  } catch (error) {
    if (String(error?.code || '').startsWith('AUTH_')) throw error;
    Logger.warn('knowledge', 'Published onboarding template unavailable; embedded fallback used', { error: error?.name || 'unknown' });
    return null;
  }
}

function captureVoiceOperation() {
  return { generation: sessionGeneration, voiceGeneration: voiceSessionGeneration,
    policyRevision: actionPolicyRevision,
    ...(voiceTaskRevision > 0 ? { taskRevision: voiceTaskRevision } : {}), tabId: sessionState.lockedTabId };
}

function isCurrentOperation(operation) {
  return operation.generation === sessionGeneration
    && !operation.signal?.aborted
    && (operation.voiceGeneration === undefined || operation.voiceGeneration === voiceSessionGeneration)
    && (operation.taskRevision === undefined || operation.taskRevision === voiceTaskRevision)
    && (operation.tabId == null || operation.tabId === sessionState.lockedTabId);
}

function cancelledOperation() {
  return { ok: false, cancelled: true, error: 'Cette commande appartient à une session arrêtée ou réinitialisée.' };
}

async function proposeVoiceAction(elementId, requestedContextVersion, toolIntent = {}, operation = captureVoiceOperation()) {
  if (trainingState.active) return { ok: false, error: 'Mode formateur actif : Charly observe sans agir.' };
  if (!(await hasAIProcessingConsent()) || !Number.isInteger(elementId)) return { ok: false };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!sessionState.lockedTabId) return { ok: false, error: 'Aucun onglet Limova actif.' };
  if (Number.isInteger(requestedContextVersion) && requestedContextVersion !== pageContextVersion) {
    const snapshot = pageElementSnapshots.get(requestedContextVersion);
    const original = snapshot?.get(elementId);
    if (original) {
      await getFreshVoiceContext(null, { operation }).catch(() => null);
      if (!isCurrentOperation(operation)) return cancelledOperation();
      const command = resolveElementCommand(elementId, requestedContextVersion, snapshot, 'action');
      if (command) {
        elementId = command.id;
        requestedContextVersion = command.contextVersion;
      }
    }
    if (requestedContextVersion !== pageContextVersion) return { ok: false, status: 'unexpected',
      failureCode: 'stale_context', error: 'La carte DOM a changé. Utilise la nouvelle carte pour retrouver la cible.', retryWithFreshContext: true,
      pageContext: lastPageContext, contextVersion: pageContextVersion };
  }
  const element = lastPageElements.get(elementId);
  if (!element || element.disabled) return { ok: false, failureCode: element?.disabled ? 'target_disabled' : 'target_missing', error: 'Élément absent ou indisponible.' };
  const voiceTurn = lastUserTurn
    && lastUserTurn.source === 'voice'
    && Date.now() - lastUserTurn.createdAt <= ACTION_INTENT_MAX_AGE_MS
      ? lastUserTurn
      : null;
  if (!voiceTurn) {
    return {
      ok: false,
      clarificationRequired: true,
      error: 'Aucune demande vocale récente ne peut être associée à ce clic.'
    };
  }
  return proposeOrExecuteAction(elementId, voiceTurn.message, {
    toolExplicitRequest: toolIntent.explicitRequest === true,
    targetLabel: toolIntent.targetLabel,
    desiredChecked: toolIntent.desiredChecked,
    requestedContextVersion,
    operation
  });
}

async function dismissVoicePopup(contextVersion, operation = captureVoiceOperation()) {
  if (trainingState.active || !(await hasAIProcessingConsent()) || !isCurrentOperation(operation) || !operation.tabId) return { ok: false };
  const permission = authorizationFor(['navigate']);
  if (permission === 'deny') return deniedByUser();
  if (permission === 'confirm' && !operation.userApproved) return requestActionApproval({ kind: 'popup', label: 'Fermer le sélecteur temporaire', risk: 'low', operation },
    () => dismissVoicePopup(contextVersion, { ...operation, userApproved: true }));
  if (contextVersion !== pageContextVersion) return { ok: false, status: 'unexpected', retryWithFreshContext: true, error: 'La carte DOM a changé.' };
  const result = await sendContentMessage(operation.tabId, {
    type: 'DISMISS_TRANSIENT_POPUP', contextVersion, taskRevision: operation.taskRevision
  }, true, operation).catch(() => ({ ok: false, failureCode: 'content_script_unavailable' }));
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const fresh = await getFreshVoiceContext(null, { capture: true, operation });
  if (!isCurrentOperation(operation)) return cancelledOperation();
  Logger.event('action', 'POPUP_DISMISS_COMPLETED', { ok: result?.ok === true, dismissed: result?.dismissed === true,
    method: ['escape', 'outside_pointer'].includes(result?.dismissalMethod) ? result.dismissalMethod : null });
  return { ...fresh, ...result };
}

async function setVoiceControlState(elementId, checked, contextVersion, targetLabel) {
  if (typeof checked !== 'boolean') return { ok: false, error: 'État coché requis.' };
  if (Number.isInteger(contextVersion) && contextVersion !== pageContextVersion) {
    const command = resolveElementCommand(elementId, contextVersion, pageElementSnapshots.get(contextVersion), 'action');
    if (!command) return { ok: false, status: 'unexpected', retryWithFreshContext: true, failureCode: 'stale_context',
      pageContext: lastPageContext, contextVersion: pageContextVersion, error: 'Le contrôle a changé. Utilise son identifiant actuel.' };
    elementId = command.id;
    contextVersion = command.contextVersion;
  }
  const element = lastPageElements.get(elementId);
  if (!element || !['checkbox', 'radio', 'toggle'].includes(element.type)) return { ok: false, error: 'La cible n’est pas un contrôle de sélection.' };
  const label = normalizeActionLanguage(targetLabel);
  const candidates = [...lastPageElements.values()].filter(candidate => ['checkbox', 'radio', 'toggle'].includes(candidate.type)
    && label && fieldMatchesTargetLabel(candidate, targetLabel));
  if (candidates.length !== 1 || candidates[0].id !== elementId) return { ok: false, clarificationRequired: true,
    error: 'Le contrôle demandé n’est pas identifié de façon unique. Précise son libellé ou son contexte.' };
  return proposeVoiceAction(elementId, contextVersion, { explicitRequest: true, targetLabel, desiredChecked: checked });
}

async function selectVoiceControl(targetLabel, checked) {
  const startedAt = Date.now();
  const operation = { ...captureVoiceOperation(), tabId: null };
  const query = normalizeActionLanguage(targetLabel);
  if (query.length < 3 || typeof checked !== 'boolean') return { ok: false, clarificationRequired: true, error: 'Précise le nom du contrôle et son état souhaité.' };
  const fresh = await getFreshVoiceContext(null, { operation });
  if (!fresh.ok) return fresh;
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const controls = [...lastPageElements.values()].filter(element => ['checkbox', 'radio', 'toggle'].includes(element.type));
  const exact = controls.filter(element => semanticTargetLabels(element).includes(query));
  const tokens = query.split(' ').filter(token => !['agenda', 'calendrier', 'case', 'cocher', 'interrupteur', 'de', 'du', 'd', 'l', 'le', 'la'].includes(token));
  const matches = exact.length ? exact : controls.filter(element => semanticTargetLabels(element)
    .some(label => tokens.length > 0 && tokens.every(token => label.split(' ').includes(token))));
  if (matches.length !== 1) {
    Logger.event('voice', 'VOICE_SELECTION_COMPLETED', { outcome: matches.length ? 'ambiguous' : 'not_found', matchCount: matches.length, durationMs: Date.now() - startedAt });
    return { ok: false, status: matches.length ? 'ambiguous' : 'not_found', clarificationRequired: true,
      matches: matches.map(element => ({ targetLabel: element.text, checked: element.checked })),
      error: matches.length ? 'Plusieurs contrôles correspondent. Demande quel libellé exact choisir.' : 'Aucun contrôle de sélection correspondant n’est exposé sur cette page. Ne défile pas dans la grille sans savoir où chercher.' };
  }
  const target = matches[0];
  const voiceTurn = lastUserTurn?.source === 'voice' && Date.now() - lastUserTurn.createdAt <= ACTION_INTENT_MAX_AGE_MS ? lastUserTurn : null;
  const words = actionTargetTokens(voiceTurn?.message);
  const targetWords = elementActionTokens(target).filter(word => !['agenda', 'calendrier', 'case'].includes(word));
  const selectionIntent = /(?:^|\s)(?:affiche|afficher|montre|montrer|masque|masquer|coche|cocher|decoche|decocher|desactive|desactiver)(?:\s|$)/.test(normalizeActionLanguage(voiceTurn?.message))
    && words.some(word => targetWords.some(targetWord => actionTokenMatches(word, targetWord)));
  if (!voiceTurn || !(resolveActionIntent(voiceTurn.message, target).explicit || selectionIntent)) return { ok: false, clarificationRequired: true,
    error: 'La dernière consigne ne demande pas explicitement cette sélection. Confirme le contrôle à activer ou à masquer.' };
  const result = await setVoiceControlState(target.id, checked, fresh.contextVersion, target.text);
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!result.ok) return result;
  const proof = await verifyVoiceResult([{ kind: 'control_checked', targetLabel: target.text, checked }]);
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const durationMs = Date.now() - startedAt;
  Logger.event('voice', 'VOICE_SELECTION_COMPLETED', { outcome: proof.ok ? 'confirmed' : 'not_confirmed', matchCount: 1, unchanged: Boolean(result.unchanged), durationMs });
  return { ...proof, targetLabel: target.text, checked, unchanged: Boolean(result.unchanged), durationMs,
    verification: { ...proof.verification, scope: 'selection_state' },
    // Keep the full map locally; the model needs only the selected control and
    // its proof for this operation, rather than another copy of the whole page.
    pageContext: `${String(proof.pageContext || '').split('\n').slice(0, 4).join('\n')}\n[contrôle vérifié]\n${target.text}: ${checked ? 'coché' : 'décoché'}.\nLa sélection est ${proof.ok ? 'confirmée' : 'non confirmée'} ; le contenu des rendez-vous n’a pas été vérifié par cette opération.` };
}

async function verifyVoiceResult(conditions, operation = captureVoiceOperation(), currentPage = null) {
  const fresh = currentPage || await getFreshVoiceContext(null, { operation });
  if (!fresh.ok || !isCurrentOperation(operation)) return fresh;
  const valid = Array.isArray(conditions) && conditions.length > 0 && conditions.length <= 10;
  const tab = await chrome.tabs.get(sessionState.lockedTabId).catch(() => null);
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const texts = valid ? conditions.filter(condition => condition?.kind === 'text_present' && typeof condition.text === 'string' && condition.text.trim() && condition.text.length <= 500).map(condition => condition.text) : [];
  const observed = texts.length ? await sendContentMessage(sessionState.lockedTabId, {
    type: 'VERIFY_VISIBLE_TEXTS', contextVersion: fresh.contextVersion, texts
  }, true, operation).catch(() => null) : null;
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const checks = valid ? conditions.map(condition => {
    if (condition?.kind === 'text_present' && typeof condition.text === 'string' && condition.text.trim()) {
      const index = texts.indexOf(condition.text);
      return { kind: condition.kind, matched: observed?.ok && Array.isArray(observed.matches)
        ? index >= 0 && observed.matches[index] === true
        : fresh.pageContext.toLocaleLowerCase().includes(condition.text.trim().toLocaleLowerCase()) };
    }
    if (condition?.kind === 'url_path' && typeof condition.path === 'string' && condition.path.startsWith('/')) {
      let path; try { path = new URL(tab?.url).pathname; } catch (_) {}
      return { kind: condition.kind, matched: path === condition.path };
    }
    if (condition?.kind === 'control_checked' && typeof condition.checked === 'boolean' && typeof condition.targetLabel === 'string') {
      const label = normalizeActionLanguage(condition.targetLabel);
      const candidates = [...lastPageElements.values()].filter(element => ['checkbox', 'radio', 'toggle'].includes(element.type)
        && label && semanticTargetLabels(element).includes(label));
      return { kind: condition.kind, matched: candidates.length === 1 && candidates[0].checked === condition.checked };
    }
    return { kind: 'invalid', matched: false };
  }) : [];
  const confirmed = valid && checks.every(check => check.matched);
  const verification = { status: confirmed ? 'confirmed' : valid ? 'not_confirmed' : 'unverified', checks };
  Logger.event('voice', 'VOICE_RESULT_VERIFIED', { status: verification.status, conditionCount: checks.length });
  return { ...fresh, ok: confirmed, verification, verificationRequired: !confirmed,
    ...(!confirmed ? { status: 'unexpected', error: valid ? 'Les conditions attendues ne sont pas toutes observées.' : 'La page a été relue ; fournissez des conditions observables pour confirmer le résultat.' } : {}) };
}

async function scrollVoicePage(rawDirection, rawAmount, rawElementId, requestedContextVersion, operation = captureVoiceOperation()) {
  if (trainingState.active) return { ok: false, error: 'Mode formateur actif : Charly observe sans agir.' };
  if (!(await hasAIProcessingConsent())) return { ok: false, error: 'Consentement IA requis.' };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!sessionState.lockedTabId) return { ok: false, error: 'Aucun onglet Limova actif.' };
  const direction = ['up', 'down', 'top', 'bottom'].includes(rawDirection) ? rawDirection : null;
  const amount = ['small', 'medium', 'large'].includes(rawAmount) ? rawAmount : 'medium';
  let elementId = Number.isInteger(rawElementId) ? rawElementId : undefined;
  let activeContextVersion = pageContextVersion;
  if (!direction) return { ok: false, clarificationRequired: true, error: 'Direction de défilement invalide.' };
  if (Number.isInteger(requestedContextVersion) && requestedContextVersion !== pageContextVersion) {
    const original = elementId ? pageElementSnapshots.get(requestedContextVersion)?.get(elementId) : null;
    const fresh = await getFreshVoiceContext(null, { operation }).catch(() => null);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    activeContextVersion = fresh?.contextVersion || pageContextVersion;
    if (elementId) {
      const remapped = original
        ? resolveElementCommand(
          elementId,
          requestedContextVersion,
          new Map([[elementId, original]]),
          'scroll',
          activeContextVersion,
          lastPageElements
        )
        : null;
      if (!remapped) {
        return {
          ok: false,
          status: 'unexpected',
          error: 'La zone de défilement n’existe plus.',
          pageContext: fresh?.pageContext || lastPageContext,
          contextVersion: activeContextVersion,
          elementCount: lastPageElements.size,
          retryWithFreshContext: true
        };
      }
      elementId = remapped.id;
    }
  }
  if (elementId && !lastPageElements.has(elementId)) {
    return { ok: false, status: 'unexpected', error: 'La zone de défilement n’existe plus.', retryWithFreshContext: true };
  }

  const scrollPermission = authorizationFor(['scroll']);
  if (scrollPermission === 'deny') return deniedByUser();
  if (scrollPermission === 'confirm' && !operation.userApproved) {
    return requestActionApproval({ kind: 'scroll', label: 'Faire défiler la page', risk: 'low', operation },
      () => scrollVoicePage(rawDirection, rawAmount, rawElementId, requestedContextVersion, { ...operation, userApproved: true }));
  }
  const operationId = Logger.createOperationId('scroll');
  let result;
  try {
    result = await sendContentMessage(operation.tabId, {
      type: 'EXECUTE_PAGE_SCROLL',
      direction,
      amount,
      ...(elementId ? { elementId } : {}),
      contextVersion: activeContextVersion
    }, true, operation);
  } catch (_) {
    result = { ok: false, error: 'La page Limova ne répond plus.' };
  }
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const pageContext = await getPageContext(operation.tabId, operation).catch(() => '');
  if (!isCurrentOperation(operation)) return cancelledOperation();
  Logger.event('action', result?.ok ? 'PAGE_SCROLL_SUCCEEDED' : 'PAGE_SCROLL_FAILED', {
    direction,
    amount,
    moved: Boolean(result?.moved),
    contextVersion: pageContextVersion
  }, operationId);
  return {
    ok: result?.ok === true,
    moved: Boolean(result?.moved),
    atStart: Boolean(result?.atStart),
    atEnd: Boolean(result?.atEnd),
    pageContext,
    contextVersion: pageContextVersion,
    elementCount: lastPageElements.size,
    error: result?.error || (result?.ok ? undefined : 'Le défilement n’a pas modifié la page.')
  };
}

const WRITABLE_TEXT_INPUT_TYPES = new Set(['text', 'textarea', 'email', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'select']);

function isWritableTextElement(element) {
  return element?.type === 'input'
    && !element.disabled
    && !element.sensitive
    && WRITABLE_TEXT_INPUT_TYPES.has(String(element.inputType || 'text').toLowerCase());
}

function fieldMatchesTargetLabel(element, targetLabel) {
  const declared = normalizeActionLanguage(targetLabel);
  if (!declared) return false;
  const labels = semanticTargetLabels(element);
  return labels.some(label => label === declared
    || (declared.length >= 4 && label.includes(declared))
    || (label.length >= 4 && declared.includes(label)));
}

function resolveCurrentTextField(elementId, requestedVersion, targetLabel = '', explicitVersion = false) {
  const requestedSnapshot = pageElementSnapshots.get(requestedVersion);
  const original = requestedSnapshot?.get(elementId)
    || (requestedVersion === pageContextVersion ? lastPageElements.get(elementId) : null);
  const currentExact = lastPageElements.get(elementId);
  const writableFields = [...lastPageElements.entries()].filter(([, candidate]) => isWritableTextElement(candidate));

  if (requestedVersion === pageContextVersion && isWritableTextElement(currentExact)) {
    // The fresh ID already disambiguates repeated labels (e.g. two dates).
    if (!explicitVersion && writableFields.filter(([, candidate]) => normalizeActionLanguage(candidate.text) === normalizeActionLanguage(currentExact.text)).length > 1) {
      return { id: null, element: currentExact, reason: 'ambiguous_fields', candidateCount: writableFields.length };
    }
    if (!targetLabel || fieldMatchesTargetLabel(currentExact, targetLabel)) {
      return { id: elementId, element: currentExact, reason: 'exact', candidateCount: 1 };
    }
  }

  if (isWritableTextElement(original)) {
    const remapped = resolveElementCommand(
      elementId,
      requestedVersion,
      new Map([[elementId, original]]),
      'text_input',
      pageContextVersion,
      lastPageElements
    );
    const candidate = remapped ? lastPageElements.get(remapped.id) : null;
    if (isWritableTextElement(candidate)
      && (!targetLabel || fieldMatchesTargetLabel(candidate, targetLabel))) {
      return { id: remapped.id, element: candidate, reason: 'stale_exact_remap', candidateCount: 1 };
    }
  }

  if (targetLabel) {
    const labelled = writableFields.filter(([, candidate]) => fieldMatchesTargetLabel(candidate, targetLabel));
    if (labelled.length === 1) {
      const [id, element] = labelled[0];
      return { id, element, reason: 'semantic_label', candidateCount: 1 };
    }
    if (labelled.length > 1) return { id: null, element: null, reason: 'ambiguous_label', candidateCount: labelled.length };
  }

  if (!targetLabel && writableFields.length === 1) {
    const [id, element] = writableFields[0];
    return { id, element, reason: 'single_writable_field', candidateCount: 1 };
  }
  return {
    id: null,
    element: original || currentExact || null,
    reason: writableFields.length > 1 ? 'ambiguous_fields' : 'field_unavailable',
    candidateCount: writableFields.length
  };
}

async function typeVoiceText(elementId, rawText, requestedContextVersion, targetLabel = '', operation = captureVoiceOperation()) {
  if (!(await hasAIProcessingConsent()) || !Number.isInteger(elementId)) return { ok: false };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!sessionState.lockedTabId) return { ok: false, error: 'Aucun onglet Limova actif.' };
  const operationId = Logger.createOperationId('text-input');
  const requestedVersion = Number.isInteger(requestedContextVersion) ? requestedContextVersion : pageContextVersion;
  const rejectWithFreshContext = async (error, options = {}) => {
    const failureCode = textInputFailureCode(error, options.failureCode);
    Logger.warn('action', 'Text input target rejected before execution', {
      elementId,
      requestedContextVersion: requestedVersion,
      currentContextVersion: pageContextVersion,
      reason: failureCode,
      candidateCount: Number(options.candidateCount || 0),
      clarificationRequired: Boolean(options.clarificationRequired),
      ...safeElementDiagnostic(options.element)
    }, 'TEXT_INPUT_TARGET_REJECTED', operationId);
    return enrichBlockedActionWithFreshContext({
      ok: false,
      status: options.status || 'unexpected',
      clarificationRequired: Boolean(options.clarificationRequired),
      error,
      failureCode
    }, operationId, failureCode, operation);
  };

  if (requestedVersion !== pageContextVersion && !pageElementSnapshots.has(requestedVersion)) {
    await getFreshVoiceContext(operationId, { operation }).catch(() => null);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (!targetLabel) return rejectWithFreshContext('La cible de l’ancienne carte ne peut plus être identifiée.', {
      failureCode: 'stale_context', clarificationRequired: true
    });
  }
  const requestedElement = pageElementSnapshots.get(requestedVersion)?.get(elementId)
    || (requestedVersion === pageContextVersion ? lastPageElements.get(elementId) : null);
  if (requestedElement?.type === 'input') {
    if (requestedElement.sensitive) {
      return rejectWithFreshContext('Charly ne peut pas renseigner un champ sensible.', {
        element: requestedElement,
        status: 'blocked',
        failureCode: 'sensitive_field'
      });
    }
    if (requestedVersion === pageContextVersion && requestedElement.disabled) {
      return rejectWithFreshContext('Le champ demandé est absent ou indisponible.', {
        element: requestedElement,
        failureCode: 'field_unavailable'
      });
    }
    if (!WRITABLE_TEXT_INPUT_TYPES.has(String(requestedElement.inputType || 'text').toLowerCase())) {
      return rejectWithFreshContext('Ce type de champ ne peut pas être renseigné par dictée.', {
        element: requestedElement,
        failureCode: 'unsupported_field_type'
      });
    }
  }

  let resolution = resolveCurrentTextField(elementId, requestedVersion, targetLabel, Number.isInteger(requestedContextVersion));
  if (!resolution.id && resolution.candidateCount === 0) {
    const fresh = await getFreshVoiceContext(operationId, { operation }).catch(() => null);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (fresh?.ok) resolution = resolveCurrentTextField(elementId, requestedVersion, targetLabel, Number.isInteger(requestedContextVersion));
  }
  const element = resolution.element;
  if (!resolution.id || !element) {
    const ambiguous = resolution.candidateCount > 1;
    return rejectWithFreshContext(
      ambiguous
        ? 'Plusieurs champs correspondent à cette demande. Demande lequel utiliser.'
        : 'Le champ demandé est absent ou indisponible.',
      {
        element,
        status: ambiguous ? 'blocked' : 'unexpected',
        clarificationRequired: ambiguous,
        candidateCount: resolution.candidateCount,
        failureCode: ambiguous ? 'ambiguous_field' : 'field_unavailable'
      }
    );
  }
  const resolvedElementId = resolution.id;
  if (resolvedElementId !== elementId || resolution.reason !== 'exact') {
    Logger.event('action', 'TEXT_INPUT_TARGET_REMAPPED', {
      requestedElementId: elementId,
      resolvedElementId,
      requestedContextVersion: requestedVersion,
      currentContextVersion: pageContextVersion,
      reason: resolution.reason,
      ...safeElementDiagnostic(element)
    }, operationId);
  }
  if (element.sensitive) {
    return rejectWithFreshContext('Charly ne peut pas renseigner un champ sensible.', { element, status: 'blocked', failureCode: 'sensitive_field' });
  }
  if (!WRITABLE_TEXT_INPUT_TYPES.has(String(element.inputType || 'text').toLowerCase())) {
    return rejectWithFreshContext('Ce type de champ ne peut pas être renseigné par dictée.', { element, failureCode: 'unsupported_field_type' });
  }

  const text = String(rawText || '').trim();
  if (!text) {
    return rejectWithFreshContext('Le texte à saisir n’est pas précisé.', { element, clarificationRequired: true, failureCode: 'missing_text' });
  }
  if (text.length > 4_000) {
    return rejectWithFreshContext('Le texte dicté est trop long. Demande une version plus courte.', { element, clarificationRequired: true, failureCode: 'field_length_limit' });
  }

  const inputPermission = authorizationFor(['fill']);
  if (inputPermission === 'deny') return deniedByUser();
  if (inputPermission === 'confirm' && !operation.userApproved) {
    const approvedVersion = pageContextVersion;
    return requestActionApproval({ kind: 'text_input', elementId: resolvedElementId, label: `Renseigner « ${element.text || targetLabel || 'ce champ'} »`, detail: text,
      risk: 'low', operation, operationId }, () => typeVoiceText(resolvedElementId, text, approvedVersion, targetLabel || element.text, { ...operation, userApproved: true }));
  }
  Logger.event('action', 'TEXT_INPUT_STARTED', {
    elementId: resolvedElementId,
    requestedElementId: elementId,
    contextVersion: pageContextVersion,
    characterCount: text.length,
    inputType: element.inputType || 'text',
    zone: element.zone || 'page'
  }, operationId);

  let result;
  try {
    result = await sendContentMessage(operation.tabId, {
      type: 'TYPE_ELEMENT_TEXT',
      id: resolvedElementId,
      contextVersion: pageContextVersion,
      text
    }, true, operation);
  } catch (_) {
    result = { ok: false, error: 'La page Limova ne répond plus.' };
  }
  if (!isCurrentOperation(operation)) return cancelledOperation();
  let executedElementId = resolvedElementId;
  if (result?.failureCode === 'action_policy_changed') return result;
  if (result?.ok !== true) {
    Logger.warn('action', 'Initial text input attempt rejected by page', {
      elementId: resolvedElementId,
      requestedElementId: elementId,
      contextVersion: pageContextVersion,
      reason: textInputFailureCode(result?.error),
      error: String(result?.error || '').slice(0, 160),
      status: result?.status || 'unexpected'
    }, 'TEXT_INPUT_INITIAL_ATTEMPT_FAILED', operationId);
    if (['invalid_field_value', 'ambiguous_field', 'sensitive_field', 'unsupported_field_type', 'missing_text', 'field_length_limit'].includes(result?.failureCode)) {
      return rejectWithFreshContext(result.error, { element, status: 'blocked', clarificationRequired: true, failureCode: result.failureCode });
    }
    const recovery = await refreshAndRetryElementCommand({
      requestedId: resolvedElementId,
      expectedContextVersion: pageContextVersion,
      descriptor: element,
      commandType: 'text_input',
      message: { type: 'TYPE_ELEMENT_TEXT', text },
      operationId,
      operation
    }).catch(() => null);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (recovery?.result?.ok === true) {
      result = recovery.result;
      executedElementId = recovery.command.id;
    } else {
      const error = recovery?.result?.error || result?.error || 'La saisie a été refusée par la page.';
      Logger.warn('action', 'Text input failed after one contextual recovery', {
        elementId: resolvedElementId,
        requestedElementId: elementId,
        recoveredId: recovery?.command?.id || null,
        characterCount: text.length,
        reason: textInputFailureCode(error),
        ...safeElementDiagnostic(element)
      }, 'TEXT_INPUT_RECOVERY_EXHAUSTED', operationId);
      return enrichBlockedActionWithFreshContext({
        ok: false,
        status: 'unexpected',
        clarificationRequired: Boolean(result?.clarificationRequired),
        error,
        failureCode: safeFailureReason(recovery?.result?.failureCode || result?.failureCode) || textInputFailureCode(error)
      }, operationId, 'text_input_retry_failed', operation);
    }
  }
  if (result?.ok === true && voiceSessionActive && lastUserTurn?.source === 'voice') {
    voiceTaskHasWrittenFields = true;
    saveVoiceRuntime();
  }
  Logger.event('action', result?.ok === true ? 'TEXT_INPUT_SUCCEEDED' : 'TEXT_INPUT_FAILED', {
    elementId: executedElementId,
    requestedElementId: elementId,
    ok: result?.ok === true,
    characterCount: text.length,
    inputVerified: result?.inputVerified === true,
    errorCode: result?.error ? textInputFailureCode(result.error) : null,
    ...safeElementDiagnostic(element)
  }, operationId);
  const response = {
    ok: result?.ok === true,
    clarificationRequired: Boolean(result?.clarificationRequired),
    failureCode: result?.ok === true ? undefined : safeFailureReason(result?.failureCode || textInputFailureCode(result?.error)),
    error: result?.error || (result?.ok === true ? undefined : 'La saisie a été refusée par la page.')
  };
  if (executedElementId !== elementId) {
    response.contextVersion = pageContextVersion;
    response.resolvedElementId = executedElementId;
    response.retargeted = true;
  }
  return response;
}

function validateStepCompletion(plan, url, pageContext, userMessage) {
  const step = plan?.steps?.[plan.activeIndex];
  if (!step) return false;
  const user = String(userMessage || '').toLowerCase();
  const page = String(pageContext || '').toLowerCase();
  const pathname = (() => { try { return new URL(url).pathname; } catch (_) { return ''; } })();
  const explicitlySkipped = /\b(passe|passer|suivant|plus tard|skip|next|later|siguiente|más tarde)\b/i.test(user);
  if (explicitlySkipped) return true;

  switch (step.id) {
    case 'orientation-besoins':
      return /\b(lancé|lance|démarré|démarre|créé|cree|résolu|resolu|c'est bon|merci|visite générale|faire le tour|started|launched|resolved|general tour)\b/i.test(`${page} ${user}`);
    case 'decouverte-accueil':
      return /\b(ok|compris|clair|understood|got it|entendido)\b/i.test(user)
        || (pathname && !step.expectedUrls.some(expected => pathname.startsWith(expected)));
    case 'integrations':
      return step.expectedUrls.some(expected => pathname.startsWith(expected))
        && /connect(é|e|ed)|actif|active/.test(page);
    case 'charly-plus-compte':
      return /sauv(é|e)|enregistr(é|e)|saved|no charly|pas charly|sin charly/.test(`${page} ${user}`);
    case 'documents-contexte':
      return /upload|télévers|import|contexte par défaut|default context/.test(page)
        && /fait|done|ajout|added|défini|defined/.test(`${page} ${user}`);
    case 'guidelines-email-agenda':
      return /sauv(é|e)|copi(é|e)|compris|saved|copied|understood/.test(user);
    case 'super-pouvoirs':
      return /déclench|lancé|started|explorer|explore/.test(`${page} ${user}`);
    default:
      { const expectedUrls = Array.isArray(step.expectedUrls) ? step.expectedUrls : [];
        const onExpectedPage = expectedUrls.length === 0 || expectedUrls.some(expected => pathname.startsWith(expected));
        const explicitCompletion = /\b(fait|terminé|termine|connecté|connecte|lancé|lance|créé|cree|réussi|reussi|c'est bon|ok|done|completed|connected|started|created|success)\b/i.test(`${page} ${user}`);
        const criteria = Array.isArray(step.successCriteria) ? step.successCriteria.join(' ').toLowerCase() : '';
        const criteriaTerms = criteria.match(/[\p{L}\p{N}]{5,}/gu) || [];
        const criterionVisible = criteriaTerms.some(term => page.includes(term) || user.includes(term));
        return onExpectedPage && (explicitCompletion || criterionVisible);
      }
  }
}

function resolveElementCommand(
  requestedId,
  expectedContextVersion,
  elementSnapshot,
  commandType = 'highlight',
  currentContextVersion = pageContextVersion,
  currentElements = lastPageElements
) {
  const original = elementSnapshot?.get(requestedId);
  if (!original) {
    Logger.warn('action', 'Model command referenced an element absent from its page context', {
      commandType,
      requestedId,
      expectedContextVersion,
      currentContextVersion
    }, 'ELEMENT_COMMAND_INVALID_ID');
    return null;
  }

  if (currentContextVersion === expectedContextVersion && currentElements.has(requestedId)) {
    return { id: requestedId, contextVersion: currentContextVersion };
  }

  const candidates = matchingElementEntries(original, currentElements);
  if (candidates.length !== 1) {
    Logger.warn('action', 'Stale element command could not be remapped safely', {
      commandType,
      requestedId,
      expectedContextVersion,
      currentContextVersion,
      candidateCount: candidates.length
    }, 'ELEMENT_COMMAND_STALE_SKIPPED');
    return null;
  }

  const [currentId] = candidates[0];
  Logger.event('action', 'ELEMENT_COMMAND_REMAPPED', {
    commandType,
    requestedId,
    currentId,
    expectedContextVersion,
    currentContextVersion
  });
  return { id: currentId, contextVersion: currentContextVersion };
}

function safeElementDiagnostic(element) {
  return {
    elementType: element?.type || 'unknown',
    inputType: element?.inputType || null,
    zone: element?.zone || 'page',
    position: element?.pos || null,
    labelLength: String(element?.text || '').length,
    sectionLength: String(element?.section || '').length,
    aliasCount: Array.isArray(element?.aliases) ? element.aliases.length : 0,
    actionKind: element?.actionKind || null
  };
}

async function refreshAndRetryElementCommand({
  requestedId,
  expectedContextVersion,
  descriptor,
  commandType,
  message,
  operationId,
  operation = { generation: sessionGeneration, tabId: sessionState.lockedTabId }
}) {
  if (!isCurrentOperation(operation)) return null;
  if (!descriptor || !sessionState.lockedTabId) return null;
  const snapshot = new Map([[requestedId, descriptor]]);
  const fresh = await getFreshVoiceContext(operationId, { operation });
  if (!isCurrentOperation(operation)) return null;
  const command = resolveElementCommand(
    requestedId,
    expectedContextVersion,
    snapshot,
    commandType,
    fresh.contextVersion,
    lastPageElements
  );
  if (!command) return { fresh, command: null, result: null };
  let result;
  try {
    result = await sendContentMessage(operation.tabId, {
      ...message,
      id: command.id,
      contextVersion: command.contextVersion
    }, false, operation);
  } catch (_) {
    result = { ok: false, error: 'La page Limova ne répond plus après actualisation.' };
  }
  if (!isCurrentOperation(operation)) return null;
  Logger.event('action', result?.ok === true ? 'ELEMENT_RECOVERY_RETRY_SUCCEEDED' : 'ELEMENT_RECOVERY_RETRY_FAILED', {
    commandType,
    requestedId,
    recoveredId: command.id,
    expectedContextVersion,
    recoveredContextVersion: command.contextVersion,
    ...(commandType === 'action' ? { failureCode: actionFailureCode(result) } : {}),
    ...safeElementDiagnostic(descriptor)
  }, operationId);
  return { fresh, command, result };
}

function textInputFailureCode(error, fallback = 'field_unavailable') {
  if (fallback !== 'field_unavailable' && safeFailureReason(fallback)) return fallback;
  const value = String(error || '');
  if (/annulé/i.test(value)) return 'framework_reverted_input';
  if (/sensible/i.test(value)) return 'sensitive_field';
  if (/plusieurs/i.test(value)) return 'ambiguous_field';
  if (/type de champ/i.test(value)) return 'unsupported_field_type';
  if (/page a changé|carte DOM/i.test(value)) return 'stale_context';
  if (/trop long|limite/i.test(value)) return 'field_length_limit';
  if (/texte.*précis|texte manquant/i.test(value)) return 'missing_text';
  if (/répond plus/i.test(value)) return 'content_script_unavailable';
  return fallback;
}

function normalizeActionLanguage(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const ACTION_TARGET_STOP_WORDS = new Set([
  'a', 'alors', 'and', 'appuie', 'apres', 'au', 'aux', 'avec', 'bouton', 'ca', 'ce', 'cela', 'choisis',
  'choose', 'click', 'clique', 'comme', 'compte', 'confirme', 'connecte', 'connecter', 'continue', 'continuer', 'dans', 'de', 'des', 'do', 'donc', 'du',
  'el', 'en', 'et', 'fais', 'go', 'hazlo', 'ici', 'il', 'je', 'juste', 'la', 'le', 'les', 'maintenant',
  'lance', 'lancer', 'me', 'mon', 'navigate', 'navigue', 'of', 'ok', 'on', 'open', 'ouvre', 'page', 'peux', 'please', 'pour',
  'press', 'publie', 'selectionne', 'select', 'send', 'soumet', 'sur', 'the', 'to', 'tu', 'un', 'une', 'va',
  'vas', 'veux', 'voudrais', 'y', 'yes', 'oui', 'adelante', 'abre', 'elige', 'pulsa', 'selecciona', 've',
  'moi', 'toi'
]);

function actionTargetTokens(value) {
  return normalizeActionLanguage(value)
    .split(/\s+/)
    .filter(token => token.length >= 3 && !ACTION_TARGET_STOP_WORDS.has(token));
}

function actionTokenMatches(left, right) {
  if (left === right) return true;
  const shortest = Math.min(left.length, right.length);
  return shortest >= 5 && (left.startsWith(right) || right.startsWith(left));
}

function elementActionTokens(element) {
  const aliases = Array.isArray(element?.aliases) ? element.aliases.join(' ') : '';
  return actionTargetTokens(
    `${element?.text || ''} ${aliases} ${element?.section || ''} ${element?.hrefPath || ''} ${element?.actionKind || ''}`
  );
}

function semanticTargetLabels(element) {
  return [
    element?.text,
    ...(Array.isArray(element?.aliases) ? element.aliases : []),
    element?.section && element?.text ? `${element.text} ${element.section}` : ''
  ].map(normalizeActionLanguage).filter(Boolean);
}

function recentAssistantActionText() {
  return sessionState.conversationHistory
    .filter(message => message?.role === 'assistant')
    .slice(-3)
    .map(message => String(message.content || ''))
    .join(' ')
    .slice(-8_000);
}

function isDirectMessageSendRequest(message) {
  const normalized = normalizeActionLanguage(message);
  return /(?:^|\s)(?:envoie|envoyer|envoi|send|soumet|soumettre|submit|publie|publier|publish)(?:\s|$)/.test(normalized);
}

// Natural spoken requests ("montre-moi le site", "emmène-moi sur Amazon",
// "je veux voir la page"). They count only for the strict check of a
// consequential click or a link to another site.
const SPOKEN_ACTION_PATTERN = /(?:^|\s)(?:montre|montrer|affiche|afficher|accede|acceder|rends toi|rend toi|emmene|emmener|amene moi|consulte|consulter|visite|visiter|va voir|aller sur|aller voir|veux voir|voudrais voir|show me|take me)(?:\s|$)/;

function resolveActionIntent(message, element, assistantText = recentAssistantActionText()) {
  const normalized = normalizeActionLanguage(message);
  const direct = /(?:^|\s)(?:clique|cliquer|click|ouvre|ouvrir|open|va sur|vas sur|allez sur|go to|navigue|naviguer|navigate|selectionne|selectionner|select|choisis|choisir|choose|appuie|press|active|activer|connecte|connecter|lance|lancer|demarre|demarrer|continue|continuer|confirme|confirmer|pulsa|abre|navega|selecciona|elige|continua)(?:\s|$)/.test(normalized)
    || isDirectMessageSendRequest(normalized);
  const referential = /(?:^|\s)(?:fais le|fait le|fais ca|vas y|allez y|go ahead|do it|yes do it|ok fais|oui fais|adelante|hazlo)(?:\s|$)/.test(normalized);
  const requestedTokens = actionTargetTokens(normalized);
  const elementTokens = elementActionTokens(element);
  const targetMatched = requestedTokens.length === 0
    || requestedTokens.some(token => elementTokens.some(elementToken => actionTokenMatches(token, elementToken)));
  const assistantTokens = actionTargetTokens(assistantText);
  const assistantMatched = elementTokens.some(token =>
    assistantTokens.some(assistantToken => actionTokenMatches(token, assistantToken))
  );
  const safeIntermediateNavigation = direct
    && !targetMatched
    && assistantMatched
    && element?.type === 'clickable'
    && Boolean(element?.hrefPath)
    && !element?.external
    && !element?.inForm
    && !element?.disabled;
  const associatedTurn = lastUserTurn
    && Date.now() - lastUserTurn.createdAt <= ACTION_INTENT_MAX_AGE_MS
    && normalizeActionLanguage(lastUserTurn.message) === normalized
      ? lastUserTurn
      : null;

  return {
    explicit: direct ? targetMatched || safeIntermediateNavigation : referential && assistantMatched,
    kind: direct ? 'direct' : referential ? 'referential' : 'implicit',
    targetMatched,
    assistantMatched,
    safeIntermediateNavigation,
    requestedTokenCount: requestedTokens.length,
    spoken: SPOKEN_ACTION_PATTERN.test(normalized),
    turnId: associatedTurn?.id || null,
    source: associatedTurn?.source || 'unknown'
  };
}

function isMessageSendRequest(message, element = null, assistantText) {
  if (isDirectMessageSendRequest(message)) return true;
  return element?.actionKind === 'message_send'
    && resolveActionIntent(message, element, assistantText).explicit;
}

// Consequential clicks (send, submit, pay, delete, authorize) and links to
// another site need a strictly explicit request: the user named the target,
// confirmed the exact target Charly had just named, or the voice tool bound a
// matching target to a real request (not a question about the page).
const SEND_CONTROL_PATTERN = /(?:^|\s)(?:envoyer|envoie|send|submit|soumettre|publier|publish|poster)(?:\s|$)/;
const SEND_REQUEST_GENERIC_TOKENS = new Set([
  'envoie', 'envoyer', 'envoi', 'envoies', 'soumettre', 'publier', 'publish', 'submit', 'poster',
  'formulaire', 'form', 'message', 'mail', 'email', 'demande', 'reponse'
]);

// A send or submit button of any site (a contact form, a comment box). The
// Limova chat send icon keeps its own exact message_send target.
function isSendLikeControl(element) {
  if (element?.type !== 'clickable' || element.disabled) return false;
  if (element.actionKind === 'message_send' || element.buttonType === 'submit') return true;
  // A link ("Envoi gratuit", "Publier une annonce") navigates; it sends nothing.
  if (element.external || element.hrefPath) return false;
  const aliases = Array.isArray(element.aliases) ? element.aliases.join(' ') : '';
  return SEND_CONTROL_PATTERN.test(normalizeActionLanguage(`${element.text || ''} ${aliases}`));
}

// "Envoie le formulaire" names no label, so it designates a send button only
// when the page holds a single one, or when the other words of the request
// (or the voice tool's declared label) match this button.
function sendTargetConfirmed(userMessage, element, { toolTargetMatched = false, intent = null } = {}) {
  if (!isDirectMessageSendRequest(userMessage)) return false;
  if (!isSendLikeControl(element)) return false;
  if (toolTargetMatched) return true;
  // "Clique sur Envoyer" names this exact button.
  if (intent?.kind === 'direct' && intent.targetMatched && intent.requestedTokenCount > 0) return true;
  const specificTokens = actionTargetTokens(userMessage).filter(token => !SEND_REQUEST_GENERIC_TOKENS.has(token));
  if (specificTokens.length > 0) {
    const elementTokens = elementActionTokens(element);
    return specificTokens.some(token => elementTokens.some(elementToken => actionTokenMatches(token, elementToken)));
  }
  let sendControls = 0;
  for (const candidate of lastPageElements.values()) {
    if (isSendLikeControl(candidate)) sendControls += 1;
  }
  return sendControls === 1;
}

const SHORT_AFFIRMATIVE_PATTERN = /^(?:oui|yes|ok|okay|d accord|daccord|vas y|go|si|vale|bien sur|c est bon|parfait)(?: (?:oui|vas y|go|merci|stp|s il te plait|please|fais le|clique))*$/;

function isStrictExplicitRequest(intent, { toolExplicitRequest = false, toolTargetMatched = false, userMessage = '' } = {}) {
  if (intent.kind === 'direct' && intent.targetMatched && (intent.requestedTokenCount > 0 || toolTargetMatched)) return true;
  if (intent.kind === 'referential' && intent.assistantMatched) return true;
  if (intent.spoken && intent.targetMatched && intent.requestedTokenCount > 0) return true;
  // "Oui", "ok go", "oui clique" right after Charly named this exact target.
  if (intent.assistantMatched && intent.requestedTokenCount === 0
    && (intent.kind === 'direct' || SHORT_AFFIRMATIVE_PATTERN.test(normalizeActionLanguage(userMessage)))) return true;
  return toolExplicitRequest
    && (intent.kind !== 'implicit' || intent.spoken || SHORT_AFFIRMATIVE_PATTERN.test(normalizeActionLanguage(userMessage)));
}

// A requested calendar/note/draft edit includes its ordinary Save step.
// A model's explicitRequest flag alone is never enough for this exception.
const SAVE_CONTROL = /^(?:enregistrer|sauvegarder|save|guardar)(?: (?:les modifications|les changements|le brouillon|changes|draft|cambios))?$/;
const SAVE_VERB = /\b(?:enregistre|enregistrer|sauvegarde|sauvegarder|save|guarda|guardar)\b/;
const SAVE_INFORMATION_QUERY = /^(?:comment|pourquoi|explique|how|why|explain|como|a quoi|qu est ce|que se passe|what happens|dis moi comment|est ce que|peux tu m expliquer|tu peux m expliquer|can you explain)\b/;
const SAVE_NEGATED_TASK = /\b(?:ne|n)\b.{0,20}\b(?:cree|creer|ajoute|ajouter|modifie|modifier|deplace|deplacer|planifie|programme)\b.{0,15}\b(?:pas|jamais)\b|\b(?:ne pas|ne jamais|do not|don t|never)\s+(?:cree\w*|ajout\w*|modifi\w*|create|add|edit|update|schedule)\b/;
const SAVE_DANGERS = /\b(?:paiement|payer|payment|pay|achat|purchase|carte bancaire|credit card|facturation|billing|abonnement|subscription|publier|publish|autoriser|authorize|permission|mot de passe|password|invite|inviter|invitation|envoyer|send|supprimer|delete)\b/;

function isInformationRequest(message) {
  const request = normalizeActionLanguage(message).replace(/^(?:charly|charlie)\s+/, '');
  if (/^(?:(?:est ce que )?(?:tu peux|vous pouvez|peux tu|pouvez vous|can you|could you|puedes) )?(?:(?:me|m|nous) )?(?:explique|expliquer|explain|explicar|dire comment|dire pourquoi|tell me how|show me how)\b/.test(request)) return true;
  if (!SAVE_INFORMATION_QUERY.test(request)) return false;
  // A politely phrased command is still a command; an explanation request is
  // not permission to act merely because it contains a creation verb.
  return !/^(?:est ce que (?:tu peux|vous pouvez)|can you|could you|puedes)\b/.test(request)
    || /\b(?:explique|expliquer|explain|explicar|comment|how|como)\b/.test(request);
}

function isDelegatedFullAction(element, userMessage, toolExplicitRequest, source) {
  if (autonomyMode !== 'full' || !toolExplicitRequest || source !== 'voice' || isInformationRequest(userMessage)) return false;
  const request = normalizeActionLanguage(userMessage);
  if (authorizationFor(actionCategories(element), 'low', userMessage) === 'deny' || SAVE_NEGATED_TASK.test(request)) return false;
  const task = /\b(?:cree|creer|crees|ajoute|ajouter|modifie|modifier|deplace|deplacer|mets|mettre|planifie|programme|organise|bloque|reserver|reserve|remplis|remplir|ecris|redige|fais|faire|enregistre|sauvegarde|create|add|edit|update|schedule|fill|save|crea|anade|modifica|guardar)\b/.test(request);
  const target = normalizeActionLanguage(`${element.text || ''} ${(element.aliases || []).join(' ')} ${element.section || ''}`);
  const protectedTarget = SAVE_DANGERS.test(target)
    || (isPlainSaveControl(element) && SAVE_DANGERS.test(normalizeActionLanguage(lastPageContext.split('\n').slice(0, 3).join(' '))));
  return task && !protectedTarget;
}

function isPlainSaveControl(element) {
  return element?.type === 'clickable' && !element.disabled && !element.external && !element.hrefPath
    && SAVE_CONTROL.test(normalizeActionLanguage(element.text));
}

function requestedSave(element, userMessage, pageContext) {
  if (!isPlainSaveControl(element)) return false;
  const request = normalizeActionLanguage(userMessage);
  if (!request || authorizationFor(['save'], 'low', userMessage) === 'deny' || SAVE_NEGATED_TASK.test(request)
    || isInformationRequest(request)) return false;
  const target = normalizeActionLanguage(`${element.text} ${(element.aliases || []).join(' ')} ${element.section || ''}`);
  if (SAVE_DANGERS.test(target)) return false;
  if (SAVE_VERB.test(request)) return !SAVE_DANGERS.test(request);
  if (!/\b(?:cree|creer|crees|ajoute|ajouter|planifie|planifier|programme|programmer|organise|organiser|bloque|bloquer|reserve|reserver|modifie|modifier|deplace|deplacer|mets|mettre|create|add|schedule|edit|update|move|crea|crear|anade|modifica)\b/.test(request)) return false;
  const context = normalizeActionLanguage(`${pageContext} ${element.section || ''}`);
  // Match the requested resource family to the actual page/form, so "create
  // an event" cannot authorize a Save in an unrelated billing or access form.
  return [
    /\b(?:agenda|calendrier|calendar|calendario|rendez vous|rdv|evenement|event|reunion|meeting|appointment|evento|cita|creneau|slot)\b/,
    /\b(?:note|notes|nota|brouillon|draft|borrador)\b/,
    /\b(?:tache|task|tarea)\b/,
    /\b(?:contact|contacts|contacto)\b/
  ].some(resource => resource.test(request) && resource.test(context));
}

function classifyActionRisk(element, {
  explicitRequest = false,
  strictExplicitRequest = explicitRequest,
  userMessage = '',
  messageSendRequest = false,
  pageContext = ''
} = {}) {
  const label = String(element?.text || 'cet élément');
  const consequential = element?.buttonType === 'submit'
    || /supprim|delete|remove|payer|payment|achat|buy|purchase|send|envoyer|publish|publier|autoriser|authorize|allow|grant|confirmer|confirm|valider|save|sauveg|enregistr|submit|invite|déconnect|disconnect|revoke|révoqu/i.test(label);
  if (['checkbox', 'radio', 'toggle'].includes(element?.type)) {
    const sensitiveSelection = element.inForm || element.disabled || consequential
      || /consent|accept|terms|conditions|permission|autoris|partag|share|abonn|subscrib|factur|billing|paiement|payment|marketing/i.test(`${label} ${element.section || ''}`);
    return explicitRequest && !sensitiveSelection
      ? { level: 'low', label, reason: 'explicit_state_control' }
      : { level: 'sensitive', label, reason: 'state_control_requires_confirmation' };
  }
  if (isPlainSaveControl(element) && (authorizationFor(['save'], 'low', userMessage) === 'deny' || SAVE_NEGATED_TASK.test(normalizeActionLanguage(userMessage)))) {
    return { level: 'sensitive', label, reason: 'save_explicitly_withheld' };
  }
  if (isPlainSaveControl(element) && isInformationRequest(userMessage)) return { level: 'sensitive', label, reason: 'save_requires_confirmation' };
  if (requestedSave(element, userMessage, pageContext)) {
    return { level: 'low', label, reason: 'requested_save' };
  }
  const clickableControl = element?.type === 'clickable'
    && !element?.external
    && !element?.disabled;
  const lowRiskNavigation = element?.type === 'clickable'
    && Boolean(element.hrefPath)
    && !element.external
    && !element.inForm
    && !element.disabled
    && !consequential;
  const preparatoryConnection = element?.type === 'clickable'
    && !element.external
    && !element.inForm
    && element.buttonType !== 'submit'
    && !element.disabled
    && (element.actionKind === 'connection_setup'
      || /\b(connect(?:er|ez|ion)?|reconnect(?:er|ez)?|configur(?:er|ez|ation)|setup|commencer|start|continue|continuer)\b/i.test(label))
    && !consequential;
  const explicitSafeControl = explicitRequest
    && clickableControl
    && !consequential;
  const explicitMessageSend = element?.actionKind === 'message_send'
    && !element.disabled
    && (messageSendRequest || isDirectMessageSendRequest(userMessage));
  const autonomousVisibleControl = clickableControl && !consequential;
  const explicitConsequentialControl = strictExplicitRequest
    && clickableControl
    && consequential
    && element?.actionKind !== 'message_send';
  // Charly works on any site, so a link to another domain (a search result,
  // the Instagram post Limova just published) is ordinary navigation: an
  // explicit request is enough. In voice the matched tool target counts, as
  // the spoken transcript often arrives late or garbled.
  const explicitExternalNavigation = explicitRequest
    && element?.type === 'clickable'
    && element.external === true
    && !element.disabled;
  if (lowRiskNavigation) return { level: 'low', label, reason: 'internal_navigation' };
  if (explicitExternalNavigation) return { level: 'low', label, reason: 'explicit_external_navigation' };
  if (preparatoryConnection) return { level: 'low', label, reason: 'connection_setup' };
  if (explicitMessageSend) return { level: 'low', label, reason: 'explicit_message_send' };
  if (explicitSafeControl) return { level: 'low', label, reason: 'explicit_visible_control' };
  if (autonomousVisibleControl) return { level: 'low', label, reason: 'visible_control' };
  if (explicitConsequentialControl) return { level: 'low', label, reason: 'explicit_consequential_control' };
  return { level: 'sensitive', label, reason: element?.external ? 'external_action' : 'consequential_action' };
}

function isExplicitActionRequest(message, element = null, assistantText) {
  return resolveActionIntent(message, element, assistantText).explicit;
}

function rejectedActionKey(intent, element, userMessage) {
  const semanticTarget = semanticTargetLabels(element)[0]
    || `${element?.type || 'unknown'}:${element?.zone || 'page'}:${element?.pos || ''}`;
  return `${intent?.turnId || normalizeActionLanguage(userMessage)}::${semanticTarget}`;
}

function repeatedRejectedAction(intent, element, userMessage) {
  const key = rejectedActionKey(intent, element, userMessage);
  const previous = recentRejectedActionTargets.get(key);
  recentRejectedActionTargets.set(key, Date.now());
  for (const [candidate, timestamp] of recentRejectedActionTargets) {
    if (Date.now() - timestamp > ACTION_INTENT_MAX_AGE_MS) recentRejectedActionTargets.delete(candidate);
  }
  return Boolean(previous && Date.now() - previous <= ACTION_INTENT_MAX_AGE_MS);
}

async function proposeOrExecuteAction(elementId, userMessage, options = {}) {
  const operation = options.operation || { generation: sessionGeneration, tabId: sessionState.lockedTabId, policyRevision: actionPolicyRevision };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const latestSpeech = [...sessionState.conversationHistory].reverse().find(item => item.role === 'user');
  if (lastUserTurn?.source === 'voice' && lastUserTurn.message === userMessage && latestSpeech?.voicePermissionSealed
      && restrictionChanges(latestSpeech.content).some(change => change.decision === 'allow')) userMessage = latestSpeech.content;
  if (!sessionState.lockedTabId) return { ok: false, error: 'Aucun onglet Limova actif.' };
  const operationId = Logger.createOperationId('action');
  const requestedContextVersion = Number(options.requestedContextVersion);
  if (Number.isInteger(requestedContextVersion) && requestedContextVersion !== pageContextVersion) {
    return enrichBlockedActionWithFreshContext({
      ok: false,
      status: 'unexpected',
      error: 'La carte DOM a changé avant le clic.'
    }, operationId, 'stale_click_context', operation);
  }
  const element = lastPageElements.get(elementId);
  if (!element || element.disabled) {
    return enrichBlockedActionWithFreshContext({
      ok: false,
      status: 'blocked',
      clarificationRequired: true,
      error: 'Élément absent ou indisponible.'
    }, operationId, 'target_unavailable', operation);
  }
  const assistantText = recentAssistantActionText();
  const intent = resolveActionIntent(userMessage, element, assistantText);
  const declaredTarget = normalizeActionLanguage(options.targetLabel);
  const currentTargets = semanticTargetLabels(element);
  const declaredTokens = actionTargetTokens(declaredTarget);
  const semanticTokens = elementActionTokens(element);
  const toolTargetMatched = Boolean(declaredTarget) && (
    currentTargets.some(currentTarget => declaredTarget === currentTarget
      || (declaredTarget.length >= 4 && currentTarget.includes(declaredTarget))
      || (currentTarget.length >= 4 && declaredTarget.includes(currentTarget)))
    || (declaredTokens.length > 0 && declaredTokens.some(token =>
      semanticTokens.some(semanticToken => actionTokenMatches(token, semanticToken))
    ))
  );
  const toolExplicitRequest = options.toolExplicitRequest === true && toolTargetMatched;
  if (declaredTarget && !toolTargetMatched) {
    // Target ambiguity is not an authorization problem. Recover the map instead
    // of asking the member to approve an unidentified or mismatched control.
    if (repeatedRejectedAction(intent, element, userMessage)) return { ok: false, status: 'blocked',
      failureCode: 'target_label_mismatch', clarificationRequired: true, retryWithFreshContext: false,
      error: 'La même cible reste incohérente après relecture. Choisis une autre cible ou demande une précision sur l’élément, sans demander une autorisation.' };
    return enrichBlockedActionWithFreshContext({ ok: false, status: 'unexpected', failureCode: 'target_label_mismatch',
      error: 'Le libellé de la cible ne correspond pas au contrôle actuel. Retrouve la bonne cible dans la carte fraîche.' }, operationId, 'target_label_mismatch', operation);
  }
  const explicitRequest = intent.explicit || toolExplicitRequest;
  const confirmedSendTarget = sendTargetConfirmed(userMessage, element, { toolTargetMatched, intent });
  const strictExplicitRequest = confirmedSendTarget
    || isStrictExplicitRequest(intent, { toolExplicitRequest, toolTargetMatched, userMessage });
  // A voice tool call is already bound to the user's current turn and is only
  // considered explicit after its declared label matches the current DOM
  // target. Preserve that verified intent for the exact message-send control;
  // otherwise indirect confirmations such as "oui, fais-le" are classified as
  // consequential and blocked even though the model selected the right button.
  const verifiedToolMessageSend = toolExplicitRequest && element.actionKind === 'message_send';
  const messageSendRequest = verifiedToolMessageSend
    || isMessageSendRequest(userMessage, element, assistantText);
  if (isDirectMessageSendRequest(userMessage) && element.actionKind !== 'message_send' && !confirmedSendTarget) {
    let payload = {
      ok: false,
      status: 'blocked',
      clarificationRequired: true,
      label: String(element.text || 'cet élément'),
      error: 'Le bouton d’envoi exact n’a pas été identifié. Charly doit relire la page avant d’agir.'
    };
    const repeated = repeatedRejectedAction(intent, element, userMessage);
    if (repeated) {
      payload.error = 'Ce bouton n’est toujours pas le contrôle d’envoi. Charly doit choisir une autre cible ou demander une clarification.';
      payload.retryWithFreshContext = false;
    }
    Logger.warn('action', 'Message-send intent did not match the selected DOM target', {
      elementId,
      actionKind: element.actionKind || null,
      labelLength: payload.label.length,
      repeated
    }, repeated ? 'ACTION_REPEATED_TARGET_BLOCKED' : 'ACTION_INTENT_MISMATCH', operationId);
    if (repeated) {
      broadcastToSidebar({ type: 'ACTION_RESULT', ...payload });
      return payload;
    }
    payload = await enrichBlockedActionWithFreshContext(payload, operationId, 'message_target_mismatch', operation);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (!payload.retryWithFreshContext) broadcastToSidebar({ type: 'ACTION_RESULT', ...payload });
    return payload;
  }
  if ((intent.kind === 'direct' && !intent.targetMatched && !intent.safeIntermediateNavigation && !toolExplicitRequest && !confirmedSendTarget)
    || (intent.kind === 'referential' && !intent.assistantMatched && !toolExplicitRequest)) {
    let payload = {
      ok: false,
      status: 'blocked',
      clarificationRequired: true,
      label: String(element.text || 'cet élément'),
      error: intent.kind === 'referential'
        ? 'La cible de « fais-le » n’est pas assez claire. Charly doit demander quel élément utiliser.'
        : 'La cible choisie ne correspond pas à la demande. Charly doit relire la page avant d’agir.'
    };
    if (repeatedRejectedAction(intent, element, userMessage)) {
      payload.error = 'Cette même cible a déjà été refusée pour cette demande. Charly doit choisir une autre cible ou demander une clarification.';
      payload.retryWithFreshContext = false;
      Logger.warn('action', 'Repeated rejected target stopped before another recovery loop', {
        elementId,
        intentKind: intent.kind,
        userTurnId: intent.turnId,
        labelLength: payload.label.length
      }, 'ACTION_REPEATED_TARGET_BLOCKED', operationId);
      broadcastToSidebar({ type: 'ACTION_RESULT', ...payload });
      return payload;
    }
    Logger.warn('action', 'User intent did not match the selected DOM target', {
      elementId,
      intentKind: intent.kind,
      requestedTokenCount: intent.requestedTokenCount,
      userTurnId: intent.turnId,
      labelLength: payload.label.length
    }, 'ACTION_INTENT_MISMATCH', operationId);
    payload = await enrichBlockedActionWithFreshContext(payload, operationId, 'intent_target_mismatch', operation);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (!payload.retryWithFreshContext) broadcastToSidebar({ type: 'ACTION_RESULT', ...payload });
    return payload;
  }
  const risk = classifyActionRisk(element, { explicitRequest, strictExplicitRequest, userMessage, messageSendRequest, pageContext: lastPageContext });
  const delegatedFullAction = isDelegatedFullAction(element, userMessage, toolExplicitRequest, intent.source);
  Logger.event('action', 'ACTION_CLASSIFIED', {
    autonomyMode,
    delegatedFullAction,
    elementId,
    risk: risk.level,
    reason: risk.reason,
    explicitRequest,
    strictExplicitRequest,
    confirmedSendTarget,
    labelLength: risk.label.length,
    elementType: element.type,
    buttonType: element.buttonType || null,
    inForm: Boolean(element.inForm),
    hasInternalTarget: Boolean(element.hrefPath && !element.external),
    userTurnId: intent.turnId,
    intentKind: toolExplicitRequest && !intent.explicit ? 'tool_explicit' : intent.kind,
    intentSource: intent.source,
    safeIntermediateNavigation: intent.safeIntermediateNavigation,
    toolTargetMatched,
    verifiedToolMessageSend,
    contextVersion: pageContextVersion,
    ...safeElementDiagnostic(element)
  }, operationId);

  const actionTypes = actionCategories(element);
  const decision = authorizationFor(actionTypes, risk.level === 'sensitive' ? 'sensitive' : 'low', userMessage);
  if (decision === 'deny') return deniedByUser();
  if (risk.reason === 'save_explicitly_withheld' && decision !== 'confirm') return { ok: false, cancelled: true, status: 'cancelled' };
  const action = {
    elementId, contextVersion: pageContextVersion, label: risk.label,
    risk: risk.level, targetDescriptor: element, operationId,
    userTurnId: intent.turnId, desiredChecked: options.desiredChecked, detail: element.section || '', operation
  };
  if (typeof options.desiredChecked === 'boolean' && element.checked === options.desiredChecked) {
    return { ok: true, unchanged: true, pageContext: lastPageContext, contextVersion: pageContextVersion,
      verification: { status: 'confirmed', checks: [{ kind: 'control_checked', matched: true }] } };
  }
  const consequential = element.buttonType === 'submit'
    || /supprim|delete|remove|payer|payment|achat|buy|purchase|send|envoyer|publish|publier|autoriser|authorize|allow|grant|confirmer|confirm|valider|submit|invite|déconnect|disconnect|revoke|révoqu/i.test(String(element.text || ''));
  // The full-access choice controls ordinary Save too. A polite question or
  // lexical mismatch must not force balanced-mode approval in full access.
  const fullOrdinarySave = autonomyMode === 'full' && intent.source === 'voice' && toolExplicitRequest && isPlainSaveControl(element)
    && (voiceTaskHasWrittenFields || requestedSave(element, userMessage, lastPageContext))
    && (voiceTaskHasWrittenFields || !SAVE_DANGERS.test(normalizeActionLanguage(`${element.text} ${element.section || ''} ${lastPageContext.split('\n').slice(0, 3).join(' ')}`)));
  const actionableRequest = !isInformationRequest(userMessage) && /\b(?:ouvre|ouvrir|affiche|afficher|montre|cherche|recherche|clique|selectionne|cree|creer|ajoute|modifie|remplis|ecris|enregistre|sauvegarde|envoie|envoyer|paye|payer|supprime|publie|autorise|connecte|je veux|je voudrais|j aimerais|tu peux|peux tu|open|show|find|create|fill|send|save|delete|pay)\b/.test(normalizeActionLanguage(userMessage));
  const targetRisk = SAVE_DANGERS.test(normalizeActionLanguage(`${element.text} ${element.section || ''}`));
  const requestedCategories = actionCategories({ text: userMessage });
  const requestedRisk = actionTypes.some(type => requestedCategories.includes(type));
  const fullToolAction = toolTargetMatched && actionableRequest && (!targetRisk || requestedRisk)
    && (!isPlainSaveControl(element) || voiceTaskHasWrittenFields || requestedSave(element, userMessage, lastPageContext))
    && !(isPlainSaveControl(element) && SAVE_DANGERS.test(normalizeActionLanguage(lastPageContext.split('\n').slice(0, 3).join(' '))));
  if (autonomyMode === 'full' && risk.level === 'sensitive' && decision !== 'confirm'
      && ((isInformationRequest(userMessage) && !voiceTaskHasWrittenFields)
        || (!strictExplicitRequest && !delegatedFullAction && !fullOrdinarySave && !fullToolAction))) {
    return enrichBlockedActionWithFreshContext({ ok: false, status: 'blocked', clarificationRequired: true,
      failureCode: 'intent_target_mismatch', error: 'Cette cible n’est pas reliée à la demande actuelle. Relis la page et la consigne ; ne demande pas une approbation pour contourner cette ambiguïté.' }, operationId, 'intent_target_mismatch', operation);
  }
  const effectiveRisk = risk.level === 'sensitive' || (consequential && risk.reason !== 'requested_save') ? 'sensitive' : 'low';
  const approve = authorizationFor(actionTypes, effectiveRisk, userMessage) === 'confirm';
  if (approve) return requestActionApproval(action, () => executeElementAction(action));
  return executeElementAction(action);
}

async function requestActionApproval(action, execute) {
  const targetTab = action.operation.tabId != null ? await chrome.tabs.get(action.operation.tabId).catch(() => null) : null;
  if (!isCurrentOperation(action.operation)) return Promise.resolve(cancelledOperation());
  const existing = [...pendingActions.values()].find(pending => pending.operation?.generation === action.operation.generation
    && pending.operation?.taskRevision === action.operation.taskRevision && pending.elementId === action.elementId && pending.kind === action.kind);
  if (existing) return existing.promise;
  const actionId = crypto.randomUUID();
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const pending = { ...action, userTurnId: action.userTurnId || lastUserTurn?.id, targetUrl: targetTab?.url, actionId, execute, resolve, promise, expiresAt: Date.now() + 5 * 60_000 };
  pending.timer = setTimeout(() => cancelPendingAction(actionId, 'expired'), 5 * 60_000);
  pending.abortListener = () => cancelPendingAction(actionId);
  action.operation.signal?.addEventListener('abort', pending.abortListener, { once: true });
  pendingActions.set(actionId, pending);
  Logger.event('action', 'ACTION_CONFIRMATION_REQUESTED', { actionId, elementId: action.elementId, risk: action.risk, kind: action.kind || 'click', autonomyMode }, action.operationId);
  analytics.track('action_confirmation', { decision: 'requested', risk: action.risk });
  broadcastToSidebar({ type: 'ACTION_PROPOSAL', actionId, label: action.label, risk: action.risk,
    kind: action.kind || 'click', detail: action.detail || '', expiresAt: pending.expiresAt });
  return promise;
}

function clearPendingActions() {
  for (const id of [...pendingActions.keys()]) cancelPendingAction(id);
}

async function executeElementAction(action) {
  const operation = action.operation || { generation: sessionGeneration, tabId: sessionState.lockedTabId };
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!sessionState.lockedTabId) return { type: 'ACTION_RESULT', ok: false, error: 'Aucun onglet Limova actif.' };
  const actionStartedAt = Date.now();
  let activeAction = action;
  if (action.contextVersion !== pageContextVersion) {
    const remapped = resolveElementCommand(
      action.elementId,
      action.contextVersion,
      new Map([[action.elementId, action.targetDescriptor]]),
      'action',
      pageContextVersion,
      lastPageElements
    );
    if (remapped) {
      activeAction = { ...action, elementId: remapped.id, contextVersion: remapped.contextVersion };
    } else {
    let payload = {
      type: 'ACTION_RESULT',
      ok: false,
      label: action.label,
      error: 'La page a changé. Demande à Charly de l’analyser à nouveau.'
    };
    payload = await enrichBlockedActionWithFreshContext(payload, action.operationId, 'stale_context', operation);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    broadcastToSidebar(payload);
    Logger.warn('action', 'Action rejected because page context changed', { elementId: action.elementId }, 'ACTION_CONTEXT_CHANGED', action.operationId);
    return payload;
    }
  }
  // The click opened a new tab and Charly moved there: report the click as
  // executed instead of a cancelled command. The followed tab is analysed by
  // the usual tab-change flow.
  const reportClickOpenedFollowedTab = () => {
    const openedTabId = followedTabOpenedByClick(operation, actionStartedAt);
    if (!openedTabId) return cancelledOperation();
    const payload = {
      type: 'ACTION_RESULT',
      ok: true,
      label: activeAction.label,
      effectObserved: true,
      effectEvidence: { newTabOpened: true, followed: true }
    };
    broadcastToSidebar(payload);
    analytics.track('action_executed', {
      result: 'executed',
      interaction_mode: result?.interactionMode || '',
      risk: activeAction.risk || ''
    });
    Logger.event('action', 'ACTION_EXECUTED', {
      elementId: activeAction.elementId,
      requestedElementId: action.elementId,
      ok: true,
      effectObserved: true,
      effectEvidence: payload.effectEvidence,
      verificationRequired: false,
      interactionMode: result?.interactionMode || null,
      userTurnId: activeAction.userTurnId || null,
      contextVersion: activeAction.contextVersion,
      ...safeElementDiagnostic(activeAction.targetDescriptor)
    }, activeAction.operationId);
    return payload;
  };
  let contextBeforeClick = lastPageContext;
  let tabBeforeClick = await chrome.tabs.get(operation.tabId).catch(() => null);
  if (!isCurrentOperation(operation)) return cancelledOperation();
  let result;
  try {
    result = await sendContentMessage(operation.tabId, {
      type: 'EXECUTE_ELEMENT_ACTION',
      id: activeAction.elementId,
      contextVersion: activeAction.contextVersion,
      ...(operation.taskRevision === undefined ? {} : { taskRevision: operation.taskRevision }),
      ...(typeof action.desiredChecked === 'boolean' ? { desiredChecked: action.desiredChecked } : {})
    }, true, operation);
  } catch (_) {
    result = { ok: false, failureCode: 'content_script_unavailable', error: 'La page Limova ne répond plus.' };
  }
  if (!isCurrentOperation(operation)) return result?.ok === true ? reportClickOpenedFollowedTab() : cancelledOperation();
  if (result?.failureCode === 'action_policy_changed') return result;
  if (result?.ok !== true) {
    let mayRetry = true;
    if (result?.failureCode === 'target_occluded') {
      // Close only a detected transient selector, never the surrounding editor.
      const dismissed = await sendContentMessage(operation.tabId, {
        type: 'DISMISS_TRANSIENT_POPUP', contextVersion: pageContextVersion,
        ...(operation.taskRevision === undefined ? {} : { taskRevision: operation.taskRevision })
      }, true, operation).catch(() => null);
      if (!isCurrentOperation(operation)) return cancelledOperation();
      mayRetry = dismissed?.dismissed === true;
    }
    const recovery = mayRetry ? await refreshAndRetryElementCommand({
      requestedId: activeAction.elementId,
      expectedContextVersion: activeAction.contextVersion,
      descriptor: activeAction.targetDescriptor,
      commandType: 'action',
      message: { type: 'EXECUTE_ELEMENT_ACTION', ...(operation.taskRevision === undefined ? {} : { taskRevision: operation.taskRevision }),
        ...(typeof action.desiredChecked === 'boolean' ? { desiredChecked: action.desiredChecked } : {}) },
      operationId: activeAction.operationId,
      operation
    }).catch(() => null) : null;
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (recovery?.result?.ok === true) {
      result = recovery.result;
      activeAction = {
        ...activeAction,
        elementId: recovery.command.id,
        contextVersion: recovery.command.contextVersion,
        targetDescriptor: lastPageElements.get(recovery.command.id) || activeAction.targetDescriptor
      };
      contextBeforeClick = recovery.fresh.pageContext;
      tabBeforeClick = await chrome.tabs.get(operation.tabId).catch(() => tabBeforeClick);
      if (!isCurrentOperation(operation)) return cancelledOperation();
    } else if (recovery?.result) {
      result = recovery.result;
    }
  }
  let payload = {
    type: 'ACTION_RESULT',
    ok: result?.ok === true,
    label: activeAction.label,
    failureCode: actionFailureCode(result),
    error: result?.error || (result?.ok === true ? undefined : 'Action refusée par la page.')
  };
  if (result?.ok === true && sessionState.lockedTabId) {
    // Fast synchronous React updates need no fixed delay. Retain the wider
    // settling window when the first read cannot yet prove a visible change.
    const comparable = value => String(value || '').replace(/\b\d+ms\b/g, 'Nms').replace(/\s+/g, ' ').trim();
    let refreshedContext = await getPageContext(operation.tabId, operation).catch(() => '');
    if (!isCurrentOperation(operation)) return reportClickOpenedFollowedTab();
    if (!result.fieldFocused && (!refreshedContext || comparable(contextBeforeClick) === comparable(refreshedContext))) {
      for (const delay of [250, 450, 700]) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!isCurrentOperation(operation)) return reportClickOpenedFollowedTab();
        refreshedContext = await getPageContext(operation.tabId, operation).catch(() => '');
        if (refreshedContext && comparable(contextBeforeClick) !== comparable(refreshedContext)) break;
      }
    }
    if (!isCurrentOperation(operation)) return reportClickOpenedFollowedTab();
    const technical = await getPageTechnicalDiagnostics(operation.tabId, actionStartedAt);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (refreshedContext) {
      payload.pageContext = refreshedContext;
      payload.contextVersion = pageContextVersion;
      payload.elementCount = lastPageElements.size;
    }
    if (technical.summary) payload.technicalDiagnostics = technical.summary;
    if (result.clickDispatched === true) {
      const tabAfterClick = await chrome.tabs.get(operation.tabId).catch(() => null);
      if (!isCurrentOperation(operation)) return cancelledOperation();
      const routeChanged = privacySafeUrl(tabBeforeClick?.url || '') !== privacySafeUrl(tabAfterClick?.url || '');
      const domChanged = Boolean(refreshedContext) && comparable(contextBeforeClick) !== comparable(refreshedContext);
      const popupObserved = Boolean(externalPopupFlow || externalPopupTabs.size);
      // A link with target="_blank" leaves the clicked page unchanged while
      // Charly is not following the new tab (for example sidebar closed).
      const newTabOpened = Boolean(childTabOpenedSince(operation.tabId, actionStartedAt));
      const networkObserved = technical.network.length > 0;
      const networkFailed = technical.network.some(entry => entry.status === 0 || entry.status >= 400);
      const fieldFocused = activeAction.targetDescriptor?.type === 'input' && result.fieldFocused === true;
      payload.effectObserved = routeChanged || domChanged || popupObserved || newTabOpened || networkObserved || fieldFocused;
      payload.effectEvidence = {
        routeChanged,
        domChanged,
        popupObserved,
        newTabOpened,
        networkObserved,
        networkFailed,
        fieldFocused,
        consoleErrorCount: technical.console.filter(entry => entry.level === 'error').length
      };
      if (!payload.effectObserved) {
        payload.status = 'unexpected';
        payload.verificationRequired = true;
        payload.error = 'Le clic a été déclenché, mais aucun effet visible n’a encore été confirmé. Charly doit relire la page avant de continuer.';
        payload.visualCapture = await capturePageAnalysis(operation.tabId, activeAction.operationId);
      } else if (networkFailed && !routeChanged && !domChanged && !popupObserved && !newTabOpened) {
        payload.status = 'unexpected';
        payload.verificationRequired = true;
        payload.error = 'Le clic a déclenché une requête en erreur. Charly doit vérifier l’état affiché avant de continuer.';
        payload.visualCapture = await capturePageAnalysis(operation.tabId, activeAction.operationId);
      }
    }
  } else {
    payload = await enrichBlockedActionWithFreshContext(payload, activeAction.operationId, 'execution_failed', operation);
  }
  if (!isCurrentOperation(operation)) return cancelledOperation();
  broadcastToSidebar(payload);
  const actionResultCode = result?.ok !== true
    ? 'ACTION_EXECUTION_FAILED'
    : payload.verificationRequired
      ? 'ACTION_EFFECT_UNVERIFIED'
      : 'ACTION_EXECUTED';
  analytics.track('action_executed', {
    result: actionResultCode === 'ACTION_EXECUTED' ? 'executed' : actionResultCode === 'ACTION_EFFECT_UNVERIFIED' ? 'unverified' : 'failed',
    interaction_mode: result?.interactionMode || '',
    risk: activeAction.risk || '',
    duration_ms: Date.now() - actionStartedAt,
    ...(result?.ok !== true ? { failure_reason: actionFailureCode(result) } : {})
  });
  Logger.event('action', actionResultCode, {
    elementId: activeAction.elementId,
    requestedElementId: action.elementId,
    ok: result?.ok === true,
    effectObserved: payload.effectObserved ?? null,
    effectEvidence: payload.effectEvidence || null,
    verificationRequired: Boolean(payload.verificationRequired),
    interactionMode: result?.interactionMode || null,
    retargetedToChild: Boolean(result?.retargetedToChild),
    errorCode: actionFailureCode(result),
    userTurnId: activeAction.userTurnId || null,
    contextVersion: activeAction.contextVersion,
    ...safeElementDiagnostic(activeAction.targetDescriptor)
  }, activeAction.operationId);
  return payload;
}

async function enrichBlockedActionWithFreshContext(payload, operationId, reason, operation = { generation: sessionGeneration }) {
  try {
    const fresh = await getFreshVoiceContext(operationId, { capture: true, operation });
    if (!isCurrentOperation(operation)) return cancelledOperation();
    Logger.event('visual', 'BLOCKED_ACTION_VISUAL_RECOVERY_READY', {
      reason,
      contextVersion: fresh.contextVersion,
      elementCount: fresh.elementCount,
      hasVisualCapture: Boolean(fresh.visualCapture)
    }, operationId);
    return {
      ...payload,
      pageContext: fresh.pageContext,
      contextVersion: fresh.contextVersion,
      elementCount: fresh.elementCount,
      visualCapture: fresh.visualCapture || null,
      retryWithFreshContext: true
    };
  } catch (error) {
    Logger.warn('visual', 'Blocked action recovery unavailable', {
      reason,
      name: error?.name || 'Error'
    }, 'BLOCKED_ACTION_VISUAL_RECOVERY_FAILED', operationId);
    return payload;
  }
}

async function sendContentMessage(tabId, message, allowRepair = true, operation = { generation: sessionGeneration }) {
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (['EXECUTE_ELEMENT_ACTION', 'TYPE_ELEMENT_TEXT', 'EXECUTE_PAGE_SCROLL', 'DISMISS_TRANSIENT_POPUP'].includes(message?.type)) {
    if (operation.policyRevision !== undefined && operation.policyRevision !== actionPolicyRevision) return changedActionPolicy();
    message = { ...message, policyRevision: actionPolicyRevision };
  }
  if (operation.taskRevision !== undefined && ['EXECUTE_ELEMENT_ACTION', 'TYPE_ELEMENT_TEXT', 'EXECUTE_PAGE_SCROLL'].includes(message?.type)) {
    message = { ...message, taskRevision: operation.taskRevision };
  }
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (!allowRepair) throw error;
    Logger.warn('content_script', 'Content script unreachable; attempting one reinjection', {
      tabId,
      messageType: message?.type || 'unknown'
    }, 'CONTENT_SCRIPT_REPAIR_STARTED');
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['src/content/content.js'],
        injectImmediately: true
      });
      if (!isCurrentOperation(operation)) return cancelledOperation();
      // Injection can complete in a document that is already being replaced.
      // Report success only after a read-only handshake reaches the listener.
      let ready = false;
      for (const delay of [0, 100, 250]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (!isCurrentOperation(operation)) return cancelledOperation();
        const ping = await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSTIC_PING' }).catch(() => null);
        if (ping?.ok === true) { ready = true; break; }
      }
      if (!ready) throw new Error('Content script unavailable during navigation');
      const mutatingMessage = ['EXECUTE_ELEMENT_ACTION', 'TYPE_ELEMENT_TEXT', 'EXECUTE_PAGE_SCROLL'].includes(message?.type);
      if (mutatingMessage) {
        Logger.event('content_script', 'CONTENT_SCRIPT_REPAIR_SUCCEEDED', { tabId, messageType: message?.type || 'unknown' });
        // IDs belong to the DOM map created before the repair. Never replay a
        // mutating command blindly: the caller must rebuild and remap first.
        return {
          ok: false,
          status: 'unexpected',
          contentScriptRepaired: true,
          error: 'Le pilote de page a été restauré ; la cible doit être relue avant l’action.'
        };
      }
      const response = await chrome.tabs.sendMessage(tabId, message);
      if (!isCurrentOperation(operation)) return cancelledOperation();
      Logger.event('content_script', 'CONTENT_SCRIPT_REPAIR_SUCCEEDED', { tabId, messageType: message?.type || 'unknown' });
      return response;
    } catch (repairError) {
      if (!isCurrentOperation(operation)) return cancelledOperation();
      const failureReason = await contentScriptRepairFailureReason(tabId, repairError);
      if (!isCurrentOperation(operation)) return cancelledOperation();
      if (failureReason === 'tab_closed') {
        Logger.warn('content_script', 'CONTENT_SCRIPT_TAB_CLOSED', { failureReason });
        return cancelledOperation();
      }
      if (failureReason === 'navigation_race') {
        Logger.warn('content_script', 'CONTENT_SCRIPT_NAVIGATION_RETRY', { failureReason });
        return { ok: false, retryWithFreshContext: true, failureCode: failureReason, error: 'La page change. Relis-la avant de reprendre.' };
      }
      Logger.error('content_script', 'Content script repair failed', {
        name: repairError?.name || 'Error',
        message: repairError?.message,
        stack: repairError?.stack,
        failureReason
      }, 'CONTENT_SCRIPT_REPAIR_FAILED');
      repairError.failureReason = failureReason;
      throw repairError;
    }
  }
}

async function contentScriptRepairFailureReason(tabId, error) {
  const message = String(error?.message || '').toLowerCase();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return 'tab_closed';
  let url;
  try { url = new URL(tab.url || ''); } catch { return 'navigation_race'; }
  if (/pdf/.test(message)) return 'pdf_document';
  if (!isWebPageUrl(url.href)) return 'restricted_browser_page';
  if (/permission|cannot access contents|host permission/.test(message)) return 'host_permission_denied';
  if (/frame|navigation|tab was closed|no tab/.test(message)) return 'navigation_race';
  return 'injection_failed';
}

async function confirmPendingAction(actionId) {
  const action = pendingActions.get(actionId);
  if (!action) return { ok: false, cancelled: true, error: 'Cette demande n’est plus en attente.' };
  if (action.expiresAt < Date.now()) return cancelPendingAction(actionId, 'expired');
  pendingActions.delete(actionId);
  clearTimeout(action.timer);
  action.operation.signal?.removeEventListener('abort', action.abortListener);
  let result;
  try {
    if (!isCurrentOperation(action.operation)) result = cancelledOperation();
    else {
      const currentTab = action.operation.tabId != null ? await chrome.tabs.get(action.operation.tabId).catch(() => null) : null;
      if (action.targetUrl && currentTab?.url !== action.targetUrl) {
        result = { ok: false, cancelled: true, error: 'La page a changé pendant la demande d’approbation.' };
      } else if (action.operation.tabId != null) await getPageContext(action.operation.tabId, action.operation);
      if (!result && lastUserTurn && lastUserTurn.id === action.userTurnId) lastUserTurn.createdAt = Date.now();
      if (!result) result = isCurrentOperation(action.operation) ? await action.execute() : cancelledOperation();
    }
  } catch (error) {
    result = { ok: false, error: userFacingErrorMessage(error) };
  }
  action.resolve(result);
  broadcastToSidebar({ type: 'ACTION_APPROVAL_RESOLVED', actionId });
  return result;
}

function cancelPendingAction(actionId, reason = 'cancelled') {
  const action = pendingActions.get(actionId);
  if (!action) return { ok: true, cancelled: true };
  pendingActions.delete(actionId);
  clearTimeout(action.timer);
  action.operation.signal?.removeEventListener('abort', action.abortListener);
  action.resolve(reason === 'action_policy_changed' ? changedActionPolicy() : { ok: false, cancelled: true, status: 'cancelled', reason });
  Logger.event('action', 'ACTION_CANCELLED', { actionId, elementId: action.elementId }, action.operationId);
  broadcastToSidebar({ type: 'ACTION_APPROVAL_RESOLVED', actionId, cancelled: true });
  return { ok: true, cancelled: true };
}

// Port-based communication with sidebar (reliable for large payloads)
let sidebarPort = null;
const sidebarPorts = new Set();
// Tabs that received a highlight, so a closed panel can clear them all.
const highlightTabs = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sidebar') {
    const wasClosed = sidebarPorts.size === 0;
    sidebarPorts.add(port);
    sidebarPort = port;
    if (wasClosed) resumeAfterSidebarOpened();
    port.onDisconnect.addListener(() => {
      sidebarPorts.delete(port);
      if (sidebarPort === port) sidebarPort = [...sidebarPorts].at(-1) || null;
      // Closing any Charly panel stops the current action, even when the
      // panel of another tab or window is still open.
      pauseWhileSidebarClosed();
      if (sidebarPorts.size === 0) trackSidebarClosed();
      else broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
    });
  }
});

async function isSidebarOpen() {
  if (sidebarPorts.size > 0) return true;
  // A restarted service worker can receive a navigation event a few
  // milliseconds before the still-open panel reconnects its port.
  const contexts = await chrome.runtime.getContexts?.({ contextTypes: ['SIDE_PANEL'] }).catch(() => null);
  return Array.isArray(contexts) && contexts.length > 0;
}

// A closed panel must leave the page alone: no analysis, highlight or action
// keeps running behind the user's back. The conversation is kept for reopening.
function pauseWhileSidebarClosed() {
  sessionGeneration += 1;
  activeAbortController?.abort();
  activeAbortController = null;
  if (urlChangeTimeout) clearTimeout(urlChangeTimeout);
  urlChangeTimeout = null;
  clearPendingActions();
  for (const controller of voiceTokenControllers) controller.abort();
  voiceSessionActive = false;
  voiceSessionGeneration += 1;
  voiceTaskInstruction = '';
  voiceTaskHasWrittenFields = false;
  voiceContextWindowId = null;
  voiceContextTabId = null;
  voicePermissionTabId = null;
  for (const tabId of [...presenceTabs]) hideAgentPresence(tabId);
  saveVoiceRuntime(true);
  for (const tabId of highlightTabs) {
    if (tabId !== sessionState.lockedTabId) chrome.tabs.sendMessage(tabId, { type: 'CLEAR_ASSISTANT_OVERLAYS' }).catch(() => {});
  }
  highlightTabs.clear();
  if (sessionState.lockedTabId) {
    chrome.tabs.sendMessage(sessionState.lockedTabId, { type: 'SESSION_STATE', active: false }).catch(() => {});
  }
  Logger.event('sidebar', 'SIDEBAR_CLOSED_ASSISTANT_PAUSED', { hadLockedTab: Boolean(sessionState.lockedTabId) });
}

// ============================================================================
// Agent presence, stop and Limova handoff
// ============================================================================

const PAGE_ACTION_TOOLS = new Set(['click_element', 'navigate_internal', 'fill_field', 'scroll_page']);
const HANDOFF_PAGE_TEXT_LIMIT = 6000;
const HANDOFF_PROMPT_LIMIT = 8000;
const presenceTabs = new Set();
let handoffSequence = 0;
// Tabs the extension is opening itself (handoff, open_page): their activation
// is not a user tab switch.
let tabOpeningsInProgress = 0;

async function showAgentPresence(tabId) {
  if (!tabId) return;
  presenceTabs.add(tabId);
  await chrome.tabs.sendMessage(tabId, { type: 'AGENT_PRESENCE', active: true }).catch(() => {});
}

// With stop, the page also abandons what Charly is typing or about to send.
function hideAgentPresence(tabId, { stop = false } = {}) {
  if (!tabId) return;
  presenceTabs.delete(tabId);
  chrome.tabs.sendMessage(tabId, { type: 'AGENT_PRESENCE', active: false, ...(stop ? { stop: true } : {}) }).catch(() => {});
}

function stopAgent() {
  sessionGeneration += 1;
  activeAbortController?.abort();
  activeAbortController = null;
  clearPendingActions();
  for (const tabId of [...presenceTabs]) hideAgentPresence(tabId, { stop: true });
  broadcastToSidebar({ type: 'AGENT_STOPPED' });
  broadcastToSidebar({ type: 'STATUS_UPDATE', status: 'ready' });
  Logger.event('agent', 'AGENT_STOPPED_BY_USER');
  return { ok: true };
}

function buildLimovaHandoffPrompt(request, page) {
  const lines = [request, '', 'Contexte : voici le contenu de la page que je regarde.'];
  if (page.title) lines.push(`Page : ${page.title}`);
  if (page.url) lines.push(`Adresse : ${page.url}`);
  if (page.selection) lines.push('', 'Passage que j’ai sélectionné :', '"""', page.selection, '"""');
  const header = lines.join('\n');
  const room = Math.max(0, Math.min(HANDOFF_PAGE_TEXT_LIMIT, HANDOFF_PROMPT_LIMIT - header.length - 40));
  const text = String(page.text || '').slice(0, room);
  return text ? `${header}\n\nContenu de la page :\n"""\n${text}\n"""` : header;
}

function waitForTabLoaded(tabId, timeout = 30_000, { afterNavigation = false } = {}) {
  return new Promise(resolve => {
    const done = value => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(value);
    };
    const listener = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === 'complete') done(true);
    };
    const timer = setTimeout(() => done(false), timeout);
    chrome.tabs.onUpdated.addListener(listener);
    // Right after tabs.update the tab still reports the previous page as complete.
    if (afterNavigation) return;
    chrome.tabs.get(tabId).then(tab => { if (tab?.status === 'complete') done(true); }).catch(() => done(false));
  });
}

async function waitForUsablePage(tabId, operation, { previousUrl, requestedUrl, timeout = 6000 } = {}) {
  const deadline = Date.now() + timeout;
  do {
    if (!isCurrentOperation(operation)) return false;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    const documentState = await chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true,
      func: () => ({ url: location.href, usable: Boolean(document.body?.children.length) && document.readyState !== 'loading' })
    }).then(results => results?.[0]?.result).catch(() => null);
    // The old document may still be readable immediately after tabs.update.
    const committed = !previousUrl || requestedUrl === previousUrl || documentState?.url !== previousUrl;
    if (documentState?.usable && committed && isWebPageUrl(documentState.url) && documentState.url === tab.url) return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return false;
}

// The tab the extension just brought to the front becomes Charly's tab, and
// the side panel stops warning about a wrong tab.
function moveAssistantToTab(tabId, previousTabId) {
  if (previousTabId && previousTabId !== tabId) {
    hideAgentPresence(previousTabId);
    chrome.tabs.sendMessage(previousTabId, { type: 'SESSION_STATE', active: false }).catch(() => {});
  }
  lockTab(tabId);
  broadcastToSidebar({ type: 'CORRECT_TAB' });
}

// Voice "open_page": the user names a site or an address. Only web pages are
// opened; Limova stays in its tab and the site opens next to it.
function normalizeRequestedPageUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value || value.length > 2048) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname.includes('.') || url.username || url.password) return null;
    return isWebPageUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
}

async function openPageForUser(rawUrl, { newTab = false, userApproved = false } = {}) {
  const operation = { generation: sessionGeneration, voiceGeneration: voiceSessionGeneration, taskRevision: voiceTaskRevision, policyRevision: actionPolicyRevision };
  const url = normalizeRequestedPageUrl(rawUrl);
  if (!url) return { ok: false, error: 'Adresse web invalide. Donne une adresse comme lemonde.fr.' };
  if (!(await hasAIProcessingConsent())) return { ok: false, consentRequired: true };
  const current = voiceContextWindowId != null ? await getVoiceContextTab() : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0];
  if (!isCurrentOperation(operation)) return cancelledOperation();
  const navigationPermission = authorizationFor(['navigate']);
  if (navigationPermission === 'deny') return deniedByUser();
  if (navigationPermission === 'confirm' && !userApproved) {
    return requestActionApproval({ kind: 'navigation', label: `Ouvrir ${privacySafeUrl(url)}`, risk: 'low', operation },
      () => openPageForUser(rawUrl, { newTab, userApproved: true }));
  }
  const keepCurrent = newTab || !current?.id || isLimovaUrl(current.url) || await isAgentDrivenTab(current.id);
  if (operation.policyRevision !== actionPolicyRevision) return changedActionPolicy();
  let tab;
  let pageReady = false;
  tabOpeningsInProgress += 1;
  try {
    if (keepCurrent) {
      tab = await chrome.tabs.create({
        url,
        active: true,
        ...(Number.isInteger(current?.index) ? { index: current.index + 1 } : {}),
        ...(current?.id ? { openerTabId: current.id } : {}),
        ...(Number.isInteger(current?.windowId) ? { windowId: current.windowId } : {})
      });
    } else {
      tab = await chrome.tabs.update(current.id, { url });
    }
    if (!tab?.id) return { ok: false, error: 'Impossible d’ouvrir cette page.' };
    if (!isCurrentOperation(operation)) return cancelledOperation();
    moveAssistantToTab(tab.id, current?.id);
    Logger.event('navigation', 'PAGE_OPENED_FOR_USER', { origin: new URL(url).origin, newTab: keepCurrent });
    pageReady = await waitForUsablePage(tab.id, operation, { previousUrl: keepCurrent ? null : current?.url, requestedUrl: url });
  } finally {
    tabOpeningsInProgress -= 1;
  }
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!pageReady) return { ok: true, opened: true, retryWithFreshContext: true,
    error: 'La navigation est lancée ; attends que le nouveau document soit prêt avant de poursuivre.' };
  await ensureContentScript(tab.id).catch(() => {});
  try {
    return await getFreshVoiceContext(null, { capture: true, operation: { ...operation, tabId: tab.id } });
  } catch {
    // The page is open even when it is still too busy to be read.
    return { ok: true, opened: true, retryWithFreshContext: true };
  }
}

async function sendComposeRequest(tabId, message, operation) {
  // Limova may still be redirecting (workspace, new chat) when the tab first
  // reports complete; retry while its content script is not reachable yet.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (operation.policyRevision !== undefined && operation.policyRevision !== actionPolicyRevision) return changedActionPolicy();
    const response = await chrome.tabs.sendMessage(tabId, { ...message, policyRevision: actionPolicyRevision }).catch(() => null);
    if (response) return { ...response, ...(safeFailureReason(response.code) ? { failureCode: response.code } : {}) };
    if (attempt === 0) await ensureContentScript(tabId).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 750));
    await waitForTabLoaded(tabId, 10_000);
  }
  return { ok: false, code: 'limova_unreachable', failureCode: 'limova_unreachable', error: 'Limova ne répond pas dans l’onglet ouvert.' };
}

// Everything happens in the extension: read the page the user is on, open
// Limova, then write and send the request in its chat like the user would.
async function handoffToLimova(rawRequest, { voice = false, userApproved = false } = {}) {
  const request = String(rawRequest || '').trim().slice(0, 1500);
  if (!request) return { ok: false, error: 'Demande vide.' };
  if (!(await hasAIProcessingConsent())) {
    broadcastToSidebar({ type: 'CONSENT_REQUIRED' });
    return { ok: false, consentRequired: true };
  }
  const operation = voice
    ? { ...captureVoiceOperation(), tabId: null }
    : { generation: sessionGeneration, policyRevision: actionPolicyRevision };
  const source = voice ? await getVoiceContextTab() : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0];
  if (!source?.id || !isAssistedUrl(source.url) || await isAgentDrivenTab(source.id)) {
    return { ok: false, error: 'Ouvre la page à utiliser avant de demander un contenu.' };
  }
  const handoffPermission = authorizationFor(['fill', 'send'], 'low');
  if (handoffPermission === 'deny') return deniedByUser();
  if (handoffPermission === 'confirm' && !userApproved) {
    return requestActionApproval({ kind: 'handoff', label: 'Créer dans Limova', detail: request, risk: 'sensitive', operation },
      () => handoffToLimova(rawRequest, { voice, userApproved: true }));
  }
  const handoffId = `handoff-${Date.now()}-${++handoffSequence}`;
  if (isLimovaUrl(source.url)) {
    const result = await sendComposeRequest(source.id, { type: 'LIMOVA_COMPOSE_AND_SEND', handoffId, prompt: request }, operation);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    if (result?.ok) lockTab(source.id);
    return { ...result, limovaTabId: source.id };
  }
  Logger.event('handoff', 'LIMOVA_HANDOFF_STARTED', { origin: new URL(source.url).origin, handoffId });

  await showAgentPresence(source.id);
  let page;
  try {
    page = await sendContentMessage(source.id, { type: 'GET_READABLE_CONTENT' }, true, operation);
  } finally {
    hideAgentPresence(source.id);
  }
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!page?.ok) return { ok: false, error: 'Je n’arrive pas à lire cette page.' };

  const prompt = buildLimovaHandoffPrompt(request, page);
  tabOpeningsInProgress += 1;
  let limovaTab;
  let result;
  try {
    limovaTab = await chrome.tabs.create({
      url: `${LIMOVA_DOMAIN}/`,
      index: Number.isInteger(source.index) ? source.index + 1 : undefined,
      openerTabId: source.id,
      ...(Number.isInteger(source.windowId) ? { windowId: source.windowId } : {}),
      active: true
    });
    await waitForTabLoaded(limovaTab.id);
    if (!isCurrentOperation(operation)) return cancelledOperation();
    presenceTabs.add(limovaTab.id);
    result = await sendComposeRequest(limovaTab.id, { type: 'LIMOVA_COMPOSE_AND_SEND', handoffId, prompt }, operation);
    presenceTabs.delete(limovaTab.id);
  } finally {
    tabOpeningsInProgress -= 1;
  }
  // The user now looks at the Limova conversation: Charly follows it there.
  if (result?.ok && isCurrentOperation(operation)) moveAssistantToTab(limovaTab.id, source.id);
  Logger.event('handoff', result?.ok ? 'LIMOVA_HANDOFF_SENT' : 'LIMOVA_HANDOFF_FAILED', {
    handoffId,
    code: result?.code || null,
    promptLength: prompt.length,
    truncated: Boolean(page.truncated)
  });
  return { ...result, limovaTabId: limovaTab.id, pageTitle: page.title || '' };
}

// Voice "create_in_limova": same handoff as the side panel, then Charly gets
// the Limova conversation it just started so it can comment on the answer.
async function createInLimovaByVoice(rawRequest) {
  if (trainingState.active || evaluationState.active) return { ok: false, error: 'Indisponible pendant un test ou une formation.' };
  const result = await handoffToLimova(rawRequest, { voice: true });
  if (!result?.ok) return result;
  try {
    const context = await getFreshVoiceContext(null, { capture: true, operation: captureVoiceOperation() });
    return { ...context, ok: true, sent: true, pageTitle: result.pageTitle };
  } catch {
    return { ok: true, sent: true, pageTitle: result.pageTitle };
  }
}

function resumeAfterSidebarOpened() {
  if (!sessionState.lockedTabId || !sessionState.isActive) return;
  chrome.tabs.sendMessage(sessionState.lockedTabId, { type: 'SESSION_STATE', active: true }).catch(() => {});
}

function broadcastToSidebar(message) {
  if (sidebarPort) {
    try {
      Logger.log('background', `Port send: ${message.type}`);
      sidebarPort.postMessage(message);
    } catch (e) {
      Logger.warn('background', `Port send failed: ${e.message}`);
    }
  } else {
    Logger.warn('background', `Port not connected, dropping: ${message.type}`);
    // Fallback to sendMessage
    chrome.runtime.sendMessage(message).catch(() => {});
  }
}

async function getActiveLimovaTab() {
  if (sessionState.lockedTabId) {
    try {
      const tab = await chrome.tabs.get(sessionState.lockedTabId);
      if (isLimovaUrl(tab.url)) return tab;
    } catch (_) {
      sessionState.lockedTabId = null;
    }
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs.find(t => isLimovaUrl(t.url)) || null;
}

// Another site wins while it is in front; otherwise Limova keeps its usual
// locked-tab behaviour.
async function getActiveAssistedTab() {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  // DEL-2348: never the tab « Limova » drives (its group).
  if (active?.id && isExternalSiteUrl(active.url) && !(await teamService.isAgentTab(active.id).catch(() => false))) return active;
  return getActiveLimovaTab();
}

// Bind voice to the panel window before microphone consent can borrow focus.
async function prepareVoicePageContext({ windowId, initialTabId }) {
  const operation = { generation: sessionGeneration, voiceGeneration: voiceSessionGeneration };
  if (!(await hasAIProcessingConsent())) return { ok: false, consentRequired: true };
  if (!Number.isInteger(windowId) || !Number.isInteger(initialTabId)) return { ok: false, error: 'Ouvre une page web dans cette fenêtre.' };
  const tab = await chrome.tabs.get(initialTabId).catch(() => null);
  if (!isCurrentOperation(operation)) return cancelledOperation();
  if (!tab?.active || tab.windowId !== windowId || !isAssistedUrl(tab.url)) {
    const failureReason = !tab || tab.windowId !== windowId ? 'window_unavailable' : !tab.active ? 'active_tab_missing'
      : /^(chrome|chrome-extension|edge|about):/.test(tab.url || '') || /chromewebstore\.google\.com|chrome\.google\.com\/webstore/.test(tab.url || '')
        ? 'restricted_browser_page' : 'unsupported_page';
    return { ok: false, code: 'VOICE_CONTEXT_TAB_MISSING', failureReason, error: 'Ouvre une page web pour que Charly puisse l’analyser et la piloter.' };
  }
  voiceContextWindowId = windowId;
  voiceContextTabId = tab.id;
  await saveVoiceRuntime();
  return getFreshVoiceContext(null, { operation });
}

async function getVoiceContextTab() {
  const query = voiceContextWindowId == null
    ? { active: true, lastFocusedWindow: true }
    : { active: true, windowId: voiceContextWindowId };
  voiceContextFailureReason = 'active_tab_missing';
  const [active] = await chrome.tabs.query(query).catch(() => {
    voiceContextFailureReason = 'context_lookup_failed';
    return [];
  });
  if (active?.id && isAssistedUrl(active.url) && !(await isAgentDrivenTab(active.id))) {
    voiceContextTabId = active.id;
    return active;
  }
  if (active?.url) voiceContextFailureReason = /^(chrome|chrome-extension|edge|about):/.test(active.url)
    || /chromewebstore\.google\.com|chrome\.google\.com\/webstore/.test(active.url)
    ? 'restricted_browser_page' : 'unsupported_page';
  // Only our temporary microphone helper may borrow focus. A Chrome settings
  // or Web Store page must never silently redirect control to another site.
  if (active?.id === voicePermissionTabId || active?.url === chrome.runtime.getURL('src/sidebar/microphone-permission.html')) {
    const saved = await chrome.tabs.get(voiceContextTabId ?? sessionState.lockedTabId).catch(() => null);
    if (saved?.windowId === (voiceContextWindowId ?? active.windowId) && isAssistedUrl(saved.url) && !(await isAgentDrivenTab(saved.id))) return saved;
  }
  return null;
}

// Named exports keep critical privacy and policy boundaries directly testable.
export {
  analytics,
  analyticsSafePath,
  classifyLink,
  boundedConversationHistory,
  capturePageAnalysis,
  classifyActionRisk,
  isSendLikeControl,
  isStrictExplicitRequest,
  clearCharlyAuthSession,
  confirmPendingAction,
  ensureRemoteCopilotSession,
  executeCopilotTool,
  getPageContext,
  getFreshVoiceContext,
  getKnowledgeContext,
  getCharlyAuthState,
  formatLearnedActionHints,
  getProxyAccessToken,
  handleMessage,
  handleResetSession,
  getVoiceContextTab,
  getActiveAssistedTab,
  handleUrlChange,
  handleTakeScreenshot,
  handoffToLimova,
  createInLimovaByVoice,
  buildLimovaHandoffPrompt,
  isAssistedUrl,
  isLimovaUrl,
  normalizeRequestedPageUrl,
  openPageForUser,
  stopAgent,
  showAgentPresence,
  lockTab,
  releaseAgentTab,
  privacySafeUrl,
  productionLimovaPayload,
  proposeOrExecuteAction,
  resolveActionIntent,
  resolveElementCommand,
  runDiagnostics,
  requestCharlyOtp,
  sanitizeDiagnostic,
  searchVoiceKnowledge,
  sendToCopilotV2,
  scrollVoicePage,
  summarizeRecentOperationalIssues,
  typeVoiceText,
  userFacingErrorMessage,
  verifyCharlyOtp
};
