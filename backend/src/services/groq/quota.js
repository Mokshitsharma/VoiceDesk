import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { MemoryCounterStore } from '../../util/counterStore.js';

/**
 * Groq free-tier quota tracking, one entry per model.
 *
 * What Groq's response headers report (console.groq.com/docs/rate-limits):
 *   x-ratelimit-limit-requests / -remaining-requests / -reset-requests   requests per DAY
 *   x-ratelimit-limit-tokens   / -remaining-tokens   / -reset-tokens     tokens per MINUTE
 *   x-ratelimit-limit-audio-seconds / -remaining-audio-seconds           audio seconds per HOUR (Whisper)
 * Tokens per day (LLM) and audio seconds per day (Whisper) are NOT in the headers, so those
 * two are counted here from each response's `usage` / the billed audio length, against
 * GROQ_TPD_LIMIT and GROQ_STT_ASD_LIMIT. Local counters live in the shared counter store
 * (Redis or MongoDB in production), so a sleeping Render instance does not forget them.
 */

const DAY_MS = 24 * 3600_000;
const DAILY_LOG_MS = DAY_MS;

let store = new MemoryCounterStore();
let now = () => Date.now();
const models = new Map(); // model -> state

export function configureQuota({ store: s, now: n } = {}) {
  if (s) store = s;
  if (n) now = n;
}

export function resetQuota() {
  store = new MemoryCounterStore();
  now = () => Date.now();
  models.clear();
}

const dayStr = () => new Date(now()).toISOString().slice(0, 10);
const key = (model, what) => `groq:${what}:${model}:${dayStr()}`;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Groq reset durations look like "1m26.4s", "607ms", "2h3m". Returns milliseconds. */
export function parseGroqDuration(s) {
  if (!s) return null;
  let ms = 0;
  let matched = false;
  for (const [, n, unit] of String(s).matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    matched = true;
    const v = Number(n);
    ms += unit === 'h' ? v * 3600_000 : unit === 'm' ? v * 60_000 : unit === 's' ? v * 1000 : v;
  }
  return matched ? Math.round(ms) : null;
}

/** Reads the x-ratelimit-* headers (a fetch Headers object or a plain object). */
export function parseRateHeaders(headers) {
  const get = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k]);
  return {
    requestsPerDay: num(get('x-ratelimit-limit-requests')),
    requestsRemaining: num(get('x-ratelimit-remaining-requests')),
    requestsResetMs: parseGroqDuration(get('x-ratelimit-reset-requests')),
    tokensPerMinute: num(get('x-ratelimit-limit-tokens')),
    tokensRemaining: num(get('x-ratelimit-remaining-tokens')),
    tokensResetMs: parseGroqDuration(get('x-ratelimit-reset-tokens')),
    audioSecondsPerHour: num(get('x-ratelimit-limit-audio-seconds')),
    audioSecondsRemaining: num(get('x-ratelimit-remaining-audio-seconds')),
    retryAfterSec: num(get('retry-after')),
  };
}

function state(model) {
  if (!models.has(model)) models.set(model, { model, headers: null, seenAt: null, loggedDay: null });
  return models.get(model);
}

/** Store the latest headers for a model; log its limits once per day. */
export function recordHeaders(model, headers) {
  const h = parseRateHeaders(headers);
  if (h.requestsPerDay == null && h.tokensPerMinute == null && h.audioSecondsPerHour == null) return;
  const s = state(model);
  s.headers = h;
  s.seenAt = now();
  if (s.loggedDay !== dayStr()) {
    s.loggedDay = dayStr();
    logger.info(
      { model, requestsPerDay: h.requestsPerDay, tokensPerMinute: h.tokensPerMinute, audioSecondsPerHour: h.audioSecondsPerHour },
      'groq limits reported by headers',
    );
  }
}

/** Count what one response actually used (tokens for LLMs, billed audio seconds for Whisper). */
export async function recordUsage(model, { tokens = 0, audioSeconds = 0 } = {}) {
  if (tokens > 0) await store.incrBy(key(model, 'tokens'), tokens, DAY_MS + 3600_000);
  if (audioSeconds > 0) await store.incrBy(key(model, 'audio'), audioSeconds, DAY_MS + 3600_000);
  await store.incrBy(key(model, 'requests'), 1, DAY_MS + 3600_000);
}

const isStt = (model) => /whisper/i.test(model);

/**
 * How much of today's quota this model has used, from whichever source is tighter.
 * @returns {Promise<{ model, kind, requests: {used, limit, frac, source}, tokens?: {...}, audio?: {...},
 *   usedFrac: number, binding: string, exhausted: boolean, threshold: number }>}
 */
export async function quotaStatus(model, { threshold = config.groq.budgetFraction } = {}) {
  const s = state(model);
  const h = s.headers || {};
  const localReq = await store.get(key(model, 'requests'));
  // Requests/day: Groq's own counter (headers) is authoritative; local count until we have one.
  const reqLimit = (isStt(model) ? config.groq.sttRequestBudget : config.groq.llmRequestBudget) || h.requestsPerDay || null;
  const reqUsed = h.requestsPerDay != null && h.requestsRemaining != null ? h.requestsPerDay - h.requestsRemaining : localReq;
  const out = { model, kind: isStt(model) ? 'stt' : 'llm', threshold, headers: s.headers, headersSeenAt: s.seenAt };
  out.requests = { used: reqUsed, limit: reqLimit, frac: reqLimit ? reqUsed / reqLimit : 0, source: h.requestsPerDay != null ? 'headers' : 'local' };
  const parts = [['requests', out.requests.frac]];
  if (isStt(model)) {
    const used = await store.get(key(model, 'audio'));
    const limit = config.groq.sttAudioSecondsPerDay;
    out.audio = { used: Math.round(used), limit, frac: limit ? used / limit : 0, source: 'local' };
    parts.push(['audio_seconds_per_day', out.audio.frac]);
  } else {
    const used = await store.get(key(model, 'tokens'));
    const limit = config.groq.tokensPerDay;
    out.tokens = { used, limit, frac: limit ? used / limit : 0, source: 'local' };
    parts.push(['tokens_per_day', out.tokens.frac]);
  }
  const [binding, usedFrac] = parts.sort((a, b) => b[1] - a[1])[0];
  return { ...out, usedFrac, binding, exhausted: usedFrac >= threshold };
}

/** Snapshot of every model seen, plus the configured live/eval/stt models (admin page). */
export async function quotaSnapshot() {
  const names = new Set([config.groq.llmModel, config.groq.evalModel, config.groq.sttModel, ...models.keys()]);
  const out = [];
  for (const m of names) out.push(await quotaStatus(m));
  return { day: dayStr(), threshold: config.groq.budgetFraction, models: out };
}

/** True when the live demo can start another call: live LLM and Whisper both under budget. */
export async function liveBudgetOk() {
  const [llm, stt] = await Promise.all([quotaStatus(config.groq.llmModel), quotaStatus(config.groq.sttModel)]);
  return { ok: !llm.exhausted && !stt.exhausted, llm, stt };
}

/**
 * On startup and then once a day: one 1-token request to the live model, only to read the
 * limits from its headers and log them (Whisper's are logged on its first real request,
 * because every Whisper request is billed as at least 10 s of audio).
 */
export function startLimitLogging(probe) {
  if (!config.groq.apiKey || process.env.NODE_ENV === 'test') return null;
  const run = () => probe().catch((err) => logger.warn({ err: err.message }, 'groq limit probe failed'));
  run();
  const t = setInterval(run, DAILY_LOG_MS);
  t.unref?.();
  return t;
}
