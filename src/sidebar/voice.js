/**
 * Explicit, ephemeral Gemini Live audio session.
 * Audio exists only in memory and is never persisted by the extension.
 */
// The Live model tends to stop after each tool and wait for the user. Each
// successful page action reminds it to finish the user's goal on its own.
const VOICE_PAGE_ACTION_TOOLS = new Set([
  'click_element', 'set_control_state', 'navigate_internal', 'request_page_action', 'fill_field', 'fill_fields', 'type_text_into_page', 'scroll_page', 'open_page', 'dismiss_popup'
]);
// create_in_limova opens a tab and sends a message: it only runs when the
// sentence the user is saying right now asks for it or says yes to it, never
// from an older request found in the conversation history.
const VOICE_HANDOFF_GO_AHEAD = /\b(oui|ouais|ok|okay|d['’]accord|vas[- ]y|go|lance|lancer|envoie|envoyer|c['’]est bon|parfait|valide|yes|sure|do it|send it|vale|adelante)\b/i;
const VOICE_HANDOFF_REQUEST = /\b(cr[ée]+e?r?|r[ée]dige[rz]?|[ée]cri[st]|[ée]crire|g[ée]n[èe]re[rz]?|pr[ée]pare[rz]?|fais[- ]moi|post|publication|mail|e-mail|article|newsletter|script|visuel|create|write|draft|crea|escribe|redacta)\b/i;
const VOICE_HANDOFF_CONFIRM_HINT = 'Aucune demande de création ni aucun accord dans ce que l’utilisateur vient de dire : rien n’a été envoyé. Dis-lui en une phrase ce que tu proposes de créer dans Limova, à partir de quelle page, puis demande « Je lance ? » et attends sa réponse. N’appelle create_in_limova qu’après son oui.';
const VOICE_HANDOFF_DONE_HINT = 'La demande est envoyée dans le chat Limova, avec le contenu de la page. Ne la renvoie pas et ne retape rien : dis brièvement que Limova prépare le contenu dans l’onglet ouvert, puis commente la réponse quand elle apparaît si l’utilisateur le souhaite.';
const VOICE_CONTINUATION_HINT = 'Action réussie. Si la demande complète comporte encore des étapes, enchaîne tout de suite l’action suivante avec la carte DOM ci-jointe, sans attendre une répétition ni une autorisation orale supplémentaire. L’application applique le niveau d’autonomie et attend un accord dans l’outil si nécessaire. Une création demandée comprend son enregistrement normal ; si l’utilisateur a demandé d’écrire puis d’envoyer, l’envoi fait partie de sa demande. Arrête-toi lorsque le résultat final est vérifié ou qu’une information indispensable manque.';

class LimovaVoiceSession {
  constructor(options = {}) {
    this.trainingMode = options.trainingMode === true;
    this.socket = null;
    this.stream = null;
    this.inputContext = null;
    this.outputContext = null;
    this.captureNode = null;
    this.microphoneMuted = false;
    this.captureEpoch = 0;
    this.source = null;
    this.playingSources = new Set();
    this.nextPlaybackTime = 0;
    this.ready = false;
    this.tokenData = null;
    this.resumptionHandle = null;
    this.reconnecting = false;
    this.transcriptFlushTimer = null;
    this.starting = false;
    this.lifecycleId = 0;
    this.cancelSocketSetup = null;
    this.operationId = null;
    this.reconnectAttempts = 0;
    this.receivedFrameCount = 0;
    this.lastContextVersion = 0;
    this.lastPageContextText = '';
    this.pendingPageContext = null;
    this.pendingVisualCapture = null;
    this.visualContextSequence = 0;
    this.lastVisualCaptureData = '';
    this.currentTurnHasUserTranscript = false;
    this.currentTurnHasAssistantOutput = false;
    this.currentUserTurnText = '';
    this.lastUserTranscriptAt = 0;
    this.lastAssistantOutputAt = 0;
    this.replyRecoveryTimer = null;
    this.replyRecoveryCount = 0;
    this.replyFallbackTurnAt = 0;
    this.localSpeechFrames = 0;
    this.localNoiseFloor = 0.012;
    this.lastLocalInterruptionAt = 0;
    this.lastPlaybackStartedAt = 0;
    this.localInterruptionPending = false;
    this.suppressPlaybackUntil = 0;
    this.modelTurnStreaming = false;
    this.toolCallsInFlight = 0;
    this.lastToolActivityAt = 0;
  }

  get active() {
    return Boolean(this.socket || this.stream);
  }

  emit(name, detail = {}) {
    const event = new CustomEvent(name, { detail });
    event.voiceSession = this;
    window.dispatchEvent(event);
  }

  diagnostic(code, data = {}) {
    chrome.runtime.sendMessage({
      type: 'DIAGNOSTIC_EVENT',
      component: 'voice',
      code,
      operationId: this.operationId,
      data
    }).catch(() => {});
  }

  markBackgroundVoiceState(active, reason = '') {
    chrome.runtime.sendMessage({ type: 'VOICE_SESSION_STATE', active, reason, trainingMode: this.trainingMode }).catch(() => {});
  }

  trackEvent(event, properties = {}) {
    chrome.runtime.sendMessage({ type: 'TRACK_EVENT', event, properties }).catch(() => {});
  }

  updatePageContext(pageContext, contextVersion, source = 'navigation', visualCapture = null) {
    if (this.trainingMode) return false;
    const version = Number(contextVersion || 0);
    const context = String(pageContext || '');
    if (!context || version < this.lastContextVersion
        || (version === this.lastContextVersion && context === this.lastPageContextText)) return false;
    this.pendingPageContext = { context, version, source };
    this.queueVisualCapture(visualCapture, version, source);
    const pushed = this.flushPageContextUpdate();
    this.flushVisualCapture();
    return pushed;
  }

