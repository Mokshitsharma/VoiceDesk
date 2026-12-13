import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { inc } from '../../util/metrics.js';
import { MOODS } from './moods.js';

/**
 * The agent's voice from the VoiceDesk voice Space (tts-space/: Piper hi_IN-rohan-medium on a
 * free Hugging Face Space). One sentence -> one MP3. The Space sleeps when idle; a call only
 * uses it if /healthz answers quickly (checked at most once a minute), else the browser speaks
 * and the health check itself wakes the Space for the next call.
 */

const base = () => config.piperTts.url.replace(/\/+$/, '');
let health = { at: 0, ok: false, pending: null };

/** Pings /healthz (wakes a sleeping Space). Resolves true if it answered within the time limit. */
export function checkPiper(fetchImpl = fetch) {
  if (!config.piperTts.url || !config.piperTts.key) return Promise.resolve(false);
  if (Date.now() - health.at < 60_000) return Promise.resolve(health.ok);
  if (health.pending) return health.pending;
  health.pending = (async () => {
    let ok = false;
    try {
      const res = await fetchImpl(`${base()}/healthz`, { signal: AbortSignal.timeout(config.piperTts.healthTimeoutMs) });
      ok = res.ok;
    } catch (err) {
      logger.info({ err: err.message }, 'voice space not answering (asleep or down) — browser voice this call');
    }
    health = { at: Date.now(), ok, pending: null };
    return ok;
  })();
  return health.pending;
}

/** Wake the Space without waiting (a visitor opened the page; a call may follow). */
export function wakePiper(fetchImpl = fetch) {
  if (!config.piperTts.url) return;
  fetchImpl(`${base()}/healthz`, { signal: AbortSignal.timeout(90_000) }).catch(() => {});
}

export function resetPiper() {
  health = { at: 0, ok: false, pending: null };
  cache.clear();
}

const cache = new Map();
const CACHE_MAX = 200;

/**
 * One Devanagari sentence -> MP3 bytes. Throws on failure (err.code RATE_LIMITED on 429).
 * @param {string} text
 * @param {{ mood?: string, signal?: AbortSignal, fetchImpl?: typeof fetch }} [opts]
 */
export async function synthesizePiper(text, { mood = 'neutral', signal, fetchImpl = fetch } = {}) {
  const t = String(text).replace(/\s+/g, ' ').trim().slice(0, 400);
  const length = (MOODS[mood] || MOODS.neutral).length ?? 1;
  const key = `${length}|${t}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const timeout = AbortSignal.timeout(config.piperTts.timeoutMs);
  const res = await fetchImpl(`${base()}/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-TTS-Key': config.piperTts.key },
    body: JSON.stringify({ text: t, length_scale: length }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    inc('voicedesk_voice_failures_total', { status: String(res.status) });
    const err = new Error(`voice space ${res.status}`);
    if (res.status === 429) err.code = 'RATE_LIMITED';
    if (res.status >= 500) health = { at: 0, ok: false, pending: null };
    throw err;
  }
  const audio = Buffer.from(await res.arrayBuffer());
  cache.set(key, audio);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return audio;
}
