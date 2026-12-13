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
const termSrc = (t) => esc(t).replace(/\s+/g, '\\s+');
// One regex per kind (alternation of all its terms, longest first) instead of one per term:
// V8 compiles a Unicode-property regex lazily on first use, and ~100 separate ones cost
// ~150 ms on the first streamed sentence of a fresh process (measured 13 Dec).
const COMPILED = Object.fromEntries(
  Object.entries(COMMITMENT_TERMS).map(([k, list]) => {
    const terms = [...list].sort((a, b) => b.length - a.length);
    const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${terms.map(termSrc).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'iu');
    return [k, { re, terms }];
  }),
);
const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ');

/**
 * @param {string} text reply with the product name already removed
 * @param {string} action engine action
 * @returns {{ kind: 'offer'|'concession'|'topic', term: string } | null} first violation
 */
export function findCommitment(text, action) {
  const t = String(text ?? '');
  for (const kind of ['topic', 'offer', 'concession']) {
    if (kind === 'concession' && CONCESSION_ACTIONS.has(action)) continue;
    const m = COMPILED[kind].re.exec(t);
    if (m) {
      const hit = norm(m[0]);
      return { kind, term: COMPILED[kind].terms.find((x) => norm(x) === hit) ?? m[0] };
    }
  }
  return null;
}

// Compile and tier up the regexes at load time, not on a caller's first turn.
for (let i = 0; i < 3; i++) findCommitment('warm up text ₹100 bhai', 'hold');
