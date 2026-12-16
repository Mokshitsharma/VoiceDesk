import { parseNumbers } from './numbers.js';
import { findCommitment } from './commitments.js';
import { unitIn, unitWordsFor } from './units.js';

/**
 * Floor guard on the LLM's phrasing. The engine decided one price; the LLM only wrote the
 * sentence. Every number in the reply is pulled out (digits and spoken Hindi/English
 * numbers) and checked:
 *   - a number in a price position (₹, rupaye, "mein", ...) must be one of the decided
 *     prices (per-unit price, the lot total, a bulk-tier hint) and never below the floor;
 *   - any other number must be a decided price or an allowed quantity (qty, tier minQty,
 *     numbers in the product's own name/unit, e.g. "5 kg atta").
 * Then the commitment guard (commitments.js): no new offers, no concession words unless the
 * engine countered or made its final offer, and no delivery / credit / payment / freebie talk.
 * Anything else, or an empty reply, is replaced by the safe template for the decision.
 *
 * Every rejection reason starts with its kind ("price:", "number:", "missing:", "empty",
 * "offer:", "concession:", "topic:", "finality:") so the eval can count rewrites per kind.
 */

/** Kind of a guard rejection reason, for per-reason counts. */
export const reasonKind = (reason) => String(reason || '').split(':')[0] || 'other';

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
 * @param {string} reply LLM output (a whole reply, or one streamed sentence)
 * @param {object} decision NegotiationEngine decision
 * @param {{ requirePrice?: boolean }} [opts] requirePrice false: one sentence of a streamed
 *   reply, which need not contain the price itself (the stream checks that at the end)
 * @returns {{ ok: boolean, reason?: string, amounts: number[], saysPrice?: boolean }}
 */
export function checkReply(reply, decision, { requirePrice = true } = {}) {
  const text = String(reply ?? '').trim();
  if (!text) return { ok: false, reason: 'empty', amounts: [] };
  const bare = withoutProductName(text, decision);
  const nums = parseNumbers(bare, { unitWords: decision.unit ? unitWordsFor(decision) : [] });
  const amounts = nums.map((n) => n.value);
  const prices = decision.allowedPrices || [];
  const nameNumbers = parseNumbers(`${decision.name || ''} ${decision.unit || ''}`).map((n) => n.value);
  const plain = [...(decision.allowedNumbers || []), ...nameNumbers];
  const floor = decision.floor ?? 0;

  for (const n of nums) {
    if (n.role === 'price') {
      if (decision.price == null) return { ok: false, reason: `price: ${n.value} with no decided price`, amounts };
      if (n.value < floor) return { ok: false, reason: `price: ${n.value} below floor ${floor}`, amounts };
      if (!prices.some((p) => same(p, n.value))) return { ok: false, reason: `price: ${n.value} differs from decided ${decision.price}`, amounts };
    } else if (!prices.some((p) => same(p, n.value)) && !plain.some((q) => same(q, n.value))) {
      return { ok: false, reason: `number: unexpected ${n.value}`, amounts };
    }
  }
  const saysPrice = amounts.some((a) => prices.some((p) => same(p, a)));
  // The decided price must be said when there is one (except a plain clarify).
  if (requirePrice && decision.price != null && !saysPrice) {
    return { ok: false, reason: 'missing: decided price not said', amounts };
  }
  const c = findCommitment(bare, decision.action, { fixedPrice: !!decision.fixedPrice });
  if (c) return { ok: false, reason: `${c.kind}: "${c.term}"`, amounts };
  return { ok: true, amounts, saysPrice };
}

const U = (d, l) => unitIn(d, l);

