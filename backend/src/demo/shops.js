/**
 * The public demo's one store: a fictional wholesale-and-retail shop, T-Mart (no real store
 * or brand). Calls run in English only. Its 12 products sit in three sections, each with its own pricing rule:
 *   staples      bargain at any quantity; bulk rates from 10 or 20
 *   packaged     fixed shelf price for a few pieces (retailBargain: false); the case rate is bargainable
 *   electronics  a little room on one piece; dealer rates from 5 (fans from 10)
 * Every product: cost < floor <= tier prices <= selling <= MRP. The visitor's price edits are
 * applied on top for their own calls (see shopConfig).
 */
const P = (category, sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice, bulkTiers, retailBargain = true) => ({
  category, sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice, retailBargain,
  bulkTiers: bulkTiers.map(([minQty, pricePerUnit]) => ({ minQty, pricePerUnit })),
});

const CATEGORIES = [
  { id: 'staples', label: 'Staples by the bag', rule: 'Bargain at any quantity. Buy more and the bulk rate applies.' },
  { id: 'packaged', label: 'Packaged goods', rule: 'Fixed shelf price for a few pieces. Buy by the case and the case rate is open to bargaining.' },
  { id: 'electronics', label: 'Electronics', rule: 'A little room to bargain on one piece. Dealer rates from 5 pieces (fans from 10).' },
];

const STORE_PRODUCTS = [
  P('staples', 'ST-RICE-25', 'Basmati Rice 25 kg', ['basmati', 'chawal', 'chaval', 'rice', 'चावल', 'बासमती'], 'bag', 2600, 2350, 2150, 2220, [[10, 2300], [50, 2260]]),
  P('staples', 'ST-ATTA-10', 'Wheat Flour (Atta) 10 kg', ['atta', 'aata', 'flour', 'gehun', 'आटा'], 'bag', 520, 455, 405, 425, [[20, 445], [100, 435]]),
  P('staples', 'ST-DAL-25', 'Toor Dal 25 kg', ['tuar', 'toor', 'tur', 'arhar', 'dal', 'daal', 'दाल', 'तुअर', 'अरहर'], 'bag', 3750, 3300, 3050, 3150, [[10, 3260]]),
  P('staples', 'ST-SUGAR-50', 'Sugar 50 kg', ['shakkar', 'cheeni', 'chini', 'sugar', 'शक्कर', 'चीनी'], 'bag', 2400, 2180, 2060, 2100, [[10, 2160], [50, 2130]]),
  P('packaged', 'PK-OIL-1', 'Sunflower Oil 1 litre', ['sunflower', 'oil', 'tel', 'refined', 'तेल'], 'pouch', 175, 155, 132, 140, [[12, 150], [60, 145]], false),
  P('packaged', 'PK-TEA-250', 'Tea Leaves 250 g', ['chai patti', 'chai', 'tea', 'patti', 'चाय'], 'packet', 150, 135, 112, 120, [[24, 128]], false),
  P('packaged', 'PK-SOAP-4', 'Bath Soap, pack of 4', ['soap', 'sabun', 'साबुन'], 'pack', 180, 160, 132, 142, [[12, 152], [48, 148]], false),
  P('packaged', 'PK-BISCUIT', 'Biscuits, family pack', ['biscuit', 'biscuits', 'biskut', 'बिस्कुट'], 'packet', 60, 55, 44, 48, [[24, 52]], false),
  P('electronics', 'EL-TV-43', 'Smart LED TV 43 inch', ['43 inch', 'tv', 'television', 'smart tv', 'led tv', 'bada tv', 'टीवी'], 'piece', 33000, 28500, 25200, 26500, [[5, 27200], [20, 26800]]),
  P('electronics', 'EL-FRIDGE', 'Refrigerator 250 litre', ['fridge', 'refrigerator', 'फ्रिज'], 'piece', 30000, 26000, 22800, 24000, [[5, 25000]]),
  P('electronics', 'EL-FAN', 'Ceiling Fan 1200 mm', ['ceiling fan', 'fan', 'pankha', 'पंखा'], 'piece', 3200, 2600, 2150, 2300, [[10, 2450], [50, 2380]]),
  P('electronics', 'EL-MIXER', 'Mixer Grinder 750 W', ['mixer', 'grinder', 'mixie', 'mixer grinder', 'मिक्सर'], 'piece', 4500, 3600, 3000, 3200, [[5, 3400]]),
];

