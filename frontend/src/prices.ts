/**
 * The demo's rate list, which the visitor can edit as the seller. Edits live in this browser
 * only (localStorage, per shop); the server gets them with each call and again mid-call.
 * The rules mirror the server's validateProducts, so a bad edit is caught while typing.
 */

export interface Tier {
  minQty: number;
  pricePerUnit: number;
}
export interface ShopProduct {
  sku: string;
  category?: string;
  name: string;
  unit: string;
  packKg?: number | null;
  mrp: number | null;
  sellingPrice: number;
  floorPrice: number;
  costPrice: number;
  retailBargain: boolean;
  bulkTiers: Tier[];
}
export interface Shop {
  id: string;
  label: string;
  description: string;
  businessName: string;
  tryLines: Record<'hinglish' | 'hi' | 'en', [string, string]>;
  goal?: { sku: string; qty: number };
  categories?: { id: string; label: string; rule: string }[];
  products: ShopProduct[];
}

/** Products in their sections, in the shop's order (one untitled section if it has none). */
function sections(book: PriceBook, products: ShopProduct[]) {
  const cats = book.shop?.categories || [];
  if (!cats.length) return [{ label: '', rule: '', items: products }];
  return cats.map((c) => ({ label: c.label, rule: c.rule, items: products.filter((p) => p.category === c.id) })).filter((x) => x.items.length);
}

/**
 * The page's challenge price for `qty` of a product: halfway from its rate at that quantity
 * down to its lowest price there (the same floor rule as the server), rounded to a sayable step.
 */
export function goalTarget(p: ShopProduct, qty: number) {
  const tiers = [...p.bulkTiers].sort((a, b) => a.minQty - b.minQty);
  const tier = tiers.filter((t) => qty >= t.minQty).at(-1);
  const list = tier ? Math.min(tier.pricePerUnit, p.sellingPrice) : p.sellingPrice;
  const retail = !tiers.length || qty < tiers[0].minQty;
  const floor = !p.retailBargain && retail ? p.sellingPrice : retail && tiers.length ? Math.max(p.floorPrice, tiers[0].pricePerUnit) : p.floorPrice;
  const step = list >= 1000 ? 10 : list >= 200 ? 5 : 1;
  const target = Math.max(floor, Math.round((list - (list - floor) / 2) / step) * step);
  return { list, floor, target };
}
export type Edit = Pick<ShopProduct, 'sku' | 'sellingPrice' | 'floorPrice' | 'retailBargain' | 'bulkTiers'>;

const KEY = (shop: string) => `voicedesk_prices_${shop}`;
const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const NO_PLURAL = new Set(['kg', 'g', 'ml']);
/** "1 bag", "20 bags", "12 pouches", "100 kg". */
export const units = (n: number, unit: string) =>
  `${n.toLocaleString('en-IN')} ${n === 1 || NO_PLURAL.has(unit) ? unit : /(s|sh|ch|x)$/.test(unit) ? `${unit}es` : `${unit}s`}`;
/** A bulk tier's start: "above 20 kg" for 21 kg, else "100 kg or more". */
const tierFrom = (minQty: number, unit: string) =>
  unit === 'kg' && (minQty - 1) % 10 === 0 ? `Above ${units(minQty - 1, unit)}` : `${units(minQty, unit)} or more`;

export function loadEdits(shop: string): Record<string, Edit> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(shop)) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}
function saveEdits(shop: string, edits: Record<string, Edit>) {
  if (Object.keys(edits).length) localStorage.setItem(KEY(shop), JSON.stringify(edits));
  else localStorage.removeItem(KEY(shop));
}

/** A product with this visitor's edit applied. */
export function effective(p: ShopProduct, edits: Record<string, Edit>): ShopProduct {
  const e = edits[p.sku];
  return e ? { ...p, ...e } : p;
}

