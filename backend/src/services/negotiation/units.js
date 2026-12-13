/**
 * How each selling unit is written in each reply register, so a Hindi reply never says
 * "प्रति bori". A product may override these with its own `unitLabels` ({ hi, en, hinglish }).
 */
export const UNIT_LABELS = {
  bori: { hi: 'बोरी', hinglish: 'bori', en: 'bori' },
  bag: { hi: 'बैग', hinglish: 'bag', en: 'bag' },
  carton: { hi: 'कार्टन', hinglish: 'carton', en: 'carton' },
  packet: { hi: 'पैकेट', hinglish: 'packet', en: 'packet' },
  peti: { hi: 'पेटी', hinglish: 'peti', en: 'case' },
  tin: { hi: 'टिन', hinglish: 'tin', en: 'tin' },
  kg: { hi: 'किलो', hinglish: 'kilo', en: 'kg' },
  litre: { hi: 'लीटर', hinglish: 'litre', en: 'litre' },
  piece: { hi: 'पीस', hinglish: 'piece', en: 'piece' },
  bottle: { hi: 'बोतल', hinglish: 'bottle', en: 'bottle' },
  pouch: { hi: 'पाउच', hinglish: 'pouch', en: 'pouch' },
  tube: { hi: 'ट्यूब', hinglish: 'tube', en: 'tube' },
  pack: { hi: 'पैक', hinglish: 'pack', en: 'pack' },
};

/** Labels for a product's unit in all three registers (product override > table > the raw unit). */
export function unitLabelsFor(product) {
  const u = String(product?.unit || '').trim();
  const base = UNIT_LABELS[u.toLowerCase()] || { hi: u, hinglish: u, en: u };
  const own = product?.unitLabels || {};
  return { hi: own.hi || base.hi, hinglish: own.hinglish || base.hinglish, en: own.en || base.en };
}

/** The unit as said in `language` for a decision (falls back to the raw unit). */
export function unitIn(decision, language = 'hinglish') {
  return decision?.unitLabels?.[language] || decision?.unit || '';
}

/** Every way the unit can appear in text (number parsing treats them as unit words). */
export function unitWordsFor(decisionOrProduct) {
  const labels = decisionOrProduct?.unitLabels?.hi ? decisionOrProduct.unitLabels : unitLabelsFor(decisionOrProduct);
  const raw = decisionOrProduct?.unit;
  return [...new Set([raw, raw && `${raw}s`, labels.hi, labels.hinglish, labels.en].filter(Boolean))];
}
