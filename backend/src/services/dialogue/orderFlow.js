import { unitLabelsFor } from '../negotiation/units.js';
import { fmtPrice } from '../negotiation/guard.js';

/**
 * Booking an agreed order: after a price is accepted the agent asks for the caller's name and
 * 10-digit mobile number (unless it has them), reads the order back, and books it on "yes".
 * Fixed wording in all three languages; no LLM. A spoken number cannot be verified (no OTP).
 *
 * Stages: null (nothing pending) -> 'contact' (asking for name / number) -> 'confirm'
 * (read back, waiting for yes / no) -> 'booked'. 'held': the caller changed or added an item, which
 * is being quoted; agreeing to it (start) reads the whole order back again.
 */

const YES_RE = /^\W*(?:(?:please )?(?:book|confirm) it|please book|go ahead|that(?:'s| is) (?:right|correct|fine)|all (?:right|correct|good)|alright|perfect|yup|agreed|sounds good|haan|haa|han|ha|hanji|haanji|ji|yes|yeah|yep|sure|ok|okay|theek|thik|sahi|correct|right|pakka|confirm|kar do|kardo|हाँ|हां|हा|जी|ठीक|सही|पक्का)(?:[\s,.!]|$)/i;
const NO_RE = /^\W*(?:nahi|nahin|nai|na|no|nope|galat|wrong|नहीं|ना|गलत)(?:[\s,.!]|$)/i;
const CANCEL_RE = /\bcancel\b|\bforget (?:it|the order|everything)\b|\bdo not want\b|rehne do|rahne do|nahi chahiye|nahin chahiye|don'?t want|order mat|mat karo|कैंसल|रहने दो|नहीं चाहिए/i;
const MAX_ASKS = 3;

const T = {
  askBoth: {
    hinglish: 'Order book karne ke liye apna naam aur 10 digit mobile number bataiye.',
    hi: 'ऑर्डर बुक करने के लिए अपना नाम और 10 अंकों का मोबाइल नंबर बताइए।',
    en: 'To book this order, please tell me your name and 10-digit mobile number.',
  },
  askPhone: {
    hinglish: 'Apna 10 digit mobile number bataiye.',
    hi: 'अपना 10 अंकों का मोबाइल नंबर बताइए।',
    en: 'Please tell me your 10-digit mobile number.',
  },
  askName: { hinglish: 'Aur aapka naam?', hi: 'और आपका नाम?', en: 'And your name?' },
  askAgain: {
    hinglish: 'Order pakka karoon? Haan ya na?',
    hi: 'ऑर्डर पक्का करूँ? हाँ या ना?',
    en: 'Shall I book the order? Yes or no?',
  },
  fix: {
    hinglish: "Theek hai. Naam ya number galat hai to sahi bataiye; order nahi chahiye to 'cancel' boliye.",
    hi: "ठीक है। नाम या नंबर गलत है तो सही बताइए; ऑर्डर नहीं चाहिए तो 'कैंसल' बोलिए।",
    en: "Okay, what should I change? If the name or number is wrong, tell me the right one. You can also change the quantity or take an item out; say 'cancel' if you don't want the order.",
  },
  cancelled: {
    hinglish: 'Theek hai, order cancel kar diya. Aur kuch chahiye?',
    hi: 'ठीक है, ऑर्डर कैंसल कर दिया। और कुछ चाहिए?',
    en: 'Okay, the order is cancelled. Anything else?',
  },
  gaveUp: {
    hinglish: 'Number ke bina order book nahi ho sakta. Jab chahein phir call kijiye.',
    hi: 'नंबर के बिना ऑर्डर बुक नहीं हो सकता। जब चाहें फिर कॉल कीजिए।',
    en: "I can't book the order without a mobile number. Call again whenever you like.",
  },
};

const money = (v) => Math.round(v).toLocaleString('en-IN');
/** "3 pieces", "2 pouches", "50 kg". */
export const unitCount = (qty, unit) => (unit === 'kg' || Number(qty) === 1 || !unit ? unit : `${unit}${/(?:ch|sh|s|x)$/.test(unit) ? 'es' : 's'}`);
/** "9 8 2 6 5 4 3 2 1 0": the browser's voice reads it digit by digit, not as a large number. */
const spaced = (phone) => phone.split('').join(' ');

function readBack(order, customer, lang) {
  const items = order.items.map((it) => {
    const u = unitLabelsFor(it)[lang] || it.unit || '';
    if (lang === 'en') return `${Number(it.qty).toLocaleString('en-IN')} ${unitCount(it.qty, u)} of ${it.productName} at ₹${fmtPrice(it.price)} per ${u}`;
    if (lang === 'hi') return `${it.productName}, ${it.qty} ${u}, ₹${fmtPrice(it.price)} प्रति ${u}`;
    return `${it.productName}, ${it.qty} ${u}, ₹${fmtPrice(it.price)} per ${u}`;
  });
  const num = spaced(customer.phone);
  if (lang === 'en' && order.addTo) {
    const added = items.slice(order.priorCount);
    return `To confirm, adding ${added.join('; ')} to your open order. It now has ${items.length} items, new total ₹${money(order.total)}. Name ${customer.name}, number ${num}. Shall I book it? Yes or no?`;
  }
  if (lang === 'en') {
    return `To confirm: ${items.join('; ')}. Total ₹${money(order.total)}. Name ${customer.name}, number ${num}. Shall I book the order? Yes or no?`;
  }
  if (lang === 'hi') {
    return `पुष्टि कर दूँ: ${items.join('; ')}। कुल ₹${money(order.total)}। नाम ${customer.name}, नंबर ${num}। ऑर्डर पक्का करूँ? हाँ या ना?`;
  }
  return `Confirm kar doon: ${items.join('; ')}. Total ₹${money(order.total)}. Naam ${customer.name}, number ${num}. Order pakka karoon? Haan ya na?`;
}

function booked(customer, lang) {
  const n = customer.name;
  if (lang === 'en') return `Your order is booked. Thank you, ${n}! The shop will call you on this number.`;
  if (lang === 'hi') return `आपका ऑर्डर बुक हो गया। धन्यवाद ${n} जी! दुकान आपको इसी नंबर पर कॉल करेगी।`;
  return `Aapka order book ho gaya. Shukriya ${n} ji! Shop aapko isi number par call karegi.`;
}

/** A bare answer to "your name?": one or two words, no digits, not a yes / no. */
export function bareName(text) {
  const t = String(text).trim().replace(/[.!?,।]+$/u, '');
  if (!t || /\d/.test(t) || YES_RE.test(t) || NO_RE.test(t)) return null;
  const words = t.split(/\s+/);
  if (words.length > 2 || words.some((w) => !/^[\p{L}\p{M}]{2,20}$/u.test(w))) return null;
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

export class OrderFlow {
  constructor() {
    this.stage = null;
    this.asks = 0;
    this.lastAsk = null;
    this.order = null; // { items: [{ sku, productName, unit, unitLabels, qty, price }], total }
    this.booked = null; // the booked order, for the call record
  }

  get active() {
    return this.stage === 'contact' || this.stage === 'confirm';
  }

  /**
   * After a deal closes: the next line the agent says (ask for contact, or read back).
   * @param {Array<object>} closedDeals rows from NegotiationEngine#deals() with outcome 'closed'
   */
  start(closedDeals, customer, lang, base = null) {
    const items = closedDeals.map((d) => ({ sku: d.sku, productName: d.productName, unit: d.unit, unitLabels: d.unitLabels, qty: d.qty, price: d.finalPrice }));
    if (!items.length) return null;
    // Memory: adding to the caller's open order. The read-back and total cover the whole order.
    const prior = base?.items?.length ? base.items.map((it) => ({ ...it, unitLabels: unitLabelsFor(it) })) : [];
    const all = [...prior, ...items];
    this.order = {
      items: all,
      total: all.reduce((s, it) => s + it.qty * it.price, 0),
      ...(prior.length ? { addTo: String(base._id), newItems: items, priorCount: prior.length } : {}),
    };
    this.asks = 0;
    return this.#next(customer, lang);
  }

  /**
   * One caller turn while an order is pending. Returns { text, intent } to say, or null when
   * the turn is about something else (another product, a new offer): the normal flow answers it.
   * @param {{ phone: string|null, name: string|null, sku: string|null, offer: number|null }} parsed
   */
  handle(text, parsed, customer, lang) {
    // Another item, or another quantity of the agreed one: the shop quotes that first. Until it is
    // settled a "yes" is about the new quote, so the read-back on hold must not be booked by it.
    const line = this.order?.items.find((it) => it.sku === (parsed.sku ?? this.order.items.at(-1).sku));
    const same = !!line && !parsed.ambiguous && parsed.offer == null && (parsed.qty == null || parsed.qty === line.qty);
    if (!parsed.phone && (parsed.sku || parsed.ambiguous || parsed.offer != null || parsed.qty != null) && !(same && this.stage === 'confirm' && YES_RE.test(text)) && !(line && parsed.sku && CANCEL_RE.test(text))) {
      this.stage = 'held';
      return null;
    }
    if (CANCEL_RE.test(text)) {
      this.stage = null;
      return { text: T.cancelled[lang], intent: 'order_cancelled' };
    }
    const name = parsed.name || (this.lastAsk === 'name' || this.lastAsk === 'both' ? bareName(text) : null);
    if (parsed.phone || name) {
      if (parsed.phone) customer.phone = parsed.phone;
      if (name) customer.name = name;
      return this.#next(customer, lang);
    }

    if (this.stage === 'confirm') {
      if (YES_RE.test(text)) {
        this.stage = 'booked';
        this.booked = { ...this.order, name: customer.name, phone: customer.phone };
        return { text: booked(customer, lang), intent: 'order_booked' };
      }
      if (NO_RE.test(text)) {
        this.stage = 'contact';
        this.lastAsk = null;
        return { text: T.fix[lang], intent: 'order_fix' };
      }
      return { text: T.askAgain[lang], intent: 'order_confirm' };
    }
    if (this.stage === 'contact' && customer.phone && customer.name) return this.#next(customer, lang);
    return this.#ask(customer, lang);
  }

  #next(customer, lang) {
    if (customer.phone && customer.name) {
      this.stage = 'confirm';
      this.lastAsk = null;
      return { text: readBack(this.order, customer, lang), intent: 'order_confirm' };
    }
    this.stage = 'contact';
    return this.#ask(customer, lang);
  }

  #ask(customer, lang) {
    this.asks += 1;
    if (this.asks > MAX_ASKS) {
      this.stage = null;
      return { text: T.gaveUp[lang], intent: 'order_no_contact' };
    }
    this.lastAsk = !customer.phone && !customer.name ? 'both' : customer.phone ? 'name' : 'phone';
    const key = { both: 'askBoth', name: 'askName', phone: 'askPhone' }[this.lastAsk];
    return { text: T[key][lang], intent: 'order_contact' };
  }
}
