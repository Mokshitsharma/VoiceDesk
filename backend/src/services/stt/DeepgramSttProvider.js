import WebSocket from 'ws';
import { SttProvider } from './SttProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';

const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';
const CONNECT_TIMEOUT_MS = 5000;

/**
 * Streaming STT via Deepgram's WebSocket API (spec §4, §10.2).
 *
 * Audio pushed via pushAudio() is forwarded to Deepgram as it arrives (same
 * PCM16/16kHz wire format the browser sends us, so no resampling needed).
 * Deepgram streams back interim ("partial") and finalized ("is_final")
 * transcript chunks continuously; endUtterance() asks it to flush whatever
 * is buffered so we can emit one clean 'final' for the completed utterance,
 * in step with our own VAD-driven end-of-speech detection in callHandler.
 */
export class DeepgramSttProvider extends SttProvider {
  #ws;
  #ready = false;
  #queue = [];
  #buffer = '';
  #pendingFinalize = false;
  #closed = false;
  #connectTimer;
  #log = logger.child({ svc: 'stt.deepgram' });

  constructor() {
    super();
    const params = new URLSearchParams({
      encoding: 'linear16',
      sample_rate: String(config.audio.sampleRate),
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      model: config.deepgram.model || 'nova-2',
    });
    if (config.deepgram.language) params.set('language', config.deepgram.language);

    this.#ws = new WebSocket(`${DEEPGRAM_URL}?${params.toString()}`, {
      headers: { Authorization: `Token ${config.deepgram.apiKey}` },
    });

    // If 'open' never fires (a stalled connection, not a fast rejection),
    // pushAudio() would otherwise queue every frame for the rest of the call
    // with nothing to ever flush it — cap how long we wait.
    this.#connectTimer = setTimeout(() => {
      if (!this.#ready && !this.#closed) {
        this.#log.warn('deepgram connect timeout');
        breakers.stt.onFailure();
        this.emit('error', new Error('connect timeout'));
      }
    }, CONNECT_TIMEOUT_MS);

    this.#ws.on('open', () => {
      clearTimeout(this.#connectTimer);
      breakers.stt.onSuccess();
      this.#ready = true;
      for (const chunk of this.#queue.splice(0)) this.#ws.send(chunk);
    });
    this.#ws.on('message', (data) => this.#onMessage(data));
    this.#ws.on('error', (err) => {
      clearTimeout(this.#connectTimer);
      this.#log.warn({ err: err.message }, 'deepgram ws error');
      if (!this.#ready) breakers.stt.onFailure();
      this.emit('error', err);
    });
    this.#ws.on('close', () => {
      clearTimeout(this.#connectTimer);
      this.#ready = false;
    });
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type !== 'Results') return;

    const transcript = msg.channel?.alternatives?.[0]?.transcript ?? '';

    if (!msg.is_final) {
      if (transcript) this.emit('partial', { text: `${this.#buffer} ${transcript}`.trim() });
      return;
    }

    if (transcript) this.#buffer = `${this.#buffer} ${transcript}`.trim();

    if (this.#pendingFinalize) {
      this.#pendingFinalize = false;
      const text = this.#buffer;
      this.#buffer = '';
      if (text) this.emit('final', { text });
    } else if (transcript) {
      this.emit('partial', { text: this.#buffer });
    }
  }

  pushAudio(pcm16) {
    if (this.#closed) return;
    if (this.#ready) this.#ws.send(pcm16);
    else this.#queue.push(pcm16);
  }

  endUtterance() {
    if (this.#closed) return;
    if (!this.#buffer && this.#queue.length === 0 && !this.#ready) return;
    this.#pendingFinalize = true;
    const finalizeMsg = JSON.stringify({ type: 'Finalize' });
    if (this.#ready) this.#ws.send(finalizeMsg);
    else this.#queue.push(finalizeMsg);
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#connectTimer);
    if (this.#ws.readyState === WebSocket.OPEN) {
      try {
        this.#ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {
        // socket already going away
      }
    }
    this.#ws.close();
  }
}
