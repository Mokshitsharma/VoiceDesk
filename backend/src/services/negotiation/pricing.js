/**
 * Price math for one product at one quantity. Every price is per unit and rounded to a
 * step a seller would say out loud (₹10 from ₹1000, ₹5 from ₹200, ₹1 from ₹20, else 50
 * paise). Nothing here ever returns a price below floorFor(product, qty).
 */

export const DEFAULT_NEGOTIATION = Object.freeze({
  maxRounds: 4,
  concessionStyle: 'normal',
  openingMarginPct: 0,
  allowFinalOffer: true,
});

/** Share of the (opening - floor) gap given away by the last ordinary counter, and how fast steps shrink. */
const STYLE = {
  normal: { reach: 0.8, shrink: 0.5, finalShare: 0.95 },
  slow: { reach: 0.6, shrink: 0.65, finalShare: 0.85 },
};

export function negotiationSettings(cfg = {}) {
  const s = { ...DEFAULT_NEGOTIATION, ...(cfg || {}) };
  s.maxRounds = Math.min(Math.max(Math.round(Number(s.maxRounds) || 4), 1), 10);
  if (!STYLE[s.concessionStyle]) s.concessionStyle = 'normal';
  s.openingMarginPct = Math.min(Math.max(Number(s.openingMarginPct) || 0, 0), 50);
  s.allowFinalOffer = s.allowFinalOffer !== false;
  return s;
}

const tiersOf = (p) => [...(p.bulkTiers || [])].filter((t) => t && t.minQty > 0 && t.pricePerUnit > 0).sort((a, b) => a.minQty - b.minQty);

/** Rounding step for spoken prices. */
const stepOf = (p) => (p.sellingPrice >= 10000 ? 100 : p.sellingPrice >= 1000 ? 10 : p.sellingPrice >= 200 ? 5 : p.sellingPrice >= 20 ? 1 : 0.5);

/** Retail quantity: below the first bulk tier (every quantity, when there are no tiers). */
export function isRetailQty(p, qty = 1) {
  const tiers = tiersOf(p);
  return !tiers.length || (qty || 1) < tiers[0].minQty;
}

/** A fixed (non-bargainable) price at this quantity: retail quantity of a product marked retailBargain: false. */
export function isFixedPrice(p, qty = 1) {
  return p.retailBargain === false && isRetailQty(p, qty);
}
const roundNear = (v, step) => Math.round(v / step) * step;
/** Floor itself may sit off-step (e.g. ₹2222); the lowest sayable price is the floor exactly. */
const atLeastFloor = (v, floor) => Math.max(floor, v);
const roundDown = (v, step) => Math.floor(v / step + 1e-9) * step;

/** Bulk tier that applies at this quantity (largest minQty <= qty), or null. */
export function tierFor(p, qty) {
  let hit = null;
  for (const t of tiersOf(p)) if (qty >= t.minQty) hit = t;
  return hit;
}

/** Next bigger tier the buyer could reach by buying more, or null. */
export function nextTier(p, qty) {
  return tiersOf(p).find((t) => t.minQty > (qty || 1)) || null;
}

/**
 * Hard floor at this quantity. Below the first bulk tier the floor is that tier's price,
 * so a small buyer can never get the bulk rate; from the first tier up it is floorPrice.
 * A fixed retail price (retailBargain: false) has its selling price as the floor.
 */
export function floorFor(p, qty = 1) {
  const tiers = tiersOf(p);
  const base = Number(p.floorPrice);
  // Fixed retail price: the floor is the selling price, so there is nothing to concede.
  if (isFixedPrice(p, qty)) return Math.max(base, Number(p.sellingPrice));
  if (tiers.length && (qty || 1) < tiers[0].minQty) return Math.max(base, tiers[0].pricePerUnit);
  return base;
}

/** List price at this quantity: the tier price if one applies, else sellingPrice. */
export function listPrice(p, qty = 1) {
  const t = tierFor(p, qty || 1);
  return t ? Math.min(t.pricePerUnit, p.sellingPrice) : p.sellingPrice;
}

/** Opening quote: list price plus openingMarginPct, never above MRP, never below the floor. */
export function openingPrice(p, qty, settings) {
  const step = stepOf(p);
  let v = listPrice(p, qty) * (1 + (settings.openingMarginPct || 0) / 100);
  if (p.mrp > 0) v = Math.min(v, p.mrp);
  return atLeastFloor(roundDown(v, step), floorFor(p, qty));
}

