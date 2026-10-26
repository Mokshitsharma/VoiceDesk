import { randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import { childLogger } from '../util/logger.js';
import { PipelineTimer } from '../util/pipelineTimer.js';
import { rms, frameDurationMs } from './audio.js';
import { createStt, sttAvailable } from '../services/stt/index.js';
import { createTts } from '../services/tts/index.js';
import { DialogueManager } from '../services/dialogue/DialogueManager.js';
import { ConversationState, State } from '../services/dialogue/conversationState.js';
import { BookingFlow } from '../services/booking/bookingFlow.js';
import { Client } from '../models/Client.js';
import { enqueuePersistCall } from '../services/calls/postCall.js';
import { inc } from '../util/metrics.js';

const DEFAULT_CONFIG = new Client().config.toObject();

/**
 * One live call. Wire format is documented in ./audio.js.
 *
 * mode "echo"  (Phase 1 default) — inbound PCM is streamed straight back; the
 *              hardest infra piece (browser mic -> WS -> browser playback) is
 *              validated with zero AI in the loop (spec §10.1).
 * mode "agent" — full STT -> dialogue -> TTS loop with barge-in.
 */
export class CallHandler {
  /**
   * @param {import('ws').WebSocket} ws
   * @param {import('mongoose').Document} client - already resolved + authenticated
   *   by the caller (index.js's upgrade handler, via middleware/auth.js). This
   *   constructor does no lookup and trusts nothing from the connection itself —
   *   the identity of the call is whatever was authenticated before it got here.
   * @param {object} [deps] test seams: { createStt, tts, llm, onTurn, persist, now }
   */
  constructor(ws, client, deps = {}) {
    this.deps = deps;
    this.ws = ws;
    this.id = randomUUID();
    this.clientId = client._id;
    this.log = childLogger({ call: this.id.slice(0, 8), client: this.clientId.toString().slice(0, 8) });
    this.mode = 'echo';
    this.clientConfig = client.config?.toObject?.() ?? client.config ?? DEFAULT_CONFIG;

    this.stt = null;
    this.tts = deps.tts || createTts();
    this.convo = new ConversationState(this.clientConfig);
    this.dialogue = new DialogueManager(this.clientConfig, deps.llm !== undefined ? { llm: deps.llm } : {});
    this.bookingFlow = new BookingFlow(this.clientId, this.clientConfig, deps.now ? { now: deps.now } : {});
    this.timings = []; // per-turn { stt_ms, llm_ms, tts_ms, total_ms, intent }
    this.frameWindowStart = Date.now();
    this.framesInWindow = 0;
    this.closed = false;
    this.durationTimer = setTimeout(() => this.#endCall('max_duration'), config.callLimits.maxCallDurationMs);
    this.durationTimer.unref?.();
    this.bookingConfirmed = false;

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
    // SttProvider extends EventEmitter and DeepgramSttProvider emits 'error' on
    // websocket failures — Node treats an unlistened 'error' event as fatal
    // (throws and crashes the process), so this listener isn't optional.
    this.stt.on('error', (err) => {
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

    // Escalation always takes priority, even mid-booking; dialogue.respond()
    // checks it first and short-circuits, so route there whenever it applies.
    const escalating = this.convo.isEscalation(text);
    if (escalating) this.convo.booking.active = false;

    const { text: reply, intent, booking } =
      !escalating && this.convo.booking.active
        ? await this.bookingFlow.handle(text, this.convo)
        : await this.dialogue.respond(text, this.convo);
    this.turn?.mark('llm_done');
    if (this.turn) this.turn.intent = intent;

    if (intent === 'book_start') {
      this.convo.booking.active = true;
      this.convo.transition(State.BOOKING);
    } else if (intent === 'book_confirmed') {
      this.bookingConfirmed = true;
    } else if (intent === 'escalate') {
      this.convo.transition(State.ESCALATED);
    }

    if (booking) this.#send({ type: 'booking_confirmed', booking });

    await this.#speak(reply, intent);

    // Check the local `intent`, not `this.convo.state` — #speak()'s own
    // finally block unconditionally resets state back to LISTENING once it's
    // done talking, so by the time we get here State.ESCALATED would already
    // be gone. (Same class of bug booking.active was introduced to avoid;
    // this path just never got the same fix. Caught by an end-to-end test
    // with real synthesized speech through real STT — the escalation reply
    // played correctly, but call_should_end silently never fired.)
    if (intent === 'escalate') this.#endCall('escalated');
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
        language: this.clientConfig.language,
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

    if (this.clientId && this.convo?.turns.length) {
      const outcome =
        this.convo.state === State.ESCALATED || this.timings.some((t) => t.intent === 'escalate')
          ? 'escalated'
          : this.bookingConfirmed
            ? 'booked'
            : this.convo.state === State.ENDED
              ? 'faq_answered'
              : 'abandoned';
      const record = {
        callId: this.id,
        clientId: this.clientId,
        startedAt: new Date(this.convo.startedAt),
        endedAt: new Date(),
        turns: this.convo.turns,
        timings: this.timings,
        outcome,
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
