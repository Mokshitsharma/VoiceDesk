import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFloorCheck } from '../eval/floor.mjs';
import { parseNumbers } from '../src/services/negotiation/numbers.js';
import { parseBuyerTurn, extractPhone, extractName, matchProduct } from '../src/services/negotiation/parser.js';
import { detectLanguage } from '../src/services/negotiation/language.js';
import { NegotiationEngine } from '../src/services/negotiation/NegotiationEngine.js';
import { floorFor, openingPrice, validateProducts } from '../src/services/negotiation/pricing.js';
import { checkReply, guardReply, safeTemplate } from '../src/services/negotiation/guard.js';
import { parseExtractJson } from '../src/services/negotiation/phrasing.js';
import { DEMO_PRODUCTS } from './helpers/mocks.js';

const nums = (t) => parseNumbers(t).map((n) => [n.value, n.role]);

test('number parser: digits, rupee signs, Hindi / English / Devanagari number words', () => {
  assert.deepEqual(nums('paanch sau'), [[500, 'unknown']]);
  assert.deepEqual(nums('500 rupaye'), [[500, 'price']]);
  assert.deepEqual(nums('₹480'), [[480, 'price']]);
  assert.deepEqual(nums('Rs. 1,200'), [[1200, 'price']]);
  assert.deepEqual(nums('480/-'), [[480, 'price']]);
  assert.deepEqual(nums('do sau pachaas mein de do'), [[250, 'price']]);
  assert.deepEqual(nums('saade chaar sau'), [[450, 'unknown']]);
  assert.deepEqual(nums('dedh hazaar'), [[1500, 'unknown']]);
  assert.deepEqual(nums('do hazaar paanch sau'), [[2500, 'unknown']]);
  assert.deepEqual(nums('chaar sau assi mein'), [[480, 'price']]);
  assert.deepEqual(nums('four hundred fifty rupees'), [[450, 'price']]);
  assert.deepEqual(nums('one thousand two hundred and fifty'), [[1250, 'unknown']]);
  assert.deepEqual(nums('forty five'), [[45, 'unknown']]);
  assert.deepEqual(nums('1.5k'), [[1500, 'unknown']]);
  assert.deepEqual(nums('पाँच सौ रुपये'), [[500, 'price']]);
  assert.deepEqual(nums('दो हज़ार में दो'), [[2000, 'price']]);
  assert.deepEqual(nums('१२०० का'), [[1200, 'price']]);
  assert.deepEqual(nums('bhai 50 bori chawal chahiye'), [[50, 'qty']]);
  assert.deepEqual(nums('teen tin tel'), [[3, 'qty']]);
  assert.deepEqual(nums('20 kg ka rate'), [[20, 'qty']]);
  assert.deepEqual(nums('480 per kg'), [[480, 'price']]);
  // everyday words that are also numbers are not read as numbers
  assert.deepEqual(nums('de do bhai'), []);
  assert.deepEqual(nums('ek baat batao'), []);
  assert.deepEqual(nums('saath mein do kilo'), [[2, 'qty']]);
});

test('buyer turn parser: product, quantity, offer, intent; phone numbers are not prices', () => {
  const p = (t, ctx) => parseBuyerTurn(t, DEMO_PRODUCTS, ctx);
  let r = p('bhai 20 bori chawal chahiye, kya rate hai');
  assert.equal(r.sku, null, 'chawal fits two products: ambiguous');
  assert.deepEqual(r.ambiguous, ['RICE-BAS-25', 'RICE-KOL-25']);
  assert.equal(r.qty, 20);
  assert.equal(p('chawal 1280 mein', { activeSku: 'RICE-KOL-25', lastOffer: 1300 }).sku, 'RICE-KOL-25', 'the product in play settles it');
  r = p('bhai 20 bori kolam chawal chahiye, kya rate hai');
  assert.equal(r.sku, 'RICE-KOL-25', 'a word only one product has decides it');
  assert.equal(r.qty, 20);
  assert.equal(r.offer, null);
  assert.equal(r.intent, 'ask');
  r = p('basmati chawal 2300 mein de do');
  assert.equal(r.sku, 'RICE-BAS-25', 'longest alias wins');
  assert.equal(r.offer, 2300);
  assert.equal(r.intent, 'push');
  r = p('paanch sau', { activeSku: 'ATTA-SHB-10', lastOffer: 455 });
  assert.equal(r.offer, 500, 'bare number near our price is an offer');
  r = p('50 bori ka 115000', { activeSku: 'SUGAR-50', lastOffer: 2180 });
  assert.equal(r.qty, 50);
  assert.equal(r.offer, 2300, 'lot total becomes a per-unit offer');
  r = p('mera number 98765 43210 hai, sugar 10 bori');
  assert.equal(r.phone, '9876543210');
  assert.equal(r.qty, 10);
  assert.equal(r.offer, null);
  assert.equal(p('theek hai pakka', { activeSku: 'POHA-25', lastOffer: 1240 }).intent, 'accept');
  assert.equal(p('nahi chalega, kam karo', { activeSku: 'POHA-25', lastOffer: 1240 }).intent, 'push');
  assert.equal(p('rehne do bhai', { activeSku: 'POHA-25', lastOffer: 1240 }).intent, 'reject');
  assert.equal(p('too expensive').intent, 'push');
  assert.equal(p('kuch toh 7 chahiye').needsFallback, true, 'number with no product: ask the LLM');
  assert.equal(p('poha 7 bori').needsFallback, false);
});

