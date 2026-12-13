import { DEMO_PRODUCTS, DEMO_CLIENT } from './seedData.js';

/**
 * The public demo's three shop types. Fictional shops in Indore; no real store or brand.
 * Every product: cost < floor <= tier prices <= selling <= MRP. `retailBargain: false` makes
 * the retail price (below the first bulk tier) fixed; bulk prices are always bargainable.
 * A demo call picks one by id; the visitor's price edits are applied on top (see shopConfig).
 */
const P = (sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice, bulkTiers, retailBargain = true) => ({
  sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice, retailBargain,
  bulkTiers: bulkTiers.map(([minQty, pricePerUnit]) => ({ minQty, pricePerUnit })),
});

// Kirana wholesale: staples bargainable at any quantity; small packs at a fixed retail rate.
const KIRANA_FIXED = new Set(['TEA-1', 'SALT-25', 'BIS-GLU-144', 'SOAP-DET-40']);

const SUPERMARKET_PRODUCTS = [
  P('SM-RICE-5', 'Basmati Rice 5 kg', ['basmati', 'rice', 'chawal', 'चावल', 'बासमती'], 'bag', 650, 599, 520, 545, [[10, 575], [50, 560]], false),
  P('SM-DAL-1', 'Toor Dal 1 kg', ['toor', 'tuar', 'arhar', 'dal', 'daal', 'दाल', 'तुअर'], 'packet', 180, 165, 140, 148, [[20, 158], [100, 152]], false),
  P('SM-OIL-1', 'Sunflower Oil 1 litre', ['sunflower', 'oil', 'tel', 'refined', 'तेल'], 'pouch', 175, 155, 132, 140, [[12, 150], [60, 145]], false),
  P('SM-ATTA-5', 'Chakki Atta 5 kg', ['atta', 'aata', 'flour', 'आटा'], 'bag', 290, 265, 228, 240, [[10, 255], [50, 248]], false),
  P('SM-SUGAR-1', 'Sugar 1 kg', ['sugar', 'cheeni', 'chini', 'shakkar', 'चीनी', 'शक्कर'], 'packet', 50, 46, 40, 42, [[25, 44]], false),
  P('SM-TEA-250', 'Tea 250 g', ['tea', 'chai', 'chai patti', 'चाय'], 'packet', 150, 135, 112, 120, [[24, 128]]),
  P('SM-DET-1', 'Detergent Powder 1 kg', ['detergent', 'washing powder', 'powder'], 'packet', 140, 125, 102, 110, [[24, 118]]),
  P('SM-SOAP-4', 'Bath Soap, pack of 4', ['soap', 'sabun', 'साबुन'], 'pack', 180, 160, 132, 142, [[12, 152], [48, 148]]),
  P('SM-BIS', 'Biscuits, family pack', ['biscuit', 'biscuits', 'biskut', 'बिस्कुट'], 'packet', 60, 55, 44, 48, [[24, 52]]),
  P('SM-PASTE', 'Toothpaste 150 g', ['toothpaste', 'paste', 'manjan', 'मंजन'], 'tube', 120, 108, 88, 95, [[24, 102]]),
  P('SM-SHAMPOO', 'Shampoo 340 ml', ['shampoo', 'शैम्पू'], 'bottle', 320, 285, 240, 255, [[12, 275]]),
  P('SM-NOODLES', 'Instant Noodles, pack of 4', ['noodles', 'noodle', 'नूडल्स'], 'pack', 56, 52, 42, 46, [[24, 49]], false),
];

const ELECTRONICS_PRODUCTS = [
  P('EL-TV-43', 'Smart LED TV 43 inch', ['43 inch', 'bada tv', 'big tv', 'smart tv', 'tv', 'television', 'टीवी'], 'piece', 33000, 28500, 25200, 26500, [[5, 27200], [20, 26800]]),
  P('EL-TV-32', 'Smart LED TV 32 inch', ['32 inch', 'chhota tv', 'small tv'], 'piece', 17500, 14500, 12600, 13300, [[5, 13900]]),
  P('EL-PHONE', 'Smartphone 128 GB', ['smartphone', 'phone', 'mobile', 'फ़ोन', 'मोबाइल'], 'piece', 18000, 16500, 15200, 15800, [[5, 16100], [20, 15900]], false),
  P('EL-FRIDGE', 'Refrigerator 250 litre', ['fridge', 'refrigerator', 'फ्रिज'], 'piece', 30000, 26000, 22800, 24000, [[5, 25000]]),
  P('EL-WASHER', 'Washing Machine 7 kg', ['washing machine', 'washer', 'वॉशिंग मशीन'], 'piece', 24000, 19500, 17000, 18000, [[5, 18800]]),
  P('EL-FAN', 'Ceiling Fan 1200 mm', ['ceiling fan', 'fan', 'pankha', 'पंखा'], 'piece', 3200, 2600, 2150, 2300, [[10, 2450], [50, 2380]]),
  P('EL-MIXER', 'Mixer Grinder 750 W', ['mixer', 'grinder', 'mixie', 'मिक्सर'], 'piece', 4500, 3600, 3000, 3200, [[10, 3400]]),
  P('EL-BULB', 'LED Bulb 9 W', ['bulb', 'led bulb', 'बल्ब'], 'piece', 120, 95, 70, 78, [[50, 85], [200, 80]], false),
  P('EL-COOLER', 'Air Cooler 50 litre', ['cooler', 'air cooler', 'कूलर'], 'piece', 12000, 9800, 8400, 8900, [[5, 9300]]),
  P('EL-POWERBANK', 'Power Bank 10000 mAh', ['power bank', 'powerbank', 'पावर बैंक'], 'piece', 1800, 1350, 1050, 1150, [[10, 1250]], false),
  P('EL-EARBUDS', 'Wireless Earbuds', ['earbuds', 'earphones', 'headphones', 'ईयरफ़ोन'], 'piece', 2500, 1600, 1200, 1350, [[10, 1450]]),
  P('EL-IRON', 'Electric Iron', ['iron', 'press', 'प्रेस'], 'piece', 1500, 1150, 920, 990, [[10, 1060]]),
];

