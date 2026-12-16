/**
 * The bill, built live during the call: one line per item the caller asks about, at the
 * shop's latest price, with the total. A line is "agreed" once the price is accepted; the
 * whole bill is "booked" when the agent books the order. Name and number come from the call.
 */
import type { NegotiationEvent } from './ledger';
import { units } from './prices';

interface Line {
  product: string;
  unit: string;
  qty: number;
  price: number;
  agreed: boolean;
  /** The caller's final price, taken to the owner. */
  ownerOffer?: number | null;
}

interface OpenOrder {
  at: string;
  total: number;
  items: { productName: string; unit: string; qty: number; price: number }[];
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export class Bill {
  lines = new Map<string, Line>();
  name: string | null = null;
  phone: string | null = null;
  returning = false;
  booked = false;
  /** A returning caller's still-open order (memory), and whether this call adds to it. */
  openOrder: OpenOrder | null = null;
  adding = false;

  constructor(private root: HTMLElement) {
    this.render();
  }

  add(e: NegotiationEvent) {
    if (e.price == null) return;
    const prev = this.lines.get(e.product);
    this.lines.set(e.product, {
      product: e.product,
      unit: e.unit,
      qty: e.qty ?? prev?.qty ?? 1,
      price: e.price,
      agreed: e.action === 'accept',
      ownerOffer: e.action === 'owner_review' ? ((e as any).offer ?? null) : null,
    });
    this.render();
  }

  setCustomer(c: { name?: string | null; phone?: string | null; returning?: boolean; openOrder?: OpenOrder | null; adding?: boolean }) {
    this.name = c.name ?? this.name;
    this.phone = c.phone ?? this.phone;
    this.returning = !!c.returning;
    this.openOrder = c.openOrder ?? null;
    this.adding = !!c.adding;
    this.render();
  }

  markBooked() {
    this.booked = true;
    this.render();
  }

  total() {
    let t = this.adding && this.openOrder ? this.openOrder.total : 0;
    for (const l of this.lines.values()) t += l.price * l.qty;
    return Math.round(t * 100) / 100;
  }

  /** The open order from an earlier call, listed above this call's lines. */
  private renderOpenOrder() {
    const o = this.openOrder;
    if (!o) return;
    const box = document.createElement('section');
    box.className = `bill-open${this.adding ? ' adding' : ''}`;
    const h = document.createElement('h3');
    const day = new Date(o.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    h.textContent = this.adding ? `Adding to your order from ${day}` : `Your open order from ${day}`;
    const ul = document.createElement('ul');
    for (const it of o.items) {
      const li = document.createElement('li');
      const a = document.createElement('span');
      a.textContent = `${it.productName}, ${units(it.qty, it.unit)}`;
      const b = document.createElement('span');
      b.className = 'num';
      b.textContent = inr(Math.round(it.qty * it.price * 100) / 100);
      li.append(a, b);
      ul.append(li);
    }
    const note = document.createElement('p');
    note.className = 'small';
    note.textContent = this.adding ? `Already on the order: ${inr(o.total)}. New items are added to it.` : `Total ${inr(o.total)}. Say "add it to my order" to put new items on it.`;
    box.append(h, ul, note);
    this.root.append(box);
  }

  private status(): string {
    if (this.booked) return 'Booked';
    const lines = [...this.lines.values()];
    if (lines.length && lines.every((l) => l.agreed)) return 'Agreed';
    return 'Draft';
  }

  private render() {
    const r = this.root;
    r.replaceChildren();

    const head = document.createElement('div');
    head.className = 'bill-head';
    const h = document.createElement('h2');
    h.textContent = 'Bill';
    const chip = document.createElement('span');
    const status = this.status();
    chip.className = `bill-status s-${status.toLowerCase()}`;
    chip.textContent = status;
    head.append(h, chip);
    r.append(head);

    const to = document.createElement('dl');
    to.className = 'bill-to';
    const pair = (k: string, v: string) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      to.append(dt, dd);
    };
    pair('Customer', this.name ? `${this.name}${this.returning ? ' (returning)' : ''}` : 'Asked on the call');
    pair('Mobile', this.phone ? this.phone.replace(/^(\d{5})(\d{5})$/, '$1 $2') : 'Asked on the call');
    r.append(to);
    this.renderOpenOrder();

    if (!this.lines.size) {
      const p = document.createElement('p');
      p.className = 'bill-empty';
      p.textContent = 'Items show up here as you ask for them, at the shop’s latest price.';
      r.append(p);
      return;
    }

    const table = document.createElement('table');
    table.className = 'bill-lines';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th scope="col">Item</th><th scope="col" class="num">Rate</th><th scope="col" class="num">Amount</th></tr>';
    const tbody = document.createElement('tbody');
    for (const l of this.lines.values()) {
      const tr = document.createElement('tr');
      if (l.agreed) tr.className = 'agreed';
      const item = document.createElement('th');
      item.scope = 'row';
      const name = document.createElement('span');
      name.textContent = l.product;
      const qty = document.createElement('span');
      qty.className = 'bill-qty';
      qty.textContent = `${units(l.qty, l.unit)}${l.agreed ? ', agreed' : l.ownerOffer ? `, you asked ${inr(l.ownerOffer)}: owner to call back` : ''}`;
      item.append(name, qty);
      const rate = document.createElement('td');
      rate.className = 'num';
      rate.textContent = `${inr(l.price)} / ${l.unit}`;
      const amt = document.createElement('td');
      amt.className = 'num';
      amt.textContent = inr(Math.round(l.price * l.qty * 100) / 100);
      tr.append(item, rate, amt);
      tbody.append(tr);
    }
    const tfoot = document.createElement('tfoot');
    const tr = document.createElement('tr');
    const label = document.createElement('th');
    label.scope = 'row';
    label.colSpan = 2;
    label.textContent = this.adding && this.openOrder ? 'Order total' : 'Total';
    const total = document.createElement('td');
    total.className = 'num';
    total.textContent = inr(this.total());
    tr.append(label, total);
    tfoot.append(tr);
    table.append(thead, tbody, tfoot);
    r.append(table);

    const note = document.createElement('p');
    note.className = 'small';
    note.textContent = this.booked
      ? 'The order is booked at these prices.'
      : 'Rates are the shop’s latest offer. They change as you bargain until you agree.';
    r.append(note);
  }
}