const tiersText = (t: Tier[]) => t.map((x) => `${x.minQty}@${x.pricePerUnit}`).join(', ');
function parseTiers(s: string): Tier[] | null {
  if (!s.trim()) return [];
  const out: Tier[] = [];
  for (const part of s.split(',')) {
    const m = part.trim().match(/^(\d+)\s*@\s*(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    out.push({ minQty: Number(m[1]), pricePerUnit: Number(m[2]) });
  }
  return out.sort((a, b) => a.minQty - b.minQty);
}

/** The same rules the server applies. Returns a sentence for the seller, or null. */
export function checkProduct(p: ShopProduct): string | null {
  if (!(p.sellingPrice > 0)) return 'Enter a rate.';
  if (!(p.floorPrice > 0)) return 'Enter the lowest price.';
  if (p.floorPrice < p.costPrice) return `The lowest price must be at least the cost, ${rupees(p.costPrice)}.`;
  if (p.floorPrice > p.sellingPrice) return 'The lowest price cannot be above the rate.';
  if (p.mrp && p.sellingPrice > p.mrp) return `The rate cannot be above the MRP, ${rupees(p.mrp)}.`;
  if (p.bulkTiers.length > 5) return 'At most 5 bulk rates.';
  for (const t of p.bulkTiers) {
    if (!(Number.isInteger(t.minQty) && t.minQty > 1)) return 'A bulk quantity must be a whole number above 1.';
    if (t.pricePerUnit > p.sellingPrice) return `The bulk rate ${t.minQty}@${t.pricePerUnit} is above the rate: lower it to ${p.sellingPrice} or less.`;
    if (t.pricePerUnit < p.floorPrice) return `The bulk rate ${t.minQty}@${t.pricePerUnit} is below the lowest price: raise it to ${p.floorPrice} or more.`;
  }
  return null;
}

type Listener = (edits: Edit[], changedSku: string | null) => void;

/** Shared price state for one shop: both editors (before and during the call) read it. */
export class PriceBook {
  shop: Shop | null = null;
  edits: Record<string, Edit> = {};
  private listeners = new Set<Listener>();

  setShop(shop: Shop) {
    this.shop = shop;
    this.edits = loadEdits(shop.id);
    // Drop stored edits that no longer pass (the shop's base prices may have changed).
    for (const p of shop.products) if (this.edits[p.sku] && checkProduct(effective(p, this.edits))) delete this.edits[p.sku];
    this.emit(null);
  }
  products(): ShopProduct[] {
    return (this.shop?.products || []).map((p) => effective(p, this.edits));
  }
  list(): Edit[] {
    return Object.values(this.edits);
  }
  /** Applies one product's new values; returns an error sentence instead if they break a rule. */
  update(sku: string, next: Omit<Edit, 'sku'>): string | null {
    const base = this.shop?.products.find((p) => p.sku === sku);
    if (!base || !this.shop) return null;
    const err = checkProduct({ ...base, ...next });
    if (err) return err;
    const same =
      base.sellingPrice === next.sellingPrice &&
      base.floorPrice === next.floorPrice &&
      base.retailBargain === next.retailBargain &&
      tiersText(base.bulkTiers) === tiersText(next.bulkTiers);
    if (same) delete this.edits[sku];
    else this.edits[sku] = { sku, ...next };
    saveEdits(this.shop.id, this.edits);
    this.emit(sku);
    return null;
  }
  reset() {
    this.edits = {};
    if (this.shop) saveEdits(this.shop.id, this.edits);
    this.emit(null);
  }
  onChange(fn: Listener) {
    this.listeners.add(fn);
  }
  private emit(sku: string | null) {
    for (const fn of this.listeners) fn(this.list(), sku);
  }
}

/** The caller's view: rate, bulk rates, and whether the retail rate is fixed. */
export function renderRateList(tbody: HTMLElement, book: PriceBook) {
  tbody.replaceChildren();
  for (const sec of sections(book, book.products())) {
    if (sec.label) {
      const head = document.createElement('tr');
      head.className = 'section';
      const th = document.createElement('th');
      th.scope = 'rowgroup';
      th.colSpan = 2;
      const name = document.createElement('span');
      name.className = 'section-name';
      name.textContent = sec.label;
      const rule = document.createElement('span');
      rule.className = 'bulk';
      rule.textContent = sec.rule;
      th.append(name, rule);
      head.append(th);
      tbody.append(head);
    }
    for (const p of sec.items) renderRateRow(tbody, book, p);
  }
}

function renderRateRow(tbody: HTMLElement, book: PriceBook, p: ShopProduct) {
  const tr = document.createElement('tr');
  const name = document.createElement('th');
  name.scope = 'row';
  name.textContent = p.name;
  const lines: string[] = [];
  if (!p.retailBargain) lines.push(p.bulkTiers.length ? `Fixed rate below ${units(p.bulkTiers[0].minQty, p.unit)}` : 'Fixed rate');
  if (p.unit === 'kg' && p.bulkTiers.length) lines.push(`Retail up to ${units(p.bulkTiers[0].minQty - 1, 'kg')}`);
  if (p.bulkTiers.length) lines.push(p.bulkTiers.map((t) => `${tierFrom(t.minQty, p.unit)}: ${rupees(t.pricePerUnit)}`).join('; '));
  if (p.packKg) lines.push(`Also sold in ${p.packKg} kg bags`);
  for (const l of lines) {
    const s = document.createElement('span');
    s.className = 'bulk';
    s.textContent = l;
    name.append(s);
  }
  const rate = document.createElement('td');
  rate.className = 'num price';
  rate.textContent = `${rupees(p.sellingPrice)} / ${p.unit}`;
  if (book.edits[p.sku]) rate.classList.add('edited');
  tr.append(name, rate);
  tbody.append(tr);
}

/** The seller's view: every price editable, checked as it is typed. */
export function renderEditor(host: HTMLElement, book: PriceBook, idPrefix: string) {
  host.replaceChildren();
  for (const sec of sections(book, book.shop?.products || [])) {
    if (sec.label) {
      const h = document.createElement('h3');
      h.className = 'edit-section';
      h.textContent = sec.label;
      host.append(h);
    }
    for (const base of sec.items) renderEditRow(host, book, idPrefix, base);
  }
}

function renderEditRow(host: HTMLElement, book: PriceBook, idPrefix: string, base: ShopProduct) {
  const p = effective(base, book.edits);
  const row = document.createElement('div');
  row.className = 'edit-row';
  const id = (k: string) => `${idPrefix}-${base.sku}-${k}`;
  row.innerHTML = `
    <p class="edit-name">${escapeHtml(base.name)} <span class="small">per ${escapeHtml(base.unit)}, cost ${rupees(base.costPrice)}${base.mrp ? `, MRP ${rupees(base.mrp)}` : ''}</span></p>
    <label for="${id('rate')}">Rate ₹<input id="${id('rate')}" inputmode="decimal" value="${p.sellingPrice}" /></label>
    <label for="${id('floor')}">Lowest ₹<input id="${id('floor')}" inputmode="decimal" value="${p.floorPrice}" /></label>
    <label for="${id('tiers')}" class="wide">Bulk (qty@₹)<input id="${id('tiers')}" value="${tiersText(p.bulkTiers)}" placeholder="10@1300, 40@1270" /></label>
    <label class="check"><input id="${id('fixed')}" type="checkbox" ${p.retailBargain ? '' : 'checked'} /> Fixed retail rate</label>
    <p class="edit-error" role="alert" hidden></p>`;
  const get = (k: string) => row.querySelector<HTMLInputElement>(`#${CSS.escape(id(k))}`)!;
  const err = row.querySelector<HTMLElement>('.edit-error')!;
  const apply = () => {
    const tiers = parseTiers(get('tiers').value);
    const problem = tiers
      ? book.update(base.sku, {
          sellingPrice: Number(get('rate').value),
          floorPrice: Number(get('floor').value),
          retailBargain: !get('fixed').checked,
          bulkTiers: tiers,
        })
      : 'Write bulk rates as quantity@price, for example 10@1300, 40@1270.';
    err.textContent = problem || '';
    err.hidden = !problem;
    row.classList.toggle('bad', !!problem);
    row.classList.toggle('changed', !problem && !!book.edits[base.sku]);
  };
  row.classList.toggle('changed', !!book.edits[base.sku]);
  for (const k of ['rate', 'floor', 'tiers']) get(k).addEventListener('change', apply);
  get('fixed').addEventListener('change', apply);
  host.append(row);
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
