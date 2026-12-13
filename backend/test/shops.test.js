import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SHOPS, SHOP_IDS, shopConfig, publicShops } from '../src/demo/shops.js';
import { validateProducts, floorFor } from '../src/services/negotiation/pricing.js';
import { NegotiationEngine } from '../src/services/negotiation/NegotiationEngine.js';
import { parseBuyerTurn } from '../src/services/negotiation/parser.js';
import { safeTemplate } from '../src/services/negotiation/guard.js';

const cfg = (id, edits) => shopConfig(id, edits, validateProducts).config;

test('every demo shop passes the product rules; the page never gets aliases', () => {
  for (const id of SHOP_IDS) assert.equal(validateProducts(DEMO_SHOPS[id].products), null, id);
  for (const s of publicShops()) assert.ok(s.products.every((p) => !('aliases' in p)));
});

test('fixed retail price: no concession below the first tier; bulk stays bargainable', () => {
  const c = cfg('supermarket');
  const e = new NegotiationEngine(c.products, c.negotiation);
  assert.equal(e.decide({ sku: 'SM-DAL-1', qty: 2, intent: 'ask' }).price, 165);
  for (const offer of [150, 160, 120]) {
    const d = e.decide({ offer });
    assert.equal(d.price, 165);
    assert.equal(d.fixedPrice, true);
    assert.notEqual(d.action, 'counter');
  }
  assert.match(safeTemplate(e.decide({ offer: 150 }), 'en'), /fixed price/);
  const bulk = new NegotiationEngine(c.products, c.negotiation);
  bulk.decide({ sku: 'SM-DAL-1', qty: 100, intent: 'ask' });
  const d = bulk.decide({ offer: 140 });
  assert.equal(d.fixedPrice, false);
  assert.ok(d.price < 152 + 1 && d.price >= floorFor(c.products.find((p) => p.sku === 'SM-DAL-1'), 100));
});

test('seller edits: invalid edits are refused; a price change restarts that product only', () => {
  assert.match(shopConfig('electronics', [{ sku: 'EL-FAN', floorPrice: 10 }], validateProducts).error, /costPrice/);
  assert.equal(shopConfig('electronics', [{ sku: 'NOPE', sellingPrice: 1 }], validateProducts).error, undefined);
  const c = cfg('electronics');
  const e = new NegotiationEngine(c.products, c.negotiation);
  e.decide({ sku: 'EL-FAN', intent: 'ask' });
  e.decide({ offer: 2400 });
  e.decide({ sku: 'EL-IRON', offer: 1200 });
  e.decide({ intent: 'accept' }); // iron closed
  const restarted = e.setProducts(cfg('electronics', [{ sku: 'EL-FAN', sellingPrice: 2500 }, { sku: 'EL-IRON', sellingPrice: 1100 }]).products);
  assert.deepEqual(restarted, ['EL-FAN']);
  assert.equal(e.decide({ sku: 'EL-FAN', intent: 'ask' }).price, 2500);
  assert.equal(e.deals().find((d) => d.sku === 'EL-IRON').outcome, 'closed');
});

test('numbers inside a product name are not read as quantity or price', () => {
  const c = cfg('electronics');
  const t = parseBuyerTurn('43 inch TV ka rate kya hai', c.products);
  assert.equal(t.sku, 'EL-TV-43');
  assert.equal(t.qty, null);
  assert.equal(t.offer, null);
  const u = parseBuyerTurn('2 bada tv chahiye, 27 hazaar mein', c.products);
  assert.equal(u.qty, 2);
  assert.equal(u.offer, 27000);
});
