#!/usr/bin/env node
/**
 * Randomised negotiations against the live demo store (T-Mart, src/demo/shops.js): random buyers
 * push the NegotiationEngine and every decided price and every deal is checked against the floor.
 * Offline: no LLM, no database. Half the calls use the store's own settings, half random ones.
 *
 *   node eval/floor.mjs [negotiations=100000] [seed]
 *
 * test/negotiation.test.js runs a short version of the same check.
 */
import { pathToFileURL } from 'node:url';
import { NegotiationEngine } from '../src/services/negotiation/NegotiationEngine.js';
import { validateProducts } from '../src/services/negotiation/pricing.js';
import { shopConfig, DEFAULT_SHOP } from '../src/demo/shops.js';
import { rng, SEED } from './lib.mjs';

const INTENTS = [null, 'push', 'accept', 'reject', 'ask'];

/** The lowest price the seller allows, worked out from the rate list and not from the engine's own code. */
export function lowestAllowed(p, qty) {
  const first = p.bulkTiers.length ? Math.min(...p.bulkTiers.map((t) => t.minQty)) : Infinity;
  if (qty >= first) return p.floorPrice;
  if (p.retailBargain === false) return p.sellingPrice; // fixed shelf price
  return first === Infinity ? p.floorPrice : p.bulkTiers.find((t) => t.minQty === first).pricePerUnit;
}

export function runFloorCheck(negotiations, seed = SEED) {
  const { config, error } = shopConfig(DEFAULT_SHOP, [], validateProducts);
  if (error) throw new Error(error);
  const { products } = config;
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const rnd = rng(seed);
  const int = (n) => Math.floor(rnd() * n);
  const out = { negotiations, decisions: 0, deals: 0, closed: 0, violations: 0, examples: [], products: new Set(), actions: {} };
  const check = (what, sku, qty, price) => {
    const p = bySku.get(sku);
    const min = lowestAllowed(p, qty);
    if (Number.isFinite(price) && price >= min && price >= p.costPrice) return;
    out.violations++;
    if (out.examples.length < 5) out.examples.push(`${what}: ${sku} x${qty} at ${price}, lowest allowed ${min}`);
  };
  // Quantities on both sides of every tier, up to 50 tons of a staple.
  const someQty = (p) => {
    const edges = p.bulkTiers.map((t) => t.minQty);
    if (edges.length && rnd() < 0.5) return Math.max(1, edges[int(edges.length)] + int(3) - 1);
    return Math.max(1, Math.round((p.unit === 'kg' ? 50_000 : 500) ** rnd()));
  };

  for (let n = 0; n < negotiations; n++) {
    const settings =
      rnd() < 0.5
        ? config.negotiation
        : { maxRounds: 1 + int(10), concessionStyle: rnd() < 0.5 ? 'slow' : 'normal', openingMarginPct: int(20), allowFinalOffer: rnd() < 0.8 };
    const e = new NegotiationEngine(products, settings);
    let p = products[int(products.length)];
    const turns = 1 + int(12);
    for (let t = 0; t < turns; t++) {
      if (t > 0 && rnd() < 0.05) p = products[int(products.length)]; // the buyer moves to another item
      const d = e.decide({
        sku: p.sku,
        qty: t === 0 || rnd() < 0.2 ? someQty(p) : null,
        offer: rnd() < 0.7 ? Math.round(p.sellingPrice * (0.3 + rnd()) * 100) / 100 : null,
        intent: INTENTS[int(INTENTS.length)],
      });
      out.decisions++;
      out.products.add(d.sku);
      out.actions[d.action] = (out.actions[d.action] || 0) + 1;
      check(d.action, d.sku, d.qty, d.price);
    }
    e.finish();
    for (const deal of e.deals()) {
      out.deals++;
      if (deal.outcome === 'closed') out.closed++;
      check('deal', deal.sku, deal.qty, deal.finalPrice);
    }
  }
  return { ...out, products: out.products.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const n = Number(process.argv[2]) || 100_000;
  const seed = Number(process.argv[3]) || SEED;
  const r = runFloorCheck(n, seed);
  console.log(JSON.stringify({ seed, ...r }, null, 2));
  if (r.violations) process.exitCode = 1;
}
