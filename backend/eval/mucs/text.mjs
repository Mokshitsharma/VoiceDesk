/**
 * One way of writing for both sides: the MUCS reference and the speech-to-text output. Rules in docs/REAL_DATA_EVAL.md.
 * The reference writes the same English word in either script ("फाइल", "file"), leaves out punctuation ("3.3.4"
 * is "334") and mixes digits with number words, so a plain comparison counts spelling as mishearing.
 */
import { dictionary } from 'cmu-pronouncing-dictionary';

// ---------- numbers ----------
const list = (from, s) => Object.fromEntries(s.split(' ').flatMap((alts, i) => alts.split('|').map((w) => [fold(w), from + i])));

/** Spelling variants of one Devanagari word: nukta, chandrabindu, half nasals, ये/ए after a vowel, रु/रू. */
export function fold(word) {
  return word
    .normalize('NFD')
    .replace(/\u093C|\u200B|\u200C|\u200D|\u0903/g, '')
    .replace(/\u0901/g, '\u0902')
    .replace(/[ङञणनम]\u094D(?=[क-भ])/g, '\u0902')
    .replace(/ॅ/g, 'े')
    .replace(/ॉ/g, 'ो')
    .replace(/ऑ/g, 'ओ')
    .replace(/[ऍऎ]/g, 'ए')
    .replace(/(?<=[\u093E-\u094C\u0905-\u0914क-ह])ये/g, 'ए')
    .replace(/(?<=[\u093E-\u094C\u0905-\u0914क-ह])यी/g, 'ई')
    .replace(/रू/g, 'रु');
}

