import { Readable } from 'node:stream';
import { TtsProvider } from './TtsProvider.js';
import { config } from '../../config/index.js';

const DEEPGRAM_TTS_URL = 'https://api.deepgram.com/v1/speak';

/**
 * Streaming TTS via Deepgram Aura's REST API — same vendor/API-key pattern as
 * the Phase 2 STT integration (spec §4, §10.2). Requesting linear16 at
 * config.audio.sampleRate means no resampling is needed before frames go out
 * over the call WebSocket.
 *
 * Deepgram's HTTP chunk boundaries aren't guaranteed to land on 2-byte (Int16)
 * sample boundaries, so bytes are re-chunked here into even-length, ~20ms
 * pieces before being yielded — a raw pass-through would risk shifting sample
 * alignment mid-stream and turning the tail of the audio to noise.
 */
export class DeepgramTtsProvider extends TtsProvider {
  async *synthesize(text, { signal, voicePersona } = {}) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return;

    const model = voicePersona && /^aura-/.test(voicePersona) ? voicePersona : config.deepgram.ttsModel;
    const params = new URLSearchParams({
      model,
      encoding: 'linear16',
      sample_rate: String(config.audio.sampleRate),
      container: 'none',
    });

    const res = await fetch(`${DEEPGRAM_TTS_URL}?${params.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${config.deepgram.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: trimmed }),
      signal,
    });

    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => '');
      throw new Error(`deepgram tts ${res.status}: ${body.slice(0, 200)}`);
    }

    const chunkBytes = Math.round(config.audio.sampleRate * 0.02) * 2; // ~20ms of Int16 mono
    let pending = Buffer.alloc(0);

    for await (const raw of Readable.fromWeb(res.body)) {
      if (signal?.aborted) return;
      const merged = Buffer.concat([pending, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)]);
      const evenLen = merged.length - (merged.length % 2);
      pending = merged.subarray(evenLen);
      if (evenLen === 0) continue;

      for (let off = 0; off < evenLen; off += chunkBytes) {
        if (signal?.aborted) return;
        yield Buffer.from(merged.subarray(off, Math.min(off + chunkBytes, evenLen)));
      }
    }
  }
}
