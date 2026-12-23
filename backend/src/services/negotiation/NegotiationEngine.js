import {
  negotiationSettings,
  floorFor,
  openingPrice,
  priceAtRound,
  finalOfferPrice,
  nextTier,
  isFixedPrice,
} from './pricing.js';
import { unitLabelsFor } from './units.js';

/**
 * Deterministic price negotiation for one call. The engine alone decides every price;
 * the LLM only phrases the decision (see guard.js for the check on its output).
 *
 * Per product it keeps: quantity asked, buyer offers, our last offer, concession round,
 * whether the one "final offer" was made, and the outcome. Each buyer turn yields one
 * decision with an exact per-unit price:
 *   quote        first price for this product/qty
 *   counter      one concession step (steps shrink toward the floor)
 *   hold         repeat our last price (lowball offers earn no concession)
 *   accept       buyer's offer (or our last price) is good: deal closed at `price`
 *   final_offer  the one last price, given when rounds run out or the buyer walks
 *   walk_away_ok we will not go lower; buyer may leave (deal open until call end)
 *   clarify      no product known yet: ask what and how much (no price)
 *
 * Invariant (tested property-style): every decision price >= floorFor(product, qty).
 */
export const ACTIONS = ['quote', 'counter', 'hold', 'accept', 'final_offer', 'walk_away_ok', 'clarify'];

const priceKey = (p) =>
  p ? JSON.stringify([p.sellingPrice, p.floorPrice, p.mrp, p.retailBargain, p.bulkTiers?.map((t) => [t.minQty, t.pricePerUnit])]) : '';

// An offer this far under our floor is a lowball: we hold instead of conceding.
const LOWBALL_RATIO = 0.8;

export class NegotiationEngine {
  /**
   * @param {object[]} products Client.config.products
   * @param {object} [negotiation] Client.config.negotiation
   */
  constructor(products = [], negotiation = {}) {
    this.products = new Map((products || []).map((p) => [p.sku, p]));
    this.settings = negotiationSettings(negotiation);
    this.state = new Map(); // sku -> per-product state
    this.activeSku = null;
  }

  /**
   * New prices mid-call (the demo's seller controls). A product still being bargained over
   * whose prices changed starts again from a fresh quote; agreed deals keep their price.
   */
  setProducts(products = []) {
    const old = this.products;
    this.products = new Map((products || []).map((p) => [p.sku, p]));
    const changed = [];
    for (const [sku, s] of this.state) {
      const p = this.products.get(sku);
      if (!p) {
        this.state.delete(sku);
        if (this.activeSku === sku) this.activeSku = null;
        continue;
      }
      if (s.outcome !== 'closed' && priceKey(old.get(sku)) !== priceKey(p)) {
        Object.assign(s, { buyerOffers: [], ourOffers: [], ourLastOffer: null, round: 0, finalGiven: false, holds: 0, outcome: 'open' });
        changed.push(sku);
      }
    }
    return changed;
  }

  product(sku) {
    return this.products.get(sku) || null;
  }

  /** Context the parser needs to read bare numbers ("480" is a price near our last offer). */
  context() {
    const s = this.activeSku ? this.state.get(this.activeSku) : null;
    return { activeSku: this.activeSku, lastOffer: s?.ourLastOffer ?? null, qty: s?.qty ?? null };
  }

