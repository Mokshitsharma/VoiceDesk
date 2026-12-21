import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { config } from '../config/index.js';
import { childLogger } from '../util/logger.js';
import { PipelineTimer } from '../util/pipelineTimer.js';
import { rms, frameDurationMs } from './audio.js';
import { createStt, sttAvailable } from '../services/stt/index.js';
import { createTts } from '../services/tts/index.js';
import { DialogueManager, TEXTS } from '../services/dialogue/DialogueManager.js';
import { ConversationState, State } from '../services/dialogue/conversationState.js';
import { findCustomer, findOpenOrder } from '../services/customers.js';
import { Client } from '../models/Client.js';
import { enqueuePersistCall } from '../services/calls/postCall.js';
import { shopConfig } from '../demo/shops.js';
import { validateProducts } from '../services/negotiation/pricing.js';
import { inc } from '../util/metrics.js';
import { prewarmGroq } from '../services/groq/client.js';
import { splitSentences } from '../services/speech/sentences.js';
import { explainDecision } from '../services/negotiation/explain.js';
import { observe } from '../util/metrics.js';
import { edgeVoice } from '../services/tts/EdgeTts.js';
import { moodFor } from '../services/tts/moods.js';

/** Mic frames kept while the agent talks (browser voice): the barge-in window, handed to STT if the caller cuts in. */
const BARGE_KEEP_MS = 1000;
// After the browser starts speaking, this much of the mic is used to measure how loud the
// agent's own voice comes back through the speakers; barge-in must be clearly louder.
const ECHO_CALIBRATION_MS = 600;
const ECHO_MARGIN = 2;
// A transcript this close to what the agent said in the last few seconds is its own voice.
const ECHO_WINDOW_MS = 12_000;

const words = (t) => String(t).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
/** True when most words of the transcript were just said by the agent. */
export function isEchoOf(text, agentTexts) {
  const w = words(text);
  if (!w.length) return false;
  const said = new Set(agentTexts.flatMap(words));
  const hit = w.filter((x) => said.has(x)).length;
  // A one-word reply ("haan", "theek") is the caller's, even if the agent said that word.
  if (w.length < 2) return false;
  return w.length === 2 ? hit === 2 : hit / w.length >= 0.6;
}
const round = (v) => (v == null ? null : Math.round(v));

/** A typed profile name made safe to speak and to put in a prompt: letters only, two words. */
export function spokenName(name) {
  const words = String(name ?? '').normalize('NFKC').replace(/[^\p{L}\p{M}\s]/gu, ' ').trim().split(/\s+/).filter((w) => w.length >= 2);
  const out = words.slice(0, 2).map((w) => w.slice(0, 20)).join(' ');
  return out.length >= 2 ? out : null;
}

const DEFAULT_CONFIG = new Client().config.toObject();
// After this many server-voice failures in a row, the rest of the call uses the browser's voice.
const MAX_VOICE_FAILURES = 3;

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
 *
 * voice "server"  (default) — the server's TTS provider streams PCM back (tests, mock TTS).
 * voice "browser" — the reply is sent as text sentence by sentence (agent_sentence) as the
 *              LLM streams it, and the browser speaks each with speechSynthesis. The client
 *              reports speech_start / speech_end; barge-in cancels both the browser's speech
 *              and the LLM stream.
 */
