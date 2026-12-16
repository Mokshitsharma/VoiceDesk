/**
 * The public demo's one store: a fictional wholesale-and-retail shop, T-Mart (no real store
 * or brand). Calls run in English only. Its 12 products sit in three sections, each with its own pricing rule:
 *   staples      sold by the kg: retail rate up to 20 kg, wholesale above 20 kg, cheaper again
 *                from 1 quintal and 1 ton; the caller may say kg, quintals, tons or bags
 *                (packKg: the bag size), and the agent always says the rate per kg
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
  { id: 'staples', label: 'Staples by weight', rule: 'Priced per kg. Up to 20 kg is the retail rate. Above 20 kg the wholesale rate applies automatically, and it drops again from 1 quintal (100 kg) and 1 ton.' },
  { id: 'packaged', label: 'Packaged goods', rule: 'Fixed shelf price for a few pieces. Buy by the case and the case rate is open to bargaining.' },
  { id: 'electronics', label: 'Electronics', rule: 'A little room to bargain on one piece. Dealer rates from 5 pieces (fans from 10).' },
];

const STORE_PRODUCTS = [
  // Per kg. Tiers: wholesale above 20 kg, then 1 quintal, then 1 ton. packKg: one bag.
  { ...P('staples', 'ST-RICE-25', 'Basmati Rice', ['basmati', 'chawal', 'chaval', 'rice', 'चावल', 'बासमती'], 'kg', 120, 110, 84, 88, [[21, 96], [100, 93], [1000, 90]]), packKg: 25 },
  { ...P('staples', 'ST-ATTA-10', 'Wheat Flour (Atta)', ['atta', 'aata', 'flour', 'gehun', 'आटा'], 'kg', 52, 48, 38, 40, [[21, 44], [100, 43], [1000, 42]]), packKg: 10 },
  { ...P('staples', 'ST-DAL-25', 'Toor Dal', ['tuar', 'toor', 'tur', 'arhar', 'dal', 'daal', 'दाल', 'तुअर', 'अरहर'], 'kg', 150, 140, 117, 122, [[21, 130], [100, 127], [1000, 124]]), packKg: 25 },
  { ...P('staples', 'ST-SUGAR-50', 'Sugar', ['shakkar', 'cheeni', 'chini', 'sugar', 'शक्कर', 'चीनी'], 'kg', 50, 46, 38, 40, [[21, 43], [100, 42], [1000, 41]]), packKg: 50 },
  P('packaged', 'PK-OIL-1', 'Sunflower Oil 1 litre', ['sunflower', 'oil', 'tel', 'refined', 'तेल'], 'pouch', 175, 155, 132, 140, [[12, 150], [60, 145]], false),
  P('packaged', 'PK-TEA-250', 'Tea Leaves 250 g', ['chai patti', 'chai', 'tea', 'patti', 'चाय'], 'packet', 150, 135, 112, 120, [[24, 128]], false),
  P('packaged', 'PK-SOAP-4', 'Bath Soap, pack of 4', ['soap', 'sabun', 'साबुन'], 'pack', 180, 160, 132, 142, [[12, 152], [48, 148]], false),
  P('packaged', 'PK-BISCUIT', 'Biscuits, family pack', ['biscuit', 'biscuits', 'biskut', 'बिस्कुट'], 'packet', 60, 55, 44, 48, [[24, 52]], false),
  P('electronics', 'EL-TV-43', 'Smart LED TV 43 inch', ['43 inch', 'tv', 'television', 'smart tv', 'led tv', 'bada tv', 'टीवी'], 'piece', 33000, 28500, 25200, 26500, [[5, 27200], [20, 26800]]),
  P('electronics', 'EL-FRIDGE', 'Refrigerator 250 litre', ['fridge', 'refrigerator', 'फ्रिज'], 'piece', 30000, 26000, 22800, 24000, [[5, 25000]]),
  P('electronics', 'EL-FAN', 'Ceiling Fan 1200 mm', ['ceiling fan', 'fan', 'pankha', 'पंखा'], 'piece', 3200, 2600, 2150, 2300, [[10, 2450], [50, 2380]]),
  P('electronics', 'EL-MIXER', 'Mixer Grinder 750 W', ['mixer', 'grinder', 'mixie', 'mixer grinder', 'मिक्सर'], 'piece', 4500, 3600, 3000, 3200, [[5, 3400]]),
];

/**
 * What the agent says when asked about a product: brand, maker, dates, stock. Every brand and
 * company here is made up for the demo. Dates are relative to today (mfgDaysAgo, shelfLifeDays),
 * so the demo never sells expired stock. Electronics have a warranty instead of an expiry.
 */
