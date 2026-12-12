import WebSocket from 'ws';
import { SttProvider } from './SttProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';

export const SARVAM_STT_URL = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const CONNECT_TIMEOUT_MS = 5000;
// Sarvam recommends ~100 ms per audio_input message (cap 500 ms). The browser sends 20 ms
// frames, so frames are batched here before they go out.
const CHUNK_BYTES = Math.round(config.audio.sampleRate * 0.1) * 2;

/** Builds the realtime STT URL. Exported for tests. */
export function sarvamSttUrl(opts = config.sarvam) {
  const params = new URLSearchParams({
    language_code: opts.sttLanguage,
    model: opts.sttModel,
    mode: opts.sttMode,
    // Our own VAD (callHandler) decides when an utterance ends, then sends a flush.
    endpointing: 'manual',
    encoding: 'linear16',
    sample_rate: String(config.audio.sampleRate),
  });
  return `${SARVAM_STT_URL}?${params.toString()}`;
}

/**
 * Streaming STT via Sarvam's realtime WebSocket (saaras:v4).
 *
 * Wire format (docs.sarvam.ai, "Realtime Streaming"): the client sends
 * {"event":"audio_input","audio":"<base64 raw PCM>"} and, in manual endpointing,
 * {"event":"flush"} to force a final transcript. The server sends events keyed by
 * `event`: transcript.partial / transcript.final carry the text. The docs name the
 * fields but do not print the raw JSON, so the text is read from `text` or `data.text`.
 *
 * Default settings are language_code=hi-IN with mode=codemix, so Hindi, English and
 * Hinglish come back in one transcript (configurable via SARVAM_STT_LANGUAGE / _MODE).
 */
export class SarvamSttProvider extends SttProvider {
  #ws;
  #ready = false;
  #queue = [];
  #pending = [];
  #pendingBytes = 0;
  #partial = '';
  #closed = false;
  #connectTimer;
  #log = logger.child({ svc: 'stt.sarvam' });

  constructor({ WebSocketImpl = WebSocket, url = sarvamSttUrl() } = {}) {
    super();
    this.#ws = new WebSocketImpl(url, { headers: { 'api-subscription-key': config.sarvam.apiKey } });

    this.#connectTimer = setTimeout(() => {
      if (!this.#ready && !this.#closed) {
        this.#log.warn('sarvam stt connect timeout');
        breakers.stt.onFailure();
        this.emit('error', new Error('connect timeout'));
      }
    }, CONNECT_TIMEOUT_MS);

    this.#ws.on('open', () => {
      clearTimeout(this.#connectTimer);
      breakers.stt.onSuccess();
      this.#ready = true;
      for (const m of this.#queue.splice(0)) this.#ws.send(m);
    });
    this.#ws.on('message', (data) => this.#onMessage(data));
    this.#ws.on('error', (err) => {
      clearTimeout(this.#connectTimer);
      this.#log.warn({ err: err.message }, 'sarvam stt ws error');
      if (!this.#ready) breakers.stt.onFailure();
      this.emit('error', err);
    });
    this.#ws.on('close', (code, reason) => {
      clearTimeout(this.#connectTimer);
      this.#ready = false;
      if (!this.#closed && code !== 1000) {
        this.#log.warn({ code, reason: String(reason || '') }, 'sarvam stt closed');
        this.emit('error', new Error(`sarvam stt closed ${code}`));
      }
    });
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const event = msg.event || msg.type;
    const text = String(msg.text ?? msg.data?.text ?? msg.transcript ?? msg.data?.transcript ?? '').trim();
    if (event === 'transcript.partial') {
      if (text) {
        this.#partial = text;
        this.emit('partial', { text });
      }
    } else if (event === 'transcript.final') {
      this.#partial = '';
      if (text) this.emit('final', { text, language: msg.language ?? msg.data?.language });
    } else if (event === 'error') {
      const fatal = msg.is_fatal ?? msg.data?.is_fatal;
      this.#log.warn({ code: msg.code ?? msg.data?.code, fatal }, 'sarvam stt error event');
      if (fatal) this.emit('error', new Error(`sarvam stt: ${msg.code ?? msg.data?.code ?? 'error'}`));
    }
  }

  #send(obj) {
    const m = JSON.stringify(obj);
    if (this.#ready) this.#ws.send(m);
    else this.#queue.push(m);
  }

  #flushAudio() {
    if (!this.#pendingBytes) return;
    const buf = Buffer.concat(this.#pending, this.#pendingBytes);
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#send({ event: 'audio_input', audio: buf.toString('base64') });
  }

  pushAudio(pcm16) {
    if (this.#closed) return;
    this.#pending.push(pcm16);
    this.#pendingBytes += pcm16.length;
    if (this.#pendingBytes >= CHUNK_BYTES) this.#flushAudio();
  }

  endUtterance() {
    if (this.#closed) return;
    this.#flushAudio();
    this.#send({ event: 'flush' });
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#connectTimer);
    if (this.#ws.readyState === WebSocket.OPEN) {
      try {
        this.#ws.send(JSON.stringify({ event: 'end' }));
      } catch {
        // socket already going away
      }
    }
    this.#ws.close();
  }
}
