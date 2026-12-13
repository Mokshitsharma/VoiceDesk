/**
 * Language register of one caller utterance: 'hi' (Devanagari Hindi), 'en' (English) or
 * 'hinglish' (romanised Hindi, or Hindi and English mixed). The agent replies in the same
 * register: Devanagari for 'hi', English for 'en', romanised Hinglish for 'hinglish'.
 */
const HINDI_ROMAN = new Set(
  ('hai hain ho hoga hogi hoge kya kyu kyun kitna kitne kitni bhai bhaiya bhaisaab karo kar kariye kijiye nahi nahin nai ' +
    'haan han ha theek thik chahiye chaiye chahie mein mai ka ki ke ko se aur toh bhi yeh ye woh wo dena de lo lena le ' +
    'kam zyada jyada jada rupaye rupay sau hazaar hazar mujhe humko hume aap aapka aapki mera meri apna accha acha achha ji ' +
    'wala wali wale bolo batao bataiye chalega chalo pakka sahi abhi kal matlab lekin par bhav bhaav daam maal bori sirf bas ' +
    'kuch thoda thodi lagao lagaiye dijiye dedo kardo rehne rahne chhodo chodo mehenga mehnga mahenga sasta saste kaise ' +
    'bol raha rahi rahe hoon hun hu main mai hum tum batana bata liya diya kitna kaun kaunsa wala ' +
    'kaha kahan yahan wahan dukaan dukan seth sethji namaste namaskar dhanyavaad shukriya suniye suno arre yaar').split(' '),
);
const ENGLISH = new Set(
  ('the is are was what how much price please can could would you i want need give for per okay deal final best ' +
    'discount bags bag of and will take it too expensive my me buy order rate cost cheaper lower less than that this ' +
    'thanks thank yes no not sure fine good morning hello hi sir quote offer total quantity kilo kg box boxes carton ' +
    'cartons do does then if so make your our we they have has had get just only').split(' '),
);
// Words both lists share and that say nothing about the register on their own.
const NEUTRAL = new Set(['do', 'so', 'hi', 'ha', 'kilo', 'kg', 'rate', 'ok', 'okay']);

/**
 * @param {string} text
 * @param {string|null} [fallback] register to keep when the text gives no signal (only numbers)
 * @returns {'hi'|'en'|'hinglish'}
 */
export function detectLanguage(text, fallback = null) {
  const s = String(text ?? '');
  const deva = (s.match(/[ऀ-ॿ]/g) || []).length;
  const latinWords = (s.toLowerCase().match(/[a-z]+/g) || []).filter((w) => !NEUTRAL.has(w));
  const hiWords = latinWords.filter((w) => HINDI_ROMAN.has(w)).length;
  const enWords = latinWords.filter((w) => ENGLISH.has(w)).length;

  if (deva > 0) {
    // Devanagari with a couple of English words is still Hindi speech (STT writes loanwords in Latin).
    return enWords >= 3 && enWords * 4 > deva / 3 ? 'hinglish' : 'hi';
  }
  if (hiWords > 0) return 'hinglish';
  if (enWords > 0) return 'en';
  // Only words neither list knows ("basmati", a name): keep the register already in use.
  if (latinWords.length > 0) return fallback || 'en';
  return fallback || 'hinglish';
}
