import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { config } from '../../config/index.js';
import { inc } from '../../util/metrics.js';
import { MOODS } from './moods.js';

/**
 * The agent's voice: Microsoft Edge's free read-aloud voices (no key, no account), one fixed
 * voice (en-IN-NeerjaNeural by default). Each sentence becomes one short MP3 that the call
 * page plays in order; the mood is set with prosody (see moods.js).
 *
 * The Edge endpoint is unofficial and can change or stop: after a run of failures the voice
 * rests for a few minutes (edgeTtsAvailable() false) and the browser speaks instead.
 */

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

/** SSML for one sentence in a mood. Prosody only: Edge closes the connection on speaking styles and <break>. */
export function buildSsml(text, { voice = config.edgeTts.voice, mood = 'neutral' } = {}) {
  const m = MOODS[mood] || MOODS.neutral;
  const lang = /^([a-z]{2}-[A-Z]{2})/.exec(voice)?.[1] || 'en-IN';
  const body = `<prosody rate="${m.rate}" pitch="${m.pitch}" volume="${m.volume}">${esc(String(text).replace(/\s+/g, ' ').trim())}</prosody>`;
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}">` +
    `<voice name="${esc(voice)}">${body}</voice></speak>`
  );
}

// Fixed lines (greeting, busy, time up) repeat on every call: keep their MP3s.
const CACHE_MAX = 64;
const cache = new Map();
let failures = 0;
let restUntil = 0;
const FAILS_BEFORE_REST = 3;
const REST_MS = 5 * 60 * 1000;

export function resetEdgeTts() {
  cache.clear();
  failures = 0;
  restUntil = 0;
}

/** True when the voice is switched on and not resting after failures. */
export function edgeTtsAvailable(now = Date.now()) {
  return config.edgeTts.enabled && now >= restUntil;
}

/** One request to Edge: SSML in, MP3 bytes out. */
async function requestEdge(ssml, voice, signal) {
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.rawToStream(ssml);
    return await new Promise((resolve, reject) => {
      const chunks = [];
      const stop = () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
      signal?.addEventListener('abort', stop, { once: true });
      audioStream.on('data', (c) => chunks.push(c));
      audioStream.on('end', () => {
        signal?.removeEventListener('abort', stop);
        const buf = Buffer.concat(chunks);
        if (!buf.length) reject(new Error('edge returned no audio'));
        else resolve(buf);
      });
      audioStream.on('error', (err) => {
        signal?.removeEventListener('abort', stop);
        reject(err);
      });
    });
  } finally {
    try {
      tts.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * One sentence as MP3 bytes. Rejects on failure, timeout or abort; the caller then lets the
 * browser speak the sentence. `request` is replaceable for tests.
 */
export async function synthesizeEdge(text, { mood = 'neutral', signal, voice = config.edgeTts.voice, request = requestEdge } = {}) {
  const key = `${voice}|${mood}|${text}`;
  if (cache.has(key)) return cache.get(key);
  const ssml = buildSsml(text, { voice, mood });
  const timeout = AbortSignal.timeout(config.edgeTts.timeoutMs);
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const buf = await request(ssml, voice, both);
    failures = 0;
    inc('edge_tts_ok_total');
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, buf);
    return buf;
  } catch (err) {
    if (!signal?.aborted) {
      inc('edge_tts_fail_total');
      if (++failures >= FAILS_BEFORE_REST) {
        failures = 0;
        restUntil = Date.now() + REST_MS;
      }
    }
    throw err;
  }
}

/**
 * The server voice for calls, or null when switched off (EDGE_TTS=off): the browser speaks.
 *   name, provider  shown on the page
 *   available()     usable for a call starting now
 *   synthesize(text, { mood, signal }) -> MP3 bytes
 */
export function edgeVoice() {
  if (!config.edgeTts.enabled) return null;
  return {
    name: /-([A-Za-z]+?)(?:Multilingual)?Neural$/.exec(config.edgeTts.voice)?.[1] || config.edgeTts.voice,
    provider: 'Microsoft Edge voice',
    available: () => edgeTtsAvailable(),
    synthesize: (text, opts) => synthesizeEdge(text, opts),
  };
}