export const DEMO_SHOPS = {
  kirana: {
    id: 'kirana',
    label: 'Kirana wholesale',
    description: 'Rice, atta, dal and oil by the bori and tin. Retailers bargain; small packs have a fixed rate.',
    businessName: 'Malwa Wholesale Traders',
    sellerRole: 'kirana wholesale seller',
    greeting: 'Namaste, Malwa Wholesale Traders, Indore se bol raha hoon. Bataiye kya maal chahiye? Aur aapka shubh naam?',
    greetingKnown: 'Namaste {name} ji, Malwa Wholesale Traders, Indore se bol raha hoon. Bataiye kya maal chahiye?',
    voicePersona: 'friendly, sharp, respectful wholesale seller',
    language: 'hinglish',
    negotiation: { maxRounds: 4, concessionStyle: 'normal', openingMarginPct: 0, allowFinalOffer: true },
    tryLines: { hinglish: ['Chawal ka rate kya hai? 20 bori chahiye.', '1250 mein de do bhaiya.'], hi: ['चावल का रेट क्या है? बीस बोरी चाहिए।', 'बारह सौ पचास में दे दो।'], en: ['What is the rate for rice? I need 20 bags.', 'Can you do 1250?'] },
    products: DEMO_PRODUCTS.map((p) => ({ ...p, retailBargain: !KIRANA_FIXED.has(p.sku) })),
    faq: DEMO_CLIENT.config.faqKnowledgeBase,
  },
  supermarket: {
    id: 'supermarket',
    label: 'Supermarket',
    description: 'Packets and packs at a fixed shelf price; buy by the case and the case rate is open to bargaining.',
    businessName: 'Narmada Supermart',
    sellerRole: 'supermarket sales counter',
    greeting: 'Namaste, Narmada Supermart. Kya chahiye aapko? Case mein lenge to rate kam lagega. Aapka naam?',
    greetingKnown: 'Namaste {name} ji, Narmada Supermart. Kya chahiye aapko? Case mein lenge to rate kam lagega.',
    voicePersona: 'polite, quick supermarket counter staff; shelf prices are fixed, case prices can be discussed',
    language: 'hinglish',
    negotiation: { maxRounds: 3, concessionStyle: 'slow', openingMarginPct: 0, allowFinalOffer: true },
    tryLines: { hinglish: ['Toor dal ka kya rate hai? 50 packet chahiye.', '150 mein de do.'], hi: ['तुअर दाल का क्या रेट है? पचास पैकेट चाहिए।', 'डेढ़ सौ में दे दो।'], en: ['How much is the toor dal? I need 50 packets.', 'Can you do 150?'] },
    products: SUPERMARKET_PRODUCTS,
    faq: [
      { question: 'shop timing open close', answer: 'Narmada Supermart subah 9 se raat 10 baje tak khula hai.' },
      { question: 'case quantity carton', answer: 'Case rate bulk quantity par lagta hai, rate list mein har item ke saath likha hai.' },
    ],
  },
  electronics: {
    id: 'electronics',
    label: 'Electronics store',
    description: 'TVs, fridges, fans and phones. A little room to bargain on one piece; dealer rates from 5 or 10 pieces.',
    businessName: 'Rajwada Electronics',
    sellerRole: 'electronics store salesperson',
    greeting: 'Namaste, Rajwada Electronics. TV, fridge, AC cooler, phone, kya dekhna hai aapko? Aapka naam bataiye.',
    greetingKnown: 'Namaste {name} ji, Rajwada Electronics. TV, fridge, cooler, phone, kya dekhna hai aapko?',
    voicePersona: 'confident, helpful electronics salesperson; dealers buying 5 or more get dealer rates',
    language: 'hinglish',
    negotiation: { maxRounds: 3, concessionStyle: 'slow', openingMarginPct: 0, allowFinalOffer: true },
    tryLines: { hinglish: ['Bada TV kitne ka hai?', '27 hazaar mein de do.'], hi: ['बड़ा टीवी कितने का है?', 'सत्ताईस हज़ार में दे दो।'], en: ['How much is the big TV?', 'Can you do 27,000?'] },
    products: ELECTRONICS_PRODUCTS,
    faq: [
      { question: 'warranty guarantee', answer: 'Har product par company warranty milti hai, bill ke saath.' },
      { question: 'shop timing open close', answer: 'Rajwada Electronics subah 10 se raat 9 baje tak khula hai.' },
    ],
  },
};

export const SHOP_IDS = Object.keys(DEMO_SHOPS);

/** Fields a visitor may change from the demo's seller controls. */
const EDITABLE = ['sellingPrice', 'floorPrice', 'mrp', 'retailBargain', 'bulkTiers'];
export const MAX_EDITS = 30;

/**
 * The shop's call config with the visitor's edits applied. Edits are { sku, ...EDITABLE }
 * objects; unknown skus and other fields are ignored. Returns { config } or { error } (the
 * edited list must still pass validateProducts, e.g. floor >= cost).
 */
export function shopConfig(shopId, edits = [], validate) {
  const shop = DEMO_SHOPS[shopId] || DEMO_SHOPS.kirana;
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
      negotiation: shop.negotiation,
      products,
      faqKnowledgeBase: shop.faq,
      escalationKeywords: ['manager', 'malik', 'owner', 'human', 'complaint', 'shikayat'],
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
      products: s.products.map((p) => ({
        sku: p.sku,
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
