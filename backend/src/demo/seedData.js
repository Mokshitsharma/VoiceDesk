/**
 * Demo business: a fictional Indore FMCG / kirana wholesaler with 20 products.
 * Prices are per unit in rupees (illustrative, late-2026 wholesale levels), each with
 * cost < floor <= tier prices <= selling <= MRP. Used by scripts/seed-demo.mjs, the
 * negotiation eval and the tests.
 */
const P = (sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice, bulkTiers) => ({
  sku, name, aliases, unit, mrp, sellingPrice, costPrice, floorPrice,
  bulkTiers: bulkTiers.map(([minQty, pricePerUnit]) => ({ minQty, pricePerUnit })),
});

export const DEMO_PRODUCTS = [
  P('RICE-BAS-25', 'Basmati Chawal 25 kg', ['basmati', 'basmati chawal', 'basmati rice', 'बासमती'], 'bori', 2600, 2350, 2150, 2220, [[10, 2300], [50, 2260]]),
  P('RICE-KOL-25', 'Kolam Chawal 25 kg', ['kolam', 'chawal', 'chaval', 'rice', 'चावल'], 'bori', 1500, 1320, 1200, 1250, [[10, 1300], [40, 1270]]),
  P('ATTA-SHB-10', 'Sharbati Atta 10 kg', ['atta', 'aata', 'sharbati', 'wheat flour', 'flour', 'आटा'], 'bag', 520, 455, 405, 425, [[20, 445], [100, 435]]),
  P('ATTA-CHK-50', 'Chakki Atta 50 kg', ['chakki atta', 'chakki aata', 'atta bori', 'चक्की आटा'], 'bori', 1900, 1680, 1540, 1590, [[10, 1650]]),
  P('OIL-SOY-15', 'Soyabean Tel 15 litre', ['soyabean', 'soybean', 'soya tel', 'soyabean oil', 'refined', 'tel', 'oil', 'सोयाबीन', 'तेल'], 'tin', 2250, 1980, 1840, 1890, [[10, 1950], [50, 1920]]),
  P('OIL-MUS-12', 'Sarson Tel 1 litre (peti of 12)', ['sarson', 'sarso', 'mustard', 'mustard oil', 'sarson tel', 'सरसों'], 'peti', 2280, 1950, 1800, 1850, [[10, 1920]]),
  P('SUGAR-50', 'Shakkar 50 kg', ['shakkar', 'cheeni', 'chini', 'sugar', 'शक्कर', 'चीनी'], 'bori', 2400, 2180, 2060, 2100, [[10, 2160], [50, 2130]]),
  P('DAL-TUR-25', 'Tuar Dal 25 kg', ['tuar', 'toor', 'tur', 'arhar', 'tuar dal', 'toor dal', 'तुअर', 'अरहर'], 'bori', 3750, 3300, 3050, 3150, [[10, 3260]]),
  P('DAL-CHN-30', 'Chana Dal 30 kg', ['chana', 'chana dal', 'channa', 'चना'], 'bori', 2900, 2550, 2350, 2420, [[10, 2510]]),
  P('DAL-MNG-25', 'Moong Dal 25 kg', ['moong', 'mung', 'moong dal', 'मूंग'], 'bori', 3200, 2800, 2580, 2660, [[10, 2760]]),
  P('POHA-25', 'Indori Poha 25 kg', ['poha', 'pauha', 'पोहा'], 'bori', 1450, 1250, 1130, 1170, [[20, 1220]]),
  P('BESAN-25', 'Besan 25 kg', ['besan', 'gram flour', 'बेसन'], 'bori', 2450, 2150, 1960, 2030, [[10, 2110]]),
  P('SALT-25', 'Namak 1 kg (bag of 25)', ['namak', 'salt', 'नमक'], 'bag', 625, 480, 420, 445, [[20, 465]]),
  P('TEA-1', 'Chai Patti 1 kg', ['chai patti', 'chai', 'tea', 'patti', 'चाय'], 'packet', 560, 470, 420, 440, [[24, 460], [100, 452]]),
  P('SOAP-BATH-72', 'Nahane ka Sabun (carton of 72)', ['sabun', 'nahane ka sabun', 'bath soap', 'soap', 'साबुन'], 'carton', 2880, 2450, 2250, 2320, [[10, 2410]]),
  P('SOAP-DET-40', 'Kapde dhone ki Bar (carton of 40)', ['detergent bar', 'kapde ka sabun', 'washing bar'], 'carton', 1000, 860, 780, 810, [[10, 845]]),
  P('DET-PWD-20', 'Detergent Powder 1 kg (bag of 20)', ['detergent', 'washing powder', 'powder'], 'bag', 1800, 1520, 1400, 1440, [[10, 1495]]),
  P('BIS-GLU-144', 'Glucose Biscuit (carton of 144)', ['glucose biscuit', 'biscuit', 'biskut', 'बिस्कुट'], 'carton', 720, 630, 590, 605, [[10, 620], [50, 612]]),
  P('BIS-CRM-96', 'Cream Biscuit (carton of 96)', ['cream biscuit', 'cream'], 'carton', 960, 840, 785, 805, [[10, 828]]),
  P('NOODLE-96', 'Instant Noodles (peti of 96)', ['noodles', 'noodle', 'नूडल्स'], 'peti', 1344, 1180, 1100, 1130, [[10, 1165]]),
];

export const DEMO_CLIENT = {
  businessName: 'Malwa Wholesale Traders (demo)',
  industry: 'fmcg-wholesale',
  isPublicDemo: true,
  config: {
    greeting: 'Namaste, Malwa Wholesale Traders, Indore se bol raha hoon. Bataiye kya maal chahiye? Aur aapka shubh naam?',
    voicePersona: 'friendly, sharp Indori wholesale seller; respectful, never rude',
    language: 'hinglish',
    products: DEMO_PRODUCTS,
    negotiation: { maxRounds: 4, concessionStyle: 'normal', openingMarginPct: 0, allowFinalOffer: true },
    faqKnowledgeBase: [
      { question: 'Delivery kab tak hogi? When is delivery?', answer: 'Indore city mein agle din delivery ho jaati hai, bahar ke liye transport se do-teen din.' },
      { question: 'Payment kaise karna hai? UPI or credit?', answer: 'UPI, cash aur cheque chalta hai. Purane graahakon ke liye pandrah din ka udhaar bhi hai.' },
      { question: 'Dukaan kahan hai? Where is the shop located?', answer: 'Hum Siyaganj, Indore mein hain. Yeh demo ki dukaan hai, asli nahi.' },
      { question: 'Dukaan kab khulti hai? Shop timings?', answer: 'Subah das se shaam aath baje tak, Ravivaar band.' },
    ],
    escalationKeywords: ['manager', 'malik', 'owner', 'human', 'complaint', 'shikayat', 'insaan'],
  },
};
