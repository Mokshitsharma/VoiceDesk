import WebSocket from 'ws';
import { TtsProvider } from './TtsProvider.js';
import { config } from '../../config/index.js';

export const SARVAM_TTS_URL = 'wss://api.sarvam.ai/text-to-speech/ws';
const CONNECT_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 10000;

/**
 * Picks Sarvam's language_code and speaker from the reply's language register.
 * 'en' -> en-IN; 'hi' and 'hinglish' -> hi-IN. Speakers come from env (bulbul:v4-flash ids).
 */
export function sarvamVoiceFor(language, opts = config.sarvam) {
  if (language === 'en') return { language_code: 'en-IN', speaker: opts.ttsSpeakerEn };
  if (language === 'hi') return { language_code: 'hi-IN', speaker: opts.ttsSpeakerHi };
  return { language_code: 'hi-IN', speaker: opts.ttsSpeakerHinglish };
}

/** Drops a 44-byte RIFF/WAV header if the server ever sends one; raw PCM passes through. */
export function stripWavHeader(buf) {
  if (buf.length >= 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return buf.subarray(44);
  }
  return buf;
}

/**
 * Streaming TTS via Sarvam Bulbul over WebSocket (docs.sarvam.ai, "TTS WebSocket").
 * One socket per utterance: config -> text -> flush, then audio messages
 * {"type":"audio","data":{"audio":"<base64>"}} until {"type":"event","data":{"event_type":"final"}}.
 * Output is requested as linear16 at 16 kHz, so it goes to the browser with no resampling.
 * Barge-in has no server-side cancel, so aborting closes the socket (as the docs advise).
 */
export class SarvamTtsProvider extends TtsProvider {
  constructor({ WebSocketImpl = WebSocket } = {}) {
    super();
    this.WebSocketImpl = WebSocketImpl;
  }

  async *synthesize(text, { signal, language } = {}) {
    const trimmed = String(text || '').trim().slice(0, 2500);
    if (!trimmed || signal?.aborted) return;
    const url = `${SARVAM_TTS_URL}?${new URLSearchParams({ model: config.sarvam.ttsModel, send_completion_event: 'true' })}`;
    const ws = new this.WebSocketImpl(url, { headers: { 'api-subscription-key': config.sarvam.apiKey } });

    const chunks = [];
    let done = false;
    let failure = null;
    let wake = null;
    const notify = () => {
      wake?.();
      wake = null;
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      failure = err || null;
      notify();
    };
    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    const connectTimer = setTimeout(() => finish(new Error('sarvam tts connect timeout')), CONNECT_TIMEOUT_MS);
    let idleTimer = null;
    const bumpIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(new Error('sarvam tts idle timeout')), IDLE_TIMEOUT_MS);
    };

    ws.on('open', () => {
      clearTimeout(connectTimer);
      bumpIdle();
      ws.send(
        JSON.stringify({
          type: 'config',
          data: {
            ...sarvamVoiceFor(language),
            pace: config.sarvam.ttsPace,
            speech_sample_rate: config.audio.sampleRate,
            output_audio_codec: 'linear16',
          },
        }),
      );
      ws.send(JSON.stringify({ type: 'text', data: { text: trimmed } }));
      ws.send(JSON.stringify({ type: 'flush' }));
    });
    ws.on('message', (data) => {
      bumpIdle();
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'audio' && msg.data?.audio) {
        chunks.push(Buffer.from(msg.data.audio, 'base64'));
        notify();
      } else if (msg.type === 'event' && msg.data?.event_type === 'final') {
        finish();
      } else if (msg.type === 'error') {
        finish(new Error(`sarvam tts ${msg.data?.code ?? ''}: ${String(msg.data?.message ?? '').slice(0, 200)}`));
      }
    });
    ws.on('error', (err) => finish(err));
    ws.on('close', () => finish());

    const frameBytes = Math.round(config.audio.sampleRate * 0.02) * 2; // ~20 ms Int16 mono
    let pending = Buffer.alloc(0);
    let first = true;
    try {
      while (true) {
        if (!chunks.length) {
          if (done) break;
          await new Promise((r) => (wake = r));
          continue;
        }
        if (signal?.aborted) return;
        let raw = chunks.shift();
        if (first) {
          raw = stripWavHeader(raw);
          first = false;
        }
        const merged = Buffer.concat([pending, raw]);
        const evenLen = merged.length - (merged.length % 2);
        pending = merged.subarray(evenLen);
        for (let off = 0; off < evenLen; off += frameBytes) {
          if (signal?.aborted) return;
          yield Buffer.from(merged.subarray(off, Math.min(off + frameBytes, evenLen)));
        }
      }
      if (failure && !signal?.aborted) throw failure;
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }
}