test('names, phones, products and language register', () => {
  assert.equal(extractPhone('+91 98765-43210'), '9876543210');
  assert.equal(extractPhone('order 500 bags'), null);
  assert.equal(extractName('mera naam Ramesh Jain hai'), 'Ramesh Jain');
  assert.equal(extractName('Suresh bol raha hoon'), 'Suresh');
  assert.equal(extractName('this is Priya'), 'Priya');
  assert.equal(extractName('chawal ka rate'), null);
  assert.equal(matchProduct('चीनी चाहिए', DEMO_PRODUCTS).sku, 'SUGAR-50');
  assert.equal(matchProduct('ek bar aur', DEMO_PRODUCTS), null);
  assert.equal(detectLanguage('चीनी का भाव क्या है'), 'hi');
  assert.equal(detectLanguage('what is the price of sugar'), 'en');
  assert.equal(detectLanguage('bhai cheeni ka rate kya hai'), 'hinglish');
  assert.equal(detectLanguage('sugar ka price kya hai'), 'hinglish');
  assert.equal(detectLanguage('480', 'hi'), 'hi', 'numbers only keeps the previous register');
});

test('engine: quote, shrinking counters, final offer, accept; bulk tier as a lever', () => {
  const e = new NegotiationEngine(DEMO_PRODUCTS, {});
  const q = e.decide({ sku: 'DAL-TUR-25', qty: 3, intent: 'ask' });
  assert.deepEqual([q.action, q.price], ['quote', 3300]);
  const steps = [];
  let d = q;
  for (const offer of [3000, 3050, 3100, 3120]) {
    d = e.decide({ offer, intent: 'push' });
    steps.push(d.price);
    assert.ok(d.tierHint == null || d.tierHint.minQty === 10, 'take 10 and I can do the tier price');
  }
  assert.equal(d.action, 'final_offer');
  const gaps = [3300 - steps[0], steps[0] - steps[1]];
  assert.ok(gaps[0] >= gaps[1], `steps shrink: ${steps}`);
  assert.ok(steps.every((s) => s >= floorFor(DEMO_PRODUCTS[7], 3)));
  const after = e.decide({ offer: 3100, intent: 'push' });
  assert.equal(after.action, 'walk_away_ok');
  const acc = e.decide({ intent: 'accept' });
  assert.deepEqual([acc.action, acc.price], ['accept', d.price]);
  const [deal] = e.deals();
  assert.equal(deal.outcome, 'closed');
  assert.equal(deal.finalPrice, d.price);
});

test('engine: accepts an offer at or above what it would concede to; holds on lowballs', () => {
  const e = new NegotiationEngine(DEMO_PRODUCTS, {});
  e.decide({ sku: 'SUGAR-50', qty: 10, intent: 'ask' }); // 2160 tier price
  const a = e.decide({ offer: 2150 });
  assert.deepEqual([a.action, a.price], ['accept', 2150]);
  const e2 = new NegotiationEngine(DEMO_PRODUCTS, {});
  e2.decide({ sku: 'SUGAR-50', qty: 10, intent: 'ask' });
  const h = e2.decide({ offer: 1000 });
  assert.equal(h.action, 'hold');
  assert.equal(h.price, 2160);
  e2.decide({ offer: 1000 });
  assert.equal(e2.decide({ offer: 1000 }).action, 'walk_away_ok', 'repeated lowballs end in walk-away');
});

test('engine: below the first bulk tier the floor is the tier price; the hard floor holds above it', () => {
  const atta = DEMO_PRODUCTS.find((p) => p.sku === 'ATTA-SHB-10');
  assert.equal(floorFor(atta, 5), 445);
  assert.equal(floorFor(atta, 20), 425);
  assert.equal(openingPrice(atta, 100, { openingMarginPct: 0 }), 435);
  assert.equal(openingPrice(atta, 1, { openingMarginPct: 50 }), 520, 'opening margin capped at MRP');
});

test('engine property: no decision and no deal is ever below the floor (5,000 random negotiations)', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const intents = [null, 'push', 'accept', 'reject', 'ask'];
  let checked = 0;
  for (let n = 0; n < 5000; n++) {
    const settings = { maxRounds: 1 + Math.floor(rnd() * 8), concessionStyle: rnd() < 0.5 ? 'slow' : 'normal', openingMarginPct: Math.floor(rnd() * 20), allowFinalOffer: rnd() < 0.8 };
    const e = new NegotiationEngine(DEMO_PRODUCTS, settings);
    const p = DEMO_PRODUCTS[Math.floor(rnd() * DEMO_PRODUCTS.length)];
    const turns = 1 + Math.floor(rnd() * 12);
    for (let t = 0; t < turns; t++) {
      const qty = rnd() < 0.3 ? 1 + Math.floor(rnd() * 120) : null;
      const offer = rnd() < 0.7 ? Math.round(p.sellingPrice * (0.3 + rnd() * 1.0)) : null;
      const d = e.decide({ sku: t === 0 || rnd() < 0.1 ? p.sku : null, qty, offer, intent: intents[Math.floor(rnd() * intents.length)] });
      const floor = floorFor(p, d.qty);
      assert.ok(d.price >= floor, `decision ${d.action} ${d.price} < floor ${floor}`);
      assert.ok(d.price >= p.floorPrice);
      assert.equal(d.floor, floor);
      checked++;
    }
    e.finish();
    for (const deal of e.deals()) assert.ok(deal.finalPrice >= deal.floorPrice && deal.finalPrice >= p.floorPrice);
  }
  assert.ok(checked > 20000);
});

