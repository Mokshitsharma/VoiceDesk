import { checkSlot, createBooking, tzOf, BookingValidationError } from './bookingService.js';
import { parseSlot, formatSlot } from './dates.js';

const CANCEL_RE = /\b(cancel|never ?mind|forget it|stop|not anymore)\b/i;
const YES_RE = /\b(yes|yeah|yep|yup|correct|confirm|sounds good|that works|go ahead)\b/i;
const NO_RE = /\b(no|nope|not|different|change|another)\b/i;
const NAME_PREFIX_RE = /^(?:my name is|this is|it'?s|i'?m|i am|name'?s)\s+/i;
const LEADING_FILLER_RE = /^(?:(?:uh+|um+|hmm+|ah|er|well|so|okay|ok|yeah|sure)[,.]?\s+)+/i;
const PHONE_RE = /(\+?\d[\d\s().-]{5,}\d)/;
const FILLER_WORDS = new Set(['uh', 'um', 'umm', 'uhh', 'hmm', 'ah', 'er', 'well', 'so', 'like', 'actually']);

export function extractName(text) {
  const t = text
    .trim()
    .replace(LEADING_FILLER_RE, '')
    .replace(NAME_PREFIX_RE, '').replace(/[.,!?]+$/, '');
  if (!t || t.length > 60 || !/[a-zA-Z]/.test(t)) return null;
  const words = t
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{M}'-]/gu, ''))
    .filter((w) => w && !FILLER_WORDS.has(w.toLowerCase()));
  if (words.length === 0) return null;
  return words
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

export function extractPhone(text) {
  const match = text.match(PHONE_RE);
  if (!match) return null;
  const digits = match[1].replace(/[^\d+]/g, '');
  const digitCount = digits.replace('+', '').length;
  return digitCount >= 7 && digitCount <= 15 ? digits : null;
}

const SLOT_REPROMPT = {
  no_date: 'Sorry, I didn\'t catch a day and time — could you say something like "tomorrow at 3pm"?',
  no_time: 'What time on that day would suit you?',
  past: "That time has already passed — what's a future day and time that works?",
};

/**
 * Multi-turn appointment booking sub-flow (spec §6.4): collects name -> phone
 * -> a day/time that's within business hours and free, then confirms and
 * persists it. Driven from CallHandler while `convo.booking.active` is true —
 * see conversationState.js for why that's tracked separately from `state`.
 *
 * Purely deterministic: no LLM output ever reaches createBooking().
 */
export class BookingFlow {
  constructor(clientId, clientConfig, { now = () => new Date() } = {}) {
    this.clientId = clientId;
    this.clientConfig = clientConfig;
    this.now = now;
  }

  /** @returns {Promise<{ text: string, intent: string, booking?: object }>} */
  async handle(text, convo) {
    const trimmed = (text || '').trim();
    const b = convo.booking;
    const tz = tzOf(this.clientConfig);

    if (!trimmed) {
      return { text: "Sorry, I didn't catch that — could you repeat it?", intent: 'book_continue' };
    }

    if (CANCEL_RE.test(trimmed)) {
      Object.assign(b, { active: false, name: null, phone: null, slotTime: null });
      return {
        text: "No problem, I've dropped that booking. Is there anything else I can help with?",
        intent: 'book_cancelled',
      };
    }

    if (!b.name) {
      const name = extractName(trimmed);
      if (!name) return { text: 'Sorry, what name should I put the booking under?', intent: 'book_continue' };
      b.name = name;
      return { text: `Thanks, ${name}. What's the best phone number to reach you at?`, intent: 'book_continue' };
    }

    if (!b.phone) {
      const phone = extractPhone(trimmed);
      if (!phone) {
        return {
          text: "I didn't catch a phone number — could you say it again, digit by digit if that's easier?",
          intent: 'book_continue',
        };
      }
      b.phone = phone;
      return { text: 'Great, and what day and time would you like to come in?', intent: 'book_continue' };
    }

    if (!b.slotTime) {
      const parsed = parseSlot(trimmed, { now: this.now(), timezone: tz });
      if (!parsed.ok) return { text: SLOT_REPROMPT[parsed.reason], intent: 'book_continue' };
      const when = parsed.date;
      const { available, reason } = await checkSlot(this.clientId, when, this.clientConfig);
      if (!available) {
        return {
          text: `That time isn't available (${reason}). Could you try another day or time?`,
          intent: 'book_continue',
        };
      }
      b.slotTime = when;
      return {
        text: `${formatSlot(when, tz)} works. Should I confirm the booking for ${b.name}?`,
        intent: 'book_continue',
      };
    }

    if (YES_RE.test(trimmed)) {
      let booking;
      try {
        booking = await createBooking(
          {
            clientId: this.clientId,
            callSessionId: null,
            customerName: b.name,
            customerPhone: b.phone,
            slotTime: b.slotTime,
          },
          this.clientConfig,
          this.now(),
        );
      } catch (err) {
        if (!(err instanceof BookingValidationError)) throw err;
        b.slotTime = null;
        return {
          text: `Sorry, I couldn't book that (${err.reason}). What other day and time would work?`,
          intent: 'book_continue',
        };
      }
      const when = formatSlot(b.slotTime, tz);
      Object.assign(b, { active: false, name: null, phone: null, slotTime: null });
      return { text: `You're all set — see you ${when}. Anything else I can help with?`, intent: 'book_confirmed', booking };
    }

    if (NO_RE.test(trimmed)) {
      b.slotTime = null;
      return { text: 'No problem — what day and time would work better?', intent: 'book_continue' };
    }

    return { text: 'Sorry, should I go ahead and confirm that booking — yes or no?', intent: 'book_continue' };
  }
}