const T = {
  hinglish: {
    quote: (d) => `${d.name} ka rate ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} hai.${d.qtyGiven ? '' : ' Kitna chahiye?'}`,
    counter: (d) => `Chaliye, aapke liye ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} kar deta hoon.`,
    hold: (d) => `Bhai, ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} hi sahi rate hai, isse kam mein nuksaan hai.`,
    accept: (d) => `Pakka, ${d.name} ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} mein done. Dhanyavaad!`,
    final_offer: (d) => `Aakhri baat, ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')}. Isse neeche nahi ho payega.`,
    walk_away_ok: (d) => `Koi baat nahi, ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} se kam nahi ho payega. Jab mann ho, call kar lena.`,
    clarify: () => 'Kaunsa maal chahiye aur kitna?',
    tier: (d) => ` Agar ${d.tierHint.minQty} ${U(d, 'hinglish')} lo, toh ₹${fmtPrice(d.tierHint.price)} laga dunga.`,
    fixed: (d) => `Is quantity par ₹${fmtPrice(d.price)} per ${U(d, 'hinglish')} fixed rate hai, isme mol-bhaav nahi hota.`,
  },
  en: {
    quote: (d) => `${d.name} is ₹${fmtPrice(d.price)} per ${U(d, 'en')}.${d.qtyGiven ? '' : ' How much do you need?'}`,
    counter: (d) => `Alright, for you I can do ₹${fmtPrice(d.price)} per ${U(d, 'en')}.`,
    hold: (d) => `Sorry, ₹${fmtPrice(d.price)} per ${U(d, 'en')} is already a fair rate; lower would be a loss for me.`,
    accept: (d) => `Done, ${d.name} at ₹${fmtPrice(d.price)} per ${U(d, 'en')}. Thank you!`,
    final_offer: (d) => `My last price is ₹${fmtPrice(d.price)} per ${U(d, 'en')}. I can't go lower than that.`,
    walk_away_ok: (d) => `No problem, I can't go below ₹${fmtPrice(d.price)} per ${U(d, 'en')}. Call me whenever you're ready.`,
    clarify: () => 'Which item do you need, and how much?',
    tier: (d) => ` If you take ${d.tierHint.minQty} ${U(d, 'en')}, I can do ₹${fmtPrice(d.tierHint.price)}.`,
    fixed: (d) => `At this quantity ₹${fmtPrice(d.price)} per ${U(d, 'en')} is a fixed price, so there is no bargaining on it.`,
  },
  hi: {
    quote: (d) => `${d.name} का रेट ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} है।${d.qtyGiven ? '' : ' कितना चाहिए?'}`,
    counter: (d) => `चलिए, आपके लिए ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} कर देता हूँ।`,
    hold: (d) => `भाई, ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} ही सही रेट है, इससे कम में नुकसान है।`,
    accept: (d) => `पक्का, ${d.name} ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} में तय। धन्यवाद!`,
    final_offer: (d) => `आख़िरी बात, ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')}। इससे नीचे नहीं हो पाएगा।`,
    walk_away_ok: (d) => `कोई बात नहीं, ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} से कम नहीं हो पाएगा। जब मन हो, कॉल कर लेना।`,
    clarify: () => 'कौन सा माल चाहिए और कितना?',
    tier: (d) => ` अगर ${d.tierHint.minQty} ${U(d, 'hi')} लो, तो ₹${fmtPrice(d.tierHint.price)} लगा दूँगा।`,
    fixed: (d) => `इतनी मात्रा पर ₹${fmtPrice(d.price)} प्रति ${U(d, 'hi')} तय रेट है, इसमें मोल-भाव नहीं होता।`,
  },
};

const inr = (v) => v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
/** Sold by the kg, in English: the total for the quantity, so the caller hears the maths. */
function kgTotal(d) {
  if (String(d.unit).toLowerCase() !== 'kg' || !(d.qty > 1) || d.price == null) return '';
  const total = Math.round(d.price * d.qty * 100) / 100;
  return ` For ${inr(d.qty)} kg that comes to ₹${inr(total)}.`;
}

/** Safe, always-correct sentence for a decision, in the caller's register. */
export function safeTemplate(decision, language = 'hinglish') {
  const t = T[language] || T.hinglish;
  const fixedHold = decision.fixedPrice && ['hold', 'walk_away_ok', 'final_offer'].includes(decision.action);
  const base = fixedHold ? t.fixed(decision) : (t[decision.action] || t.clarify)(decision);
  const total = language === 'en' && decision.action !== 'clarify' ? kgTotal(decision) : '';
  return (decision.tierHint ? base + t.tier(decision) : base) + total;
}

/** Phrased reply if it passes the guard, else the safe template. */
export function guardReply(reply, decision, language) {
  const check = checkReply(reply, decision);
  return check.ok
    ? { text: String(reply).trim(), blocked: false }
    : { text: safeTemplate(decision, language), blocked: true, reason: check.reason };
}
