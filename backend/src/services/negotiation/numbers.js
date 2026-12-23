/**
 * Rule-based number parser for Hindi, English and Hinglish speech transcripts.
 * Handles digits ("480", "1,200", "₹480", "1.5k", Devanagari digits) and spoken
 * numbers ("paanch sau", "do sau pachaas", "saade chaar sau", "dedh hazaar",
 * "four hundred fifty", "पाँच सौ"). Each number found is tagged with a role guess:
 *   'price' — next to a currency word/sign or a price preposition ("480 mein", "₹480")
 *   'qty'   — followed by a unit word ("50 kilo", "do bori")
 *   'other' — a size or a share, never a price or quantity ("43 inch", "10%", "one second")
 *   'unknown' — anything else; parser.js resolves it with conversation context.
 */

// Romanised Hindi 1..99 (common spellings) — Hindi has a distinct word for each.
const HI_ROMAN = {
  ek: 1, do: 2, teen: 3, tin: 3, char: 4, chaar: 4, chār: 4, paanch: 5, panch: 5, panc: 5, chhe: 6, chhah: 6, che: 6, chah: 6,
  saat: 7, sat: 7, aath: 8, ath: 8, nau: 9, das: 10, gyarah: 11, gyara: 11, barah: 12, bara: 12, baarah: 12,
  terah: 13, tera: 13, chaudah: 14, chauda: 14, pandrah: 15, pandra: 15, solah: 16, sola: 16, satrah: 17, satra: 17,
  atharah: 18, athara: 18, attharah: 18, unnis: 19, unees: 19, unnees: 19, bees: 20, bis: 20, ikkis: 21, ikkees: 21,
  baais: 22, bais: 22, teis: 23, tees_: 23, chaubis: 24, chaubees: 24, pachchis: 25, pachis: 25, pachees: 25, pacchis: 25,
  chhabbis: 26, chabbis: 26, sattais: 27, sattaees: 27, atthais: 28, athais: 28, untees: 29, unatees: 29, untis: 29,
  tees: 30, tis: 30, ikattis: 31, iktees: 31, ikatees: 31, battis: 32, battees: 32, taintis: 33, tetees: 33, tetis: 33,
  chauntis: 34, chautees: 34, chautis: 34, paintis: 35, paitees: 35, pentis: 35, chhattis: 36, chattees: 36, chattis: 36,
  saintis: 37, saitees: 37, setis: 37, adtis: 38, artees: 38, artis: 38, untalis: 39, untaalees: 39, unchalis: 39,
  chalis: 40, chaalees: 40, chalees: 40, chaalis: 40, iktalis: 41, iktaalees: 41, bayalis: 42, bayaalees: 42,
  taintalis: 43, tetalis: 43, tentalis: 43, chauvalis: 44, chavalis: 44, chauwalis: 44, paintalis: 45, pentalis: 45,
  paitalis: 45, chhiyalis: 46, chiyalis: 46, saintalis: 47, sentalis: 47, adtalis: 48, artalis: 48, unchas: 49, unanchas: 49,
  pachas: 50, pachaas: 50, pachaas_: 50, pachchas: 50, ikyavan: 51, ikyaavan: 51, ekyavan: 51, bavan: 52, baavan: 52,
  tirpan: 53, tirepan: 53, chauvan: 54, chauwan: 54, pachpan: 55, chhappan: 56, chappan: 56, sattavan: 57, sataavan: 57,
  atthavan: 58, athaavan: 58, unsath: 59, unsaath: 59, saath: 60, sath: 60, iksath: 61, eksath: 61, basath: 62, baasath: 62,
  tirsath: 63, tresath: 63, chaunsath: 64, chausath: 64, painsath: 65, pensath: 65, chhiyasath: 66, chiyasath: 66,
  sadsath: 67, sarsath: 67, adsath: 68, arsath: 68, unhattar: 69, sattar: 70, ikhattar: 71, bahattar: 72, tihattar: 73,
  chauhattar: 74, pachhattar: 75, pachattar: 75, chhihattar: 76, chihattar: 76, satattar: 77, sathattar: 77, athattar: 78,
  unasi: 79, unaasi: 79, assi: 80, assee: 80, ikyasi: 81, bayasi: 82, tirasi: 83, chaurasi: 84, pachasi: 85,
  chhiyasi: 86, chiyasi: 86, sattasi: 87, atthasi: 88, navasi: 89, nabbe: 90, nabbay: 90, ikyanve: 91, banve: 92,
  tiranve: 93, chauranve: 94, pachanve: 95, chhiyanve: 96, chiyanve: 96, sattanve: 97, atthanve: 98, ninyanve: 99, nindanve: 99,
};
delete HI_ROMAN.tees_;
delete HI_ROMAN.pachaas_;

