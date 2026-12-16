import { parseNumbers, normalizeForNumbers } from './numbers.js';
import { unitWordsFor } from './units.js';

/**
 * Rule-based reading of one buyer turn: which product, how many, what price the buyer
 * offered, and what they want (accept / reject / push for less / ask the rate).
 * No LLM here; DialogueManager calls the LLM extractor only when `needsFallback` is true.
 */

const NEGATION_RE = /\b(nahi|nahin|nai|not|mat|no)\b|नहीं|नही|मत/i;
const ACCEPT_RE =
  /\b(theek hai|thik hai|theek h|thik h|thik he|done|deal|pakka|pakki|chalega|chalo theek|ok|okay|fine|confirm|bhej do|bhijwa do|le lunga|le leta|le lenge|de do|dedo|haan ji|ha ji|han ji|yes|agreed|sure|book kar|order kar)\b|ठीक है|पक्का|चलेगा|डन|भेज दो|ले लूंगा|दे दो|हाँ जी|हां जी/i;
const REJECT_RE =
  /rehne do|rahne do|\bchhodo\b|\bchodo\b|nahi chahiye|nahin chahiye|nahi lena|nahin lena|not interested|no thanks|leave it|forget it|kahin aur|kahi aur|\bbye\b|cancel|nahi lunga|nahin lunga|रहने दो|नहीं चाहिए|छोड़ो|नहीं लेना/i;
const PUSH_RE =
  /kam karo|kam kar|kam kijiye|kam kariye|thoda kam|kuch kam|\bkam\b|zyada|jyada|mehenga|mehnga|mahenga|mehanga|costly|expensive|too much|too high|discount|best (price|rate)|last (price|rate)|final (price|rate)|lowest|reduce|\bless\b|cheaper|sasta|कम|महंगा|ज़्यादा|ज्यादा|सस्ता/i;
const ASK_RE =
  /kitne|kitna|kitni|kya rate|\brate\b|\bprice\b|\bbhav\b|\bbhaav\b|\bdaam\b|\bcost\b|how much|kya chal raha|quote|कितने|कितना|भाव|रेट|दाम/i;
const WANT_RE = /\b(chahiye|chaiye|chahie|chaahiye|dena|dijiye|bhejna|want|need|order)\b|चाहिए|दीजिए|देना/i;

/**
 * Weight maths for products sold by the kg: how many kg one of each spoken unit is. A bag /
 * bori / sack is the product's own pack size (`packKg`). "50 tons" is 50,000 kg; "₹2,250 per
 * bag" of a 25 kg bag is ₹90 per kg.
 */
const KG_PER = {
  kg: 1, kgs: 1, kilo: 1, kilos: 1, kilogram: 1, kilograms: 1, किलो: 1,
  quintal: 100, quintals: 100, क्विंटल: 100,
  ton: 1000, tons: 1000, tonne: 1000, tonnes: 1000, टन: 1000,
  gram: 0.001, grams: 0.001, gm: 0.001, gms: 0.001, g: 0.001,
};
const PACK_WORDS = new Set(['bag', 'bags', 'bori', 'boriya', 'boriyan', 'bora', 'बोरी', 'sack', 'sacks', 'katta', 'katte']);
const isKgProduct = (p) => String(p?.unit || '').toLowerCase() === 'kg';
/** kg in one of the unit word right after a number ("50 tons", "2250 per bag"), or null. */
function kgPerUnitAfter(normText, end, product) {
  const m = normText.slice(end).match(/^\s*(?:(?:per|a|an|each|ka|ki|ke|\/)\s+)?([\p{L}\p{M}]+)/u);
  const w = m?.[1];
  if (!w) return null;
  if (w in KG_PER) return KG_PER[w];
  if (PACK_WORDS.has(w) && product?.packKg > 0) return product.packKg;
  return null;
}

/** Indian mobile number, spoken with or without spaces / +91. */
export function extractPhone(text) {
  const digits = String(text ?? '').replace(/[०-९]/g, (d) => String('०१२३४५६७८९'.indexOf(d)));
  const compact = digits.replace(/(\d)[\s-]+(?=\d)/g, '$1');
  const m = compact.match(/(?:\+?91)?([6-9]\d{9})(?!\d)/);
  return m ? m[1] : spokenPhone(digits);
}

// Digits said one by one ("nau aath do ...", "nine eight two ...", "नौ आठ दो ...").
const DIGIT_WORDS = new Map(
  Object.entries({
    0: 'zero shunya shoonya sunya शून्य ज़ीरो जीरो',
    1: 'one ek एक',
    2: 'two do दो',
    3: 'three teen tin तीन',
    4: 'four char chaar चार',
    5: 'five paanch panch पांच पाँच',
    6: 'six chhe chhah che छह छः छे',
    7: 'seven saat sat सात',
    8: 'eight aath ath आठ',
    9: 'nine nau नौ',
  }).flatMap(([d, words]) => words.split(' ').map((w) => [w, d])),
);