export class CallHandler {
  /**
   * @param {import('ws').WebSocket} ws
   * @param {import('mongoose').Document} client - already resolved + authenticated
   *   by the caller (index.js's upgrade handler, via middleware/auth.js). This
   *   constructor does no lookup and trusts nothing from the connection itself —
   *   the identity of the call is whatever was authenticated before it got here.
   * @param {object} [deps] test seams: { createStt, tts, llm, onTurn, persist, customerLookup }
   * @param {{ isPublicDemo?: boolean, maxCallMs?: number, onEnd?: (info: { durationSec: number }) => void,
   *   customer?: { name?: string, phone?: string } | null }} [opts]
   *   public demo calls get a shorter time limit and report their duration for the daily cap
   */
  constructor(ws, client, deps = {}, opts = {}) {
    this.deps = deps;
    this.ws = ws;
    this.id = randomUUID();
    this.clientId = client._id;
    this.log = childLogger({ call: this.id.slice(0, 8), client: this.clientId.toString().slice(0, 8) });
    this.mode = 'echo';
    // A demo call may run one of the demo shops (opts.callConfig) instead of the client's own config.
    this.clientConfig = opts.callConfig
      ? { ...opts.callConfig }
      : { ...(client.config?.toObject?.() ?? client.config ?? DEFAULT_CONFIG), businessName: client.businessName };
    // English-only shop: Whisper is told the caller speaks English and replies stay in English.
    this.englishOnly = !!this.clientConfig.englishOnly;
    this.languagePick = this.englishOnly ? 'en' : null;
    this.shopId = opts.shopId || null;
    this.leadId = opts.leadId || null;
    this.isPublicDemo = !!opts.isPublicDemo;
    this.onEnd = opts.onEnd || null;
    this.startedAt = Date.now();

    this.stt = null;
    this.tts = deps.tts || createTts();
    this.convo = new ConversationState(this.clientConfig);
    this.dialogue = new DialogueManager(this.clientConfig, {
      ...(deps.llm !== undefined ? { llm: deps.llm } : {}),
      // Memory: a returning caller (by phone, then name) comes with their latest open order.
      customerLookup:
        deps.customerLookup ||
        (async (q) => {
          const found = await findCustomer(this.clientId, q);
          if (found) found.openOrder = await findOpenOrder(this.clientId, { customerId: found._id, phone: found.phone || q.phone });
          return found;
        }),
    });
    // Demo visitor with a profile: name and number are known before the call starts.
    const known = opts.customer || null;
    const knownName = spokenName(known?.name);
    if (knownName) this.dialogue.customer.name = knownName;
    if (known?.phone && /^[6-9]\d{9}$/.test(known.phone)) this.dialogue.customer.phone = known.phone;
    this.lastTypedAt = 0; // typed lines (see #onTyped)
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
    this.browserVoice = false;
    this.speech = null; // browser voice: { id, done, resolve, timer, sentAt, metrics }
    this.bargeBuffer = []; // browser voice: recent mic frames while the agent talks
    this.endedTurns = []; // browser voice: timers of utterances sent to STT, oldest first
    this.bargeStats = { peak: 0, run: 0 };
    this.echoLevel = 0; // browser voice: mic energy of the agent's own voice coming back
    this.recentAgent = []; // { text, at } said by the agent, for the echo check
    this.voice = deps.voice !== undefined ? deps.voice : edgeVoice(); // null: browser voice only
    this.serverVoice = false; // this call uses the server voice (see #onVoice)
    this.voiceFailures = 0;
    this.voiceReady = null; // the pending voice decision, if the page can play server audio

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
          const name = this.dialogue.customer.name;
          const greeting = name && this.clientConfig.greetingKnown ? this.clientConfig.greetingKnown.replace('{name}', name) : this.clientConfig.greeting;
          const intro = [config.security.aiDisclosure, greeting].filter(Boolean).join(' ');
          // The greeting waits for the voice decision, so it is said in the call's voice.
          const greet = () => !this.closed && this.#speak(intro, 'greeting');
          if (this.voiceReady) this.voiceReady.then(greet);
          else greet();
        }
        break;
      case 'stop':
        this.#endUtterance();
        break;
      case 'voice':
        // Sent before 'start'. hindiVoice false: this browser cannot speak Devanagari, so
        // replies that would be in Hindi script come in romanised Hinglish instead.
        if (msg.value === 'browser') {
          this.browserVoice = true;
          this.dialogue.romanOnly = msg.hindiVoice === false;
          // The page can play server audio: use the server voice if it is on and answering.
          if (msg.serverAudio === true) this.voiceReady = this.#onVoice();
        }
        break;
      case 'language':
        // The caller's pick on the page: a Whisper hint and the reply language to start with.
        if (this.englishOnly) {
          this.dialogue.language = 'en';
        } else if (['hi', 'en', 'hinglish'].includes(msg.value)) {
          this.languagePick = msg.value;
          this.dialogue.language = msg.value === 'hi' && this.dialogue.romanOnly ? 'hinglish' : msg.value;
          this.stt?.setLanguage?.(msg.value);
        } else if (msg.value === 'auto') {
          this.languagePick = null;
          this.stt?.setLanguage?.(null);
        }
        break;
      case 'speech_start':
        this.#onSpeechStart(msg);
        break;
      case 'text':
        this.#onTyped(msg.text);
        break;
      case 'prices':
        this.#onPrices(msg);
        break;
      case 'speech_end':
        if (this.speech && msg.id === this.speech.id) this.#finishSpeech();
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