test('engine property: the live T-Mart store is never sold below its floor (3,000 random negotiations)', () => {
  const r = runFloorCheck(3000);
  assert.deepEqual(r.examples, []);
  assert.equal(r.violations, 0);
  assert.equal(r.products, 12, 'every item in the store was bargained for');
  assert.ok(r.decisions > 15000 && r.closed > 500);
  for (const a of ['quote', 'counter', 'hold', 'accept', 'final_offer', 'walk_away_ok']) assert.ok(r.actions[a] > 100, `${a} was exercised`);
});

test('floor guard: off-floor, undecided or missing prices are replaced; good phrasing passes', () => {
  const d = { action: 'counter', name: 'Indori Poha 25 kg', unit: 'bori', qty: 20, price: 1230, floor: 1170, allowedPrices: [1230, 24600, 1220], allowedNumbers: [20, 20], tierHint: { minQty: 20, price: 1220 } };
  assert.equal(checkReply('Chaliye, aapke liye ₹1230 per bori kar deta hoon.', d).ok, true);
  assert.equal(checkReply('20 bori ka total 24600 rupaye, yaani 1230 per bori.', d).ok, true);
  assert.equal(checkReply('Poha 25 kg wala ₹1230 mein.', d).ok, true, 'numbers from the product name are fine');
  assert.match(checkReply('Chalo ₹1150 mein le jao.', d).reason, /below floor/);
  assert.match(checkReply('Theek hai ₹1200 kar dete hain.', d).reason, /differs from decided/);
  assert.match(checkReply('barah sau rupaye final.', d).reason, /differs|below/);
  assert.match(checkReply('Pichhli baar 1180 diya tha, ab ₹1230.', d).reason, /number: unexpected|differs/);
  assert.match(checkReply('Bahut accha rate hai bhai.', d).reason, /missing/);
  assert.equal(checkReply('', d).reason, 'empty');
  const clarify = { action: 'clarify', price: null, allowedPrices: [], allowedNumbers: [] };
  assert.equal(checkReply('Kaunsa maal chahiye?', clarify).ok, true);
  assert.equal(checkReply('Poha ₹1100 ka hai, kitna chahiye?', clarify).ok, false);
  const g = guardReply('ek hazaar ek sau pachaas mein de dunga', d, 'hinglish');
  assert.equal(g.blocked, true);
  assert.equal(g.text, safeTemplate(d, 'hinglish'));
  assert.match(g.text, /₹1230 per bori.*20 bori lo, toh ₹1220/);
  for (const lang of ['hi', 'en', 'hinglish']) {
    for (const action of ['quote', 'counter', 'hold', 'accept', 'final_offer', 'walk_away_ok']) {
      assert.equal(checkReply(safeTemplate({ ...d, action }, lang), { ...d, action }).ok, true, `${lang} ${action} template passes its own guard`);
    }
  }
});

test('LLM extraction output is validated; product list validation', () => {
  assert.deepEqual(parseExtractJson('sure: {"sku":"POHA-25","qty":5,"offerPerUnit":1200,"intent":"push"}', DEMO_PRODUCTS), { sku: 'POHA-25', qty: 5, offer: 1200, intent: 'push' });
  assert.deepEqual(parseExtractJson('{"sku":"NOPE","qty":-1,"offerPerUnit":"x","intent":"steal"}', DEMO_PRODUCTS), { sku: null, qty: null, offer: null, intent: null });
  assert.deepEqual(parseExtractJson('not json', DEMO_PRODUCTS), { sku: null, qty: null, offer: null, intent: null });
  assert.equal(validateProducts(DEMO_PRODUCTS), null);
  assert.match(validateProducts([{ sku: 'a', name: 'A', unit: 'kg', costPrice: 10, floorPrice: 9, sellingPrice: 12 }]), /at least costPrice/);
  assert.match(validateProducts({}), /array/);
});

test('floor guard ignores numbers that are part of the product name', () => {
  const d = { action: 'quote', name: 'Cream Biscuit (carton of 96)', unit: 'carton', qty: 1, price: 840, floor: 828, allowedPrices: [840], allowedNumbers: [1] };
  assert.equal(checkReply('Cream Biscuit (carton of 96) ka rate ₹840 per carton hai.', d).ok, true);
  assert.equal(checkReply('Cream Biscuit ka ₹96 hai.', d).ok, false);
});
