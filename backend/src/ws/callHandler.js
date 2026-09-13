import { randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import { childLogger } from '../util/logger.js';
import { PipelineTimer } from '../util/pipelineTimer.js';
import { rms, frameDurationMs } from './audio.js';
import { createStt } from '../services/stt/index.js';
import { createTts } from '../services/tts/index.js';
import { DialogueManager } from '../services/dialogue/DialogueManager.js';
import { ConversationState, State } from '../services/dialogue/conversationState.js';
import { BookingFlow } from '../services/booking/bookingFlow.js';
import { mongoReady } from '../config/db.js';
import { Client } from '../models/Client.js';
import { CallSession } from '../models/CallSession.js';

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
  constructor(ws, { clientId } = {}) {
    this.ws = ws;
    this.id = randomUUID();
    this.log = childLogger({ call: this.id.slice(0, 8) });
    this.mode = 'echo';
    this.clientId = clientId || null;
    this.clientConfig = DEFAULT_CONFIG;

    this.stt = null;
    this.tts = createTts();
    this.dialogue = null;
    this.bookingFlow = null;
    this.bookingConfirmed = false;
    this.convo = null;

    this.agentAbort = null; // AbortController for the in-flight TTS stream
    this.agentSpeaking = false;
    this.silenceMs = 0;
    this.hadSpeech = false;
    this.turn = null; // current PipelineTimer

    ws.on('message', (data, isBinary) => this.#onMessage(data, isBinary));
    ws.on('close', () => this.#onClose());
    ws.on('error', (err) => this.log.warn({ err: err.message }, 'ws error'));

    this.#init().catch((err) => this.log.error({ err: err.message }, 'call init failed'));
  }

  async #init() {
    if (this.clientId && mongoReady()) {
      const doc = await Client.findById(this.clientId).lean();
      if (doc?.config) this.clientConfig = doc.config;
    }
    this.convo = new ConversationState(this.clientConfig);
    this.dialogue = new DialogueManager(this.clientConfig);
    this.bookingFlow = new BookingFlow(this.clientId, this.clientConfig);
    this.#send({ type: 'ready', callId: this.id, sampleRate: config.audio.sampleRate, mode: this.mode });
    this.log.info({ mode: this.mode }, 'call connected');
  }

  #onMessage(data, isBinary) {
    if (isBinary) return this.#onAudio(data);
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case 'start':
        this.convo?.transition(State.LISTENING);
        if (this.mode === 'agent') this.#speak(this.clientConfig.greeting, 'greeting');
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
    this.stt = createStt();
    this.stt.on('partial', ({ text }) => this.#send({ type: 'partial_transcript', text }));
    this.stt.on('final', ({ text }) => this.#onCallerUtterance(text));
  }

  #onAudio(buf) {
    const energy = rms(buf);
    const voiced = energy >= config.audio.vadEnergyThreshold;

    // Barge-in: caller speaks while the agent is talking -> cut the agent off.
    if (voiced && this.agentSpeaking) {
      this.#stopAgent('barge-in');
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

    if (this.convo.state === State.ESCALATED) this.#send({ type: 'call_should_end', reason: 'escalated' });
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
          this.turn?.mark('tts_first_audio');
          this.turn?.log();
          first = false;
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
    this.#stopAgent('call ended');
    await this.stt?.close();
    await this.tts?.close();
    this.log.info({ turns: this.convo?.turns.length ?? 0 }, 'call closed');

    if (this.clientId && mongoReady() && this.convo?.turns.length) {
      try {
        await CallSession.create({
          clientId: this.clientId,
          startedAt: new Date(this.convo.startedAt),
          endedAt: new Date(),
          transcript: this.convo.turns,
          outcome:
            this.convo.state === State.ESCALATED
              ? 'escalated'
              : this.bookingConfirmed
                ? 'booked'
                : this.convo.state === State.ENDED
                  ? 'faq_answered'
                  : 'abandoned',
        });
      } catch (err) {
        this.log.warn({ err: err.message }, 'failed to persist call session');
      }
    }
  }
}
