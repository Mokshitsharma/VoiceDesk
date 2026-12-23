import { Agent, fetch as undiciFetch } from 'undici';
import { config } from '../../config/index.js';
import { recordHeaders, parseRateHeaders } from './quota.js';

export const GROQ_BASE = 'https://api.groq.com/openai/v1';

// One keep-alive pool for every Groq request. Node's default drops an idle connection after
// 4 s, shorter than a caller's sentence, so each turn would pay for a new TLS handshake.
const agent = new Agent({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 120_000, connections: 8 });
const pooledFetch = (url, opts) => undiciFetch(url, { ...opts, dispatcher: agent });

/**
 * Opens (or refreshes) the pooled connection to Groq before the first real request of a call.
 * GET /models carries no rate-limit headers and uses no tokens, so it does not touch the
 * daily request or token budget (checked 13 Dec 2026). Never throws.
 */
export async function prewarmGroq({ fetchImpl = pooledFetch } = {}) {
  if (!config.groq.apiKey) return null;
  const t0 = performance.now();
  try {
    const res = await fetchImpl(`${GROQ_BASE}/models`, { headers: { Authorization: `Bearer ${config.groq.apiKey}` }, signal: AbortSignal.timeout(3000) });
    await res.arrayBuffer().catch(() => {});
    // The connection is open either way; a non-2xx (bad key) still means Groq is not usable.
    return res.ok ? Math.round(performance.now() - t0) : null;
  } catch {
    return null;
  }
}
// Waits longer than this are not worth holding a live caller for: give up and say "busy".
const MAX_RETRY_WAIT_SEC = 8;

export class GroqRateLimitError extends Error {
  constructor(model, retryAfterSec) {
    super(`groq 429 for ${model}${retryAfterSec != null ? ` (retry after ${retryAfterSec}s)` : ''}`);
    this.code = 'RATE_LIMITED';
    this.retryAfterSec = retryAfterSec;
  }
}

export class GroqBudgetError extends Error {
  constructor(model, binding) {
    super(`daily budget for ${model} used up (${binding})`);
    this.code = 'BUDGET_EXHAUSTED';
  }
}

/**
 * POST to Groq with the API key, record the rate-limit headers, and on a 429 honour
 * retry-after once (if it is short), then throw GroqRateLimitError.
 * @param {string} path e.g. '/chat/completions'
 * @param {{ model: string, json?: object, form?: FormData, signal?: AbortSignal, timeoutMs?: number,
 *   maxWaitSec?: number, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 * @returns {Promise<Response>} a 2xx response (body unread)
 */
export async function groqPost(path, { model, json, form, signal, timeoutMs = config.groq.timeoutMs, fetchImpl = pooledFetch, sleep = defaultSleep, maxWaitSec = MAX_RETRY_WAIT_SEC }) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${GROQ_BASE}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.groq.apiKey}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
        body: json ? JSON.stringify(json) : form,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    recordHeaders(model, res.headers);
    if (res.status === 429) {
      const retry = parseRateHeaders(res.headers).retryAfterSec;
      await res.text().catch(() => '');
      if (attempt === 0 && retry != null && retry <= maxWaitSec && !signal?.aborted) {
        await sleep(retry * 1000);
        continue;
      }
      throw new GroqRateLimitError(model, retry);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`groq ${res.status}: ${body.slice(0, 200)}`);
    }
    return res;
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
