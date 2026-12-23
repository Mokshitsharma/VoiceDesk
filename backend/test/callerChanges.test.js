import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DialogueManager } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';
import { shopConfig } from '../src/demo/shops.js';
import { isEchoOf } from '../src/ws/callHandler.js';
import { extractName } from '../src/services/negotiation/parser.js';

// What simulated callers do on a call (eval/simulated-callers.mjs): change, add and remove items.
async function talk(...lines) {
  const c = shopConfig('store').config;
  const dm = new DialogueManager(c, { llm: null });
  const convo = new ConversationState(c);
  let r = await dm.respond('My name is Asha and my number is 9876543210.', convo);
  for (const l of lines) r = await dm.respond(l, convo);
  return { dm, r, items: dm.orderFlow.order?.items.map((i) => [i.sku, i.qty]) ?? null, booked: dm.orderFlow.booked?.items.map((i) => [i.sku, i.qty]) ?? null };
}

test('one piece is a quantity: the agent does not ask "how much" again', async () => {
  const { r } = await talk('How much is the fridge?', 'Just one.');
  assert.doesNotMatch(r.text, /How much do you need/);
});

test('a new quantity at the read-back is quoted and read back again; the old order is never booked', async () => {
  let t = await talk('I need 200 kg of dal', 'Okay, done.', 'Actually, make it 15 kg instead.');
  assert.equal(t.r.intent, 'quote');
  assert.match(t.r.text, /15 kg/);
  t = await talk('I need 200 kg of dal', 'Okay, done.', 'Actually, make it 15 kg instead.', 'Yes.');
  assert.equal(t.booked, null, 'this yes agrees to the new quote');
  assert.deepEqual(t.items, [['ST-DAL-25', 15]]);
  t = await talk('I need 200 kg of dal', 'Okay, done.', 'Actually, make it 15 kg instead.', 'Yes.', 'Yes, book it.');
  assert.deepEqual(t.booked, [['ST-DAL-25', 15]]);
});

test('"yes, 200 kg" at the read-back books when it matches the order', async () => {
  const t = await talk('I need 200 kg of dal', 'Okay, done.', 'Yes, 200 kg.');
  assert.deepEqual(t.booked, [['ST-DAL-25', 200]]);
});

test('adding an item, taking one out, and "no" to an added item keep the rest of the order', async () => {
  const both = ['4 packets of tea please', 'Sounds good.', 'Also add 2 fans.', 'Okay, done.'];
  assert.deepEqual((await talk(...both)).items, [['PK-TEA-250', 4], ['EL-FAN', 2]]);
  let t = await talk(...both, 'Please remove the tea from my order.');
  assert.deepEqual(t.items, [['EL-FAN', 2]]);
  assert.match(t.r.text, /taken Tea Leaves 250 g off.*To confirm: 2 pieces of Ceiling Fan/);
  t = await talk('4 packets of tea please', 'Sounds good.', 'Also add 2 fans.', 'No, leave it.');
  assert.deepEqual(t.items, [['PK-TEA-250', 4]]);
  assert.match(t.r.text, /To confirm: 4 packets of Tea/);
});

test('a cancelled order does not come back with the next one', async () => {
  const t = await talk('4 packets of tea please', 'Okay.', 'Cancel it.', 'I want 2 fans', 'Okay, done.');
  assert.deepEqual(t.items, [['EL-FAN', 2]]);
});

test('two items in one line are both quoted, and one "okay" agrees to both', async () => {
  let t = await talk('I want 30 kg of toor dal and 50 kg of wheat flour.');
  assert.match(t.r.text, /Toor Dal is ₹130 per kg.*Wheat Flour \(Atta\) is ₹44 per kg/);
  t = await talk('I want 30 kg of toor dal and 50 kg of wheat flour.', 'Okay, done.');
  assert.deepEqual(t.items, [['ST-DAL-25', 30], ['ST-ATTA-10', 50]]);
});

test('"make it 2" is not a question about the maker; "one second" is not a quantity', async () => {
  let t = await talk('What is the rate for 5 fans?', 'Can you make it 2?');
  assert.equal(t.r.decision.qty, 2);
  t = await talk('24 packets of biscuits', 'Um, one second.');
  assert.equal(t.dm.engine.deals()[0].qty, 24);
  assert.equal((await talk('Which company makes the fan?')).r.intent, 'product_details');
});

test('names: the words around a name are not part of it', () => {
  assert.equal(extractName('My name is Wei and my number is'), 'Wei');
});

test('answers built from the agent\'s own words are the caller\'s, not an echo', () => {
  const said = ['For you it is ₹96 per kg.', 'Shall I book the order? Yes or no?', "Tell me your final price, and I'll ask the owner about it."];
  for (const t of ['Yes, book it.', 'No, cancel it.', 'My final price is 139.', 'Yes, book the order.']) assert.equal(isEchoOf(t, said), false, t);
  assert.equal(isEchoOf('Shall I book the order? Yes or no?', said), true);
  assert.equal(isEchoOf('tell me your final price', said), true);
});

test('"okay, let me check with my partner" agrees to nothing, before and at the read-back', async () => {
  let t = await talk('50 kg of rice', 'Okay, let me check with my partner.');
  assert.equal(t.r.intent, 'wait');
  assert.equal(t.items, null);
  t = await talk('50 kg of rice', 'Okay, done.', 'Okay, let me think.');
  assert.equal(t.booked, null);
  assert.deepEqual((await talk('50 kg of rice', 'Okay, done.', 'Hold on.', 'Yes, book it.')).booked, [['ST-RICE-25', 50]]);
  assert.equal((await talk('What is the fan price for two?')).r.decision.qty, 2);
});
