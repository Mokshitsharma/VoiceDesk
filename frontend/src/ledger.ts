/**
 * The haggle, written like a shop's ledger: one block per product, one row per exchange.
 * The buyer's offer on the left, the shop's rate on the right; older shop rates are struck
 * through as it gives ground, and the closing rate is ringed.
 */
import { units } from './prices';

export interface NegotiationEvent {
  action: string;
  product: string;
  unit: string;
  qty: number | null;
  price: number;
  offer: number | null;
}
export interface ProductLog {
  product: string;
  unit: string;
  qty: number | null;
  rows: NegotiationEvent[];
  el: HTMLElement;
}

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const ACTION_WORDS: Record<string, string> = {
  quote: 'quoted',
  counter: 'came down',
  hold: 'held firm',
  final_offer: 'final price',
  accept: 'deal',
  walk_away_ok: 'no lower',
  owner_review: 'asked owner',
};

export class Ledger {
  products = new Map<string, ProductLog>();

  constructor(private root: HTMLElement) {
    root.replaceChildren();
    const empty = document.createElement('p');
    empty.className = 'ledger-empty';
    empty.textContent = 'Ask for a rate. Every offer is written here.';
    root.append(empty);
  }

  add(e: NegotiationEvent) {
    this.root.querySelector('.ledger-empty')?.remove();
    let log = this.products.get(e.product);
    if (!log) {
      const el = document.createElement('section');
      el.className = 'ledger-product';
      const h = document.createElement('h3');
      el.append(h);
      this.root.append(el);
      log = { product: e.product, unit: e.unit, qty: e.qty, rows: [], el };
      this.products.set(e.product, log);
    }
    log.qty = e.qty ?? log.qty;
    (log.el.querySelector('h3') as HTMLElement).textContent = log.qty ? `${e.product}, ${units(log.qty, e.unit)}` : e.product;

    // The previous shop rate is struck through once the shop moves.
    const prev = log.rows.at(-1);
    if (prev && prev.price !== e.price) log.el.querySelector('.row:last-of-type .ours')?.classList.add('struck');
    log.rows.push(e);

    const row = document.createElement('div');
    row.className = `row a-${e.action}`;
    const theirs = document.createElement('span');
    theirs.className = 'theirs';
    theirs.textContent = e.offer != null ? rupees(e.offer) : '–';
    const ours = document.createElement('span');
    ours.className = 'ours';
    ours.textContent = rupees(e.price);
    const note = document.createElement('span');
    note.className = 'note';
    note.textContent = ACTION_WORDS[e.action] || e.action;
    row.append(theirs, ours, note);
    log.el.append(row);
  }

  /** The product with the most back-and-forth: what the call was about. */
  main(): ProductLog | null {
    let best: ProductLog | null = null;
    for (const p of this.products.values()) if (!best || p.rows.length > best.rows.length) best = p;
    return best;
  }
}