  /** The caller's name and number for the page's bill, once known or when they change. */
  #sendCustomer() {
    const c = this.dialogue.customer;
    const o = c.openOrder;
    const adding = !!this.dialogue.addToOrder;
    const key = `${c.name || ''}|${c.phone || ''}|${c.known ? 1 : 0}|${o?._id || ''}|${adding ? 1 : 0}`;
    if (key === this.sentCustomer || (!c.name && !c.phone)) return;
    this.sentCustomer = key;
    this.#send({
      type: 'customer',
      name: c.name || null,
      phone: c.phone || null,
      returning: !!c.known,
      openOrder: o?.items?.length
        ? { at: o.createdAt, total: o.total, items: o.items.map(({ productName, unit, qty, price }) => ({ productName, unit, qty, price })) }
        : null,
      adding,
    });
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
    if (this.languagePick) this.stt.setLanguage?.(this.languagePick);
    this.stt.on('partial', ({ text }) => this.#send({ type: 'partial_transcript', text }));
    this.stt.on('skip', () => this.endedTurns.shift());
    this.stt.on('final', (meta) => {
      // The agent's own words heard back through the speakers: not the caller.
      const now = Date.now();
      this.recentAgent = this.recentAgent.filter((r) => now - r.at < ECHO_WINDOW_MS);
      if (this.browserVoice && isEchoOf(meta.text, this.recentAgent.map((r) => r.text))) {
        this.endedTurns.shift();
        this.log.info({ words: words(meta.text).length }, 'transcript is the agent\'s own voice, ignored');
        return;
      }
      this.#onCallerUtterance(meta.text, meta).catch((err) =>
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
    if (this.agentSpeaking && this.browserVoice && this.mode === 'agent') {
      // The browser's own speech reaches the mic, so nothing goes to STT while the agent talks
      // (it would transcribe itself). Only a loud, sustained run of speech counts as barge-in;
      // the frames of that run are then handed to STT so the caller's first words are kept.
      const ms = frameDurationMs(buf, config.audio.sampleRate);
      // Measure the echo of the agent's voice right after the browser starts speaking; no
      // barge-in during that short window (a caller rarely cuts in within half a second).
      const sp = this.speech;
      if (sp?.started && (sp.heardMs ?? 0) < ECHO_CALIBRATION_MS) {
        sp.heardMs = (sp.heardMs ?? 0) + ms;
        (sp.cal ??= []).push(energy);
        if (sp.heardMs >= ECHO_CALIBRATION_MS) {
          const sorted = [...sp.cal].sort((a, b) => a - b);
          const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
          this.echoLevel = Math.max(p90, this.echoLevel * 0.5);
        }
        return;
      }
      const threshold = Math.max(config.audio.vadEnergyThreshold * config.audio.browserBargeInEnergyFactor, this.echoLevel * ECHO_MARGIN);
      const loud = energy >= threshold;
      // Barge-in = enough loud frames within the last second. Speech has gaps between
      // syllables (only ~40% of frames are loud), so a run with no gaps would take seconds.
      this.bargeBuffer.push({ buf, ms, loud });
      let span = 0;
      let loudMs = 0;
      let cut = 0;
      for (let i = this.bargeBuffer.length - 1; i >= 0; i--) {
        span += this.bargeBuffer[i].ms;
        if (span > BARGE_KEEP_MS) {
          cut = i + 1;
          break;
        }
        if (this.bargeBuffer[i].loud) loudMs += this.bargeBuffer[i].ms;
      }
      if (cut) this.bargeBuffer = this.bargeBuffer.slice(cut);
      this.bargeMs = loudMs;
      this.bargeStats.peak = Math.max(this.bargeStats.peak, energy);
      this.bargeStats.run = Math.max(this.bargeStats.run, this.bargeMs);
      if (this.bargeMs < config.audio.browserBargeInMs) return;
      this.#stopAgent('barge-in');
      if (!this.stt) this.#attachStt();
      this.hadSpeech = true;
      this.silenceMs = 0;
      this.turn = new PipelineTimer(this.log, randomUUID().slice(0, 8));
      for (const b of this.bargeBuffer) this.stt.pushAudio(b.buf);
      this.bargeBuffer = [];
      return;
    }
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
    // The caller may start talking again before Whisper answers; that starts a new timer, so
    // the transcript is matched with the timer of the utterance it came from.
    if (this.browserVoice && this.turn) {
      this.endedTurns.push(this.turn);
      this.turn = null;
    }
    this.stt?.endUtterance();
  }

  /**
   * A line typed on the page instead of spoken (a quiet office, no microphone): handled like a
   * transcript. Browser-voice agent calls only; one line every 1.5 s at most, 300 characters.
   */
  #onTyped(raw) {
    if (this.mode !== 'agent' || !this.browserVoice || this.closed || typeof raw !== 'string') return;
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
    const now = Date.now();
    if (!text || now - this.lastTypedAt < 1500) return;
    this.lastTypedAt = now;
    this.#onCallerUtterance(text, { typed: true }).catch((err) => this.log.error({ err: err.message }, 'typed line handling failed'));
  }

  async #onCallerUtterance(text, meta = {}) {
    if (this.closed) return;
    if (this.convo.turns.length >= config.callLimits.maxTurnsPerCall) {
      this.#endCall('turn_limit');
      return;
    }
    this.convo.addTurn('caller', text);
    this.convo.transition(State.THINKING);
    this.#send({ type: 'transcript', speaker: 'caller', text, ...(meta.language ? { language: meta.language } : {}), ...(meta.typed ? { typed: true } : {}) });
    if (this.browserVoice) return this.#browserTurn(text, meta);

    const { text: reply, intent, decision, parsed } = await this.dialogue.respond(text, this.convo);
    this.turn?.mark('llm_done');
    if (this.turn) this.turn.intent = intent;

    if (intent === 'escalate') {
      this.escalated = true;
      this.convo.transition(State.ESCALATED);
    }
    if (decision?.price != null) {
      this.#send({ type: 'negotiation', action: decision.action, product: decision.name, unit: decision.unit, qty: decision.qty, price: decision.price, offer: parsed?.offer ?? null });
    }
    this.#sendCustomer();

    await this.#speak(reply, intent);

    // Check the local `intent`, not `this.convo.state`: #speak() resets state to LISTENING.
    if (intent === 'escalate') this.#endCall('escalated');
    if (intent === 'order_booked' || intent === 'order_no_contact') this.#endCall(intent);
  }

  /**
   * Browser voice: stream the reply sentence by sentence while the LLM generates it. The
   * speech state exists from the first sentence on, so barge-in (#stopAgent) aborts the LLM
   * stream as well as the browser's speech.
   */
  async #browserTurn(text, meta) {
    // A typed line has no utterance timer of its own (and must not take a spoken one's).
    const turn = meta.typed ? null : (this.endedTurns.shift() ?? null);
    const tFinal = performance.now();
    turn?.mark('stt_final');
    const sp = this.#beginSpeech('reply');
    const usageBefore = this.dialogue.usage.length;
    let firstSentenceMs = null;
    const r = await this.dialogue.respond(text, this.convo, {
      signal: sp.abort.signal,
      onSentence: (s) => {
        if (firstSentenceMs == null) firstSentenceMs = round(performance.now() - tFinal);
        this.#sendSentence(sp, s);
      },
    });
    if (r.intent === 'escalate') {
      this.escalated = true;
      this.convo.transition(State.ESCALATED);
    }
    if (r.text) this.convo.addTurn('agent', r.text);
    if (r.decision?.price != null) {
      const d = r.decision;
      this.#send({ type: 'negotiation', action: d.action, product: d.name, unit: d.unit, qty: d.qty, price: d.price, offer: r.parsed?.offer ?? null });
    }
    this.#sendCustomer();
    // Whisper's own request time when the provider reports it; else end of speech -> transcript.
    const sttMs = meta.sttMs ?? (turn ? round(turn.delta('stt_final', 'stt_done')) : null);
    sp.metrics = {
      turnId: turn?.turnId ?? sp.id.slice(0, 8),
      intent: r.intent,
      stt_ms: sttMs,
      llm_first_token_ms: r.llmFirstTokenMs ?? null,
      first_sentence_ready_ms: firstSentenceMs,
      speech_start_ms: null,
      total_ms: null,
      guarded: !!r.guarded,
      endOfSpeechAt: turn?.marks.get('stt_done') ?? null,
      detail: {
        language: r.language,
        whisperLanguage: meta.language ?? null,
        caller: text,
        parsed: r.parsed ?? null,
        decision: r.decision
          ? { action: r.decision.action, product: r.decision.name ?? null, unit: r.decision.unit ?? null, qty: r.decision.qty ?? null, price: r.decision.price, floor: r.decision.floor ?? null, round: r.decision.round ?? null }
          : null,
        reason: r.decision ? explainDecision(r.decision, r.parsed) : null,
        llmText: r.llmText ?? null,
        reply: r.text,
        guardReason: r.guardReason ?? null,
      },
      tokens: 0,
    };
    // Tokens are reported when the stream ends, which is before respond() returns.
    for (const u of this.dialogue.usage.slice(usageBefore)) sp.metrics.tokens += u.total || 0;
    if (r.interrupted || sp.abort.signal.aborted) {
      this.#recordMetrics(sp);
      return;
    }
    this.#send({ type: 'agent_text', text: r.text, intent: r.intent, id: sp.id, final: true });
    this.#armSpeechTimeout(sp);
    await sp.done;
    if (r.intent === 'escalate') this.#endCall('escalated');
    if (r.intent === 'order_booked' || r.intent === 'order_no_contact') this.#endCall(r.intent);
  }

  /**
   * Demo seller controls: the visitor's edited prices, applied from the next reply on. Only
   * on demo shop calls; the edited list must still pass the product rules (floor >= cost...).
   */
  #onPrices(msg) {
    if (!this.shopId) return;
    const r = shopConfig(this.shopId, msg.products, validateProducts);
    if (r.error) {
      this.#send({ type: 'prices_rejected', error: r.error });
      return;
    }
    const restarted = this.dialogue.setProducts(r.config.products);
    this.clientConfig = { ...this.clientConfig, products: r.config.products };
    this.#send({ type: 'prices_applied', restarted });
    this.log.info({ edits: Array.isArray(msg.products) ? msg.products.length : 0, restarted: restarted.length }, 'demo prices changed');
  }

  /** Starts one browser-voice reply; ends whatever the agent was saying. */
  #beginSpeech(intent) {
    this.#stopAgent('superseded');
    this.agentAbort = new AbortController();
    const sp = { id: randomUUID(), intent, abort: this.agentAbort, sentences: [], chars: 0, metrics: null };
    sp.done = new Promise((r) => (sp.resolve = r));
    this.speech = sp;
    return sp;
  }

  #sendSentence(sp, text) {
    if (sp.abort.signal.aborted || this.speech !== sp) return;
    if (!sp.sentences.length) {
      this.agentSpeaking = true;
      this.bargeMs = 0;
      this.bargeBuffer = [];
      this.convo?.transition(State.SPEAKING);
      this.#send({ type: 'agent_speaking', value: true });
    }
    sp.sentences.push(text);
    sp.chars += text.length;
    this.recentAgent.push({ text, at: Date.now() });
    const index = sp.sentences.length - 1;
    const audio = this.serverVoice;
    this.#send({ type: 'agent_sentence', id: sp.id, index, text, language: this.dialogue.language || this.clientConfig.language || 'hinglish', audio });
    if (audio) this.#sendAudio(sp, index, text);
  }

  /**
   * Decides the call's voice: the server voice when it is on and not resting after failures;
   * else the browser keeps speaking. Tells the page either way.
   */
  async #onVoice() {
    let ok = false;
    try {
      ok = !!this.voice && !!(await this.voice.available());
    } catch (err) {
      this.log.warn({ err: err.message }, 'server voice check failed');
    }
    this.serverVoice = ok;
    this.#send({ type: 'voice_info', server: ok, name: ok ? this.voice.name : null, provider: ok ? this.voice.provider : null });
  }

  /** Server voice: the sentence's MP3 in the reply's mood, sent when ready; on failure the page speaks it itself. */
  #sendAudio(sp, index, text) {
    const mood = moodFor(sp.intent === 'reply' ? this.dialogue.currentIntent : sp.intent);
    const voice = this.voice;
    Promise.resolve()
      .then(() => voice.synthesize(text, { mood, signal: sp.abort.signal }))
      .then((buf) => {
        this.voiceFailures = 0;
        if (sp.abort.signal.aborted) return;
        this.#send({ type: 'agent_audio', id: sp.id, index, mood, mime: 'audio/mpeg', data: Buffer.from(buf).toString('base64') });
      })
      .catch((err) => {
        if (sp.abort.signal.aborted) return;
        this.log.warn({ err: err.message, code: err.code }, 'server voice failed — the page speaks this sentence');
        this.#send({ type: 'agent_audio', id: sp.id, index, error: true });
        if (++this.voiceFailures >= MAX_VOICE_FAILURES && this.serverVoice) {
          this.serverVoice = false;
          this.#send({ type: 'voice_info', server: false, name: null });
        }
      });
  }

  /** If the browser never reports speech_end (tab hidden, no voices), stop waiting after a while. */
  #armSpeechTimeout(sp) {
    if (!sp.sentences.length) return this.#finishSpeech(sp);
    // Server voice: allow for the audio being made before the page can play it.
    const ms = Math.max(2000, sp.chars * 90) + (this.serverVoice ? 7000 : 3000);
    sp.timer = setTimeout(() => this.#finishSpeech(sp), ms);
    sp.timer.unref?.();
  }

  #onSpeechStart(msg) {
    const sp = this.speech;
    if (!sp || msg.id !== sp.id || sp.started) return;
    sp.started = true;
    sp.speechStartMs = Number.isFinite(msg.ms) ? Math.max(0, Math.round(msg.ms)) : null;
    sp.speechStartAt = performance.now();
    if (sp.metrics) this.#completeMetrics(sp);
  }

  #completeMetrics(sp) {
    const m = sp.metrics;
    m.speech_start_ms = sp.speechStartMs ?? null;
    if (m.endOfSpeechAt != null && sp.speechStartAt != null) m.total_ms = round(sp.speechStartAt - m.endOfSpeechAt);
  }

  /** One row per caller turn: sent to the page's "Behind the scenes" panel and stored. */
  #recordMetrics(sp) {
    const m = sp.metrics;
    if (!m || m.recorded) return;
    m.recorded = true;
    if (sp.started) this.#completeMetrics(sp);
    const { endOfSpeechAt: _end, recorded: _rec, ...row } = m;
    this.#send({ type: 'turn_metrics', ...row, interrupted: sp.abort.signal.aborted });
    for (const k of ['stt_ms', 'llm_first_token_ms', 'first_sentence_ready_ms', 'speech_start_ms', 'total_ms']) {
      if (row[k] != null) observe(`voicedesk_turn_${k}`, row[k]);
    }
    this.log.info(row, 'turn complete');
    const s = { turnId: row.turnId, intent: row.intent, stt_ms: row.stt_ms, llm_ms: row.llm_first_token_ms, tts_ms: row.speech_start_ms, total_ms: row.total_ms, first_sentence_ms: row.first_sentence_ready_ms };
    this.timings.push(s);
    this.deps.onTurn?.(s);
  }

  /** The browser finished speaking (or barge-in, or the timeout): back to listening. */
  #finishSpeech(sp = this.speech) {
    if (!sp || sp.finished) return;
    sp.finished = true;
    // Speech while the agent talked that did not count as barge-in: logged to tune the threshold.
    if (this.bargeStats.peak >= config.audio.vadEnergyThreshold) this.log.info({ peakEnergy: +this.bargeStats.peak.toFixed(3), loudMsInWindow: Math.round(this.bargeStats.run) }, 'sound while the agent spoke (no barge-in)');
    this.bargeStats = { peak: 0, run: 0 };
    clearTimeout(sp.timer);
    this.#recordMetrics(sp);
    if (this.speech === sp) {
      this.speech = null;
      if (this.agentSpeaking) {
        this.agentSpeaking = false;
        this.#send({ type: 'agent_speaking', value: false });
        if (this.convo?.state !== State.ESCALATED) this.convo?.transition(State.LISTENING);
      }
    }
    sp.resolve();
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
    if (this.browserVoice) {
      // Fixed lines (greeting, busy, time up): no LLM, sent whole, spoken by the browser.
      const sp = this.#beginSpeech(intent);
      this.convo?.addTurn('agent', text);
      for (const s of splitSentences(text)) this.#sendSentence(sp, s);
      this.#send({ type: 'agent_text', text, intent, id: sp.id, final: true });
      this.#armSpeechTimeout(sp);
      return sp.done;
    }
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
    // Browser voice: a reply still being generated (nothing said yet) is cancelled too.
    if (this.speech && !this.agentSpeaking) {
      const sp = this.speech;
      sp.abort.abort();
      this.#finishSpeech(sp);
      return;
    }
    if (!this.agentSpeaking) return;
    this.agentAbort?.abort();
    if (this.speech) {
      const sp = this.speech;
      this.speech = null;
      this.agentSpeaking = false;
      this.#send({ type: 'agent_speaking', value: false });
      this.#send({ type: 'interrupted', reason, id: sp.id });
      this.convo?.transition(State.LISTENING);
      this.log.info({ reason, loudMsInWindow: Math.round(this.bargeStats.run) }, 'agent interrupted');
      this.bargeStats = { peak: 0, run: 0 };
      sp.finished = true;
      clearTimeout(sp.timer);
      this.#recordMetrics(sp);
      sp.resolve();
      return;
    }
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
        order: this.dialogue.orderFlow?.booked ?? null,
        isPublicDemo: this.isPublicDemo,
        shop: this.shopId,
        leadId: this.leadId,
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