const DETAILS = {
  'ST-RICE-25': { brand: 'Harvest Lane', maker: 'Harvest Lane Foods, Karnal', mfgDaysAgo: 20, shelfLifeDays: 365, stock: 60000, note: 'long-grain rice, aged one year' },
  'ST-ATTA-10': { brand: 'Golden Sheaf', maker: 'Golden Sheaf Mills, Indore', mfgDaysAgo: 10, shelfLifeDays: 90, stock: 25000, note: 'whole-wheat chakki atta' },
  'ST-DAL-25': { brand: 'Desi Pantry', maker: 'Desi Pantry Pulses, Latur', mfgDaysAgo: 25, shelfLifeDays: 270, stock: 18000, note: 'unpolished toor dal' },
  'ST-SUGAR-50': { brand: 'SweetFields', maker: 'SweetFields Sugar, Kolhapur', mfgDaysAgo: 30, shelfLifeDays: 730, stock: 40000, note: 'S-30 crystal sugar' },
  'PK-OIL-1': { brand: 'Brightfield', maker: 'Brightfield Oils, Rajkot', mfgDaysAgo: 15, shelfLifeDays: 270, stock: 600, note: 'refined sunflower oil' },
  'PK-TEA-250': { brand: 'Hill Mist', maker: 'Hill Mist Tea, Dibrugarh', mfgDaysAgo: 40, shelfLifeDays: 540, stock: 300, note: 'Assam CTC tea' },
  'PK-SOAP-4': { brand: 'Clearbrook', maker: 'Clearbrook Home Care, Baddi', mfgDaysAgo: 60, shelfLifeDays: 1095, stock: 200, note: 'four 100 g bars' },
  'PK-BISCUIT': { brand: 'Morning Crunch', maker: 'Morning Crunch Bakers, Pune', mfgDaysAgo: 12, shelfLifeDays: 180, stock: 500, note: 'butter biscuits, 600 g' },
  'EL-TV-43': { brand: 'Voltara', maker: 'Voltara Electronics, Noida', mfgDaysAgo: 75, warranty: '1 year, and 2 years on the panel', stock: 14, note: 'full HD smart TV' },
  'EL-FRIDGE': { brand: 'Frostline', maker: 'Frostline Appliances, Pune', mfgDaysAgo: 90, warranty: '1 year, and 10 years on the compressor', stock: 9, note: 'double door, 3-star' },
  'EL-FAN': { brand: 'AeroBreeze', maker: 'AeroBreeze Fans, Kolkata', mfgDaysAgo: 60, warranty: '2 years', stock: 80, note: '1200 mm, 3 blades' },
  'EL-MIXER': { brand: 'Spinwell', maker: 'Spinwell Appliances, Coimbatore', mfgDaysAgo: 45, warranty: '2 years, and 5 years on the motor', stock: 30, note: '750 W, 3 jars' },
};
for (const p of STORE_PRODUCTS) p.details = DETAILS[p.sku];

export const DEMO_SHOPS = {
  store: {
    id: 'store',
    label: 'T-Mart',
    description: 'A wholesale-and-retail store: staples by weight (retail or wholesale), packaged goods, and electronics.',
    businessName: 'T-Mart',
    sellerRole: 'salesperson at a wholesale-and-retail store',
    greeting: 'Hello, this is T-Mart. We have everything from rice, flour, dal and oil to TVs and fridges. Before we start, may I have your name and 10-digit mobile number?',
    greetingKnown: 'Hello {name}, this is T-Mart. We have everything from rice, flour, dal and oil to TVs and fridges. May I have your 10-digit mobile number?',
    // The agent asks every new caller for their name and mobile number (no sign-up on the page).
    askContact: true,
    voicePersona: 'friendly, sharp shopkeeper; polite; packaged goods have a fixed shelf price, cases and bulk can be discussed',
    language: 'en',
    // English only for now: replies, speech-to-text and the page all use English. The Hindi and
    // Hinglish code stays; drop this flag to bring them back.
    englishOnly: true,
    negotiation: { maxRounds: 4, concessionStyle: 'normal', openingMarginPct: 0, allowFinalOffer: true },
    catalogSummary: {
      hinglish: 'Hamare paas teen tarah ka maal hai: bori mein chawal, atta, dal aur shakkar; packet mein tel, chai patti, sabun aur biscuit; aur TV, fridge, pankha aur mixer. Kya chahiye?',
      hi: 'हमारे पास तीन तरह का माल है: बोरी में चावल, आटा, दाल और शक्कर; पैकेट में तेल, चाय पत्ती, साबुन और बिस्कुट; और टीवी, फ्रिज, पंखा और मिक्सर। क्या चाहिए?',
      en: 'We have three kinds of goods: rice, atta, dal and sugar by the kg, retail or wholesale; oil, tea, soap and biscuits in packs; and TVs, fridges, fans and mixers. What do you need?',
    },
    tryLines: {
      hinglish: ['What is the rate for basmati rice? I need 50 tons.', 'Can you do 89 a kg?'],
      hi: ['What is the rate for basmati rice? I need 50 tons.', 'Can you do 89 a kg?'],
      en: ['What is the rate for basmati rice? I need 50 tons.', 'Can you do 89 a kg?'],
    },
    // The page's challenge: this product at this quantity, below a price worked out from the rates.
    goal: { sku: 'ST-RICE-25', qty: 100 },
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
      askContact: !!shop.askContact,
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
        packKg: p.packKg || null,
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
