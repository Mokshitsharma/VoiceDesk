import { performance } from 'node:perf_hooks';
import { FormData } from 'undici';
import { SttProvider } from './SttProvider.js';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { groqPost, GroqBudgetError } from '../groq/client.js';
import { quotaStatus, recordUsage } from '../groq/quota.js';
import { whisperLanguage, whisperHint, plausibleLanguage, readableScript } from '../groq/languages.js';

// Groq bills every transcription as at least 10 s of audio (console.groq.com/docs/speech-to-text).
export const MIN_BILLED_SECONDS = 10;
// Shorter than this is a cough or a click, not a turn: not worth a request.
const MIN_UTTERANCE_MS = 300;
// One utterance is capped so a stuck VAD cannot build a huge upload.
const MAX_UTTERANCE_SEC = 30;

// Whisper's well-known outputs for silence / noise. A turn that is only one of these is dropped.
const HALLUCINATIONS = new Set([
  'thank you', 'thank you.', 'thanks for watching', 'thanks for watching!', 'thank you for watching',
  'subscribe', 'please subscribe', 'you', 'bye', 'bye.', '.', 'शुक्रिया', 'धन्यवाद',
]);

/** Mono Int16LE PCM -> WAV file bytes. */
export function pcm16ToWav(pcm, sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/**
 * Groq Whisper, one request per utterance (no streaming): the call handler's VAD decides
 * where an utterance ends, then the buffered PCM goes up as a short WAV. Emits
 * 'final' { text, language, languageRaw, sttMs, audioSec } or 'error'.
 */
export class GroqWhisperSttProvider extends SttProvider {
  #chunks = [];
  #bytes = 0;
  #closed = false;
  #inflight = new Set();
  #log = logger.child({ svc: 'stt.groq' });

  constructor({ model = config.groq.sttModel, language = null, hint = null, fetchImpl, sleep } = {}) {
    super();
    // hint: { language, prompt } sent instead of the one for `language` (evals compare wordings with it)
    Object.assign(this, { model, hint, fetchImpl, sleep });
    this.language = language; // caller's pick: 'hi' | 'en' | 'hinglish' | null (auto)
  }

  setLanguage(lang) {
    this.language = lang || null;
  }

  pushAudio(pcm16) {
    if (this.#closed) return;
    if (this.#bytes >= MAX_UTTERANCE_SEC * config.audio.sampleRate * 2) return;
    this.#chunks.push(pcm16);
    this.#bytes += pcm16.length;
  }

  endUtterance() {
    if (this.#closed) return;
    const pcm = Buffer.concat(this.#chunks, this.#bytes);
    this.#chunks = [];
    this.#bytes = 0;
    const ms = (pcm.length / 2 / config.audio.sampleRate) * 1000;
    // 'skip': this utterance will not produce a transcript (the call handler keeps per-utterance
    // timers in order and drops the one for it).
    if (ms < MIN_UTTERANCE_MS) return void this.emit('skip', { reason: 'too_short' });
    const p = this.#transcribe(pcm, ms / 1000).finally(() => this.#inflight.delete(p));
    this.#inflight.add(p);
  }

  async #transcribe(pcm, audioSec) {
    const t0 = performance.now();
    try {
      const q = await quotaStatus(this.model, { threshold: 1 }); // a call that has started may use what is left
      if (q.exhausted) throw new GroqBudgetError(this.model, q.binding);
      const form = new FormData();
      form.append('file', new Blob([pcm16ToWav(pcm, config.audio.sampleRate)], { type: 'audio/wav' }), 'utterance.wav');
      form.append('model', this.model);
      form.append('response_format', 'verbose_json');
      form.append('temperature', '0');
      const hint = this.hint || whisperHint(this.language);
      if (hint.language) form.append('language', hint.language);
      if (hint.prompt) form.append('prompt', hint.prompt);
      const res = await groqPost('/audio/transcriptions', { model: this.model, form, timeoutMs: config.groq.sttTimeoutMs, fetchImpl: this.fetchImpl, sleep: this.sleep });
      const data = await res.json();
      await recordUsage(this.model, { audioSeconds: Math.max(MIN_BILLED_SECONDS, audioSec) });
      if (this.#closed) return;
      const text = String(data.text ?? '').trim();
      if (!text || HALLUCINATIONS.has(text.toLowerCase())) return void this.emit('skip', { reason: text ? 'hallucination' : 'empty' });
      // Noise or the agent's own voice from the speakers: another language, another script, or
      // segments Whisper itself rates as no speech.
      if (!plausibleLanguage(data.language) || !readableScript(text)) {
        this.#log.info({ language: data.language ?? null }, 'whisper: not the caller (other language or script), skipped');
        return void this.emit('skip', { reason: 'other_language' });
      }
      const segs = Array.isArray(data.segments) ? data.segments : [];
      if (segs.length && segs.every((s) => s.no_speech_prob > 0.6 && s.avg_logprob < -0.7)) {
        return void this.emit('skip', { reason: 'no_speech' });
      }
      const lang = whisperLanguage(data.language);
      this.emit('final', { text, language: lang.code, languageRaw: lang.raw, sttMs: Math.round(performance.now() - t0), audioSec: +audioSec.toFixed(2) });
    } catch (err) {
      if (this.#closed) return;
      this.#log.warn({ err: err.message, code: err.code }, 'whisper request failed');
      this.emit('skip', { reason: 'error' });
      this.emit('error', err);
    }
  }

  async close() {
    this.#closed = true;
    this.#chunks = [];
    await Promise.allSettled([...this.#inflight]);
  }
}
