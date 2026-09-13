import WebSocket from 'ws';
import { SttProvider } from './SttProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';

const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';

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

    this.#ws.on('open', () => {
      this.#ready = true;
      for (const chunk of this.#queue.splice(0)) this.#ws.send(chunk);
    });
    this.#ws.on('message', (data) => this.#onMessage(data));
    this.#ws.on('error', (err) => {
      this.#log.warn({ err: err.message }, 'deepgram ws error');
      this.emit('error', err);
    });
    this.#ws.on('close', () => {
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