const VALUES = new Map([
  ...Object.entries(
    list(
      0,
      'शून्य|ज़ीरो एक दो तीन चार पांच छह|छः|छे|छ सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह|अट्ठारह उन्नीस बीस इक्कीस बाईस|बाइस तेईस|तेइस चौबीस पच्चीस छब्बीस सत्ताईस|सत्ताइस अट्ठाईस|अठाईस उनतीस|उन्तीस ' +
        'तीस इकतीस|इकत्तीस बत्तीस तैंतीस|तेंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस|उन्तालीस चालीस इकतालीस बयालीस तैंतालीस|तेतालीस चौवालीस|चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास|उन्चास ' +
        'पचास इक्यावन बावन तिरपन|तिरेपन चौवन|चव्वन पचपन छप्पन सत्तावन अट्ठावन|अठावन उनसठ साठ इकसठ बासठ तिरसठ|तिरेसठ चौंसठ|चौसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर|उनहतर ' +
        'सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर|पिचहत्तर छिहत्तर सतहत्तर अठहत्तर उनासी|उन्यासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी|सतासी अट्ठासी|अठासी नवासी ' +
        'नब्बे इक्यानवे इक्यानबे|बानवे|बानबे तिरानवे|तिरानबे चौरानवे|चौरानबे पंचानवे|पचानवे|पंचानबे छियानवे|छियानबे सत्तानवे|सत्तानबे अट्ठानवे|अट्ठानबे निन्यानवे|निन्यानबे',
    ),
  ),
  ...Object.entries(list(0, 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen')),
  ...Object.entries(list(0, 'ज़ीरो वन टू|टु थ्री|थ्रि फोर|फॉर फाइव|फाईव सिक्स सेवन|सेवेन एट|एइट नाइन|नाईन टेन इलेवन ट्वेल्व')),
  ...'twenty|ट्वेंटी thirty|थर्टी forty|फोर्टी fifty|फिफ्टी sixty|सिक्सटी seventy|सेवेंटी eighty|एटी ninety|नाइंटी'.split(' ').flatMap((a, i) => a.split('|').map((w) => [fold(w), (i + 2) * 10])),
  // Romanised Hindi, which the app's Hinglish prompt brings out.
  ...Object.entries({ shunya: 0, ek: 1, teen: 3, tin: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10, gyarah: 11, barah: 12, terah: 13, chaudah: 14, pandrah: 15, solah: 16, satrah: 17, atharah: 18, unnis: 19, bees: 20, pachis: 25, tees: 30, chalis: 40, pachas: 50, saath: 60, sattar: 70, assi: 80, nabbe: 90 }),
]);
VALUES.delete(fold('एटी')); // "एटी" is more often letters
const MULTIPLIERS = new Map([['सौ', 100], ['sau', 100], ['hundred', 100], ['हंड्रेड', 100], ['हजार', 1000], ['hazaar', 1000], ['hazar', 1000], ['thousand', 1000], ['लाख', 1e5], ['lakh', 1e5], ['करोड', 1e7], ['crore', 1e7]].map(([w, v]) => [fold(w), v]));
const POINT = new Set(['point', 'पॉइंट', 'पॉइन्ट', 'पोइंट', 'प्वाइंट', 'प्वॉइंट', 'पाइंट', 'दशमलव', 'dot', 'डॉट'].map(fold));
const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const ENGLISH = /^[a-z]/;
/** Also ordinary words: "to", "for", "at", "saath" (with). Numbers only next to another number. */
const UNSURE = new Set(['टू', 'टु', 'फॉर', 'फोर', 'एट', 'saath', 'tin', 'char'].map(fold));
/** "कर दो", "दे दो": here दो is "give", not two. */
const GIVE_AFTER = new Set(['दे', 'कर', 'छोड', 'रख', 'बता', 'लगा', 'डाल', 'भेज', 'बना', 'हटा']);

// ---------- words ----------
/**
 * Words of a text. Each is { w, num?, counted? }: `num` is the value as digits; `counted` means it is a spoken number
 * for the numbers score. एक is a number only inside a bigger one (`article` marks the rest), ordinals never are,
 * except when written with digits ("1st").
 */
export function words(text) {
  const raw =
    String(text)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966))
      .replace(/(\d),(?=\d{2,3}(?!\d))/g, '$1')
      .replace(/(\d)\.(?=\d)/g, '$1') // the reference has no dots: 3.3.4 is 334
      .replace(/(\d+)(?:st|nd|rd|th)\b/g, ' $1# ')
      .replace(/%/g, ' percent ')
      .replace(/प्रतिशत|परसेंट/g, ' percent ')
      .replace(/['’]/g, '')
      .match(/\d+#?|[a-z\u00C0-\u024F]+|[\u0900-\u0963\u0970-\u097F\u200C\u200D]+|[^\s\p{P}\p{S}\p{N}\u0964\u0965]+/gu) || [];
  const t = raw.map((w) => (/[\u0900-\u097F]/.test(w) ? fold(w) : w)).filter(Boolean);
  const isNum = (w) => w != null && (/^\d+$/.test(w) || VALUES.has(w) || MULTIPLIERS.has(w));
  const out = [];
  for (let i = 0; i < t.length; ) {
    const w = t[i];
    const beside = isNum(t[i - 1]) || isNum(t[i + 1]) || POINT.has(t[i - 1]) || (POINT.has(t[i + 1]) && isNum(t[i + 2]));
    if (/^\d+#$/.test(w)) {
      const n = w.slice(0, -1);
      out.push({ w: ORDINALS[n] || n, num: n, counted: true });
      i++;
    } else if (!isNum(w) || (UNSURE.has(w) && !beside) || (w === 'दो' && GIVE_AFTER.has(t[i - 1]))) {
      const ord = ORDINALS.indexOf(w);
      // "do" is English far more often than two, so it can match a 2 but is never counted as one.
      out.push(w === 'do' ? { w, num: '2' } : ord > 0 ? { w, num: String(ord) } : { w });
      i++;
    } else {
      const start = i;
      let total = 0;
      let cur = null;
      let step = 0; // what the last part was: 1 a value, 2 a multiplier
      let tens = false;
      while (i < t.length) {
        const m = MULTIPLIERS.get(t[i]);
        const v = /^\d+$/.test(t[i]) ? Number(t[i]) : VALUES.get(t[i]);
        if (m != null) {
          if (m === 100) cur = (cur ?? 1) * 100;
          else {
            total += (cur ?? 1) * m;
            cur = null;
          }
          step = 2;
        } else if (v != null && (step === 0 || (step === 2 && v < 100) || (step === 1 && tens && v > 0 && v < 10 && ENGLISH.test(t[i])))) {
          cur = (cur ?? 0) + v;
          tens = step !== 1 && v >= 20 && v < 100 && v % 10 === 0 && ENGLISH.test(t[i]);
          step = 1;
        } else break;
        i++;
      }
      const one = i - start === 1;
      const num = one && /^\d+$/.test(w) ? w : String(total + (cur ?? 0));
      const article = one && (w === 'एक' || w === 'ek');
      out.push({ w: one ? w : num, num, counted: !article, ...(article ? { article } : {}) });
    }
  }
  // "three point three point four", "12 point 04": the reference would write 334, 1204.
  return out.filter((x, i) => !(POINT.has(x.w) && out[i - 1]?.num && out[i + 1]?.num && !out[i - 1].article));
}

// ---------- the same word in two scripts ----------
const CONS = { क: 'k', ख: 'k', ग: 'g', घ: 'g', ङ: 'n', च: 'c', छ: 'c', ज: 'j', झ: 'j', ञ: 'n', ट: 't', ठ: 't', ड: 'd', ढ: 'd', ण: 'n', त: 'T', थ: 'T', द: 'D', ध: 'D', न: 'n', प: 'p', फ: 'f', ब: 'b', भ: 'b', म: 'm', य: 'y', र: 'r', ल: 'l', ळ: 'l', व: 'v', श: 's', ष: 's', स: 's', ह: 'h' };
const VOWEL = { अ: 'a', आ: 'A', इ: 'I', ई: 'I', उ: 'U', ऊ: 'U', ए: 'E', ऐ: 'E', ओ: 'O', औ: 'O', ऋ: 'I', 'ा': 'A', 'ि': 'I', 'ी': 'I', 'ु': 'U', 'ू': 'U', 'े': 'E', 'ै': 'E', 'ो': 'O', 'ौ': 'O', 'ृ': 'I' };
const isDeva = (w) => /[\u0900-\u097F]/.test(w);
const memo = (f) => {
  const m = new Map();
  return (x) => (m.has(x) ? m.get(x) : (m.set(x, f(x)), m.get(x)));
};
const squeeze = (s) => s.replace(/(.)\1+/g, '$1');

/** Devanagari -> sounds, with "a" where a consonant has no vowel sign. */
const sounds = memo((w) => {
  let s = '';
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    if (c in CONS) {
      s += CONS[c];
      if (!(w[i + 1] in VOWEL) && w[i + 1] !== '\u094D') s += 'a';
    } else if (c in VOWEL) s += VOWEL[c];
    else if (c === '\u0902') s += /[पफबभम]/.test(w[i + 1] ?? '') ? 'm' : 'n';
  }
  return s.length > 2 && s.endsWith('a') ? s.slice(0, -1) : s;
});

/** Consonants only, for finding where a text was spoken (align.mjs). */
export const consonants = (w) => (isDeva(w) ? skeleton(fold(w)).c : (english(w)[0]?.c ?? '')).toLowerCase();

/** Consonants, whether a vowel comes first, and the first vowel. */
const skeleton = memo((w) => {
  const s = sounds(w);
  const c = squeeze(s.slice(0, 1).replace(/[aAIUEO]/, '') + s.slice(1).replace(/[aAIUEOy]/g, ''));
  return { c, open: /^[aAIUEO]/.test(s), v: s.match(/[aAIUEO]/)?.[0] ?? '' };
});
const PHONES = { B: 'b', CH: 'c', D: 'd', DH: 'D', F: 'f', G: 'g', HH: 'h', JH: 'j', K: 'k', L: 'l', M: 'm', N: 'n', P: 'p', R: 'r', S: 's', SH: 's', T: 't', TH: 'T', V: 'v', W: 'v', ZH: 'j', Y: 'y', ER: 'r' };
const FIRST = { AA: 'AOa', AE: 'EA', AH: 'aAEI', AO: 'OA', AW: 'AO', AY: 'A', EH: 'E', ER: 'aA', EY: 'E', IH: 'IE', IY: 'I', OW: 'O', OY: 'O', UH: 'U', UW: 'U' };

/** Ways an English word may sound: from the CMU dictionary, or from its letters when it is not in there. */
const english = memo((w) => {
  const out = [];
  for (const k of [w, `${w}(1)`, `${w}(2)`, `${w}(3)`]) {
    if (!dictionary[k]) continue;
    const ph = dictionary[k].replace(/\d/g, '').split(' ');
    for (const z of ['s', 'j', '*']) {
      const c = ph.map((p, i) => (p === 'Z' ? (z === '*' ? (i === ph.length - 1 ? 's' : 'j') : z) : p === 'NG' ? (ph[i + 1] === 'K' ? 'n' : 'ng') : p === 'Y' && i ? '' : (PHONES[p] ?? ''))).join('');
      out.push({ c: squeeze(c), open: ph[0] in FIRST, v: FIRST[ph.find((p) => p in FIRST)] ?? '' });
    }
  }
  if (out.length) return out;
  const base = w.replace(/tion/g, 'sn').replace(/ph/g, 'f').replace(/[st]h/g, (x) => (x === 'sh' ? 's' : 'T')).replace(/ch/g, 'C').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/C/g, 'c').replace(/x/g, 'ks').replace(/w/g, 'v');
  const v = { a: 'aAE', e: 'EIa', i: 'IA', o: 'OAU', u: 'UaA', y: 'IA' }[base.match(/[aeiouy]/)?.[0]] ?? '';
  for (const z of ['j', 's']) for (const g of ['g', 'j']) for (const t of ['t', 'T']) for (const d of ['d', 'D']) {
    const s = base.replace(/z/g, z).replace(/g(?=[ei])/g, g).replace(/t/g, t).replace(/d/g, d);
    out.push({ c: squeeze(s.slice(0, 1).replace(/[aeiou]/, '') + s.slice(1).replace(/[aeiouy]/g, '')), open: /^[aeiou]/.test(w), v });
  }
  return out;
});

/** Romanised Hindi and Devanagari to one key: "karna" and "करना", "kaise" and "कैसे". */
const hindiKey = memo((w) => {
  const s = isDeva(w)
    ? sounds(w).replace(/A/g, 'a').replace(/T/g, 't').replace(/D/g, 'd').toLowerCase()
    : w.replace(/ph/g, 'f').replace(/chh?/g, 'c').replace(/(?<=[kgtdbsjr])h/g, '').replace(/aa/g, 'a').replace(/ee|ii/g, 'i').replace(/oo/g, 'u').replace(/ai|ay(?=$)/g, 'e').replace(/au/g, 'o').replace(/w/g, 'v').replace(/z/g, 'j');
  const k = squeeze(s.replace(/(?<=[aiueo])n$/, '')).replace(/(?<=.)a(?=.)/g, '');
  return squeeze(k);
});

const LETTERS = Object.fromEntries('ए|बी|सी|डी|ई|एफ|जी|एच|आई|जे|के|एल|एम|एन|ओ|पी|क्यू|आर|एस|टी|यू|वी|डब्ल्यू|एक्स|वाई|जेड'.split('|').map((n, i) => [String.fromCharCode(97 + i), n]));
const spelled = memo((w) => fold([...w].map((c) => LETTERS[c] ?? '?').join('')));

/**
 * Same word, whichever script and accepted spelling it is written in. `roman`: the text is Hindi in Roman letters, so
 * "main" may be मैं; otherwise a word of the English dictionary is only ever read as English.
 */
export function sameWord(a, b, roman = false) {
  if (a.w === b.w || (a.num != null && a.num === b.num)) return true;
  if (/^\d/.test(a.w) || /^\d/.test(b.w)) return false;
  if (isDeva(a.w) === isDeva(b.w)) return false;
  const [h, e] = isDeva(a.w) ? [a.w, b.w] : [b.w, a.w];
  if (!/^[a-z]+$/.test(e)) return false;
  if (e.length > 1 && e.length <= 6 && spelled(e) === h) return true;
  if ((roman || !dictionary[e]) && hindiKey(h) === hindiKey(e)) return true;
  const s = skeleton(h);
  return english(e).some((x) => x.c === s.c && x.open === s.open && x.c !== '' && x.v.includes(s.v));
}

const MAX_JOIN = 5; // "एम एच आर डी" is one word in the other text, "libre office" too
const joined = (ws) => (ws.every((x) => x.num != null && x.counted) ? { w: ws.map((x) => x.num).join(''), num: ws.map((x) => x.num).join('') } : ws.some((x) => /^\d/.test(x.w)) ? null : new Set(ws.map((x) => isDeva(x.w))).size > 1 ? null : { w: fold(ws.map((x) => x.w).join('')) });

/** Fewest wrong, missing and extra words. Words split or joined differently ("auto save", "autosave") are not errors. */
export function errors(reference, hypothesis) {
  const a = words(reference);
  const b = words(hypothesis);
  const roman = !b.some((x) => isDeva(x.w));
  const d = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(Infinity));
  d[0][0] = 0;
  for (let i = 0; i <= a.length; i++)
    for (let j = 0; j <= b.length; j++) {
      if (i) d[i][j] = Math.min(d[i][j], d[i - 1][j] + 1);
      if (j) d[i][j] = Math.min(d[i][j], d[i][j - 1] + 1);
      if (!i || !j) continue;
      d[i][j] = Math.min(d[i][j], d[i - 1][j - 1] + (sameWord(a[i - 1], b[j - 1], roman) ? 0 : 1));
      for (let n = 2; n <= MAX_JOIN; n++) {
        const ja = i >= n && joined(a.slice(i - n, i));
        if (ja && sameWord(ja, b[j - 1], roman)) d[i][j] = Math.min(d[i][j], d[i - n][j - 1]);
        const jb = j >= n && joined(b.slice(j - n, j));
        if (jb && sameWord(a[i - 1], jb, roman)) d[i][j] = Math.min(d[i][j], d[i - 1][j - n]);
      }
    }
  return { errors: d[a.length][b.length], words: a.length };
}

/**
 * Spoken numbers of the reference that are in the hypothesis, in the same order. Every digit must be right.
 * `ek` also counts एक, which is nearly always "a".
 */
export function numbers(reference, hypothesis, { ek = false } = {}) {
  const a = words(reference).filter((x) => x.counted || (ek && x.article));
  const b = words(hypothesis).filter((x) => x.num != null);
  const best = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      best[i][j] = Math.max(best[i - 1][j], best[i][j - 1], best[i - 1][j - 1] + (a[i - 1].num === b[j - 1].num ? 1 : 0));
      for (let n = 2; n <= MAX_JOIN; n++) {
        const cat = (xs) => xs.map((x) => x.num).join('');
        if (j >= n && a[i - 1].num === cat(b.slice(j - n, j))) best[i][j] = Math.max(best[i][j], best[i - 1][j - n] + 1);
        if (i >= n && b[j - 1].num === cat(a.slice(i - n, i))) best[i][j] = Math.max(best[i][j], best[i - n][j - 1] + n);
      }
    }
  return { right: best[a.length][b.length], n: a.length, said: a.map((x) => x.num), heard: b.map((x) => x.num) };
}