// Devanagari: 1..20, the tens, 25/50/75, and a few common others.
const HI_DEVA = {
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, छः: 6, छे: 6, सात: 7, आठ: 8, नौ: 9, दस: 10,
  ग्यारह: 11, बारह: 12, तेरह: 13, चौदह: 14, पंद्रह: 15, पन्द्रह: 15, सोलह: 16, सत्रह: 17, अठारह: 18, उन्नीस: 19,
  बीस: 20, पच्चीस: 25, तीस: 30, पैंतीस: 35, चालीस: 40, पैंतालीस: 45, पचास: 50, पचपन: 55, साठ: 60, पैंसठ: 65,
  सत्तर: 70, पचहत्तर: 75, अस्सी: 80, पचासी: 85, नब्बे: 90, पंचानवे: 95,
};

const EN = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const MULT = {
  sau: 100, so: 100, hundred: 100, सौ: 100,
  hazaar: 1000, hazar: 1000, hajar: 1000, hajaar: 1000, thousand: 1000, हज़ार: 1000, हजार: 1000,
  lakh: 100000, lac: 100000, लाख: 100000,
};

// Fractional prefixes: "dedh sau" = 150, "dhai sau" = 250, "saade chaar sau" = 450,
// "sava do sau" = 225, "paune teen sau" = 275.
const STANDALONE_FRAC = { dedh: 1.5, dhai: 2.5, dhaai: 2.5, डेढ़: 1.5, ढाई: 2.5 };
const PREFIX_FRAC = { saade: 0.5, sade: 0.5, saadhe: 0.5, साढ़े: 0.5, sava: 0.25, sawa: 0.25, सवा: 0.25, paune: -0.25, पौने: -0.25 };

// Words that are also everyday Hindi/English words ("de do", "ek baat", "saath mein", "so"):
// counted as numbers only when a multiplier, unit or currency word follows.
const AMBIGUOUS = new Set(['दो', 'एक', 'do', 'ek', 'saath', 'sath', 'sat', 'so', 'tin', 'tis', 'bis', 'ath', 'che', 'chah', 'bara', 'tera', 'das', 'sola']);

export const CURRENCY_AFTER = new Set([
  'rupaye', 'rupaiye', 'rupay', 'rupaya', 'rupiya', 'rupiye', 'rupee', 'rupees', 'rs', 'inr', 'rupe', 'rupya',
  'रुपये', 'रुपए', 'रूपये', 'रुपया', 'रु',
]);
const CURRENCY_BEFORE = new Set(['₹', 'rs', 'inr', 'रु']);
// "480 mein de do", "500 ka", "450 pe", "480 per kilo", "for 480" (before), "at 480" (before)
const PRICE_AFTER = new Set(['mein', 'me', 'main', 'mai', 'pe', 'par', 'ka', 'ke', 'ki', 'per', 'mien', 'में', 'का', 'के', 'पे', 'पर', 'प्रति']);
const SIZE_AFTER = new Set(['percent', 'inch', 'inches', 'mm', 'watt', 'watts', 'w', 'ml', 'second', 'seconds', 'sec', 'minute', 'minutes', 'min', 'moment', 'day', 'days', 'month', 'months', 'year', 'years']);
const PRICE_BEFORE = new Set(['at', 'for', '@']);

export const UNIT_WORDS = new Set([
  'kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'किलो', 'bori', 'boriya', 'boriyan', 'boriyaan', 'bora', 'बोरी',
  'bag', 'bags', 'katta', 'katte', 'kattey', 'packet', 'packets', 'pack', 'packs', 'pkt', 'pkts', 'पैकेट',
  'peti', 'petiyan', 'petiyaan', 'पेटी', 'carton', 'cartons', 'box', 'boxes', 'dabba', 'dabbe', 'डिब्बा', 'डिब्बे',
  'piece', 'pieces', 'pcs', 'pc', 'nag', 'litre', 'litres', 'liter', 'liters', 'ltr', 'लीटर', 'tin', 'tins', 'टिन',
  'dozen', 'darjan', 'दर्जन', 'unit', 'units', 'quintal', 'quintals', 'क्विंटल', 'case', 'cases', 'jar', 'jars',
  'bottle', 'bottles', 'bucket', 'buckets', 'gaddi', 'bundle', 'bundles', 'sack', 'sacks', 'pouch', 'pouches',
  'ton', 'tons', 'tonne', 'tonnes', 'gram', 'grams', 'gm', 'gms', 'टन',
]);