/** A 10-digit mobile number spoken as digits and digit words. Null if there is none. */
function spokenPhone(text) {
  let run = '';
  for (const tok of String(text).toLowerCase().split(/[^\p{L}\p{M}\d]+/u)) {
    const d = /^\d+$/.test(tok) ? tok : DIGIT_WORDS.get(tok);
    if (d != null) {
      run += d;
      const m = run.match(/(?:91)?([6-9]\d{9})$/);
      if (m) return m[1];
    } else if (tok) run = '';
  }
  return null;
}

const NAME_PATTERNS = [
  /\b(?:mera naam|my name is|naam hai|naam)\s+([a-z\p{sc=Deva}]{2,20})(?:\s+([a-z\p{sc=Deva}]{2,20}))?/iu,
  // "I am X" only opening a sentence, and never "I am leaving / going / not / fine ...".
  /(?:^|[.!?,]\s*|\b(?:hello|hi|namaste)\s+)(?:this is|i am|i'm|it's)\s+([a-z]{2,20})(?:\s+(?:here|speaking|from))?/iu,
  /\b(?:main|mai|mein|hum)\s+([a-z\p{sc=Deva}]{2,20})\s+(?:bol raha|bol rahi|bol rahe|baat kar)/iu,
  /\b([a-z\p{sc=Deva}]{2,20})\s+(?:bol raha|bol rahi|bol rahe|here|speaking)\b/iu,
  /मेरा नाम\s+(\p{sc=Deva}{2,20})/u,
];
const NOT_NAMES = new Set([
  'hai', 'hoon', 'hu', 'bhai', 'ji', 'sir', 'main', 'mai', 'mein', 'hum', 'ek', 'kya', 'yeh', 'woh',
  // English words that follow "I am / it's" but are not names
  'not', 'so', 'very', 'just', 'also', 'fine', 'ok', 'okay', 'good', 'sure', 'ready', 'here', 'sorry', 'done', 'interested',
  'the', 'a', 'an', 'too', 'only', 'from', 'calling', 'asking', 'looking', 'leaving', 'going', 'buying', 'telling', 'saying',
  'expensive', 'costly', 'cheap', 'fair', 'final', 'last', 'enough', 'busy', 'serious', 'happy', 'unhappy',
]);

