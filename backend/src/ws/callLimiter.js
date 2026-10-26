import { config } from '../config/index.js';

const WINDOW_MS = 60_000;

/**
 * Caps concurrent + per-minute call volume on /call/connect. Each call opens
 * a paid STT websocket and makes paid per-turn TTS/LLM calls (spec audit §5).
 * Three independent dimensions:
 *   - global:    hard ceiling regardless of who's calling
 *   - per-IP:    defense-in-depth against raw abuse from one source
 *   - per-client: the primary cap now that every call is authenticated to
 *                 exactly one business (spec §3) — a leaked/shared key can
 *                 only ever hold this many calls open at once
 *
 * In-memory / single-instance by design, matching the rest of this project's
 * scope. The exported functions are async on purpose, even though today's
 * implementation is synchronous — every call site already `await`s them, so
 * swapping this module's internals for Redis (INCR/EXPIRE + a sorted set for
 * the per-minute window) later needs no changes anywhere else.
 */
let globalActive = 0;
const perIp = new Map(); // ip -> { active: number, timestamps: number[] }
const perClient = new Map(); // clientId -> active: number

function bucketFor(ip) {
  let b = perIp.get(ip);
  if (!b) {
    b = { active: 0, timestamps: [] };
    perIp.set(ip, b);
  }
  return b;
}

/** @returns {Promise<{ ok: true } | { ok: false, reason: string }>} */
export async function tryAcquireCallSlot(ip, clientId) {
  const b = bucketFor(ip);
  const now = Date.now();
  b.timestamps = b.timestamps.filter((t) => now - t < WINDOW_MS);
  const clientActive = perClient.get(clientId) || 0;

  if (globalActive >= config.limits.maxConcurrentCalls) {
    return { ok: false, reason: 'server is at capacity — try again shortly' };
  }
  if (b.active >= config.limits.maxConcurrentCallsPerIp) {
    return { ok: false, reason: 'too many concurrent calls from this connection' };
  }
  if (b.timestamps.length >= config.limits.maxCallsPerIpPerMinute) {
    return { ok: false, reason: 'too many calls — please wait a moment' };
  }
  if (clientActive >= config.limits.maxConcurrentCallsPerClient) {
    return { ok: false, reason: 'this business already has the maximum number of calls in progress' };
  }

  globalActive++;
  b.active++;
  b.timestamps.push(now);
  perClient.set(clientId, clientActive + 1);
  return { ok: true };
}

export async function releaseCallSlot(ip, clientId) {
  globalActive = Math.max(0, globalActive - 1);
  const b = perIp.get(ip);
  if (b) b.active = Math.max(0, b.active - 1);

  const clientActive = perClient.get(clientId) || 0;
  if (clientActive <= 1) perClient.delete(clientId);
  else perClient.set(clientId, clientActive - 1);
}

/** Current global concurrent call count (metrics). */
export function activeCalls() {
  return globalActive;
}

/** Test helper: forget all counters. */
export function resetCallLimiter() {
  globalActive = 0;
  perIp.clear();
  perClient.clear();
}

/** Current concurrent call count for one client — exposed for tests. */
export function activeCallsForClient(clientId) {
  return perClient.get(clientId) || 0;
}

// Periodic sweep so `perIp` doesn't grow forever with one entry per distinct
// IP that's ever connected — timestamps are otherwise only pruned lazily,
// on that same IP's next call attempt, which may never come.
setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of perIp) {
    b.timestamps = b.timestamps.filter((t) => now - t < WINDOW_MS);
    if (b.active === 0 && b.timestamps.length === 0) perIp.delete(ip);
  }
}, WINDOW_MS).unref();