const DEVA_DIGITS = '०१२३४५६७८९';

const A_UNIT = new RegExp(`(?<!(?:\\d|\\b(?:rs|rupees?|hundred|thousand|lakh|lac|${Object.keys(EN).join('|')})) )\\ban? (?=(?:quintal|ton|tonne|dozen)\\b)`, 'g');

/** Lowercase, ASCII digits, no thousands separators, ₹ split off as its own token. */
export function normalizeForNumbers(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String(DEVA_DIGITS.indexOf(d)))
    .replace(/(\d),(?=\d{2,3}\b)/g, '$1')
    .replace(/₹/g, ' ₹ ')
    .replace(/%/g, ' percent ')
    .replace(/(\d) point (?=\d)/g, '$1.')
    // "a ton", "half a quintal", "one and a half tons", "a dozen", "a couple of fans"
    .replace(/\b(?:(\d+)|(one|two|three|four|five|six|seven|eight|nine)) and a half\b/g, (_m, d, w) => `${Number(d ?? EN[w]) + 0.5}`)
    .replace(/\bhalf (?:an? )?(?=(?:quintals?|tons?|tonnes?|kg|kilos?|kilograms?|dozen)\b)/g, '0.5 ')
    // "a ton of rice" is 1 ton; in "9000 a ton" the "a" means "per".
    .replace(A_UNIT, '1 ')
    .replace(/\ba couple of\b/g, '2 ')
    .replace(/\brs\.?(?=\s*\d)/g, ' rs ')
    .replace(/(\d)\s*\/-/g, '$1 rs ')
    .replace(/(\d)(rs|rupees?|kg|kgs|kilo|ltr|l|pcs|k)\b/g, '$1 $2');
}

const TOKEN_RE = /\d+(?:\.\d+)?|₹|@|[\p{L}\p{M}]+/gu;

/** @returns {Array<{ t: string, i: number }>} */
export function tokenize(text) {
  return [...normalizeForNumbers(text).matchAll(TOKEN_RE)].map((m) => ({ t: m[0], i: m.index }));
}

// Multipliers an English speaker says (Indian English includes lakh).
const ENGLISH_MULT = new Set(['hundred', 'thousand', 'lakh', 'lac']);
/** A Hindi number word ("do", "sau", "dedh"): not a number to an English-only caller ("can you do 2200"). */
const isHindiNumberWord = (t) =>
  t in HI_ROMAN || t in HI_DEVA || t in STANDALONE_FRAC || t in PREFIX_FRAC || (t in MULT && !ENGLISH_MULT.has(t));

const unitValue = (t) => (t in HI_ROMAN ? HI_ROMAN[t] : t in HI_DEVA ? HI_DEVA[t] : t in EN ? EN[t] : null);
const isDigits = (t) => /^\d+(?:\.\d+)?$/.test(t);

function isNumberStart(tokens, k, extraUnits) {
  const t = tokens[k].t;
  if (isDigits(t)) return true;
  if (t in STANDALONE_FRAC || t in PREFIX_FRAC) return true;
  if (t in MULT) return t !== 'so' || isDigits(tokens[k - 1]?.t ?? '') || unitValue(tokens[k - 1]?.t ?? '') != null;
  if (unitValue(t) == null) return false;
  if (!AMBIGUOUS.has(t)) return true;
  const next = tokens[k + 1]?.t;
  return next != null && (next in MULT || UNIT_WORDS.has(next) || extraUnits.has(next) || CURRENCY_AFTER.has(next) || isDigits(next));
}

/**
 * Finds every number in `text`.
 * @param {string} text
 * @param {{ unitWords?: Iterable<string>, englishOnly?: boolean }} [opts] extra unit words (e.g. a
 *   product's own unit); englishOnly: Hindi number words are ordinary words, not numbers
 * @returns {Array<{ value: number, role: 'price'|'qty'|'other'|'unknown', start: number, end: number, tokenStart: number, tokenEnd: number }>}
 */
