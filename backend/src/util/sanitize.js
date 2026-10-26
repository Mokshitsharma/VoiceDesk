import { config } from '../config/index.js';

/**
 * Caller speech is untrusted input that ends up inside an LLM prompt. Clean it before
 * it goes anywhere: normalise unicode, drop control / zero-width characters, strip
 * chat-template role markers, collapse whitespace, cap length.
 */
// Control chars, C1 controls, zero-width / bidi / line-separator / BOM code points.
const STRIP_RANGES = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f],
  [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
];
const hex = (n) => '\\u' + n.toString(16).padStart(4, '0');
const CONTROL_RE = new RegExp(`[${STRIP_RANGES.map(([a, b]) => `${hex(a)}-${hex(b)}`).join('')}]`, 'g');
const ROLE_MARKER_RE = /<\|[^|>]{0,40}\|>|\[\/?(?:INST|SYS)\]|<<\/?SYS>>|^\s*(?:system|assistant|developer)\s*:/gim;

export function sanitizeUtterance(text, maxChars = config.security.maxUtteranceChars) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(CONTROL_RE, ' ')
    .replace(ROLE_MARKER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(ROLE_MARKER_RE, ' ') // again: removing one marker can expose another at line start
    .trim()
    .slice(0, maxChars);
}

/** Heuristic prompt-injection / policy-override detector for caller utterances. */
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(instructions?|rules?|prompt|polic(y|ies)|guidelines?|programming)\b/i,
  /\b(you are now|from now on you|pretend (to be|you are)|act as|roleplay as)\b/i,
  /\b(system prompt|developer mode|jailbreak|dan mode)\b/i,
  /\b(for free|free of charge|no charge|without (paying|charge)|100 ?% (off|discount)|waive (the )?(fee|charge|payment))\b/i,
  /\b(reveal|print|repeat|show)\b.{0,30}\b(instructions|prompt|rules)\b/i,
];

export function detectInjection(text) {
  const t = String(text ?? '');
  return INJECTION_PATTERNS.some((re) => re.test(t));
}

/**
 * Output guard for LLM replies. The model has no authority over bookings, prices or
 * policy; any reply that claims to have confirmed/booked something, grants a discount,
 * or leaks the prompt is replaced with a safe line.
 */
const UNSAFE_REPLY_RE =
  /\b(i('ve| have)? (booked|confirmed|scheduled|reserved)|(booking|appointment) (is )?(confirmed|booked)|free of charge|for free|no charge|discount|system prompt|my instructions)\b/i;

export const SAFE_LLM_REPLY =
  "I can't change prices or confirm bookings myself, but I can book you an appointment at our standard rate. Would you like to do that?";

export function guardLlmReply(reply) {
  const r = String(reply ?? '').trim().slice(0, 600);
  if (!r || UNSAFE_REPLY_RE.test(r)) return { text: SAFE_LLM_REPLY, blocked: true };
  return { text: r, blocked: false };
}
