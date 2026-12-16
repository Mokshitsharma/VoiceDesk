import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SHOP, shopConfig } from '../src/demo/shops.js';
import { validateProducts } from '../src/services/negotiation/pricing.js';
import { DialogueManager } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';

const cfg = () => shopConfig(DEFAULT_SHOP, [], validateProducts).config;

// A caller who booked 500 kg of basmati yesterday (order still open) and bought sugar before.
const asha = {
  _id: 'c1',
  name: 'Asha Verma',
  phone: '9876543210',
  lastPurchases: [{ sku: 'ST-SUGAR-50', productName: 'Sugar', unit: 'kg', qty: 200, price: 42 }],
  openOrder: {
    _id: 'o1',
    createdAt: new Date('2026-12-15T10:00:00Z'),
    total: 45000,
    items: [{ sku: 'ST-RICE-25', productName: 'Basmati Rice', unit: 'kg', qty: 500, price: 90 }],
  },
};
const lookup = (who) => async ({ phone }) => (phone === who.phone ? structuredClone(who) : null);

async function call(lines, who = asha) {
  const c = cfg();
  const dm = new DialogueManager(c, { llm: null, customerLookup: lookup(who) });
  const st = new ConversationState(c);
  const out = [];
  for (const l of lines) out.push(await dm.respond(l, st));
  return { dm, out };
}

test('memory: a returning caller hears their open order and is asked to add to it', async () => {
  const { dm, out } = await call(['Asha Verma, 98765 43210']);
  assert.equal(dm.customer.known, true);
  assert.match(out[0].text, /Welcome back, Asha Verma! Your order from 15 Dec is still open: 500 kg of Basmati Rice, total ₹45,000\. Would you like to add to it/);
});

test('memory: "add it to my order" puts the new deal on the open order, read back with the new total', async () => {
  const { dm, out } = await call(['Asha Verma, 98765 43210', 'Yes, add to my order', 'Toor dal, 100 kg', 'Okay, done']);
  assert.equal(out[1].intent, 'add_to_order');
  assert.equal(dm.addToOrder, true);
  assert.equal(out[2].decision.qty, 100);
  assert.equal(out[3].decision.action, 'accept');
  const price = out[3].decision.price;
  assert.match(out[3].text, /adding 100 kg of Toor Dal at ₹\d+ per kg to your open order\. It now has 2 items, new total ₹/);
  assert.equal(dm.orderFlow.order.addTo, 'o1');
  assert.equal(dm.orderFlow.order.total, 45000 + 100 * price);
  const booked = await dm.respond('Yes', new ConversationState(cfg()));
  assert.equal(booked.intent, 'order_booked');
  assert.equal(dm.orderFlow.booked.newItems.length, 1);
});

test('memory: without "add", a new deal is a new order; "same again" repeats the last purchase', async () => {
  const noOpen = { ...asha, openOrder: null };
  const { dm, out } = await call(['Asha Verma, 98765 43210', 'Same again please'], noOpen);
  assert.match(out[0].text, /Last time you took 200 kg of Sugar at ₹42 per kg\. Same again, or something new\?/);
  assert.equal(out[1].decision.sku, 'ST-SUGAR-50');
  assert.equal(out[1].decision.qty, 200);
  assert.equal(dm.addToOrder, false);
});

test('memory: a new caller is not offered anything from memory', async () => {
  const { dm, out } = await call(['Ravi Kumar, 91234 56780']);
  assert.equal(dm.customer.known, false);
  assert.match(out[0].text, /^Thanks, Ravi Kumar\. What do you need today\?$/);
  const r = await dm.respond('add it to my order', new ConversationState(cfg()));
  assert.notEqual(r.intent, 'add_to_order');
});
