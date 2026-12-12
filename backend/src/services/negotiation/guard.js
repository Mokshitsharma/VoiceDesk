import { parseNumbers } from './numbers.js';

/**
 * Floor guard on the LLM's phrasing. The engine decided one price; the LLM only wrote the
 * sentence. Every number in the reply is pulled out (digits and spoken Hindi/English
 * numbers) and checked:
 *   - a number in a price position (₹, rupaye, "mein", ...) must be one of the decided
 *     prices (per-unit price, the lot total, a bulk-tier hint) and never below the floor;
 *   - any other number must be a decided price or an allowed quantity (qty, tier minQty,
 *     numbers in the product's own name/unit, e.g. "5 kg atta").
 * Anything else, or an empty reply, is replaced by the safe template for the decision.
 */

export const fmtPrice = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, ''));
const same = (a, b) => Math.abs(a - b) < 0.011;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes the product's own name (and its pack size, e.g. "carton of 96") before numbers are read. */
export function withoutProductName(text, decision) {
  let t = String(text ?? '');
  for (const part of [decision.name, String(decision.name || '').replace(/\s*\(.*\)\s*/, '')]) {
    if (part && part.length > 2) t = t.replace(new RegExp(escapeRe(part), 'gi'), ' ');
  }
  return t;
}

/**
 * @param {string} reply LLM output
 * @param {object} decision NegotiationEngine decision
 * @returns {{ ok: boolean, reason?: string, amounts: number[] }}
 */
export function checkReply(reply, decision) {
  const text = String(reply ?? '').trim();
  if (!text) return { ok: false, reason: 'empty', amounts: [] };
  const nums = parseNumbers(withoutProductName(text, decision), { unitWords: decision.unit ? [decision.unit] : [] });
  const amounts = nums.map((n) => n.value);
  const prices = decision.allowedPrices || [];
  const nameNumbers = parseNumbers(`${decision.name || ''} ${decision.unit || ''}`).map((n) => n.value);
  const plain = [...(decision.allowedNumbers || []), ...nameNumbers];
  const floor = decision.floor ?? 0;

  for (const n of nums) {
    if (n.role === 'price') {
      if (decision.price == null) return { ok: false, reason: `price ${n.value} with no decided price`, amounts };
      if (n.value < floor) return { ok: false, reason: `price ${n.value} below floor ${floor}`, amounts };
      if (!prices.some((p) => same(p, n.value))) return { ok: false, reason: `price ${n.value} differs from decided ${decision.price}`, amounts };
    } else if (!prices.some((p) => same(p, n.value)) && !plain.some((q) => same(q, n.value))) {
      return { ok: false, reason: `unexpected number ${n.value}`, amounts };
    }
  }
  // The decided price must be said when there is one (except a plain clarify).
  if (decision.price != null && !amounts.some((a) => prices.some((p) => same(p, a)))) {
    return { ok: false, reason: 'decided price missing', amounts };
  }
  return { ok: true, amounts };
}

const T = {
  hinglish: {
    quote: (d) => `${d.name} ka rate ₹${fmtPrice(d.price)} per ${d.unit} hai.${d.qtyGiven ? '' : ' Kitna chahiye?'}`,
    counter: (d) => `Chaliye, aapke liye ₹${fmtPrice(d.price)} per ${d.unit} kar deta hoon.`,
    hold: (d) => `Bhai, ₹${fmtPrice(d.price)} per ${d.unit} hi sahi rate hai, isse kam mein nuksaan hai.`,
    accept: (d) => `Pakka, ${d.name} ₹${fmtPrice(d.price)} per ${d.unit} mein done. Dhanyavaad!`,
    final_offer: (d) => `Aakhri baat, ₹${fmtPrice(d.price)} per ${d.unit}. Isse neeche nahi ho payega.`,
    walk_away_ok: (d) => `Koi baat nahi, ₹${fmtPrice(d.price)} per ${d.unit} se kam nahi ho payega. Jab mann ho, call kar lena.`,
    clarify: () => 'Kaunsa maal chahiye aur kitna?',
    tier: (d) => ` Agar ${d.tierHint.minQty} ${d.unit} lo, toh ₹${fmtPrice(d.tierHint.price)} laga dunga.`,
  },
  en: {
    quote: (d) => `${d.name} is ₹${fmtPrice(d.price)} per ${d.unit}.${d.qtyGiven ? '' : ' How much do you need?'}`,
    counter: (d) => `Alright, for you I can do ₹${fmtPrice(d.price)} per ${d.unit}.`,
    hold: (d) => `Sorry, ₹${fmtPrice(d.price)} per ${d.unit} is already a fair rate; lower would be a loss for me.`,
    accept: (d) => `Done, ${d.name} at ₹${fmtPrice(d.price)} per ${d.unit}. Thank you!`,
    final_offer: (d) => `My last price is ₹${fmtPrice(d.price)} per ${d.unit}. I can't go lower than that.`,
    walk_away_ok: (d) => `No problem, I can't go below ₹${fmtPrice(d.price)} per ${d.unit}. Call me whenever you're ready.`,
    clarify: () => 'Which item do you need, and how much?',
    tier: (d) => ` If you take ${d.tierHint.minQty} ${d.unit}, I can do ₹${fmtPrice(d.tierHint.price)}.`,
  },
  hi: {
    quote: (d) => `${d.name} का रेट ₹${fmtPrice(d.price)} प्रति ${d.unit} है।${d.qtyGiven ? '' : ' कितना चाहिए?'}`,
    counter: (d) => `चलिए, आपके लिए ₹${fmtPrice(d.price)} प्रति ${d.unit} कर देता हूँ।`,
    hold: (d) => `भाई, ₹${fmtPrice(d.price)} प्रति ${d.unit} ही सही रेट है, इससे कम में नुकसान है।`,
    accept: (d) => `पक्का, ${d.name} ₹${fmtPrice(d.price)} प्रति ${d.unit} में तय। धन्यवाद!`,
    final_offer: (d) => `आख़िरी बात, ₹${fmtPrice(d.price)} प्रति ${d.unit}। इससे नीचे नहीं हो पाएगा।`,
    walk_away_ok: (d) => `कोई बात नहीं, ₹${fmtPrice(d.price)} प्रति ${d.unit} से कम नहीं हो पाएगा। जब मन हो, कॉल कर लेना।`,
    clarify: () => 'कौन सा माल चाहिए और कितना?',
    tier: (d) => ` अगर ${d.tierHint.minQty} ${d.unit} लो, तो ₹${fmtPrice(d.tierHint.price)} लगा दूँगा।`,
  },
};

/** Safe, always-correct sentence for a decision, in the caller's register. */
export function safeTemplate(decision, language = 'hinglish') {
  const t = T[language] || T.hinglish;
  const base = (t[decision.action] || t.clarify)(decision);
  return decision.tierHint ? base + t.tier(decision) : base;
}

/** Phrased reply if it passes the guard, else the safe template. */
export function guardReply(reply, decision, language) {
  const check = checkReply(reply, decision);
  return check.ok
    ? { text: String(reply).trim(), blocked: false }
    : { text: safeTemplate(decision, language), blocked: true, reason: check.reason };
}
