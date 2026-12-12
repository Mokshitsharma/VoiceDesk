import { config } from '../../config/index.js';
import { recordHeaders, parseRateHeaders } from './quota.js';

export const GROQ_BASE = 'https://api.groq.com/openai/v1';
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
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 * @returns {Promise<Response>} a 2xx response (body unread)
 */
export async function groqPost(path, { model, json, form, signal, timeoutMs = config.groq.timeoutMs, fetchImpl = globalThis.fetch, sleep = defaultSleep }) {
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
      if (attempt === 0 && retry != null && retry <= MAX_RETRY_WAIT_SEC && !signal?.aborted) {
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