/** A name the caller gave ("mera naam Ramesh hai", "Ramesh bol raha hoon", "this is Priya"). */
export function extractName(text) {
  const s = String(text ?? '');
  for (const re of NAME_PATTERNS) {
    const m = s.match(re);
    if (m && !NOT_NAMES.has(m[1].toLowerCase()) && !/ing$/i.test(m[1])) {
      const first = m[1];
      const second = m[2] && !NOT_NAMES.has(m[2].toLowerCase()) && !/^(hai|h|he)$/i.test(m[2]) ? m[2] : '';
      return [first, second].filter(Boolean).map(cap).join(' ');
    }
  }
  return null;
}
const cap = (w) => (/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const termRe = (term) =>
  /^[\x20-\x7e]+$/.test(term) ? new RegExp(`(^|[^a-z0-9])${escapeRe(term)}(?=$|[^a-z0-9])`, 'i') : new RegExp(escapeRe(term), 'i');

/**
 * Product mentioned in the text: longest matching name/alias wins. Returns { sku, index, end,
 * candidates } or null. `candidates` lists every product the winning word fits (its name or
 * an alias contains that word): "chawal" fits both "Basmati Chawal" and "Kolam Chawal". A
 * second word that fits only one of them ("kolam chawal") settles it.
 */
export function matchProduct(text, products) {
  const t = String(text ?? '').toLowerCase();
  const list = products || [];
  const matches = [];
  for (const p of list) {
    for (const term of [p.name, ...(p.aliases || [])]) {
      const term_ = String(term || '').trim().toLowerCase();
      if (term_.length < 2) continue;
      const m = t.match(termRe(term_));
      if (m) matches.push({ sku: p.sku, term: term_, len: term_.length, index: m.index, end: m.index + m[0].length });
    }
  }
  if (!matches.length) return null;
  const fits = (term) => {
    const re = termRe(term);
    return list.filter((p) => [p.name, ...(p.aliases || [])].some((x) => re.test(String(x || '').toLowerCase()))).map((p) => p.sku);
  };
  const best = matches.reduce((a, b) => (b.len > a.len ? b : a));
  const fitting = new Set([best.sku, ...fits(best.term)]);
  const candidates = list.map((p) => p.sku).filter((sku) => fitting.has(sku)); // catalog order
  if (candidates.length === 1) return { sku: best.sku, index: best.index, end: best.end, candidates };
  // A word that names only one of the candidates decides it.
  const deciding = matches.filter((m) => candidates.includes(m.sku) && fits(m.term).length === 1);
  const skus = [...new Set(deciding.map((m) => m.sku))];
  if (skus.length === 1) {
    const own = matches.filter((m) => m.sku === skus[0]).reduce((a, b) => (b.len > a.len ? b : a));
    return { sku: skus[0], index: own.index, end: own.end, candidates: [skus[0]] };
  }
  return { sku: best.sku, index: best.index, end: best.end, candidates };
}

/**
 * @param {string} text  sanitized caller utterance
 * @param {object[]} products  Client.config.products
 * @param {{ activeSku?: string|null, lastOffer?: number|null, qty?: number|null }} [ctx]
 *   negotiation context: product under discussion and our last quoted per-unit price
 * @returns {{ sku: string|null, ambiguous: string[]|null, qty: number|null, offer: number|null, intent: 'accept'|'reject'|'push'|'ask'|null,
 *   phone: string|null, name: string|null, hasNumbers: boolean, needsFallback: boolean }}
 */
export function parseBuyerTurn(text, products, ctx = {}) {
  const phone = extractPhone(text);
  // Remove the phone number before reading prices, or it would read as one huge number.
  const clean = phone ? String(text).replace(/(?:\+?91)?[\s-]*[6-9](?:[\s-]*\d){9}/, ' ') : String(text);
  const match = matchProduct(clean, products);
  // A word that fits several products ("chawal") means the one being bargained over, if it
  // is one of them; otherwise it is ambiguous and the agent asks which.
  let sku = match?.sku ?? null;
  let ambiguous = null;
  if (match && match.candidates.length > 1) {
    if (ctx.activeSku && match.candidates.includes(ctx.activeSku)) sku = ctx.activeSku;
    else {
      ambiguous = match.candidates.slice(0, 3);
      sku = null;
    }
  }
  const product = (products || []).find((p) => p.sku === (sku || ambiguous?.[0] || ctx.activeSku));
  const unitWords = product?.unit ? unitWordsFor(product) : [];
  // The product's own name may carry numbers ("43 inch", "50 kg"): they are not a quantity or price.
  const forNumbers = match && /\d/.test(clean.slice(match.index, match.end)) ? `${clean.slice(0, match.index)} ${clean.slice(match.end)}` : clean;
  const nums = parseNumbers(forNumbers, { unitWords, englishOnly: !!ctx.englishOnly });
  const byKg = isKgProduct(product);
  const normText = byKg ? normalizeForNumbers(forNumbers) : '';

  let qty = null;
  let offer = null;
  let qtySaid = null; // the caller's own number and unit ("50 tons"), which the reply may repeat
  const reference = ctx.lastOffer || product?.sellingPrice || null;
  for (const n of nums) {
    let role = n.role;
    if (role === 'unknown') {
      const after = clean.slice(n.end, n.end + 20);
      if (WANT_RE.test(after.split(/\s+/).slice(0, 2).join(' '))) role = 'qty';
      else if (reference && n.value >= reference * 0.3 && n.value <= reference * 3) role = 'price';
      else if (reference && n.value < reference * 0.3) role = 'qty';
      else if (reference && n.value > reference * 3 && (qty || ctx.qty)) role = 'price'; // a total for the lot
      else role = n.value >= 100 ? 'price' : 'qty';
    }
    // Sold by the kg: quantities in tons, quintals, grams or bags become kg; a price per bag,
    // per quintal or per ton becomes a price per kg.
    const kgPer = byKg ? kgPerUnitAfter(normText, n.end, product) : null;
    if (kgPer != null && role === 'qty') {
      const kg = Math.max(1, Math.round(n.value * kgPer));
      if (qty == null && kg <= 10_000_000) {
        qty = kg;
        if (kgPer !== 1) qtySaid = n.value;
      }
      continue;
    }
    if (kgPer != null && kgPer !== 1 && role === 'price' && offer == null && n.value > 0) {
      offer = Math.round((n.value / kgPer) * 100) / 100;
      continue;
    }
    if (role === 'qty' && qty == null && Number.isInteger(n.value) && n.value > 0 && n.value <= 100000) qty = n.value;
    else if (role === 'price' && offer == null && n.value > 0) offer = n.value;
  }
  // A total for the whole lot ("50 bori ka 23000") -> per-unit offer.
  const lotQty = qty || ctx.qty;
  if (offer != null && lotQty > 1 && reference && offer > reference * 3) offer = Math.round((offer / lotQty) * 100) / 100;

  const negated = NEGATION_RE.test(clean);
  let intent = null;
  if (REJECT_RE.test(clean)) intent = 'reject';
  else if (offer != null) intent = 'push';
  else if (PUSH_RE.test(clean)) intent = 'push';
  else if (ACCEPT_RE.test(clean) && !negated) intent = 'accept';
  else if (ASK_RE.test(clean) || (sku && !qty) || (sku && qty)) intent = 'ask';
  else if (negated) intent = 'push';

  const name = extractName(clean);
  const hasNumbers = nums.length > 0;
  // Fallback to the LLM extractor only when rules could not tell what the buyer means:
  // a price/quantity with no product in play, or words with no product and no intent.
  const noProduct = !sku && !ambiguous && !ctx.activeSku;
  const needsFallback = (noProduct && hasNumbers) || (noProduct && !intent && !name && !phone && /[\p{L}]{3,}/u.test(clean));

  return { sku, ambiguous, qty, offer, intent, phone, name, hasNumbers, needsFallback, qtySaid };
}
