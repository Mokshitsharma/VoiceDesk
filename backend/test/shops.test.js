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
// The store's own config with the name-and-number step off, for tests about prices only.
const cfgNoIntake = (edits) => ({ ...cfg(edits), askContact: false });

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

test('the goal on the page can be reached: 1 quintal of basmati goes below the 100 kg rate', () => {
  const c = cfg();
  const e = new NegotiationEngine(c.products, c.negotiation);
  const q = e.decide({ sku: 'ST-RICE-25', qty: 100, intent: 'ask' });
  assert.equal(q.price, 93);
  let d = q;
  for (let i = 0; i < 6 && d.action !== 'accept'; i++) d = e.decide({ offer: 89 });
  assert.ok(d.price < 93 && d.price >= 88);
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
  const c = { ...cfgNoIntake(), businessName: 'T-Mart' };
  const r = await new DialogueManager(c, { llm: null }).respond('kya kya milta hai', new ConversationState(c));
  assert.equal(r.intent, 'catalog');
  assert.match(r.text, /rice.*oil.*TVs/);
  assert.equal(r.language, 'en');
});

test('English-only store: Hindi, Devanagari and Hinglish callers all get English replies', async () => {
  const c = cfgNoIntake();
  assert.equal(c.englishOnly, true);
  for (const said of ['basmati chawal ka rate kya hai, 20 bori chahiye', 'बासमती चावल का रेट क्या है', 'What is the rate for basmati rice?']) {
    const r = await new DialogueManager(c, { llm: null }).respond(said, new ConversationState(c));
    assert.equal(r.language, 'en', said);
    assert.doesNotMatch(r.text, /[\u0900-\u097F]/, said);
  }
});

test('English-only store: "can you do 90" is an offer of ₹90 a kg, not 2 of anything', async () => {
  const c = cfgNoIntake();
  const dm = new DialogueManager(c, { llm: null });
  const state = new ConversationState(c);
  await dm.respond('What is the rate for basmati rice? I need 20 bags.', state);
  const r = await dm.respond('Can you do 90?', state);
  assert.equal(r.parsed?.qty ?? null, null);
  assert.equal(r.parsed?.offer, 90);
  assert.equal(r.decision?.qty, 500, '20 bags of 25 kg');
  assert.ok(r.decision.price <= 96 && r.decision.price >= 88, `counter ${r.decision.price} stays between the wholesale rate and the floor`);
});

test('weight maths: tons, quintals, bags and grams become kg; retail up to 20 kg, wholesale above', () => {
  const c = cfg();
  const rice = c.products.filter((p) => p.sku === 'ST-RICE-25');
  const qty = (said) => parseBuyerTurn(`basmati rice ${said}`, rice, { englishOnly: true }).qty;
  assert.equal(qty('50 tons'), 50000);
  assert.equal(qty('1.5 ton'), 1500);
  assert.equal(qty('2 quintal'), 200);
  assert.equal(qty('20 bags'), 500);
  assert.equal(qty('500 grams'), 1);
  assert.equal(qty('15 kg'), 15);
  const e = new NegotiationEngine(c.products, c.negotiation);
  const at = (kg) => e.decide({ sku: 'ST-RICE-25', qty: kg, intent: 'ask' }).price;
  assert.equal(at(20), 110, 'retail at 20 kg');
  assert.equal(at(21), 96, 'wholesale above 20 kg');
  assert.equal(at(100), 93, '1 quintal');
  assert.equal(at(50000), 90, '50 tons');
});

test('weight maths: a price per bag, quintal or ton becomes a price per kg; a lot total is split', () => {
  const rice = cfg().products.filter((p) => p.sku === 'ST-RICE-25');
  const turn = (t) => parseBuyerTurn(t, rice, { englishOnly: true });
  assert.equal(turn('basmati 20 bags, ₹2250 per bag').offer, 90);
  assert.equal(turn('basmati 2 tons at 90000 per ton').offer, 90);
  assert.equal(turn('basmati 2 quintal, 9000 a quintal').offer, 90);
  assert.equal(turn('basmati 50 tons for 45 lakh').offer, 90);
});

test('weight maths: the reply says the rate per kg and the total, and the guard allows "50 tons"', async () => {
  const c = cfgNoIntake();
  const dm = new DialogueManager(c, { llm: null });
  const r = await dm.respond('What is the rate for basmati rice? I need 50 tons.', new ConversationState(c));
  assert.equal(r.decision.qty, 50000);
  assert.match(r.text, /₹90 per kg/);
  assert.match(r.text, /50,000 kg that comes to ₹45,00,000/);
  assert.ok(r.decision.allowedNumbers.includes(50), '50 (tons) may be repeated');
  const { checkReply } = await import('../src/services/negotiation/guard.js');
  assert.equal(checkReply('For 50 tons it is ₹90 per kg, so ₹45,00,000 in total.', r.decision).ok, true);
});

test('no sign-up: the agent asks every new caller for name and number, then answers the held request', async () => {
  const c = cfg();
  assert.equal(c.askContact, true);
  const dm = new DialogueManager(c, { llm: null });
  const st = new ConversationState(c);
  const r1 = await dm.respond('What is the rate for basmati rice? I need 50 tons.', st);
  assert.equal(r1.intent, 'ask_contact');
  assert.match(r1.text, /name and 10-digit mobile number/);
  const r2 = await dm.respond('Asha Verma', st);
  assert.equal(r2.intent, 'ask_contact');
  assert.match(r2.text, /Thanks, Asha Verma\. And your 10-digit mobile number/);
  const r3 = await dm.respond('98765 43210', st);
  assert.equal(r3.decision?.qty, 50000, 'the held 50 tons request is answered');
  assert.match(r3.text, /^Thanks, Asha Verma\./);
  assert.match(r3.text, /₹90 per kg/);
  assert.equal(dm.customer.phone, '9876543210');
});

test('no sign-up: name and number in one line; "hello" is not a name; gives up after three asks', async () => {
  const c = cfg();
  let dm = new DialogueManager(c, { llm: null });
  let r = await dm.respond('My name is Ravi Kumar and my number is 9123456780', new ConversationState(c));
  assert.equal(r.intent, 'customer_identified');
  assert.match(r.text, /Thanks, Ravi Kumar\. What do you need today\?/);
  dm = new DialogueManager(c, { llm: null });
  const st = new ConversationState(c);
  r = await dm.respond('hello', st);
  assert.equal(r.intent, 'ask_contact');
  assert.equal(dm.customer.name, null);
  r = await dm.respond('I just want rice', st);
  assert.equal(r.intent, 'ask_contact');
  r = await dm.respond('basmati rice 20 kg', st);
  assert.notEqual(r.intent, 'ask_contact', 'after three asks the call carries on');
  assert.equal(r.decision?.qty, 20);
});