export const DEMO_SHOPS = {
  store: {
    id: 'store',
    label: 'T-Mart',
    description: 'A wholesale-and-retail store: staples by the bag, packaged goods, and electronics.',
    businessName: 'T-Mart',
    sellerRole: 'salesperson at a wholesale-and-retail store',
    greeting: 'Hello, this is T-Mart. We have everything from rice, flour, dal and oil to TVs and fridges. What do you need today? And may I have your name?',
    greetingKnown: 'Hello {name}, this is T-Mart. We have everything from rice, flour, dal and oil to TVs and fridges. What do you need today?',
    voicePersona: 'friendly, sharp shopkeeper; polite; packaged goods have a fixed shelf price, cases and bulk can be discussed',
    language: 'en',
    // English only for now: replies, speech-to-text and the page all use English. The Hindi and
    // Hinglish code stays; drop this flag to bring them back.
    englishOnly: true,
    negotiation: { maxRounds: 4, concessionStyle: 'normal', openingMarginPct: 0, allowFinalOffer: true },
    catalogSummary: {
      hinglish: 'Hamare paas teen tarah ka maal hai: bori mein chawal, atta, dal aur shakkar; packet mein tel, chai patti, sabun aur biscuit; aur TV, fridge, pankha aur mixer. Kya chahiye?',
      hi: 'हमारे पास तीन तरह का माल है: बोरी में चावल, आटा, दाल और शक्कर; पैकेट में तेल, चाय पत्ती, साबुन और बिस्कुट; और टीवी, फ्रिज, पंखा और मिक्सर। क्या चाहिए?',
      en: 'We have three kinds of goods: rice, atta, dal and sugar by the bag; oil, tea, soap and biscuits in packs; and TVs, fridges, fans and mixers. What do you need?',
    },
    tryLines: {
      hinglish: ['What is the rate for basmati rice? I need 20 bags.', 'Can you do 2250?'],
      hi: ['What is the rate for basmati rice? I need 20 bags.', 'Can you do 2250?'],
      en: ['What is the rate for basmati rice? I need 20 bags.', 'Can you do 2250?'],
    },
    // The page's challenge: this product at this quantity, below a price worked out from the rates.
    goal: { sku: 'ST-RICE-25', qty: 20 },
    categories: CATEGORIES,
    products: STORE_PRODUCTS,
    faq: [
      { question: 'shop timing open close hours', answer: 'T-Mart is open from 10 in the morning to 9 at night, and closed on Sundays.' },
      { question: 'shop location address where', answer: 'T-Mart is a demo store, so there is no real address.' },
      { question: 'warranty guarantee', answer: 'Electronics come with the company warranty, along with the bill.' },
      { question: 'case carton box quantity', answer: 'The case rate applies to bulk quantities. Each item on the rate list shows it.' },
    ],
  },
};

export const SHOP_IDS = Object.keys(DEMO_SHOPS);
/** The store a demo call runs when the page names none (or an old shop id). */
export const DEFAULT_SHOP = 'store';

/** Fields a visitor may change from the demo's seller controls. */
const EDITABLE = ['sellingPrice', 'floorPrice', 'mrp', 'retailBargain', 'bulkTiers'];
export const MAX_EDITS = 30;

/**
 * The shop's call config with the visitor's edits applied. Edits are { sku, ...EDITABLE }
 * objects; unknown skus and other fields are ignored. Returns { config } or { error } (the
 * edited list must still pass validateProducts, e.g. floor >= cost).
 */
export function shopConfig(shopId, edits = [], validate) {
  const shop = DEMO_SHOPS[shopId] || DEMO_SHOPS[DEFAULT_SHOP];
  const bySku = new Map((Array.isArray(edits) ? edits : []).slice(0, MAX_EDITS).filter((e) => e && typeof e.sku === 'string').map((e) => [e.sku, e]));
  const products = shop.products.map((p) => {
    const e = bySku.get(p.sku);
    if (!e) return p;
    const out = { ...p };
    for (const k of EDITABLE) {
      if (!(k in e)) continue;
      if (k === 'bulkTiers') {
        out.bulkTiers = Array.isArray(e.bulkTiers)
          ? e.bulkTiers.slice(0, 5).map((t) => ({ minQty: Number(t?.minQty), pricePerUnit: Number(t?.pricePerUnit) }))
          : e.bulkTiers;
      } else if (k === 'retailBargain') out.retailBargain = e.retailBargain;
      else out[k] = Number(e[k]);
    }
    return out;
  });
  const error = validate ? validate(products) : null;
  if (error) return { error };
  return {
    config: {
      shop: shop.id,
      businessName: shop.businessName,
      sellerRole: shop.sellerRole,
      greeting: shop.greeting,
      greetingKnown: shop.greetingKnown,
      voicePersona: shop.voicePersona,
      language: shop.language,
      englishOnly: !!shop.englishOnly,
      negotiation: shop.negotiation,
      catalogSummary: shop.catalogSummary,
      products,
      faqKnowledgeBase: shop.faq,
      escalationKeywords: ['manager', 'malik', 'owner', 'human', 'insaan', 'complaint', 'shikayat'],
    },
  };
}

/** What the page shows for each shop: everything a seller would edit, never aliases. */
export function publicShops() {
  return SHOP_IDS.map((id) => {
    const s = DEMO_SHOPS[id];
    return {
      id,
      label: s.label,
      description: s.description,
      businessName: s.businessName,
      tryLines: s.tryLines,
      goal: s.goal,
      categories: s.categories,
      products: s.products.map((p) => ({
        sku: p.sku,
        category: p.category,
        name: p.name,
        unit: p.unit,
        mrp: p.mrp || null,
        sellingPrice: p.sellingPrice,
        floorPrice: p.floorPrice,
        costPrice: p.costPrice,
        retailBargain: p.retailBargain !== false,
        bulkTiers: (p.bulkTiers || []).map((t) => ({ minQty: t.minQty, pricePerUnit: t.pricePerUnit })),
      })),
    };
  });
}
