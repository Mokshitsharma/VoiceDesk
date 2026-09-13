import { TtsProvider } from './TtsProvider.js';
import { DeepgramTtsProvider } from './DeepgramTtsProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { float32ToPcm16 } from '../../ws/audio.js';

/**
 * Phase 1 stub: renders text as a short pattern of tones (one ~90ms blip per
 * word, pitch varying with word length). Not speech — just a real streaming
 * PCM source so the dialogue -> TTS -> playback path and its latency marks can
 * be exercised before Piper/Coqui are installed.
 */
class EchoTtsProvider extends TtsProvider {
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

const REGISTRY = {
  echo: () => new EchoTtsProvider(),
  deepgram: () => new DeepgramTtsProvider(),
  // piper: () => new PiperTtsProvider(config.piper),
  // coqui: () => new CoquiTtsProvider(),
};

export function createTts() {
  const key = config.providers.tts;
  if (key === 'deepgram' && !config.deepgram.apiKey) {
    logger.warn('TTS_PROVIDER=deepgram but DEEPGRAM_API_KEY is unset — falling back to echo');
    return REGISTRY.echo();
  }
  const factory = REGISTRY[key];
  if (!factory) {
    logger.warn({ requested: key }, 'unknown TTS_PROVIDER — falling back to echo');
    return REGISTRY.echo();
  }
  return factory();
}