  #stateFor(sku) {
    let s = this.state.get(sku);
    if (!s) {
      s = { sku, qty: 1, qtyGiven: false, buyerOffers: [], ourOffers: [], ourLastOffer: null, round: 0, finalGiven: false, outcome: 'open', price: null, turns: 0 };
      this.state.set(sku, s);
    }
    return s;
  }

  /**
   * @param {{ sku?: string|null, qty?: number|null, offer?: number|null, intent?: string|null }} turn
   * @returns {object} decision: { action, sku, name, unit, qty, price, floor, allowedPrices, allowedNumbers, tierHint }
   */
  decide(turn = {}) {
    const sku = turn.sku && this.products.has(turn.sku) ? turn.sku : this.activeSku;
    if (!sku) return { action: 'clarify', sku: null, price: null, allowedPrices: [], allowedNumbers: [] };
    const p = this.products.get(sku);
    const s = this.#stateFor(sku);
    this.activeSku = sku;
    s.turns++;

    if (s.outcome === 'closed') {
      // Deal already done: a new quantity reopens it, anything else restates it.
      if (turn.qty && turn.qty !== s.qty) {
        s.outcome = 'open';
        s.finalGiven = false;
      } else {
        return this.#decision('accept', p, s, s.price);
      }
    }

    if (turn.qty) s.qtyGiven = true;
    if (turn.qty && turn.qty !== s.qty) {
      s.qty = turn.qty;
      // New quantity, new list price and floor; keep the concession progress made so far.
      if (s.ourLastOffer != null) {
        const requote = s.finalGiven ? finalOfferPrice(p, s.qty, this.settings) : priceAtRound(p, s.qty, s.round, this.settings);
        if (turn.offer == null && turn.intent !== 'accept') return this.#offer('quote', p, s, requote);
        s.ourLastOffer = requote;
      }
    }

    const floor = floorFor(p, s.qty);
    const offer = Number.isFinite(turn.offer) && turn.offer > 0 ? turn.offer : null;
    if (offer != null) s.buyerOffers.push(offer);

    // First contact for this product: always quote first, unless the buyer's opening
    // offer is already at or above our opening price.
    if (s.ourLastOffer == null) {
      const open = openingPrice(p, s.qty, this.settings);
      if (offer != null && offer >= open) return this.#close(p, s, open);
      if (offer == null || turn.intent === 'ask') return this.#offer('quote', p, s, open);
      s.ourLastOffer = open;
      s.ourOffers.push(open);
    }

    const intent = turn.intent || (offer != null ? 'push' : null);

    if (offer != null) {
      // Acceptable = what we would concede to next. Accept anything at or above it.
      const next = this.#nextAsk(p, s);
      if (offer >= s.ourLastOffer) return this.#close(p, s, s.ourLastOffer);
      if (offer >= next && offer >= floor) return this.#close(p, s, Math.max(offer, floor));
      if (offer < floor * LOWBALL_RATIO) {
        const tier = nextTier(p, s.qty);
        if (tier && offer >= tier.pricePerUnit * LOWBALL_RATIO && !s.finalGiven) return this.#concede(p, s, tier);
        s.holds = (s.holds || 0) + 1;
        return this.#offer(s.holds > 2 ? 'walk_away_ok' : 'hold', p, s, s.ourLastOffer);
      }
      const tier = nextTier(p, s.qty);
      return this.#concede(p, s, tier && offer < floor ? tier : null);
    }

    if (intent === 'accept') return this.#close(p, s, s.ourLastOffer);
    if (intent === 'reject') {
      if (this.settings.allowFinalOffer && !s.finalGiven && s.ourLastOffer > finalOfferPrice(p, s.qty, this.settings)) {
        s.finalGiven = true;
        return this.#offer('final_offer', p, s, finalOfferPrice(p, s.qty, this.settings));
      }
      return this.#offer('walk_away_ok', p, s, s.ourLastOffer);
    }
    if (intent === 'push') return this.#concede(p, s, null);
    // ask / plain mention: restate the current price
    return this.#offer('quote', p, s, s.ourLastOffer);
  }

  /** Price we would move to on the next concession. */
  #nextAsk(p, s) {
    if (s.finalGiven) return s.ourLastOffer;
    if (s.round + 1 >= this.settings.maxRounds) {
      return this.settings.allowFinalOffer ? finalOfferPrice(p, s.qty, this.settings) : s.ourLastOffer;
    }
    return Math.min(s.ourLastOffer, priceAtRound(p, s.qty, s.round + 1, this.settings));
  }

  #concede(p, s, tierHint) {
    if (s.finalGiven) return this.#offer('walk_away_ok', p, s, s.ourLastOffer, tierHint);
    if (s.round + 1 >= this.settings.maxRounds) {
      if (!this.settings.allowFinalOffer) return this.#offer('walk_away_ok', p, s, s.ourLastOffer, tierHint);
      s.finalGiven = true;
      s.round++;
      return this.#offer('final_offer', p, s, Math.min(s.ourLastOffer, finalOfferPrice(p, s.qty, this.settings)), tierHint);
    }
    s.round++;
    const price = Math.min(s.ourLastOffer, priceAtRound(p, s.qty, s.round, this.settings));
    return this.#offer(price === s.ourLastOffer ? 'hold' : 'counter', p, s, price, tierHint);
  }

  #close(p, s, price) {
    s.outcome = 'closed';
    s.price = Math.max(price, floorFor(p, s.qty));
    s.ourLastOffer = s.price;
    return this.#decision('accept', p, s, s.price);
  }

  #offer(action, p, s, price, tierHint = null) {
    const safe = Math.max(price, floorFor(p, s.qty));
    s.ourLastOffer = safe;
    s.ourOffers.push(safe);
    return this.#decision(action, p, s, safe, tierHint);
  }

  #decision(action, p, s, price, tierHint = null) {
    const floor = floorFor(p, s.qty);
    // A bulk-tier hint only makes sense when it beats the price we just said.
    const hint =
      tierHint && tierHint.pricePerUnit >= Number(p.floorPrice) && tierHint.pricePerUnit < price
        ? { minQty: tierHint.minQty, price: tierHint.pricePerUnit }
        : null;
    const allowedPrices = [price];
    if (s.qty > 1) allowedPrices.push(Math.round(price * s.qty * 100) / 100);
    if (hint) allowedPrices.push(hint.price);
    const allowedNumbers = [s.qty];
    if (hint) allowedNumbers.push(hint.minQty);
    // Sold by the kg: the same quantity in tons, quintals or bags may be said too.
    if (String(p.unit).toLowerCase() === 'kg') {
      for (const per of [1000, 100, Number(p.packKg) || 0]) if (per > 1 && s.qty % per === 0) allowedNumbers.push(s.qty / per);
      if (p.packKg) allowedNumbers.push(Number(p.packKg));
    }
    return {
      action,
      sku: p.sku,
      name: p.name,
      unit: p.unit,
      unitLabels: unitLabelsFor(p),
      qty: s.qty,
      qtyGiven: s.qtyGiven,
      price,
      floor,
      round: s.round,
      fixedPrice: isFixedPrice(p, s.qty),
      tierHint: hint,
      allowedPrices,
      allowedNumbers,
    };
  }

  /**
   * The caller's final price, below ours, goes to the owner: the deal is recorded as escalated
   * with that offer. A later agreement on the call still closes it.
   */
  referToOwner(sku, offer) {
    const s = this.state.get(sku);
    const p = this.products.get(sku);
    s.buyerOffers.push(offer);
    s.outcome = 'escalated';
    return this.#decision('owner_review', p, s, s.ourLastOffer);
  }

  /** The caller no longer wants this item: it is not part of any order. */
  drop(sku) {
    const s = this.state.get(sku);
    if (s) s.outcome = 'lost';
  }

  /** Marks the open products lost (call ended without agreement). */
  finish({ escalated = false } = {}) {
    for (const s of this.state.values()) {
      if (s.outcome === 'open') s.outcome = escalated ? 'escalated' : 'lost';
    }
  }

  /** One deal record per product discussed (for the Deal model). */
  deals() {
    return [...this.state.values()].map((s) => {
      const p = this.products.get(s.sku);
      return {
        sku: s.sku,
        productName: p.name,
        unit: p.unit,
        unitLabels: unitLabelsFor(p),
        qty: s.qty,
        finalPrice: s.outcome === 'closed' ? s.price : s.ourLastOffer,
        floorPrice: floorFor(p, s.qty),
        listPrice: openingPrice(p, s.qty, this.settings),
        buyerLastOffer: s.buyerOffers.at(-1) ?? null,
        rounds: s.round,
        outcome: s.outcome === 'open' ? 'lost' : s.outcome,
      };
    });
  }
}
