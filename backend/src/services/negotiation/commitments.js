/**
 * Commitment guard word lists (one place, all three registers). The engine decides only the
 * price for this turn, so a phrased reply must not promise anything else:
 *
 *   offer      always rejected: a new or further concession beyond the decided price
 *              ("discount de sakte hain", "dekh lenge", "free", "extra").
 *   concession rejected unless the action is counter or final_offer, where giving ground or
 *              calling it the last price is what the engine decided.
 *   topic      always rejected: delivery, credit/udhaar, payment terms and freebies. The engine
 *              does not decide these yet (FAQ answers, which are fixed text, still can).
 *
 * Terms are matched case-insensitively as whole words (Unicode letters and marks count as
 * word characters, so Devanagari works). Multi-word terms allow any run of spaces.
 */
export const COMMITMENT_TERMS = {
  offer: [
    // English
    'discount', 'rebate', 'extra', 'free', 'freebie', 'bonus', 'gift', 'scheme', 'cashback', 'we will see', "we'll see", 'can do more', 'go lower later', 'throw in',
    // Hinglish
    'chhoot', 'chhut', 'choot', 'muft', 'muqt', 'dekh lenge', 'dekh lete hain', 'dekh lunga', 'aur kam', 'thoda aur', 'baad mein kam', 'adjust kar', 'scheme de',
    // Hindi (Devanagari)
    'डिस्काउंट', 'छूट', 'रिबेट', 'मुफ़्त', 'मुफ्त', 'फ्री', 'फ़्री', 'एक्स्ट्रा', 'बोनस', 'गिफ्ट', 'उपहार', 'देख लेंगे', 'देख लेते हैं', 'और कम', 'थोड़ा और', 'स्कीम',
  ],
  concession: [
    // English
    'best price', 'last price', 'lowest', 'final price', 'reduce', 'reduced', 'adjust', 'come down',
    // Hinglish
    'kam kar', 'kam kar denge', 'kam kar dunga', 'kam ho jayega', 'kam ho jaega', 'best rate', 'last rate', 'aakhri', 'akhri', 'sabse kam', 'kam kardenge',
    // Hindi (Devanagari)
    'कम कर', 'कम कर देंगे', 'कम कर दूँगा', 'कम हो जाएगा', 'सबसे कम', 'आख़िरी', 'आखिरी', 'अंतिम', 'बेस्ट प्राइस', 'लास्ट प्राइस',
  ],
  topic: [
    // English
    'delivery', 'deliver', 'delivered', 'shipping', 'transport', 'credit', 'payment', 'pay later', 'upi', 'cash', 'cheque', 'emi', 'instalment', 'installment', 'advance', 'invoice', 'gst bill',
    // Hinglish
    'udhaar', 'udhar', 'udhari', 'bhej denge', 'bhijwa', 'pahuncha', 'pahucha', 'kisht', 'kist', 'nakad', 'paisa baad',
    // Hindi (Devanagari)
    'डिलीवरी', 'उधार', 'क्रेडिट', 'पेमेंट', 'भुगतान', 'नकद', 'नक़द', 'किश्त', 'किस्त', 'चेक', 'यूपीआई', 'भेज देंगे', 'पहुँचा', 'पहुंचा', 'ट्रांसपोर्ट',
  ],
};

// Actions where the engine itself gave ground, so describing that concession is allowed.
export const CONCESSION_ACTIONS = new Set(['counter', 'final_offer']);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${esc(t).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{M}\\p{N}])`, 'iu');
const COMPILED = Object.fromEntries(Object.entries(COMMITMENT_TERMS).map(([k, list]) => [k, list.map((t) => [t, termRe(t)])]));

/**
 * @param {string} text reply with the product name already removed
 * @param {string} action engine action
 * @returns {{ kind: 'offer'|'concession'|'topic', term: string } | null} first violation
 */
export function findCommitment(text, action) {
  const t = String(text ?? '');
  for (const kind of ['topic', 'offer', 'concession']) {
    if (kind === 'concession' && CONCESSION_ACTIONS.has(action)) continue;
    for (const [term, re] of COMPILED[kind]) if (re.test(t)) return { kind, term };
  }
  return null;
}