  setActionPolicy(policy) {
    if (!policy || !Number.isSafeInteger(policy.revision) || policy.revision < (this.actionPolicyRevision || 0)) return false;
    this.actionPolicyRevision = policy.revision;
    this.actionPolicy = policy;
    if (!this.ready || !this.socket || this.lastPolicyNotified === policy.revision || !policy.instructions) return false;
    this.lastPolicyNotified = policy.revision;
    this.socket.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: policy.instructions }] }], turnComplete: false } }));
    return true;
  }

  queueVisualCapture(capture, contextVersion = 0, source = 'page') {
    if (this.trainingMode || !capture || !['image/jpeg', 'image/png'].includes(capture.mimeType)) return false;
    const data = String(capture.data || '');
    if (!data || data.length > 1_500_000 || !/^[A-Za-z0-9+/=]+$/.test(data)) return false;
    this.visualContextSequence += 1;
    this.pendingVisualCapture = {
      mimeType: capture.mimeType,
      data,
      contextVersion: Number(contextVersion || 0),
      source
    };
    return true;
  }

  // The DOM map carries text only; a first masked screenshot lets the model
  // recognise icons and layout (logo, home, avatar) before the first request.
  primeVisualContext() {
    if (this.trainingMode) return;
    const lifecycleId = this.lifecycleId;
    const requestSequence = this.visualContextSequence;
    chrome.runtime.sendMessage({ type: 'VOICE_CONTEXT_REQUEST', capture: true })
      .then(result => {
        if (lifecycleId !== this.lifecycleId || requestSequence !== this.visualContextSequence || !result?.visualCapture) return;
        this.queueVisualCapture(result.visualCapture, result.contextVersion, 'session_start');
        this.flushVisualCapture();
      })
      .catch(() => {});
  }

  flushVisualCapture() {
    if (!this.pendingVisualCapture || !this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    if (this.isOutputBusy()) return false;
    const capture = this.pendingVisualCapture;
    this.pendingVisualCapture = null;
    if (capture.contextVersion < this.lastContextVersion || capture.data === this.lastVisualCaptureData) return false;
    this.lastVisualCaptureData = capture.data;
    this.socket.send(JSON.stringify({
      realtimeInput: {
        video: { mimeType: capture.mimeType, data: capture.data }
      }
    }));
    this.diagnostic('VOICE_VISUAL_CONTEXT_PUSHED', {
      contextVersion: capture.contextVersion,
      encodedCharacters: capture.data.length,
      source: capture.source
    });
    return true;
  }

  flushPageContextUpdate() {
    if (!this.pendingPageContext || !this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    if (this.isOutputBusy()) return false;
    const update = this.pendingPageContext;
    this.pendingPageContext = null;
    this.socket.send(JSON.stringify({
      clientContent: {
        turns: [{
          role: 'user',
          parts: [{
            text: `[MISE À JOUR TECHNIQUE SILENCIEUSE — ne réponds pas à ce message seul]\nVersion DOM: ${update.version}\nSource: ${update.source}\n${update.context}`
          }]
        }],
        turnComplete: false
      }
    }));
    this.lastContextVersion = update.version;
    this.lastPageContextText = update.context;
    this.diagnostic('VOICE_PAGE_CONTEXT_PUSHED', {
      contextVersion: update.version,
      characterCount: update.context.length,
      source: update.source
    });
    return true;
  }

  acknowledgePageContext(contextVersion) {
    const version = Number(contextVersion || 0);
    if (!version) return false;
    this.lastContextVersion = Math.max(this.lastContextVersion, version);
    if (this.pendingPageContext?.version < version
        || (this.pendingPageContext?.version === version && !this.pendingPageContext.source.startsWith('user_'))) this.pendingPageContext = null;
    if (this.pendingVisualCapture?.contextVersion <= version) this.pendingVisualCapture = null;
    return true;
  }

  async start() {
    if (this.active || this.starting) return;
    const lifecycleId = ++this.lifecycleId;
    this.starting = true;
    this.reconnectAttempts = 0;
    this.operationId = `voice-${crypto.randomUUID()}`;
    this.diagnostic('VOICE_SESSION_STARTED');
    this.emit('limova-voice-status', { status: 'connecting' });
    try {
      const stream = await this.requestMicrophone(lifecycleId);
      if (lifecycleId !== this.lifecycleId) return;
      this.stream = stream;

      const tokenData = await chrome.runtime.sendMessage({
        type: 'GET_LIVE_TOKEN',
        context: { trainingMode: this.trainingMode }
      });
      if (lifecycleId !== this.lifecycleId) return;
      if (!tokenData?.ok || !tokenData.token) {
        if (tokenData?.consentRequired) this.emit('limova-voice-consent-required');
        const error = new Error(tokenData?.error || 'Jeton vocal indisponible.');
        error.voiceDiagnosticCode = /^[A-Z][A-Z0-9_]{2,79}$/.test(tokenData?.code || '')
          ? tokenData.code : tokenData?.consentRequired ? 'VOICE_CONSENT_REQUIRED' : 'VOICE_TOKEN_UNAVAILABLE';
        throw error;
      }
      this.tokenData = tokenData;
      this.lastContextVersion = Number(tokenData.contextVersion || 0);
      this.queueVisualCapture(tokenData.visualCapture, tokenData.contextVersion, 'session_start');
      this.diagnostic('VOICE_LIVE_TOKEN_RECEIVED', { model: tokenData.model || 'unknown' });
      await this.openSocket(tokenData);
      if (lifecycleId !== this.lifecycleId) return;
      await this.startCapture(lifecycleId);
      if (lifecycleId !== this.lifecycleId) return;
      this.lastPolicyNotified = undefined;
      const permissions = await chrome.runtime.sendMessage({ type: 'GET_ACTION_POLICY' }).catch(() => null);
      if (lifecycleId !== this.lifecycleId) return;
      if (permissions?.policy) this.setActionPolicy(permissions.policy);
      this.markBackgroundVoiceState(true);
      // Activating the session cancels earlier background requests, so the
      // fallback screenshot is only asked for once the session is marked active.
      if (!tokenData.visualCapture) this.primeVisualContext();
    } catch (error) {
      if (lifecycleId !== this.lifecycleId) return;
      const diagnosticCode = error.voiceDiagnosticCode || (error.voiceErrorKey
        ? String(error.voiceErrorKey).replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()
        : 'VOICE_SESSION_FAILED');
      this.diagnostic(diagnosticCode, { name: error.name, message: error.message });
      if (diagnosticCode !== 'VOICE_MIC_DISMISSED' && diagnosticCode !== 'VOICE_CONSENT_REQUIRED') {
        this.trackEvent('voice_session_failed', { code: diagnosticCode });
      }
      this.stop(false, 'error');
      this.emit('limova-voice-status', {
        status: 'error',
        error: error.message,
        errorKey: error.voiceErrorKey
      });
      throw error;
    } finally {
      if (lifecycleId === this.lifecycleId) this.starting = false;
    }
  }

  async requestMicrophone(lifecycleId = this.lifecycleId) {
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error('Microphone API unavailable.');
      error.voiceErrorKey = 'voiceMicUnsupported';
      throw error;
    }

    try {
      await this.ensureMicrophonePermission();
      if (lifecycleId !== this.lifecycleId) return null;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
      if (lifecycleId !== this.lifecycleId) {
        stream.getTracks().forEach(track => track.stop());
        return null;
      }
      this.diagnostic('VOICE_MICROPHONE_ACQUIRED', { trackCount: stream.getAudioTracks?.().length || 0 });
      return stream;
    } catch (cause) {
      if (cause?.voiceErrorKey) throw cause;
      const error = new Error(cause?.message || 'Microphone unavailable.');
      const name = cause?.name || '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        error.voiceErrorKey = /dismiss|cancel|clos/i.test(cause?.message || '')
          ? 'voiceMicDismissed'
          : 'voiceMicDenied';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        error.voiceErrorKey = 'voiceMicNotFound';
      } else if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
        error.voiceErrorKey = 'voiceMicUnavailable';
      } else {
        error.voiceErrorKey = 'voiceMicUnavailable';
      }
      throw error;
    }
  }

  async ensureMicrophonePermission() {
    if (!navigator.permissions?.query || !chrome.tabs?.create || !chrome.runtime?.getURL) return;

    let permission;
    try {
      permission = await navigator.permissions.query({ name: 'microphone' });
    } catch (_) {
      return;
    }
    this.diagnostic('VOICE_MICROPHONE_PERMISSION_STATE', { state: permission.state });
    if (permission.state === 'granted') return;
    if (permission.state === 'denied') {
      const error = new Error('Microphone permission denied.');
      error.voiceErrorKey = 'voiceMicDenied';
      throw error;
    }

    await this.requestMicrophonePermissionInTab();
  }

  requestMicrophonePermissionInTab() {
    return new Promise((resolve, reject) => {
      let permissionTabId = null;
      let settled = false;
      const timeout = setTimeout(() => finish(false, 'voiceMicDismissed'), 120_000);
      this.diagnostic('VOICE_PERMISSION_TAB_REQUESTED');

      const finish = (granted, errorKey) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(onMessage);
        chrome.tabs.onRemoved?.removeListener(onRemoved);
        if (granted) resolve();
        else {
          const error = new Error('Microphone permission was not granted.');
          error.voiceErrorKey = errorKey;
          reject(error);
        }
      };
      const onMessage = message => {
        if (message?.type !== 'MICROPHONE_PERMISSION_RESULT') return;
        finish(Boolean(message.granted), message.errorKey || 'voiceMicDenied');
      };
      const onRemoved = tabId => {
        if (tabId === permissionTabId) finish(false, 'voiceMicDismissed');
      };

      chrome.runtime.onMessage.addListener(onMessage);
      chrome.tabs.onRemoved?.addListener(onRemoved);
      chrome.tabs.create({
        url: chrome.runtime.getURL('src/sidebar/microphone-permission.html'),
        ...(Number.isInteger(this.contextWindowId) ? { windowId: this.contextWindowId } : {}),
        active: true
      }).then(async tab => {
        permissionTabId = tab?.id ?? null;
        this.microphonePermissionTabId = permissionTabId;
        if (permissionTabId != null) await chrome.runtime.sendMessage({ type: 'VOICE_PERMISSION_TAB_OPENED', tabId: permissionTabId }).catch(() => {});
        this.diagnostic('VOICE_PERMISSION_TAB_OPENED', { opened: permissionTabId !== null });
      }).catch(() => finish(false, 'voiceMicUnavailable'));
    });
  }

  openSocket(tokenData) {
    const lifecycleId = this.lifecycleId;
    return new Promise((resolve, reject) => {
      const endpoint = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
      const socket = new WebSocket(`${endpoint}?access_token=${encodeURIComponent(tokenData.token)}`);
      // Gemini may return JSON inside binary WebSocket frames. ArrayBuffer is
      // deterministic across Chrome versions and avoids Blob-only handling.
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      this.receivedFrameCount = 0;
      this.diagnostic('LIVE_WS_CONNECTING', { model: tokenData.model || 'unknown' });
      let setupSettled = false;
      const failSetup = (error, code, data = {}) => {
        if (setupSettled || this.ready) return;
        setupSettled = true;
        clearTimeout(timeout);
        if (this.cancelSocketSetup === cancelSetup) this.cancelSocketSetup = null;
        error.voiceDiagnosticCode = code;
        this.diagnostic(code, data);
        reject(error);
      };
      const cancelSetup = () => failSetup(new Error('Session vocale annulée.'), 'LIVE_SETUP_CANCELLED');
      this.cancelSocketSetup = cancelSetup;
      const isCurrent = () => lifecycleId === this.lifecycleId && socket === this.socket;
      const failConnection = (error, code, data = {}) => {
        if (!isCurrent()) return;
        if (!setupSettled) {
          failSetup(error, code, data);
          return;
        }
        if (!this.ready) return;
        this.diagnostic(code, data);
        this.stop(false, 'error');
        this.emit('limova-voice-status', { status: 'error', error: error.message });
      };
      const timeout = setTimeout(() => failSetup(
        new Error('Connexion vocale expirée.'),
        'LIVE_SETUP_TIMEOUT',
        { receivedFrameCount: this.receivedFrameCount }
      ), 12_000);

      socket.addEventListener('open', () => {
        if (!isCurrent()) return;
        this.diagnostic('LIVE_WS_OPENED');
        socket.send(JSON.stringify({
          setup: {
            model: `models/${tokenData.model}`,
            generationConfig: { responseModalities: ['AUDIO'] },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
                endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
                prefixPaddingMs: 160,
                silenceDurationMs: 1100
              },
              activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
              turnCoverage: 'TURN_INCLUDES_ONLY_ACTIVITY'
            },
            sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
            contextWindowCompression: { slidingWindow: {} }
          }
        }));
      });
      socket.addEventListener('message', async event => {
        if (!isCurrent()) return;
        const frame = this.describeSocketData(event.data);
        this.receivedFrameCount += 1;
        let raw;
        try {
          raw = await this.decodeSocketData(event.data);
        } catch (cause) {
          failConnection(new Error('Réponse vocale illisible.'), 'LIVE_WS_FRAME_DECODE_FAILED', {
            ...frame,
            name: cause?.name || 'Error'
          });
          return;
        }
        if (!isCurrent()) return;
        let message;
        try {
          message = JSON.parse(raw);
        } catch (_) {
          failConnection(new Error('Réponse vocale invalide.'), 'LIVE_WS_FRAME_PARSE_FAILED', frame);
          return;
        }
        const keys = Object.keys(message).slice(0, 12);
        if (this.receivedFrameCount === 1 || message.setupComplete || message.error || message.goAway) {
          this.diagnostic('LIVE_WS_FRAME_RECEIVED', {
            ...frame,
            frameNumber: this.receivedFrameCount,
            keys
          });
        }
        if (message.error) {
          const error = new Error('Gemini Live a refusé la session vocale.');
          failConnection(error, 'LIVE_SERVER_ERROR', {
            serverCode: Number(message.error.code || 0),
            serverStatus: String(message.error.status || 'unknown').slice(0, 80)
          });
          return;
        }
        if (message.setupComplete && !this.ready) {
          clearTimeout(timeout);
          setupSettled = true;
          if (this.cancelSocketSetup === cancelSetup) this.cancelSocketSetup = null;
          this.ready = true;
          this.diagnostic('LIVE_SETUP_COMPLETED');
          this.emit('limova-voice-status', { status: 'listening' });
          this.flushPageContextUpdate();
          this.flushVisualCapture();
          resolve();
        }
        this.handleServerMessage(message);
      });
      socket.addEventListener('error', () => {
        if (!isCurrent()) return;
        failSetup(new Error('Connexion vocale impossible.'), 'LIVE_WS_ERROR');
      });
      socket.addEventListener('close', event => {
        clearTimeout(timeout);
        this.diagnostic('LIVE_WS_CLOSED', { code: event.code, clean: event.wasClean, reasonLength: String(event.reason || '').length });
        if (!isCurrent()) return;
        const wasReady = this.ready;
        failSetup(new Error('Connexion vocale fermée.'), 'LIVE_SETUP_CLOSED');
        const wasActive = this.active;
        this.socket = null;
        this.ready = false;
        // start() or reconnect() owns a failed setup and must finish its catch
        // before stop() changes the lifecycle and invalidates that handler.
        if (!wasReady) return;
        const tokenStillValid = new Date(this.tokenData?.expiresAt || 0).getTime() > Date.now();
        const unexpectedClose = !event.wasClean || ![1000, 1001].includes(event.code);
        if (unexpectedClose && wasActive && tokenStillValid && this.reconnectAttempts < 1) {
          this.reconnectAttempts += 1;
          this.diagnostic('LIVE_WS_AUTOMATIC_RECOVERY_SCHEDULED', { attempt: this.reconnectAttempts, code: event.code });
          this.emit('limova-voice-status', { status: 'connecting' });
          setTimeout(() => {
            if (lifecycleId === this.lifecycleId) this.reconnect().catch(() => {});
          }, 500);
          return;
        }
        this.stop(false, unexpectedClose ? 'error' : 'other');
        if (wasActive) this.emit('limova-voice-status', { status: unexpectedClose ? 'error' : 'stopped' });
      });
    });
  }

  describeSocketData(data) {
    if (typeof data === 'string') return { dataType: 'string', byteLength: new TextEncoder().encode(data).byteLength };
    if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return { dataType: 'ArrayBuffer', byteLength: data.byteLength };
    if (ArrayBuffer.isView(data)) return { dataType: data.constructor?.name || 'TypedArray', byteLength: data.byteLength };
    if (data && typeof data.text === 'function') return { dataType: data.constructor?.name || 'Blob', byteLength: Number(data.size || 0) };
    return { dataType: typeof data, byteLength: 0 };
  }

  async decodeSocketData(data) {
    if (typeof data === 'string') return data;
    if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new TextDecoder().decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    if (data && typeof data.text === 'function') return data.text();
    throw new TypeError('Unsupported WebSocket frame type');
  }

  async startCapture(lifecycleId = this.lifecycleId) {
    const context = new AudioContext();
    this.inputContext = context;
    await context.resume();
    if (lifecycleId !== this.lifecycleId) return;
    if (!context.audioWorklet || typeof AudioWorkletNode !== 'function') {
      const error = new Error('Le moteur audio moderne de Chrome est indisponible.');
      error.voiceDiagnosticCode = 'VOICE_AUDIO_WORKLET_UNAVAILABLE';
      throw error;
    }

    try {
      await context.audioWorklet.addModule(
        chrome.runtime.getURL('src/sidebar/audio-input-worklet.js')
      );
      if (lifecycleId !== this.lifecycleId) return;
      this.captureNode = new AudioWorkletNode(context, 'limova-audio-input', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1]
      });
    } catch (cause) {
      const error = new Error('Le moteur de capture audio n’a pas pu démarrer.');
      error.voiceDiagnosticCode = 'VOICE_AUDIO_WORKLET_FAILED';
      error.cause = cause;
      throw error;
    }

    this.source = this.inputContext.createMediaStreamSource(this.stream);
    this.captureNode.port.onmessage = event => {
      const frame = event.data;
      if (lifecycleId !== this.lifecycleId || !this.ready || this.microphoneMuted || this.socket?.readyState !== WebSocket.OPEN) return;
      if (frame?.type !== 'audio' || frame.epoch !== this.captureEpoch) return;
      if (Object.prototype.toString.call(frame.buffer) !== '[object ArrayBuffer]') return;
      const samples = new Float32Array(frame.buffer);
      this.detectLocalInterruption(samples);
      const pcm = this.downsample(samples, this.inputContext.sampleRate, 16_000);
      this.socket.send(JSON.stringify({
        realtimeInput: {
          audio: { mimeType: 'audio/pcm;rate=16000', data: this.pcmToBase64(pcm) }
        }
      }));
    };
    this.stream?.getAudioTracks?.().forEach(track => { track.enabled = !this.microphoneMuted; });
    this.captureNode.port.postMessage({
      type: 'set-muted',
      muted: this.microphoneMuted,
      epoch: this.captureEpoch
    });
    this.source.connect(this.captureNode);
    // The processor emits silence on its output, preventing microphone echo
    // while keeping Chrome's rendering graph active.
    this.captureNode.connect(this.inputContext.destination);
    this.diagnostic('VOICE_AUDIO_CAPTURE_STARTED', {
      engine: 'audio-worklet',
      inputSampleRate: this.inputContext.sampleRate,
      outputSampleRate: 16000,
      batchFrames: 2048
    });
  }

  handleServerMessage(message) {
    const resumption = message.sessionResumptionUpdate;
    if (resumption?.resumable && resumption.newHandle) this.resumptionHandle = resumption.newHandle;
    if (message.goAway && this.resumptionHandle) {
      this.reconnect().catch(() => {});
      return;
    }
    if (this.trainingMode && message.toolCall?.functionCalls?.length) {
      this.diagnostic('TRAINING_TOOL_CALL_IGNORED', { count: message.toolCall.functionCalls.length });
    } else if (message.toolCall?.functionCalls?.length) {
      this.handleToolCalls(message.toolCall.functionCalls).catch(() => {});
    }
    const content = message.serverContent;
    if (!content) return;
    if (content.interrupted) {
      this.modelTurnStreaming = false;
      this.localInterruptionPending = false;
      this.suppressPlaybackUntil = Math.max(this.suppressPlaybackUntil, Date.now() + 250);
      this.clearPlayback();
      this.diagnostic('VOICE_SERVER_INTERRUPTION_CONFIRMED');
    }
    const inputText = content.inputTranscription?.text;
    const outputText = content.outputTranscription?.text;
    if (inputText && this.emitSafeTranscript('user', inputText)) {
      if (this.playingSources.size > 0) {
        this.suppressPlaybackUntil = Math.max(this.suppressPlaybackUntil, Date.now() + 500);
        this.clearPlayback();
        this.emit('limova-voice-status', { status: 'listening' });
        this.diagnostic('VOICE_TRANSCRIPT_INTERRUPTED_PLAYBACK');
      }
      if (!this.currentTurnHasUserTranscript) {
        this.currentTurnHasAssistantOutput = false;
        this.replyRecoveryCount = 0;
        this.replyFallbackTurnAt = 0;
        this.currentUserTurnText = '';
      }
      this.currentUserTurnText = `${this.currentUserTurnText}${inputText}`.slice(-1_000);
      this.currentTurnHasUserTranscript = true;
      this.lastUserTranscriptAt = Date.now();
      clearTimeout(this.replyRecoveryTimer);
      this.replyRecoveryTimer = null;
    }
    if (!this.trainingMode && outputText && this.emitSafeTranscript('assistant', outputText)) {
      this.currentTurnHasAssistantOutput = true;
      this.lastAssistantOutputAt = Date.now();
      clearTimeout(this.replyRecoveryTimer);
      this.replyRecoveryTimer = null;
    }

    const modelParts = content.modelTurn?.parts || [];
    if (!this.trainingMode && modelParts.length > 0) {
      this.modelTurnStreaming = true;
      this.currentTurnHasAssistantOutput = true;
      this.lastAssistantOutputAt = Date.now();
      clearTimeout(this.replyRecoveryTimer);
      this.replyRecoveryTimer = null;
    }
    for (const part of this.trainingMode ? [] : modelParts) {
      const audio = part.inlineData || part.inline_data;
      if (audio?.data && String(audio.mimeType || audio.mime_type || '').startsWith('audio/pcm')) {
        this.playPcm(audio.data, 24_000);
      }
    }
    if (content.turnComplete) {
      this.modelTurnStreaming = false;
      this.localInterruptionPending = false;
      const unansweredUserAt = this.currentTurnHasUserTranscript && !this.currentTurnHasAssistantOutput
        ? this.lastUserTranscriptAt
        : 0;
      this.currentTurnHasUserTranscript = false;
      this.currentTurnHasAssistantOutput = false;
      this.currentUserTurnText = '';
      clearTimeout(this.transcriptFlushTimer);
      this.transcriptFlushTimer = setTimeout(() => {
        this.emit('limova-voice-transcript', { role: 'user', text: '', final: true });
        if (!this.trainingMode) this.emit('limova-voice-transcript', { role: 'assistant', text: '', final: true });
      }, 350);
      if (!this.trainingMode && unansweredUserAt) this.scheduleReplyRecovery(unansweredUserAt);
      this.emit('limova-voice-status', { status: 'listening' });
      this.flushDeferredObservations();
    }
  }

  scheduleReplyRecovery(userTranscriptAt) {
    clearTimeout(this.replyRecoveryTimer);
    if (this.replyFallbackTurnAt === userTranscriptAt) return;
    const nextAttempt = this.replyRecoveryCount + 1;
    const isFallbackStage = nextAttempt > 2;
    // Live sometimes completes the transcription before the audio response is
    // scheduled. A slightly wider grace window avoids injecting a technical
    // recovery prompt into a response that is merely starting slowly.
    const delayMs = nextAttempt === 1 ? 3_500 : nextAttempt === 2 ? 5_000 : 3_500;
    this.replyRecoveryTimer = setTimeout(() => {
      this.replyRecoveryTimer = null;
      if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
      if (this.lastUserTranscriptAt !== userTranscriptAt || this.lastAssistantOutputAt >= userTranscriptAt) return;
      // A completed tool from the previous turn must not suppress the answer
      // to a newer user utterance. Only tool activity belonging to this turn
      // (or a tool still running) can legitimately delay recovery.
      const toolActivityBelongsToCurrentTurn = this.lastToolActivityAt >= userTranscriptAt
        && Date.now() - this.lastToolActivityAt < 6_000;
      if (this.toolCallsInFlight > 0 || toolActivityBelongsToCurrentTurn) {
        this.diagnostic('VOICE_REPLY_RECOVERY_DEFERRED', {
          toolCallsInFlight: this.toolCallsInFlight,
          sinceLastToolMs: Math.max(0, Date.now() - this.lastToolActivityAt)
        });
        this.scheduleReplyRecovery(userTranscriptAt);
        return;
      }
      if (isFallbackStage) {
        this.replyFallbackTurnAt = userTranscriptAt;
        this.currentTurnHasAssistantOutput = true;
        this.lastAssistantOutputAt = Date.now();
        const lang = String(document.documentElement.lang || navigator.language || 'fr').toLowerCase();
        const fallbackText = lang.startsWith('en')
          ? 'I heard you, but the voice response did not arrive. Please repeat your request.'
          : lang.startsWith('es')
            ? 'Te he oído, pero la respuesta de voz no ha llegado. Repite tu solicitud.'
            : 'Je t’ai bien entendu, mais la réponse vocale n’est pas arrivée. Répète ta demande.';
        this.emitSafeTranscript('assistant', fallbackText);
        this.emit('limova-voice-transcript', { role: 'assistant', text: '', final: true });
        this.emit('limova-voice-status', { status: 'listening' });
        this.diagnostic('VOICE_REPLY_FALLBACK_SHOWN', {
          recoveryAttempts: this.replyRecoveryCount,
          delayMs
        });
        return;
      }
      this.replyRecoveryCount += 1;
      this.socket.send(JSON.stringify({
        clientContent: {
          turns: [{
            role: 'user',
            parts: [{
              text: '[RELANCE TECHNIQUE — réponds à la dernière demande utilisateur, sans mentionner cette relance. Si une action vient d’être exécutée, confirme son résultat oralement. Sinon réponds normalement.]'
            }]
          }],
          turnComplete: true
        }
      }));
      this.diagnostic('VOICE_REPLY_RECOVERY_SENT', { attempt: this.replyRecoveryCount, delayMs });
      this.scheduleReplyRecovery(userTranscriptAt);
    }, delayMs);
  }

  emitSafeTranscript(role, text) {
    const value = String(text || '');
    const lang = String(document.documentElement.lang || navigator.language || 'fr').toLowerCase();
    const hasJapanese = /[\u3040-\u30ff\u3400-\u9fff]/u.test(value);
    const hasCyrillic = /[\u0400-\u04ff]/u.test(value);
    const hasLatin = /[A-Za-zÀ-ÖØ-öø-ÿ]/u.test(value);
    const unexpectedScript = (lang.startsWith('fr') || lang.startsWith('en') || lang.startsWith('es'))
      && (hasJapanese || hasCyrillic)
      && !hasLatin;
    if (unexpectedScript) {
      this.diagnostic('VOICE_TRANSCRIPT_LANGUAGE_MISMATCH', {
        role,
        characterCount: value.length,
        script: hasJapanese ? 'cjk' : 'cyrillic'
      });
      return false;
    }
    this.emit('limova-voice-transcript', { role, text: value, final: false });
    return true;
  }

  downsample(input, inputRate, outputRate) {
    if (inputRate === outputRate) return Int16Array.from(input, sample => Math.max(-1, Math.min(1, sample)) * 0x7fff);
    const ratio = inputRate / outputRate;
    const output = new Int16Array(Math.floor(input.length / ratio));
    for (let index = 0; index < output.length; index += 1) {
      const start = Math.floor(index * ratio);
      const end = Math.max(start + 1, Math.floor((index + 1) * ratio));
      let total = 0;
      for (let cursor = start; cursor < end && cursor < input.length; cursor += 1) total += input[cursor];
      const sample = Math.max(-1, Math.min(1, total / (end - start)));
      output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return output;
  }

  async handleToolCalls(functionCalls, execution = {}) {
    const lifecycleId = this.lifecycleId;
    const isCurrent = () => lifecycleId === this.lifecycleId && (!execution.isCurrent || execution.isCurrent());
    const sendToolMessage = request => chrome.runtime.sendMessage({ ...request,
      ...((execution.policyRevision ?? this.actionPolicyRevision) === undefined ? {} : { policyRevision: execution.policyRevision ?? this.actionPolicyRevision }),
      ...(execution.taskRevision === undefined ? {} : { taskRevision: execution.taskRevision }) });
    if (this.policyUpdate) await this.policyUpdate;
    this.toolCallsInFlight += 1;
    this.lastToolActivityAt = Date.now();
    clearTimeout(this.replyRecoveryTimer);
    this.replyRecoveryTimer = null;
    const functionResponses = [];
    try {
      for (const call of functionCalls) {
      if (!isCurrent()) return;
      this.diagnostic('VOICE_TOOL_RECEIVED', { tool: call.name, contextVersion: Number(call.args?.contextVersion || 0) });
      let result = { ok: false, error: 'Fonction non autorisée.' };
      if (call.name === 'inspect_current_page' || call.name === 'verify_expected_result' || call.name === 'capture_current_view') {
        result = await sendToolMessage({
          type: 'VOICE_CONTEXT_REQUEST',
          toolName: call.name,
          ...(call.name === 'verify_expected_result' ? { conditions: call.args?.conditions, expectation: call.args?.expectation } : {}),
          ...(call.name === 'capture_current_view' ? { capture: true } : {})
        })
          .catch(() => ({ ok: false, error: 'La page est indisponible.' }));
        this.diagnostic(result?.ok ? 'VOICE_PAGE_INSPECTION_SUCCEEDED' : 'VOICE_PAGE_INSPECTION_FAILED', {
          contextVersion: Number(result?.contextVersion || 0),
          characterCount: String(result?.pageContext || '').length,
          elementCount: Number(result?.elementCount || 0)
        });
      } else if (call.name === 'select_control' && typeof call.args?.targetLabel === 'string' && typeof call.args?.checked === 'boolean') {
        result = await sendToolMessage({ type: 'VOICE_SELECT_CONTROL_REQUEST', targetLabel: call.args.targetLabel, checked: call.args.checked })
          .catch(() => ({ ok: false, error: 'La sélection est indisponible.' }));
      } else if (call.name === 'set_control_state' && Number.isInteger(call.args?.elementId) && typeof call.args?.checked === 'boolean') {
        result = await sendToolMessage({ type: 'VOICE_CONTROL_STATE_REQUEST', elementId: call.args.elementId,
          contextVersion: call.args.contextVersion, targetLabel: call.args.targetLabel, checked: call.args.checked })
          .catch(() => ({ ok: false, error: 'La page est indisponible.' }));
        if (result?.ok) {
          const refreshed = await sendToolMessage({ type: 'VOICE_CONTEXT_REQUEST', capture: true }).catch(() => null);
          if (refreshed?.ok) result = { ...result, ...refreshed };
        }
      } else if (call.name === 'search_knowledge_base' && typeof call.args?.query === 'string') {
        result = await sendToolMessage({
          type: 'VOICE_KB_SEARCH',
          query: call.args.query
        }).catch(() => ({ ok: false, error: 'La documentation Limova est indisponible.' }));
        this.diagnostic(result?.ok ? 'VOICE_KB_SEARCH_SUCCEEDED' : result?.status === 'not_found' ? 'VOICE_KB_SEARCH_NO_RESULTS' : 'VOICE_KB_SEARCH_FAILED', {
          queryLength: call.args.query.length,
          resultCharacters: String(result?.knowledge || '').length,
          ...(!result?.ok && result?.failureCode ? { failureCode: result.failureCode } : {})
        });
      } else if (call.name === 'dismiss_popup') {
        result = await sendToolMessage({ type: 'VOICE_DISMISS_POPUP_REQUEST', contextVersion: call.args?.contextVersion })
          .catch(() => ({ ok: false, error: 'La page est indisponible.' }));
      } else if (call.name === 'fill_fields') {
        const fields = call.args?.fields;
        const valid = Number.isInteger(call.args?.contextVersion) && Array.isArray(fields) && fields.length > 0 && fields.length <= 12
          && new Set(fields.map(field => field?.elementId)).size === fields.length
          && fields.every(field => Number.isInteger(field?.elementId) && typeof field.text === 'string' && typeof field.targetLabel === 'string');
        result = { ok: false, error: 'Liste de champs invalide.' };
        const fieldResults = [];
        if (valid) for (let index = 0; index < fields.length; index++) {
          if (!isCurrent()) return;
          const field = fields[index];
          const typed = await sendToolMessage({ type: 'VOICE_TEXT_INPUT_REQUEST', elementId: field.elementId,
            text: field.text, targetLabel: field.targetLabel, contextVersion: call.args.contextVersion })
            .catch(() => ({ ok: false, error: 'La page est indisponible.' }));
          fieldResults.push({ elementId: field.elementId, ok: typed?.ok === true, ...(typed?.failureCode ? { failureCode: typed.failureCode } : {}) });
          result = typed || { ok: false, error: 'La saisie n’est pas confirmée.' };
          if (!result.ok || !isCurrent()) break;
          // Refresh after each field for safe remapping; one masked capture
          // and one backend round trip cover the whole form.
          const fresh = await sendToolMessage({ type: 'VOICE_CONTEXT_REQUEST', capture: index === fields.length - 1 }).catch(() => null);
          if (!fresh?.ok) { result = fresh || { ok: false, error: 'Le formulaire a changé.' }; break; }
          result = { ...result, ...fresh };
        }
        result = { ...result, fieldResults, completedFields: fieldResults.filter(field => field.ok).length };
        this.diagnostic('VOICE_FORM_INPUT_COMPLETED', { fieldCount: valid ? fields.length : 0, completedFields: result.completedFields, ok: result.ok });
      } else if ((call.name === 'fill_field' || call.name === 'type_text_into_page')
        && Number.isInteger(call.args?.elementId)
        && typeof call.args?.text === 'string') {
        result = await sendToolMessage({
          type: 'VOICE_TEXT_INPUT_REQUEST',
          elementId: call.args.elementId,
          contextVersion: call.args.contextVersion,
          targetLabel: typeof call.args?.targetLabel === 'string' ? call.args.targetLabel : '',
          text: call.args.text
        }).catch(() => ({ ok: false, error: 'La page est indisponible.' }));
        this.diagnostic(result?.ok ? 'VOICE_TEXT_INPUT_SUCCEEDED' : 'VOICE_TEXT_INPUT_FAILED', {
          elementId: call.args.elementId,
          characterCount: call.args.text.length,
          clarificationRequired: Boolean(result?.clarificationRequired),
          failureCode: result?.ok ? null : String(result?.failureCode || 'field_unavailable').slice(0, 80),
          contextVersion: Number(result?.contextVersion || call.args?.contextVersion || 0),
          retryWithFreshContext: Boolean(result?.retryWithFreshContext)
        });
        if (result?.ok) {
          // Limova filters large integration grids with a short React debounce.
          // Wait for the filtered cards to replace the previous 3,237-item map.
          await new Promise(resolve => setTimeout(resolve, 550));
          if (!isCurrent()) return;
          const refreshed = await sendToolMessage({ type: 'VOICE_CONTEXT_REQUEST', capture: true })
            .catch(() => null);
          if (refreshed?.ok) result = { ...result, ...refreshed };
        }
      } else if (call.name === 'scroll_page' && ['up', 'down', 'top', 'bottom'].includes(call.args?.direction)) {
        result = await sendToolMessage({
          type: 'VOICE_SCROLL_REQUEST',
          direction: call.args.direction,
          amount: ['small', 'medium', 'large'].includes(call.args?.amount) ? call.args.amount : 'medium',
          ...(Number.isInteger(call.args?.elementId) ? { elementId: call.args.elementId } : {}),
          contextVersion: call.args?.contextVersion
        }).catch(() => ({ ok: false, error: 'La page est indisponible.' }));
        if (result?.ok) {
          await new Promise(resolve => setTimeout(resolve, 180));
          if (!isCurrent()) return;
          const refreshed = await sendToolMessage({ type: 'VOICE_CONTEXT_REQUEST' }).catch(() => null);
          if (refreshed?.ok) result = { ...result, ...refreshed };
        }
      } else if (call.name === 'open_page' && typeof call.args?.url === 'string') {
        // The background waits for the page to load and returns its fresh map.
        result = await sendToolMessage({
          type: 'VOICE_OPEN_PAGE',
          url: call.args.url,
          newTab: call.args?.newTab === true
        }).catch(() => ({ ok: false, error: 'Extension indisponible.' }));
        this.diagnostic(result?.ok ? 'VOICE_PAGE_OPENED' : 'VOICE_PAGE_OPEN_FAILED', {
          contextVersion: Number(result?.contextVersion || 0),
          elementCount: Number(result?.elementCount || 0)
        });
      } else if (call.name === 'create_in_limova' && typeof call.args?.request === 'string'
        && !VOICE_HANDOFF_GO_AHEAD.test(this.currentUserTurnText) && !VOICE_HANDOFF_REQUEST.test(this.currentUserTurnText)) {
        result = { ok: false, confirmationRequired: true };
        this.diagnostic('VOICE_LIMOVA_HANDOFF_HELD', { heardCharacters: this.currentUserTurnText.length });
      } else if (call.name === 'create_in_limova' && typeof call.args?.request === 'string') {
        // The background reads the page, opens Limova and sends the request in
        // its chat, then returns the map of the new conversation.
        result = await sendToolMessage({
          type: 'VOICE_CREATE_IN_LIMOVA',
          request: call.args.request
        }).catch(() => ({ ok: false, error: 'Extension indisponible.' }));
        this.diagnostic(result?.ok ? 'VOICE_LIMOVA_HANDOFF_SENT' : 'VOICE_LIMOVA_HANDOFF_FAILED', {
          contextVersion: Number(result?.contextVersion || 0),
          requestLength: call.args.request.length
        });
      } else if (['click_element', 'navigate_internal', 'request_page_action'].includes(call.name) && Number.isInteger(call.args?.elementId)) {
        result = await sendToolMessage({
          type: 'VOICE_ACTION_REQUEST',
          toolName: call.name,
          elementId: call.args.elementId,
          contextVersion: call.args.contextVersion,
          explicitRequest: call.args?.explicitRequest === true,
          targetLabel: typeof call.args?.targetLabel === 'string' ? call.args.targetLabel : ''
        }).catch(() => ({ ok: false, error: 'Extension indisponible.' }));

        // A click can replace the whole SPA view. Return the post-action DOM
        // map in the same tool response so Gemini does not reason from stale
        // element IDs on its next step.
        if (result?.ok) {
          await new Promise(resolve => setTimeout(resolve, 300));
          if (!isCurrent()) return;
          const refreshed = await sendToolMessage({ type: 'VOICE_CONTEXT_REQUEST', capture: true })
            .catch(() => null);
          if (refreshed?.ok) result = { ...result, ...refreshed };
        }
      }
      if (!isCurrent()) return;
      const pageContext = String(result?.pageContext || '');
      if (pageContext) this.acknowledgePageContext(result?.contextVersion);
      if (result?.visualCapture) {
        this.queueVisualCapture(result.visualCapture, result.contextVersion, `tool:${call.name}`);
        this.flushVisualCapture();
      }
      const response = {
        status: result?.cancelled ? 'cancelled' : result?.status === 'unexpected' || result?.verificationRequired
            ? 'unexpected'
            : result?.ok
              ? 'ok'
            : result?.status === 'not_found'
              ? 'not_found'
            : result?.clarificationRequired
              ? 'ambiguous'
              : 'blocked',
        contextVersion: Number(result?.contextVersion || call.args?.contextVersion || 0)
      };
      if (pageContext) {
        response.pageContext = pageContext;
        response.contextVersion = Number(result.contextVersion || 0);
        response.elementCount = Number(result.elementCount || 0);
        if (result?.technicalDiagnostics) {
          response.technicalDiagnostics = String(result.technicalDiagnostics).slice(0, 4_000);
        }
        if ((!result?.ok || result?.status === 'unexpected' || result?.verificationRequired) && result?.error) {
          response.reason = String(result.error).slice(0, 240);
          response.retryWithFreshContext = Boolean(result.retryWithFreshContext);
          if (result.verificationRequired) response.verificationRequired = true;
          if (result.clarificationRequired) response.clarificationRequired = true;
        }
      } else if (result?.confirmationRequired) {
        response.status = 'needs_confirmation';
        response.nextStep = VOICE_HANDOFF_CONFIRM_HINT;
      } else if (!result?.ok && result?.error) {
        response.reason = String(result.error).slice(0, 240);
        if (result.clarificationRequired) response.clarificationRequired = true;
      } else if (result?.knowledge) {
        response.knowledgeBase = String(result.knowledge).slice(0, 6_000);
      }
      for (const key of ['moved', 'atStart', 'atEnd', 'unchanged', 'cancelled', 'verification', 'verificationRequired', 'retryWithFreshContext', 'matches', 'targetLabel', 'checked', 'durationMs', 'failureCode', 'dismissed', 'actionPolicy']) {
        if (result?.[key] !== undefined) response[key] = result[key];
      }
      if (call.name === 'fill_fields') { response.fieldResults = result.fieldResults; response.completedFields = result.completedFields; }
      if (call.name === 'verify_expected_result' && response.verification?.status !== 'confirmed') response.status = 'unexpected';
      if (call.name === 'scroll_page' && result?.moved === false) {
        response.nextStep = 'Aucun déplacement : change de zone de défilement ou recherche une autre cible. Ne répète pas ce même défilement.';
      } else if (response.status === 'ok' && call.name === 'create_in_limova') {
        response.nextStep = VOICE_HANDOFF_DONE_HINT;
      } else if (response.status === 'ok' && VOICE_PAGE_ACTION_TOOLS.has(call.name)) {
        response.nextStep = VOICE_CONTINUATION_HINT;
      }
      this.diagnostic('VOICE_TOOL_COMPLETED', { tool: call.name, status: response.status, verified: response.verification?.status === 'confirmed', failureCode: result?.ok ? null : result?.failureCode || null });
      this.onToolResult?.(call, response);
        functionResponses.push({
        id: call.id,
        name: call.name,
        response
      });
      }
      if (isCurrent() && this.socket?.readyState === WebSocket.OPEN) {
        await this.socket.send(JSON.stringify({ toolResponse: { functionResponses } }));
      }
    } finally {
      if (lifecycleId === this.lifecycleId) {
        this.toolCallsInFlight = Math.max(0, this.toolCallsInFlight - 1);
        this.lastToolActivityAt = Date.now();
        this.flushDeferredObservations();
      }
    }
  }

  pcmToBase64(pcm) {
    const bytes = new Uint8Array(pcm.buffer);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  async playPcm(base64, sampleRate) {
    if (this.localInterruptionPending || Date.now() < this.suppressPlaybackUntil) return false;
    const lifecycleId = this.lifecycleId;
    this.outputContext ||= new AudioContext({ sampleRate });
    const context = this.outputContext;
    if (context.state === 'suspended') await context.resume();
    if (lifecycleId !== this.lifecycleId) return false;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const view = new DataView(bytes.buffer);
    const floats = new Float32Array(Math.floor(bytes.byteLength / 2));
    for (let index = 0; index < floats.length; index += 1) floats[index] = view.getInt16(index * 2, true) / 0x8000;
    const buffer = this.outputContext.createBuffer(1, floats.length, sampleRate);
    buffer.copyToChannel(floats, 0);
    const source = this.outputContext.createBufferSource();
    source.buffer = buffer;
    source.connect(this.outputContext.destination);
    const startAt = Math.max(this.outputContext.currentTime, this.nextPlaybackTime);
    if (this.playingSources.size === 0) this.lastPlaybackStartedAt = Date.now();
    source.start(startAt);
    this.nextPlaybackTime = startAt + buffer.duration;
    this.playingSources.add(source);
    source.onended = () => {
      if (lifecycleId !== this.lifecycleId || !this.playingSources.delete(source)) return;
      if (this.playingSources.size === 0) {
        this.emit('limova-voice-status', { status: 'listening' });
        this.flushDeferredObservations();
      }
    };
    this.emit('limova-voice-status', { status: 'speaking' });
  }

  detectLocalInterruption(samples) {
    if (!(samples instanceof Float32Array) || this.playingSources.size === 0) {
      this.localSpeechFrames = 0;
      return false;
    }
    let energy = 0;
    for (let index = 0; index < samples.length; index += 1) energy += samples[index] * samples[index];
    const rms = Math.sqrt(energy / Math.max(1, samples.length));
    const threshold = Math.max(0.06, this.localNoiseFloor * 2.8);
    if (rms < threshold) {
      this.localNoiseFloor = Math.max(0.004, Math.min(0.04, this.localNoiseFloor * 0.96 + rms * 0.04));
      this.localSpeechFrames = Math.max(0, this.localSpeechFrames - 1);
      return false;
    }
    if (Date.now() - this.lastPlaybackStartedAt < 300 || this.localInterruptionPending) return false;
    this.localSpeechFrames += 1;
    if (this.localSpeechFrames < 7 || Date.now() - this.lastLocalInterruptionAt < 1_500) return false;
    this.localSpeechFrames = 0;
    this.lastLocalInterruptionAt = Date.now();
    this.localInterruptionPending = true;
    this.suppressPlaybackUntil = Date.now() + 1_800;
    this.clearPlayback();
    this.emit('limova-voice-status', { status: 'listening' });
    this.diagnostic('VOICE_LOCAL_INTERRUPTION_DETECTED', { threshold: 'speech' });
    return true;
  }

  isOutputBusy() {
    const scheduledAudio = this.outputContext
      && this.nextPlaybackTime > this.outputContext.currentTime + 0.03;
    return this.toolCallsInFlight > 0 || this.modelTurnStreaming || this.playingSources.size > 0 || Boolean(scheduledAudio);
  }

  flushDeferredObservations() {
    if (this.isOutputBusy()) return false;
    const pagePushed = this.flushPageContextUpdate();
    const capturePushed = this.flushVisualCapture();
    return pagePushed || capturePushed;
  }

  clearPlayback() {
    for (const source of this.playingSources) {
      source.onended = null;
      try { source.stop(); } catch (_) {}
    }
    this.playingSources.clear();
    this.nextPlaybackTime = 0;
  }

  cleanupMedia() {
    this.lastVisualCaptureData = '';
    clearTimeout(this.transcriptFlushTimer);
    this.transcriptFlushTimer = null;
    clearTimeout(this.replyRecoveryTimer);
    this.replyRecoveryTimer = null;
    this.currentTurnHasUserTranscript = false;
    this.currentTurnHasAssistantOutput = false;
    this.currentUserTurnText = '';
    this.replyRecoveryCount = 0;
    this.replyFallbackTurnAt = 0;
    this.localSpeechFrames = 0;
    this.localNoiseFloor = 0.012;
    this.localInterruptionPending = false;
    this.suppressPlaybackUntil = 0;
    this.modelTurnStreaming = false;
    this.toolCallsInFlight = 0;
    this.lastToolActivityAt = 0;
    this.clearPlayback();
    if (this.captureNode?.port) this.captureNode.port.onmessage = null;
    this.captureNode?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach(track => track.stop());
    this.inputContext?.close().catch(() => {});
    this.outputContext?.close().catch(() => {});
    this.captureNode = null;
    this.source = null;
    this.stream = null;
    this.inputContext = null;
    this.outputContext = null;
    this.microphoneMuted = false;
    this.captureEpoch += 1;
    this.pendingPageContext = null;
  }

  setMicrophoneMuted(muted) {
    if (this.trainingMode || !(this.active || this.starting)) return false;
    const nextMuted = muted === true;
    if (nextMuted === this.microphoneMuted) return false;

    this.microphoneMuted = nextMuted;
    this.captureEpoch += 1;
    this.stream?.getAudioTracks?.().forEach(track => { track.enabled = !nextMuted; });
    this.captureNode?.port?.postMessage({
      type: 'set-muted',
      muted: nextMuted,
      epoch: this.captureEpoch
    });
    this.diagnostic(nextMuted ? 'VOICE_MICROPHONE_MUTED' : 'VOICE_MICROPHONE_UNMUTED');
    this.trackEvent('voice_mic_muted', { muted: nextMuted });
    return true;
  }

  async reconnect() {
    if (this.reconnecting || !this.tokenData || new Date(this.tokenData.expiresAt).getTime() <= Date.now()) return;
    const lifecycleId = this.lifecycleId;
    this.reconnecting = true;
    this.diagnostic('LIVE_WS_RECONNECT_STARTED');
    this.ready = false;
    this.emit('limova-voice-status', { status: 'connecting' });
    const previous = this.socket;
    try {
      const connection = this.openSocket(this.tokenData);
      previous?.close(1000, 'session-resumption');
      await connection;
      if (lifecycleId !== this.lifecycleId) return;
      this.diagnostic('LIVE_WS_RECONNECT_SUCCEEDED');
      this.trackEvent('voice_reconnected');
    } catch (error) {
      if (lifecycleId !== this.lifecycleId) return;
      this.diagnostic('LIVE_WS_RECONNECT_FAILED', { name: error.name, message: error.message });
      this.stop(false, 'reconnect_failed');
      this.emit('limova-voice-status', { status: 'error', error: error.message });
    } finally {
      if (lifecycleId === this.lifecycleId) this.reconnecting = false;
    }
  }

  stop(notify = true, reason = 'user_stop') {
    this.lifecycleId += 1;
    this.starting = false;
    this.cancelSocketSetup?.();
    this.cancelSocketSetup = null;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.tokenData = null;
    this.resumptionHandle = null;
    this.markBackgroundVoiceState(false, reason);
    if (socket?.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (_) {}
      socket.close(1000, 'user-stop');
    } else if (socket) {
      socket.close();
    }
    this.cleanupMedia();
    this.diagnostic('VOICE_SESSION_STOPPED', { notified: notify });
    if (notify) this.emit('limova-voice-status', { status: 'stopped' });
  }
}

window.LimovaVoiceSession = LimovaVoiceSession;
