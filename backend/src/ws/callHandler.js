import { randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import { childLogger } from '../util/logger.js';
import { PipelineTimer } from '../util/pipelineTimer.js';
import { rms, frameDurationMs } from './audio.js';
import { createStt, sttAvailable } from '../services/stt/index.js';
import { createTts } from '../services/tts/index.js';
import { DialogueManager, TEXTS } from '../services/dialogue/DialogueManager.js';
import { ConversationState, State } from '../services/dialogue/conversationState.js';
import { findCustomer } from '../services/customers.js';
import { Client } from '../models/Client.js';
import { enqueuePersistCall } from '../services/calls/postCall.js';
import { inc } from '../util/metrics.js';
import { prewarmGroq } from '../services/groq/client.js';

const DEFAULT_CONFIG = new Client().config.toObject();

const TIME_UP = {
  hinglish: 'Demo ka time khatam ho gaya. Call karne ke liye shukriya!',
  hi: 'डेमो का समय ख़त्म हो गया। कॉल करने के लिए शुक्रिया!',
  en: "That's the end of the demo time. Thanks for calling!",
};

/**
 * One live call. Wire format is documented in ./audio.js.
 *
 * mode "echo"  (Phase 1 default) — inbound PCM is streamed straight back; the
 *              hardest infra piece (browser mic -> WS -> browser playback) is
 *              validated with zero AI in the loop (spec §10.1).
 * mode "agent" — full STT -> negotiation dialogue -> TTS loop with barge-in.
 */
export class CallHandler {
  /**
   * @param {import('ws').WebSocket} ws
   * @param {import('mongoose').Document} client - already resolved + authenticated
   *   by the caller (index.js's upgrade handler, via middleware/auth.js). This
   *   constructor does no lookup and trusts nothing from the connection itself —
   *   the identity of the call is whatever was authenticated before it got here.
   * @param {object} [deps] test seams: { createStt, tts, llm, onTurn, persist, customerLookup }
   * @param {{ isPublicDemo?: boolean, maxCallMs?: number, onEnd?: (info: { durationSec: number }) => void }} [opts]
   *   public demo calls get a shorter time limit and report their duration for the daily cap
   */
  constructor(ws, client, deps = {}, opts = {}) {
    this.deps = deps;
    this.ws = ws;
    this.id = randomUUID();
    this.clientId = client._id;
    this.log = childLogger({ call: this.id.slice(0, 8), client: this.clientId.toString().slice(0, 8) });
    this.mode = 'echo';
    this.clientConfig = { ...(client.config?.toObject?.() ?? client.config ?? DEFAULT_CONFIG), businessName: client.businessName };
    this.isPublicDemo = !!opts.isPublicDemo;
    this.onEnd = opts.onEnd || null;
    this.startedAt = Date.now();

    this.stt = null;
    this.tts = deps.tts || createTts();
    this.convo = new ConversationState(this.clientConfig);
    this.dialogue = new DialogueManager(this.clientConfig, {
      ...(deps.llm !== undefined ? { llm: deps.llm } : {}),
      customerLookup: deps.customerLookup || ((q) => findCustomer(this.clientId, q)),
    });
    this.timings = []; // per-turn { stt_ms, llm_ms, tts_ms, total_ms, intent }
    this.frameWindowStart = Date.now();
    this.framesInWindow = 0;
    this.closed = false;
    const maxCallMs = opts.maxCallMs ?? config.callLimits.maxCallDurationMs;
    this.durationTimer = setTimeout(() => this.#timeUp(), maxCallMs);
    this.durationTimer.unref?.();
    this.escalated = false;

    this.agentAbort = null; // AbortController for the in-flight TTS stream
    this.agentSpeaking = false;
    this.silenceMs = 0;
    this.bargeMs = 0;
    this.hadSpeech = false;
    this.turn = null; // current PipelineTimer

    ws.on('message', (data, isBinary) => this.#onMessage(data, isBinary));
    ws.on('close', () => this.#onClose());
    ws.on('error', (err) => this.log.warn({ err: err.message }, 'ws error'));

    this.#send({
      type: 'ready',
      callId: this.id,
      sampleRate: config.audio.sampleRate,
      mode: this.mode,
      disclosure: config.security.aiDisclosure,
    });
    this.log.info({ mode: this.mode }, 'call connected');
  }

  #onMessage(data, isBinary) {
    // A single malformed frame (e.g. odd-length PCM16, breaking DataView reads
    // in rms()/pcm16ToFloat32()) must never take the whole process down —
    // this is the one choke point all inbound WS traffic passes through.
    try {
      this.#onMessageInner(data, isBinary);
    } catch (err) {
      this.log.warn({ err: err.message }, 'failed to process ws message — dropping frame');
    }
  }

  #onMessageInner(data, isBinary) {
    if (isBinary) {
      // Audio frames: Int16 PCM must be even-length and bounded; excess frame rate is dropped.
      if (data.length === 0 || data.length % 2 !== 0 || data.length > config.security.wsMaxAudioFrameBytes) {
        inc('voicedesk_ws_frames_dropped_total', { reason: 'bad_frame' });
        return;
      }
      const now = Date.now();
      if (now - this.frameWindowStart >= 1000) {
        this.frameWindowStart = now;
        this.framesInWindow = 0;
      }
      if (++this.framesInWindow > config.callLimits.maxAudioFramesPerSec) {
        inc('voicedesk_ws_frames_dropped_total', { reason: 'rate' });
        return;
      }
      return this.#onAudio(data);
    }
    if (data.length > config.security.wsMaxControlBytes) {
      inc('voicedesk_ws_frames_dropped_total', { reason: 'control_too_large' });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case 'start':
        this.convo?.transition(State.LISTENING);
        if (this.mode === 'agent') {
          // Open the Groq connection while the greeting plays, so the first Whisper and LLM
          // requests skip the TLS handshake (no tokens, no request quota used).
          if (!this.deps.createStt && !this.deps.llm) prewarmGroq().then((ms) => ms != null && this.log.debug({ ms }, 'groq prewarmed'));
          // AI + recording disclosure is always spoken first (cannot be disabled per client).
          const intro = [config.security.aiDisclosure, this.clientConfig.greeting].filter(Boolean).join(' ');
          this.#speak(intro, 'greeting');
        }
        break;
      case 'stop':
        this.#endUtterance();
        break;
      case 'mode':
        if (msg.value === 'echo' || msg.value === 'agent') {
          this.mode = msg.value;
          if (this.mode === 'agent' && !this.stt) this.#attachStt();
          this.#send({ type: 'mode', value: this.mode });
          this.log.info({ mode: this.mode }, 'mode changed');
        }
        break;
      default:
        break;
    }
  }

  #attachStt() {
    if (!this.deps.createStt && !sttAvailable()) {
      this.log.warn('stt circuit open — ending call politely');
      this.stt = { pushAudio() {}, endUtterance() {}, close: async () => {}, on() {} };
      this.#speak("Sorry, we're having technical trouble right now. Please call back in a few minutes.", 'unavailable')
        .finally(() => this.#endCall('stt_unavailable'));
      return;
    }
    this.stt = (this.deps.createStt || createStt)();
    this.stt.on('partial', ({ text }) => this.#send({ type: 'partial_transcript', text }));
    this.stt.on('final', ({ text }) => {
      this.#onCallerUtterance(text).catch((err) =>
        this.log.error({ err: err.message }, 'caller utterance handling failed'),
      );
    });
    // SttProvider extends EventEmitter and a real provider emits 'error' on
    // request failures — Node treats an unlistened 'error' event as fatal
    // (throws and crashes the process), so this listener isn't optional.
    this.stt.on('error', (err) => {
      // Free-tier limit (429 after one retry, or today's budget used up): say so, then end.
      if (err.code === 'RATE_LIMITED' || err.code === 'BUDGET_EXHAUSTED') {
        this.log.warn({ err: err.message }, 'stt over its limit — busy line, ending call');
        const lang = this.dialogue.language || this.clientConfig.language || 'hinglish';
        this.#speak(TEXTS.busy[lang] || TEXTS.busy.hinglish, 'busy').finally(() => this.#endCall(err.code === 'BUDGET_EXHAUSTED' ? 'daily_limit' : 'busy'));
        return;
      }
      this.log.warn({ err: err.message }, 'stt error — ending call');
      this.#endCall('stt_error');
    });
  }

  #onAudio(buf) {
    const energy = rms(buf);
    const voiced = energy >= config.audio.vadEnergyThreshold;

    // Barge-in: caller speaks while the agent is talking -> cut the agent off,
    // but require a short sustained run of voiced frames first so a single
    // mic pop or speaker-bleed blip (no headphones) doesn't self-interrupt
    // the agent the instant it starts talking.
    if (this.agentSpeaking) {
      if (voiced) {
        this.bargeMs += frameDurationMs(buf, config.audio.sampleRate);
        if (this.bargeMs >= config.audio.vadBargeInMs) this.#stopAgent('barge-in');
      } else {
        this.bargeMs = 0;
      }
    } else {
      this.bargeMs = 0;
    }

    if (this.mode === 'echo') {
      if (this.ws.readyState === this.ws.OPEN) this.ws.send(buf, { binary: true });
      if (voiced && !this.hadSpeech) this.#send({ type: 'partial_transcript', text: '(hearing you…)' });
      this.hadSpeech = this.hadSpeech || voiced;
      return;
    }

    // agent mode: feed STT + track end-of-utterance via silence duration.
    if (!this.stt) this.#attachStt();
    if (voiced && !this.hadSpeech) {
      this.hadSpeech = true;
      this.turn = new PipelineTimer(this.log, randomUUID().slice(0, 8));
    }
    this.stt.pushAudio(buf);

    if (voiced) {
      this.silenceMs = 0;
    } else if (this.hadSpeech) {
      this.silenceMs += frameDurationMs(buf, config.audio.sampleRate);
      if (this.silenceMs >= config.audio.vadSilenceMs) this.#endUtterance();
    }
  }

  #endUtterance() {
    if (!this.hadSpeech) return;
    this.hadSpeech = false;
    this.silenceMs = 0;
    this.turn?.mark('stt_done');
    this.stt?.endUtterance();
  }

  async #onCallerUtterance(text) {
    if (this.closed) return;
    if (this.convo.turns.length >= config.callLimits.maxTurnsPerCall) {
      this.#endCall('turn_limit');
      return;
    }
    this.convo.addTurn('caller', text);
    this.convo.transition(State.THINKING);
    this.#send({ type: 'transcript', speaker: 'caller', text });

    const { text: reply, intent, decision } = await this.dialogue.respond(text, this.convo);
    this.turn?.mark('llm_done');
    if (this.turn) this.turn.intent = intent;

    if (intent === 'escalate') {
      this.escalated = true;
      this.convo.transition(State.ESCALATED);
    }
    if (decision?.price != null) {
      this.#send({ type: 'negotiation', action: decision.action, product: decision.name, unit: decision.unit, qty: decision.qty, price: decision.price });
    }

    await this.#speak(reply, intent);

    // Check the local `intent`, not `this.convo.state`: #speak() resets state to LISTENING.
    if (intent === 'escalate') this.#endCall('escalated');
  }

  /** Call time limit reached: public demo calls say goodbye first; others just end. */
  async #timeUp() {
    if (this.closed || this.ending) return;
    if (this.isPublicDemo && this.mode === 'agent') {
      const lang = this.dialogue.language || this.clientConfig.language || 'hinglish';
      await this.#speak(TIME_UP[lang] || TIME_UP.hinglish, 'time_up').catch(() => {});
      return this.#endCall('demo_time_limit');
    }
    this.#endCall('max_duration');
  }

  // Announces the end of the call, then closes the socket shortly after so
  // the client's already-sent audio/text has time to arrive — previously the
  // server only *announced* call_should_end and never actually closed the
  // connection, so an escalated or STT-broken call would just hang open.
  #endCall(reason) {
    if (this.ending) return;
    this.ending = true;
    this.#send({ type: 'call_should_end', reason });
    setTimeout(() => {
      if (this.ws.readyState === this.ws.OPEN) this.ws.close();
    }, 300);
  }

  async #speak(text, intent = 'reply') {
    if (!text) return;
    this.#stopAgent('superseded');
    this.agentAbort = new AbortController();
    this.agentSpeaking = true;
    this.convo?.transition(State.SPEAKING);
    this.convo?.addTurn('agent', text);
    this.#send({ type: 'agent_text', text, intent });
    this.#send({ type: 'agent_speaking', value: true });

    let first = true;
    try {
      for await (const chunk of this.tts.synthesize(text, {
        signal: this.agentAbort.signal,
        voicePersona: this.clientConfig.voicePersona,
        language: this.dialogue.language || this.clientConfig.language,
      })) {
        if (this.agentAbort.signal.aborted || this.ws.readyState !== this.ws.OPEN) break;
        if (first) {
          if (this.turn) {
            this.turn.mark('tts_first_audio');
            const s = { ...this.turn.log(), intent: this.turn.intent || intent };
            this.timings.push(s);
            this.deps.onTurn?.(s);
            this.turn = null;
          }
          first = false;
        }
        // Backpressure: a slow client must not make us buffer unbounded audio.
        if (this.ws.bufferedAmount > config.callLimits.maxOutboundBufferedBytes) {
          await waitForDrain(this.ws, config.callLimits.maxOutboundBufferedBytes, 2000);
          if (this.ws.bufferedAmount > config.callLimits.maxOutboundBufferedBytes) {
            inc('voicedesk_backpressure_aborts_total');
            this.#stopAgent('backpressure');
            break;
          }
        }
        this.ws.send(chunk, { binary: true });
      }
    } catch (err) {
      if (!this.agentAbort.signal.aborted) this.log.warn({ err: err.message }, 'tts stream error');
    } finally {
      if (this.agentSpeaking && !this.agentAbort.signal.aborted) {
        this.agentSpeaking = false;
        this.#send({ type: 'agent_speaking', value: false });
        this.convo?.transition(State.LISTENING);
      }
    }
  }

  #stopAgent(reason) {
    if (!this.agentSpeaking) return;
    this.agentAbort?.abort();
    this.agentSpeaking = false;
    this.#send({ type: 'agent_speaking', value: false });
    this.#send({ type: 'interrupted', reason });
    this.convo?.transition(State.LISTENING);
    this.log.info({ reason }, 'agent interrupted');
  }

  #send(obj) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(obj));
  }

  async #onClose() {
    this.closed = true;
    clearTimeout(this.durationTimer);
    this.#stopAgent('call ended');
    await this.stt?.close();
    await this.tts?.close();
    this.log.info({ turns: this.convo?.turns.length ?? 0 }, 'call closed');

    const durationSec = Math.round((Date.now() - this.startedAt) / 1000);
    this.onEnd?.({ durationSec });

    if (this.clientId && this.convo?.turns.length) {
      const deals = this.dialogue.finish({ escalated: this.escalated });
      const outcome = this.escalated
        ? 'escalated'
        : deals.some((d) => d.outcome === 'closed')
          ? 'closed'
          : deals.length
            ? 'lost'
            : 'abandoned';
      const { name, phone, id } = this.dialogue.customer;
      const record = {
        callId: this.id,
        clientId: this.clientId,
        startedAt: new Date(this.convo.startedAt),
        endedAt: new Date(),
        turns: this.convo.turns,
        timings: this.timings,
        outcome,
        deals,
        customer: name || phone ? { name, phone, id } : null,
        isPublicDemo: this.isPublicDemo,
      };
      (this.deps.persist || enqueuePersistCall)(record);
    }
  }

  /** Server shutdown: tell the caller, then close. */
  shutdown() {
    this.#endCall('server_shutdown');
  }
}

async function waitForDrain(ws, limit, timeoutMs) {
  const start = Date.now();
  while (ws.bufferedAmount > limit && Date.now() - start < timeoutMs && ws.readyState === ws.OPEN) {
    await new Promise((r) => setTimeout(r, 10));
  }
}
