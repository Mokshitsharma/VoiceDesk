/**
 * Romanised Indian name -> Devanagari, for the Hindi server voice ("Mokshit Sharma" -> "मोक्षित शर्मा").
 * A Hindi voice spells Latin letters out, so names from the caller's profile are converted before
 * they are spoken. Rule-based and approximate (written for speech, not for display accuracy):
 * a consonant before another consonant takes a virama, a word-final "a" after a consonant is long
 * (Sharma, Seema), a word-final "i" is long (Rashmi), n before a consonant is nasal (Anand).
 * Text without Latin letters is returned as is.
 */
const CONSONANTS = [
  ['chh', 'छ'], ['ksh', 'क्ष'], ['kh', 'ख'], ['gh', 'घ'], ['ch', 'च'], ['jh', 'झ'], ['th', 'थ'], ['dh', 'ध'],
  ['ph', 'फ'], ['bh', 'भ'], ['sh', 'श'], ['gn', 'ग्न'], ['k', 'क'], ['g', 'ग'], ['j', 'ज'], ['t', 'त'], ['d', 'द'],
  ['n', 'न'], ['p', 'प'], ['b', 'ब'], ['m', 'म'], ['y', 'य'], ['r', 'र'], ['l', 'ल'], ['v', 'व'], ['w', 'व'],
  ['s', 'स'], ['h', 'ह'], ['f', 'फ़'], ['z', 'ज़'], ['q', 'क'], ['x', 'क्स'], ['c', 'क'],
];
// [roman, independent vowel, matra]
const VOWELS = [
  ['aa', 'आ', 'ा'], ['ai', 'ऐ', 'ै'], ['au', 'औ', 'ौ'], ['ee', 'ई', 'ी'], ['ii', 'ई', 'ी'], ['oo', 'ऊ', 'ू'],
  ['uu', 'ऊ', 'ू'], ['ou', 'औ', 'ौ'], ['a', 'अ', ''], ['i', 'इ', 'ि'], ['u', 'उ', 'ु'], ['e', 'ए', 'े'], ['o', 'ओ', 'ो'],
];
const VIRAMA = '्';

const startsWith = (w, i, table) => table.find(([r]) => w.startsWith(r, i));

function word(w) {
  let out = '';
  let afterConsonant = false;
  for (let i = 0; i < w.length; ) {
    const v = startsWith(w, i, VOWELS);
    if (v) {
      const [r, indep, matra] = v;
      const end = i + r.length === w.length;
      if (!afterConsonant) out += end && r === 'a' && out ? 'आ' : indep;
      else if (end && r === 'a') out += 'ा';
      else if (end && r === 'i') out += 'ी';
      else out += matra;
      afterConsonant = false;
      i += r.length;
      continue;
    }
    const c = startsWith(w, i, CONSONANTS);
    if (!c) {
      i += 1;
      continue;
    }
    // n before another consonant is nasal: Anand -> अनंद, Singh -> सिंघ.
    if (c[0] === 'n' && afterConsonant === false && out && i + 1 < w.length && !startsWith(w, i + 1, VOWELS)) {
      out += 'ं';
      i += 1;
      continue;
    }
    if (afterConsonant) out += VIRAMA;
    out += c[1];
    afterConsonant = true;
    i += c[0].length;
  }
  return out;
}

export function devanagariName(name) {
  const s = String(name ?? '');
  if (!/[A-Za-z]/.test(s)) return s;
  return s.replace(/[A-Za-z]+/g, (w) => word(w.toLowerCase()));
}
