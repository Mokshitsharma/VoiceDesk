import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBuyerTurn, extractPhone, matchProduct } from '../src/services/negotiation/parser.js';
import { DEMO_SHOPS } from '../src/demo/shops.js';
import { analyse, sameWriting } from '../eval/speech-errors.mjs';

// The ways a transcript may write the same number, phone or product (docs/speech-synthetic-results.md).
const store = DEMO_SHOPS.store.products;
const parse = (t, ctx = {}) => parseBuyerTurn(t, store, { englishOnly: true, ...ctx });
const rice = { activeSku: 'ST-RICE-25', lastOffer: 93, qty: 100 };

test('phone numbers: any grouping, dots and brackets, double and triple digits; never read as a quantity or price', () => {
  for (const t of ['980-001-2345', '98000 12345', '(980) 001-2345', '980.001.2345', '+91-98000-12345', 'nine eight double zero zero one two three four five', 'nine eight triple oh one two three four five']) {
    assert.equal(extractPhone(`my number is ${t}.`), '9800012345', t);
    const r = parse(`my number is ${t}.`, rice);
    assert.deepEqual([r.qty, r.offer], [null, null], t);
  }
  assert.equal(parse('nine eight triple zero one two three four five, and 6 fans').qty, 6);
});

test('plural product names match, and a size in the name is not a quantity', () => {
  for (const [t, sku, qty] of [
    ['How much for 6 ceiling fans?', 'EL-FAN', 6],
    ['How much for six ceiling fans?', 'EL-FAN', 6],
    ['two fridges please', 'EL-FRIDGE', 2],
    ['Do you have a 43-inch TV in stock?', 'EL-TV-43', null],
    ['I need 2 43-inch TVs', 'EL-TV-43', 2],
    ['forty three inch TV', 'EL-TV-43', null],
  ]) {
    const r = parse(t);
    assert.deepEqual([r.sku, r.qty], [sku, qty], t);
  }
});

test('a ton, half a quintal, dozens, percent and "point"', () => {
  assert.equal(parse('a ton of rice').qty, 1000);
  assert.equal(parse('half a quintal of sugar').qty, 50);
  assert.equal(parse('one and a half tons of rice').qty, 1500);
  assert.equal(parse('9000 a quintal', rice).offer, 90);
  assert.equal(parse('nine thousand a quintal', rice).offer, 90);
  assert.equal(parse('two dozen fans').qty, 24);
  assert.equal(parse('a couple of fridges').qty, 2);
  assert.equal(parse('89 point 5 per kg', rice).offer, 89.5);
  const off = parse('give me 10% off', rice);
  assert.deepEqual([off.qty, off.offer, off.intent], [null, null, 'push']);
  assert.equal(parse('500 grams of tea').qty, null, 'tea is sold by the packet');
});

test('a product word one letter off is still found; ordinary words are not', () => {
  const sku = (t) => matchProduct(t, store)?.sku ?? null;
  assert.equal(sku('basmathi for my shop'), 'ST-RICE-25');
  assert.equal(sku('30 kilograms of tuadal'), 'ST-DAL-25');
  assert.equal(sku('one refrigirator'), 'EL-FRIDGE');
  for (const t of ['I want a refund', 'reminder please', 'my sister called', 'please confirm the total amount', 'sandals', 'finder', 'thinking about it']) assert.equal(sku(t), null, t);
});

test('error analysis: writing differences are not words heard wrong', () => {
  assert.equal(sameWriting('980-001-2345'), '9800012345');
  assert.equal(sameWriting('Ok, six 43-inch and 5 kilograms'), 'okay, 6 43 inch and 5 kg');
  const [a, b] = analyse([
    { speaker: 'v', reference: 'I need 5 kg of sugar', hypothesis: 'I need five kilograms of sugar' },
    { speaker: 'v', reference: 'I need 5 kg of sugar', hypothesis: 'I need 9 kg of sugar' },
  ]);
  assert.deepEqual([a.raw, a.errors, a.kept], [2, 0, true]);
  assert.deepEqual([b.raw, b.errors, b.kept], [1, 1, false]);
});
