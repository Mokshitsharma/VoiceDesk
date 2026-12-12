import { TtsProvider } from './TtsProvider.js';
import { DeepgramTtsProvider } from './DeepgramTtsProvider.js';
import { SarvamTtsProvider } from './SarvamTtsProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { float32ToPcm16 } from '../../ws/audio.js';
import { breakers } from '../../util/circuitBreaker.js';
import { inc } from '../../util/metrics.js';

/**
 * Phase 1 stub: renders text as a short pattern of tones (one ~90ms blip per
 * word, pitch varying with word length). Not speech — just a real streaming
 * PCM source so the dialogue -> TTS -> playback path and its latency marks can
 * be exercised before Piper/Coqui are installed.
 */
export class EchoTtsProvider extends TtsProvider {
  async *synthesize(text, { signal } = {}) {
    const sr = config.audio.sampleRate;
    const words = String(text).trim().split(/\s+/).filter(Boolean).slice(0, 40);
    const chunkSamples = Math.round(sr * 0.02); // 20ms streaming chunks

    for (const word of words) {
      if (signal?.aborted) return;
      const freq = 180 + (word.length % 8) * 40;
      const durSamples = Math.round(sr * 0.09);
      const frame = new Float32Array(chunkSamples);
      let phase = 0;
      const step = (2 * Math.PI * freq) / sr;

      for (let emitted = 0; emitted < durSamples; emitted += chunkSamples) {
        if (signal?.aborted) return;
        for (let i = 0; i < chunkSamples; i++) {
          const g = 0.25 * Math.sin(Math.PI * (emitted + i) / durSamples); // fade in/out
          frame[i] = g * Math.sin(phase);
          phase += step;
        }
        yield float32ToPcm16(frame);
      }
      yield float32ToPcm16(new Float32Array(chunkSamples * 3)); // gap between words
    }
  }
}

/**
 * Fallback chain: primary (Sarvam or Deepgram) behind a circuit breaker, then the offline echo
 * tones. Falls back only if the primary fails before its first audio chunk — once
 * audio has started we never splice two voices together mid-sentence.
 */
export class FallbackTtsProvider extends TtsProvider {
  constructor(primary, secondary, breaker = breakers.tts) {
    super();
    Object.assign(this, { primary, secondary, breaker });
  }

  async *synthesize(text, opts = {}) {
    if (this.breaker.canRequest()) {
      let started = false;
      try {
        for await (const chunk of this.primary.synthesize(text, opts)) {
          if (!started) this.breaker.onSuccess();
          started = true;
          yield chunk;
        }
        if (!started) this.breaker.onSuccess();
        return;
      } catch (err) {
        if (opts.signal?.aborted) return;
        this.breaker.onFailure();
        inc('voicedesk_tts_fallback_total');
        if (started) throw err;
        logger.warn({ err: err.message }, 'primary TTS failed — falling back');
      }
    }
    yield* this.secondary.synthesize(text, opts);
  }

  async close() {
    await this.primary.close?.();
    await this.secondary.close?.();
  }
}

const REGISTRY = {
  echo: () => new EchoTtsProvider(),
  deepgram: () => new FallbackTtsProvider(new DeepgramTtsProvider(), new EchoTtsProvider()),
  sarvam: () => new FallbackTtsProvider(new SarvamTtsProvider(), new EchoTtsProvider()),
};

const KEY_OF = { deepgram: () => config.deepgram.apiKey, sarvam: () => config.sarvam.apiKey };

export function createTts() {
  const key = config.providers.tts;
  if (KEY_OF[key] && !KEY_OF[key]()) {
    logger.warn(`TTS_PROVIDER=${key} but its API key is unset — falling back to echo`);
    return REGISTRY.echo();
  }
  const factory = REGISTRY[key];
  if (!factory) {
    logger.warn({ requested: key }, 'unknown TTS_PROVIDER — falling back to echo');
    return REGISTRY.echo();
  }
  return factory();
}
