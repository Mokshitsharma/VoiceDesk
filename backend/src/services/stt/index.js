import { SttProvider } from './SttProvider.js';
import { DeepgramSttProvider } from './DeepgramSttProvider.js';
import { SarvamSttProvider } from './SarvamSttProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';

/**
 * Phase 1 stub: no real transcription. Emits a placeholder 'final' when the
 * utterance ends so the rest of the pipeline (dialogue, TTS) can be wired and
 * timed before a real STT vendor is plugged in.
 */
export class EchoSttProvider extends SttProvider {
  #frames = 0;

  pushAudio(_pcm16) {
    this.#frames++;
    if (this.#frames % 25 === 0) {
      this.emit('partial', { text: `(listening… ${this.#frames} frames)` });
    }
  }

  endUtterance() {
    const text = this.#frames > 0 ? '[caller spoke]' : '';
    this.#frames = 0;
    if (text) this.emit('final', { text });
  }
}

const REGISTRY = {
  echo: () => new EchoSttProvider(),
  deepgram: () => new DeepgramSttProvider(),
  sarvam: () => new SarvamSttProvider(),
};

/** Vendor key each real provider needs; without it the provider falls back to echo. */
const KEY_OF = { deepgram: () => config.deepgram.apiKey, sarvam: () => config.sarvam.apiKey };

export function createStt() {
  const key = config.providers.stt;
  if (KEY_OF[key] && !KEY_OF[key]()) {
    logger.warn(`STT_PROVIDER=${key} but its API key is unset — falling back to echo`);
    return REGISTRY.echo();
  }
  const factory = REGISTRY[key];
  if (!factory) {
    logger.warn({ requested: key }, 'unknown STT_PROVIDER — falling back to echo');
    return REGISTRY.echo();
  }
  return factory();
}

/**
 * False when the real STT vendor's circuit breaker is open: the call should apologise and
 * end instead of opening another doomed vendor socket. Always true for the offline stub.
 */
export function sttAvailable() {
  const key = config.providers.stt;
  if (!KEY_OF[key] || !KEY_OF[key]()) return true;
  return breakers.stt.state !== 'open' || breakers.stt.canRequest();
}