/**
 * Our ask after `round` concessions (round 0 = opening). Steps shrink geometrically and
 * the last ordinary counter (round maxRounds-1) has given away `reach` of the gap.
 */
export function priceAtRound(p, qty, round, settings) {
  const step = stepOf(p);
  const floor = floorFor(p, qty);
  const open = openingPrice(p, qty, settings);
  const gap = Math.max(0, open - floor);
  const { reach, shrink } = STYLE[settings.concessionStyle];
  const n = Math.max(1, settings.maxRounds - 1);
  const r = Math.min(Math.max(round, 0), n);
  const conceded = r === 0 ? 0 : (reach * (1 - shrink ** r)) / (1 - shrink ** n);
  return atLeastFloor(roundNear(open - gap * conceded, step), floor);
}

/** The one "last price" offer: most of the gap, still above the floor. */
export function finalOfferPrice(p, qty, settings) {
  const step = stepOf(p);
  const floor = floorFor(p, qty);
  const open = openingPrice(p, qty, settings);
  const v = open - Math.max(0, open - floor) * STYLE[settings.concessionStyle].finalShare;
  return atLeastFloor(roundNear(v, step), floor);
}

/**
 * Validates a product list from the admin panel. Returns an error string or null.
 * Rules: unique sku, name, unit; 0 < costPrice <= floorPrice <= sellingPrice <= mrp (if set);
 * every bulk tier price between floorPrice and sellingPrice.
 */
export function validateProducts(products) {
  if (!Array.isArray(products)) return 'products must be an array';
  if (products.length > 500) return 'at most 500 products';
  const skus = new Set();
  for (const [i, p] of products.entries()) {
    const at = `product ${i + 1}${p?.sku ? ` (${p.sku})` : ''}`;
    if (!p || typeof p !== 'object') return `${at}: must be an object`;
    for (const k of ['sku', 'name', 'unit']) {
      if (typeof p[k] !== 'string' || !p[k].trim() || p[k].length > 80) return `${at}: ${k} is required`;
    }
    if (skus.has(p.sku)) return `${at}: duplicate sku`;
    skus.add(p.sku);
    if (p.aliases != null && (!Array.isArray(p.aliases) || p.aliases.some((a) => typeof a !== 'string' || a.length > 60) || p.aliases.length > 30)) {
      return `${at}: aliases must be a list of short strings`;
    }
    if (p.unitLabels != null) {
      if (typeof p.unitLabels !== 'object' || Array.isArray(p.unitLabels)) return `${at}: unitLabels must be { hi, en, hinglish }`;
      for (const [k, v] of Object.entries(p.unitLabels)) {
        if (!['hi', 'en', 'hinglish'].includes(k) || (v != null && (typeof v !== 'string' || v.length > 30 || /\d/.test(v)))) {
          return `${at}: unitLabels must be { hi, en, hinglish } short words without digits`;
        }
      }
    }
    for (const k of ['costPrice', 'floorPrice', 'sellingPrice']) {
      if (!(Number.isFinite(p[k]) && p[k] > 0)) return `${at}: ${k} must be a positive number`;
    }
    if (p.mrp != null && !(Number.isFinite(p.mrp) && p.mrp >= 0)) return `${at}: mrp must be a number`;
    if (p.retailBargain != null && typeof p.retailBargain !== 'boolean') return `${at}: retailBargain must be true or false`;
    if (p.costPrice > p.floorPrice) return `${at}: floorPrice must be at least costPrice`;
    if (p.floorPrice > p.sellingPrice) return `${at}: floorPrice must not exceed sellingPrice`;
    if (p.mrp > 0 && p.sellingPrice > p.mrp) return `${at}: sellingPrice must not exceed mrp`;
    if (p.bulkTiers != null) {
      if (!Array.isArray(p.bulkTiers) || p.bulkTiers.length > 5) return `${at}: bulkTiers must be a list (max 5)`;
      for (const t of p.bulkTiers) {
        if (!(Number.isInteger(t?.minQty) && t.minQty > 1)) return `${at}: tier minQty must be a whole number above 1`;
        if (!(Number.isFinite(t.pricePerUnit) && t.pricePerUnit >= p.floorPrice && t.pricePerUnit <= p.sellingPrice)) {
          return `${at}: tier price must be between floorPrice and sellingPrice`;
        }
      }
    }
  }
  return null;
}
