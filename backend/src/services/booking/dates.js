import * as chrono from 'chrono-node';

/**
 * Time-zone aware date handling for bookings. All "business local time" logic uses the
 * client's IANA time zone (default Asia/Kolkata), never the server's own TZ — a container
 * on UTC would otherwise shift every Indian booking by 5h30.
 */

const partsCache = new Map();
function formatter(tz) {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts of `date` in `tz`. */
export function localParts(date, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(date).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday],
  };
}

/** UTC offset (minutes, east positive) of `tz` at instant `date`. */
export function tzOffsetMinutes(date, tz) {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/**
 * Parses a caller's spoken day/time.
 * @returns {{ ok: true, date: Date } | { ok: false, reason: 'no_date'|'no_time'|'past' }}
 */
export function parseSlot(text, { now = new Date(), timezone = 'Asia/Kolkata' } = {}) {
  const offset = tzOffsetMinutes(now, timezone);
  // India (and most non-US zones) say 10/11 for 10 November: use the day-first parser.
  const parser = timezone.startsWith('America/') ? chrono.en : chrono.en.GB;
  const results = parser.parse(String(text || ''), { instant: now, timezone: offset }, { forwardDate: true });
  if (!results.length) return { ok: false, reason: 'no_date' };
  const r = results[0];
  // "Tuesday" alone is ambiguous: chrono silently fills 12:00. Ask for a time instead.
  if (!r.start.isCertain('hour')) return { ok: false, reason: 'no_time' };
  const date = r.start.date();
  if (date.getTime() <= now.getTime()) return { ok: false, reason: 'past' };
  return { ok: true, date };
}

function parseHM(hm) {
  const [h, m] = String(hm).split(':').map(Number);
  return { h: h || 0, m: m || 0 };
}

/** Is `date` inside the business's open days + hours, in the business's time zone? */
export function isWithinBusinessHours(date, businessHours, timezone = 'Asia/Kolkata') {
  const bh = businessHours || {};
  const days = bh.days || [1, 2, 3, 4, 5];
  const p = localParts(date, timezone);
  if (!days.includes(p.weekday)) return false;
  const open = parseHM(bh.open || '09:00');
  const close = parseHM(bh.close || '18:00');
  const mins = p.hour * 60 + p.minute;
  return mins >= open.h * 60 + open.m && mins < close.h * 60 + close.m;
}

export function formatSlot(date, timezone = 'Asia/Kolkata') {
  return date.toLocaleString('en-US', {
    timeZone: timezone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