export function parseNumbers(text, { unitWords = [], englishOnly = false } = {}) {
  const extraUnits = new Set([...unitWords].map((u) => String(u).toLowerCase()));
  const tokens = tokenize(text).map((tok) => (englishOnly && !(tok.t in EN) && isHindiNumberWord(tok.t) ? { ...tok, t: '_' } : tok));
  const out = [];
  let k = 0;
  while (k < tokens.length) {
    if (!isNumberStart(tokens, k, extraUnits)) {
      k++;
      continue;
    }
    const startTok = k;
    let total = 0;
    let current = 0;
    let lastKind = null; // 'unit' | 'mult'
    let lastUnit = 0;
    let frac = 0;
    while (k < tokens.length) {
      const t = tokens[k].t;
      if (t in PREFIX_FRAC && lastKind == null) {
        frac = PREFIX_FRAC[t];
        lastKind = 'prefix';
        k++;
        continue;
      }
      if (t in STANDALONE_FRAC && (lastKind == null || lastKind === 'mult')) {
        if (lastKind === 'mult') break;
        current = STANDALONE_FRAC[t];
        lastKind = 'unit';
        lastUnit = current;
        k++;
        continue;
      }
      let v = null;
      if (isDigits(t)) {
        v = Number(t);
        if (tokens[k + 1]?.t === 'k') {
          v *= 1000;
          k++;
        }
      } else if (!(AMBIGUOUS.has(t) && k !== startTok && lastKind === 'unit')) {
        v = unitValue(t);
      }
      if (v != null) {
        // A second plain number right after a unit starts a new number ("500 480"),
        // except English tens + ones ("forty five").
        const englishTensOnes = lastKind === 'unit' && lastUnit % 10 === 0 && lastUnit >= 20 && lastUnit < 100 && v < 10 && t in EN;
        if (lastKind === 'unit' && !englishTensOnes) break;
        if (lastKind === 'mult' && v >= 100 && isDigits(t) && v >= current) break;
        if (lastKind === 'prefix') v += frac;
        current += v;
        lastKind = 'unit';
        lastUnit = v;
        k++;
        continue;
      }
      if (t in MULT && (lastKind === 'unit' || lastKind == null || lastKind === 'mult')) {
        if (t === 'so' && lastKind !== 'unit') break;
        const m = MULT[t];
        if (m >= 1000) {
          total += (current || 1) * m;
          current = 0;
        } else {
          current = (current || 1) * m;
        }
        lastKind = 'mult';
        k++;
        continue;
      }
      if ((t === 'and' || t === 'aur') && lastKind === 'mult' && k + 1 < tokens.length && unitValue(tokens[k + 1].t) != null) {
        k++;
        continue;
      }
      break;
    }
    if (k === startTok) {
      k++;
      continue;
    }
    const value = Math.round((total + current) * 100) / 100;
    if (lastKind === 'prefix' || !Number.isFinite(value)) continue;
    const endTok = k - 1;
    out.push({
      value,
      role: roleOf(tokens, startTok, endTok, extraUnits),
      start: tokens[startTok].i,
      end: tokens[endTok].i + tokens[endTok].t.length,
      tokenStart: startTok,
      tokenEnd: endTok,
    });
  }
  return out;
}

function roleOf(tokens, s, e, extraUnits) {
  const prev = tokens[s - 1]?.t;
  const next = tokens[e + 1]?.t;
  const next2 = tokens[e + 2]?.t;
  if (SIZE_AFTER.has(next)) return 'other';
  if (CURRENCY_BEFORE.has(prev) || CURRENCY_AFTER.has(next)) return 'price';
  if (next && (UNIT_WORDS.has(next) || extraUnits.has(next))) return 'qty';
  if (PRICE_BEFORE.has(prev)) return 'price';
  if (next === 'per' || next === 'प्रति') return 'price';
  if (PRICE_AFTER.has(next)) {
    // "50 ka rate" / "50 kilo ka" -> qty-ish; "480 mein" / "480 ka dena" -> price
    if (next2 && (next2 === 'rate' || next2 === 'bhav' || next2 === 'bhaav' || next2 === 'price' || next2 === 'bhaw')) return 'qty';
    return 'price';
  }
  return 'unknown';
}

/** Every numeric value in `text`, any role — used by the reply guard. */
export function allNumbers(text) {
  return parseNumbers(text).map((n) => n.value);
}
