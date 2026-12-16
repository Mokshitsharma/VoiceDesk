import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SHOPS, SHOP_IDS, DEFAULT_SHOP, shopConfig, publicShops } from '../src/demo/shops.js';
import { validateProducts, floorFor } from '../src/services/negotiation/pricing.js';
import { NegotiationEngine } from '../src/services/negotiation/NegotiationEngine.js';
import { parseBuyerTurn } from '../src/services/negotiation/parser.js';
import { safeTemplate } from '../src/services/negotiation/guard.js';
import { DialogueManager } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';

const cfg = (edits) => shopConfig(DEFAULT_SHOP, edits, validateProducts).config;

test('one demo store: it passes the product rules, every product has a known section, no aliases reach the page', () => {
  assert.deepEqual(SHOP_IDS, ['store']);
  const store = DEMO_SHOPS.store;
  assert.equal(validateProducts(store.products), null);
  const sections = new Set(store.categories.map((c) => c.id));
  assert.ok(store.products.every((p) => sections.has(p.category)));
  for (const s of publicShops()) assert.ok(s.products.every((p) => !('aliases' in p) && p.category));
  assert.equal(shopConfig('kirana', [], validateProducts).config.shop, 'store', 'an old shop id gets the store');
});

test('no word the caller is likely to say fits two products', () => {
  const { products } = cfg();
  for (const p of products) {
    for (const a of p.aliases) assert.equal(parseBuyerTurn(`${a} ka rate`, products).ambiguous, null, a);
  }
});

test('packaged goods: fixed shelf price for a few; the case rate is bargainable', () => {
  const c = cfg();
  const e = new NegotiationEngine(c.products, c.negotiation);
  assert.equal(e.decide({ sku: 'PK-OIL-1', qty: 2, intent: 'ask' }).price, 155);
  for (const offer of [140, 150, 120]) {
    const d = e.decide({ offer });
    assert.equal(d.price, 155);
    assert.equal(d.fixedPrice, true);
    assert.notEqual(d.action, 'counter');
  }
  assert.match(safeTemplate(e.decide({ offer: 140 }), 'en'), /fixed price/);
  const bulk = new NegotiationEngine(c.products, c.negotiation);
  bulk.decide({ sku: 'PK-OIL-1', qty: 60, intent: 'ask' });
  const d = bulk.decide({ offer: 140 });
  assert.equal(d.fixedPrice, false);
  assert.ok(d.price <= 145 && d.price >= floorFor(c.products.find((p) => p.sku === 'PK-OIL-1'), 60));
});

test('the goal on the page can be reached: 20 bori basmati goes below the 20-bori rate', () => {
  const c = cfg();
  const e = new NegotiationEngine(c.products, c.negotiation);
  const q = e.decide({ sku: 'ST-RICE-25', qty: 20, intent: 'ask' });
  assert.equal(q.price, 2300);
  let d = q;
  for (let i = 0; i < 6 && d.action !== 'accept'; i++) d = e.decide({ offer: 2230 });
  assert.ok(d.price < 2300 && d.price >= 2220);
});

test('seller edits: invalid edits are refused; a price change restarts that product only', () => {
  assert.match(shopConfig(DEFAULT_SHOP, [{ sku: 'EL-FAN', floorPrice: 10 }], validateProducts).error, /costPrice/);
  assert.equal(shopConfig(DEFAULT_SHOP, [{ sku: 'NOPE', sellingPrice: 1 }], validateProducts).error, undefined);
  const c = cfg();
  const e = new NegotiationEngine(c.products, c.negotiation);
  e.decide({ sku: 'EL-FAN', intent: 'ask' });
  e.decide({ offer: 2400 });
  e.decide({ sku: 'EL-MIXER', offer: 3600 });
  e.decide({ intent: 'accept' }); // mixer closed
  const restarted = e.setProducts(cfg([{ sku: 'EL-FAN', sellingPrice: 2500 }, { sku: 'EL-MIXER', sellingPrice: 3550 }]).products);
  assert.deepEqual(restarted, ['EL-FAN']);
  assert.equal(e.decide({ sku: 'EL-FAN', intent: 'ask' }).price, 2500);
  assert.equal(e.deals().find((d) => d.sku === 'EL-MIXER').outcome, 'closed');
});

test('numbers inside a product name are not read as quantity or price', () => {
  const { products } = cfg();
  const t = parseBuyerTurn('43 inch TV ka rate kya hai', products);
  assert.equal(t.sku, 'EL-TV-43');
  assert.equal(t.qty, null);
  assert.equal(t.offer, null);
  const u = parseBuyerTurn('2 tv chahiye, 27 hazaar mein', products);
  assert.equal(u.qty, 2);
  assert.equal(u.offer, 27000);
});

test('"what do you sell?" gets the store summary of all three sections', async () => {
  const c = { ...cfg(), businessName: 'T-Mart' };
  const r = await new DialogueManager(c, { llm: null }).respond('kya kya milta hai', new ConversationState(c));
  assert.equal(r.intent, 'catalog');
  assert.match(r.text, /rice.*oil.*TVs/);
  assert.equal(r.language, 'en');
});

test('English-only store: Hindi, Devanagari and Hinglish callers all get English replies', async () => {
  const c = cfg();
  assert.equal(c.englishOnly, true);
  for (const said of ['basmati chawal ka rate kya hai, 20 bori chahiye', 'बासमती चावल का रेट क्या है', 'What is the rate for basmati rice?']) {
    const r = await new DialogueManager(c, { llm: null }).respond(said, new ConversationState(c));
    assert.equal(r.language, 'en', said);
    assert.doesNotMatch(r.text, /[\u0900-\u097F]/, said);
  }
});

test('English-only store: "can you do 2200" is an offer of 2200, not 2 bags', async () => {
  const c = cfg();
  const dm = new DialogueManager(c, { llm: null });
  const state = new ConversationState(c);
  await dm.respond('What is the rate for basmati rice? I need 20 bags.', state);
  const r = await dm.respond('Can you do 2200?', state);
  assert.equal(r.parsed?.qty ?? null, null);
  assert.equal(r.parsed?.offer, 2200);
  assert.equal(r.decision?.qty, 20);
  assert.ok(r.decision.price <= 2300, `counter ${r.decision.price} must not rise above the 20-bag rate`);
});
