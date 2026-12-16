import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SHOP, shopConfig } from '../src/demo/shops.js';
import { validateProducts } from '../src/services/negotiation/pricing.js';
import { DialogueManager } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';

const cfg = () => {
  const c = shopConfig(DEFAULT_SHOP, [], validateProducts).config;
  return { ...c, askContact: false };
};
async function call(lines) {
  const c = cfg();
  const dm = new DialogueManager(c, { llm: null });
  const st = new ConversationState(c);
  const out = [];
  for (const l of lines) out.push(await dm.respond(l, st));
  return { dm, out };
}

test('details: brand, maker, packed and best-before dates, price and stock', async () => {
  const { out } = await call(['Which company is the basmati rice? What is the expiry date?']);
  assert.equal(out[0].intent, 'product_details');
  assert.match(out[0].text, /^Basmati Rice is Harvest Lane, made by Harvest Lane Foods, Karnal: long-grain rice, aged one year\. This lot was packed on \d+ \w{3} \d{4} and is best before \d+ \w{3} \d{4}\. It is ₹110 per kg, ₹96 from 21 kg\. We have 60,000 kg in stock\.$/);
  const [packed, best] = [...out[0].text.matchAll(/(\d+ \w{3} \d{4})/g)].map((m) => new Date(m[1]));
  assert.ok(packed < new Date() && best > new Date(), 'not expired');
});

test('details: the product being discussed, with the price on this call; electronics give warranty', async () => {
  const { out } = await call(['Rate for basmati rice, 500 kg?', 'Can you do 85?', 'Which brand is it?', 'Tell me about the TV, warranty and brand']);
  assert.match(out[2].text, /Harvest Lane/);
  assert.match(out[2].text, /Your price right now is ₹\d+ per kg\./);
  assert.match(out[3].text, /^Smart LED TV 43 inch is Voltara.*Manufactured \w+ \d{4}\. Warranty: 1 year, and 2 years on the panel\..*We have 14 pieces in stock\.$/);
});

test('owner: at the lowest price the agent asks for a final price, then takes it to the owner', async () => {
  const { dm, out } = await call(['Rate for basmati rice, 500 kg?', 'Can you do 80?', 'No, 80', 'Still too much, 80', 'No way, 80', 'No, 80', '85 is my final price']);
  const ask = out.findIndex((r) => r.intent === 'ask_final_price');
  assert.ok(ask > 0, out.map((r) => r.intent).join(','));
  assert.match(out[ask].text, /^₹\d+ per kg is the lowest I can give on my own\. Tell me your final price, and I'll ask the owner about it\.$/);
  const noted = out.at(-1);
  assert.equal(noted.intent, 'owner_review');
  assert.match(noted.text, /^Noted: ₹85 per kg for 500 kg of Basmati Rice\. I'll ask the owner about your price and call you back\./);
  const deal = dm.engine.deals().find((d) => d.sku === 'ST-RICE-25');
  assert.equal(deal.outcome, 'escalated');
  assert.equal(deal.buyerLastOffer, 85);
  assert.equal(noted.decision.action, 'owner_review');
});

test('owner: a final price at or above ours just closes the deal', async () => {
  const c = cfg();
  const m = new DialogueManager(c, { llm: null });
  const st = new ConversationState(c);
  let ask = null;
  for (const l of ['Rate for basmati rice, 500 kg?', 'Can you do 80?', 'No, 80', 'Still too much, 80', 'No way, 80', 'No, 80']) {
    const r = await m.respond(l, st);
    if (r.intent === 'ask_final_price') ask = r;
  }
  const r = await m.respond(`Okay, ${ask.decision.price}`, st);
  assert.equal(r.decision.action, 'accept');
});

test('details: the next line about quantity and price is about the same product', async () => {
  const { out } = await call(['Which company is the basmati rice?', 'I need 500 kg. Can you do 80 a kg?']);
  assert.equal(out[1].decision.sku, 'ST-RICE-25');
  assert.equal(out[1].decision.qty, 500);
});
