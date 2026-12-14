import { config } from '../config/index.js';
import { MemoryCounterStore } from '../util/counterStore.js';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
// Below this many seconds left today, a new demo call is not worth starting.
const MIN_CALL_SECONDS = 15;

let store = new MemoryCounterStore();
let now = () => Date.now();

/** Swap the counter store (Redis in production, memory in tests) and the clock (tests). */
export function configureDemoLimiter({ store: s, now: n } = {}) {
  if (s) store = s;
  if (n) now = n;
}

const dayKey = () => `demo:voice-sec:${new Date(now()).toISOString().slice(0, 10)}`;
const hourKey = (ip) => `demo:ip:${ip}:${Math.floor(now() / HOUR_MS)}`;
const ipDayKey = (ip) => `demo:ip-day:${ip}:${new Date(now()).toISOString().slice(0, 10)}`;

/** Seconds of voice still available today under DAILY_VOICE_MINUTES_CAP. */
export async function demoSecondsLeft() {
  const used = await store.get(dayKey());
  return Math.max(0, config.demo.dailyVoiceMinutesCap * 60 - used);
}

/**
 * Admission for a public demo call. Checks, in order: daily voice budget, concurrent calls
 * (global, every call counts), calls per IP per hour (callers without a profile), calls per IP
 * per day (everyone: new profiles with made-up numbers cannot get round it). On success the call's maximum length
 * is reserved from today's budget up front, so concurrent calls can never overshoot the cap;
 * releaseDemoCall() gives back the unused part.
 * @param {string} ip
 * @param {number} activeCalls current live calls on this server
 * @param {{ perAccount?: boolean }} [opts] perAccount: the caller has a profile, whose own daily
 *   limit applies instead of the per-network hourly one (many people share one mobile IP);
 *   the looser per-network daily cap still applies
 * @returns {Promise<{ ok: true, maxCallSeconds: number, reservedSec: number, day: string }
 *   | { ok: false, reason: string, code: 'daily_limit'|'busy'|'ip_limit' }>}
 */
export async function admitDemoCall(ip, activeCalls, { perAccount = false } = {}) {
  const left = await demoSecondsLeft();
  if (left < MIN_CALL_SECONDS) return { ok: false, code: 'daily_limit', reason: 'demo limit reached for today' };
  if (activeCalls >= config.demo.maxConcurrentCalls) return { ok: false, code: 'busy', reason: 'demo line is busy, try again in a minute' };
  const hourly = perAccount ? 0 : await store.get(hourKey(ip));
  if (hourly >= config.demo.callsPerIpPerHour) return { ok: false, code: 'ip_limit', reason: 'too many demo calls from your network this hour' };
  const daily = await store.get(ipDayKey(ip));
  if (daily >= config.demo.callsPerIpPerDay) return { ok: false, code: 'ip_limit', reason: 'too many demo calls from your network today' };

  const maxCallSeconds = Math.min(config.demo.maxCallSeconds, left);
  const day = dayKey();
  if (!perAccount) await store.incrBy(hourKey(ip), 1, HOUR_MS);
  await store.incrBy(ipDayKey(ip), 1, DAY_MS + HOUR_MS);
  await store.incrBy(day, maxCallSeconds, DAY_MS + HOUR_MS);
  return { ok: true, maxCallSeconds, reservedSec: maxCallSeconds, day };
}

/** Call ended after `durationSec`: refund the unused part of its reservation. */
export async function releaseDemoCall(admission, durationSec) {
  if (!admission?.ok) return;
  const used = Math.min(admission.reservedSec, Math.max(0, Math.ceil(durationSec)));
  const refund = admission.reservedSec - used;
  if (refund > 0) await store.incrBy(admission.day, -refund, DAY_MS + HOUR_MS);
}

/** Test helper. */
export function resetDemoLimiter() {
  store = new MemoryCounterStore();
  now = () => Date.now();
}
