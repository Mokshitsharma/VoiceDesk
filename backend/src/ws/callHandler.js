import { randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import { childLogger } from '../util/logger.js';
import { createTts } from '../services/tts/index.js';
import { DialogueManager } from '../services/dialogue/DialogueManager.js';
import { ConversationState } from '../services/dialogue/conversationState.js';
import { findCustomer, findOpenOrder } from '../services/customers.js';
import { Client } from '../models/Client.js';
import { enqueuePersistCall } from '../services/calls/postCall.js';
import { edgeVoice } from '../services/tts/EdgeTts.js';
import { onMessage } from './call/messages.js';
import { speak } from './call/speak.js';
import { stopAgent } from './call/speech.js';

export { isEchoOf } from './call/echo.js';

/** A typed profile name made safe to speak and to put in a prompt: letters only, two words. */
export function spokenName(name) {
  const words = String(name ?? '').normalize('NFKC').replace(/[^\p{L}\p{M}\s]/gu, ' ').trim().split(/\s+/).filter((w) => w.length >= 2);
  const out = words.slice(0, 2).map((w) => w.slice(0, 20)).join(' ');
  return out.length >= 2 ? out : null;
}

const DEFAULT_CONFIG = new Client().config.toObject();

const TIME_UP = {
  hinglish: 'Demo ka time khatam ho gaya. Call karne ke liye shukriya!',
  hi: 'डेमो का समय ख़त्म हो गया। कॉल करने के लिए शुक्रिया!',
  en: "That's the end of the demo time. Thanks for calling!",
};

/**
 * One live call. Wire format is documented in ./audio.js. This class holds the call's state and
 * its start and end; the work in between is in ./call/ (messages, listening, turns, speech, speak).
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
    this.typedOnly = !!opts.typedOnly; // no speech-to-text left today: the caller types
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
    this.lastTypedAt = 0; // typed lines (see onTyped)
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
    this.serverVoice = false; // this call uses the server voice (see onVoice)
    this.voiceFailures = 0;
    this.voiceReady = null; // the pending voice decision, if the page can play server audio

    ws.on('message', (data, isBinary) => onMessage(this, data, isBinary));
    ws.on('close', () => this.#onClose());
    ws.on('error', (err) => this.log.warn({ err: err.message }, 'ws error'));

    this.send({
      type: 'ready',
      callId: this.id,
      sampleRate: config.audio.sampleRate,
      mode: this.mode,
      disclosure: config.security.aiDisclosure,
    });
    if (this.typedOnly) this.send({ type: 'speech_off', reason: 'daily_limit' });
    this.log.info({ mode: this.mode, typedOnly: this.typedOnly }, 'call connected');
  }

  /** Call time limit reached: public demo calls say goodbye first; others just end. */
  async #timeUp() {
    if (this.closed || this.ending) return;
    if (this.isPublicDemo && this.mode === 'agent') {
      const lang = this.dialogue.language || this.clientConfig.language || 'hinglish';
      await speak(this, TIME_UP[lang] || TIME_UP.hinglish, 'time_up').catch(() => {});
      return this.endCall('demo_time_limit');
    }
    this.endCall('max_duration');
  }

  // Announces the end of the call, then closes the socket shortly after so
  // the client's already-sent audio/text has time to arrive — previously the
  // server only *announced* call_should_end and never actually closed the
  // connection, so an escalated or STT-broken call would just hang open.
  endCall(reason) {
    if (this.ending) return;
    this.ending = true;
    this.send({ type: 'call_should_end', reason });
    setTimeout(() => {
      if (this.ws.readyState === this.ws.OPEN) this.ws.close();
    }, 300);
  }

  send(obj) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(obj));
  }

  async #onClose() {
    this.closed = true;
    clearTimeout(this.durationTimer);
    stopAgent(this, 'call ended');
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
    this.endCall('server_shutdown');
  }
}
