/**
 * PII redaction for logs and stored transcripts. Card-like digit runs (13-19 digits,
 * spaces/dashes allowed) are redacted before phone-like runs (7-15 digits) so a card
 * number is never half-labelled as a phone. Emails are redacted too.
 */
const CARD_RE = /\b(?:\d[ -]?){12,18}\d\b/g;
const PHONE_RE = /(?<![A-Za-z0-9])(?:\+?\d[\d\s().-]{5,}\d)(?![A-Za-z0-9])/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const digitCount = (s) => s.replace(/\D/g, '').length;

export function redactPii(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(EMAIL_RE, '[EMAIL]')
    .replace(CARD_RE, (m) => (digitCount(m) >= 13 ? '[CARD]' : m))
    .replace(PHONE_RE, (m) => {
      const n = digitCount(m);
      return n >= 7 && n <= 15 ? '[PHONE]' : m;
    });
}

/** Deep-redacts string values in a plain object/array (used by the logger). */
export function redactDeep(value, depth = 0) {
  if (depth > 6) return value;
  if (typeof value === 'string') return redactPii(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === 'object' && value.constructor === Object) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1);
    return out;
  }
  return value;
}
