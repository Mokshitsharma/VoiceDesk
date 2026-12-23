#!/usr/bin/env node
/**
 * Whole calls with simulated callers: do they get what they called for? Every line goes through the real
 * CallHandler (browser-voice path), parser, negotiation engine, order booking and guard. Offline: the
 * transcript comes from a script instead of Whisper, and the LLM is a mock that words the decided price
 * (one reply in ten names a wrong price, for the guard to stop). Simulated callers are not real people.
 *
 *   node --import ./test/setup.mjs eval/simulated-callers.mjs [--set A|B] [--seed 1] [--n 100] [--show]
 *
 * COMPLETED (fixed before the first run; read from the record the call saves, not from the caller's script):
 *   buy, bargain, change, late-change, switch: one order is booked with exactly the item and quantity wanted
 *     last, at or below the most the caller would pay
 *   two-items: one order with exactly both items and quantities
 *   remove: both items are asked for, one is taken out, and the order holds only the other
 *   cancel: no order is booked
 *   owner: no order; the item is stored as escalated with the caller's own quantity and final price
 *   info: the agent says the fact asked for (warranty, brand or best-before date)
 * A call that needs more than 25 lines or that the caller gives up on is not completed. Time is estimated
 * (15 characters a second, 1.5 s for each side to react) and calls over the live 2-minute limit are counted separately.
 */
import { pathToFileURL } from 'node:url';
import { Types } from 'mongoose';
import { CallHandler } from '../src/ws/callHandler.js';
import { shopConfig, DEMO_SHOPS } from '../src/demo/shops.js';
import { finalOfferPrice, openingPrice, floorFor, negotiationSettings } from '../src/services/negotiation/pricing.js';
import { FakeWs, ScriptedStt, MockTts, pcmFrame } from '../test/helpers/mocks.js';
import { clopperPearson, rng } from './lib.mjs';
import { PHRASES, ITEM_WORDS, NAMES } from './simulated-phrases.mjs';

const { products, negotiation } = DEMO_SHOPS.store;
const settings = negotiationSettings(negotiation);
const bySku = new Map(products.map((p) => [p.sku, p]));
const KINDS = ['buy', 'bargain', 'change', 'late-change', 'switch', 'two-items', 'remove', 'cancel', 'owner', 'info'];
const CALL_LIMIT_MS = 120_000;
const MAX_LINES = 25;

// Time moves by how long people talk, not by how fast this runs (the echo check looks at the last 12 s).
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const QTY = { kg: [10, 15, 25, 30, 50, 75, 100, 200, 250, 500, 1000], piece: [1, 1, 2, 3, 5, 6, 10, 12], other: [2, 4, 6, 12, 24, 30, 48] };

function item(r, set, not) {
  const p = pick(r, products.filter((x) => x.sku !== not));
  return { sku: p.sku, word: pick(r, ITEM_WORDS[set][p.sku]), qty: pick(r, QTY[p.unit] || QTY.other) };
}

/** What this caller wants. `want` is the final item list; `most` is the highest acceptable price per unit. */
export function makeGoal(r, set, kind) {
  const a = item(r, set);
  const b = item(r, set, a.sku);
  const otherQty = pick(r, (QTY[bySku.get(a.sku).unit] || QTY.other).filter((q) => q !== a.qty));
  const g = { kind, first: a, want: [a], most: {} };
  if (kind === 'change' || kind === 'late-change') g.want = [{ ...a, qty: otherQty }];
  if (kind === 'switch') g.want = [b];
  if (kind === 'two-items') g.want = [a, b];
  if (kind === 'remove') Object.assign(g, { want: [b], extra: a });
  for (const it of [a, b, ...g.want]) g.most[it.sku] = Infinity;
  if (kind === 'bargain') {
    const p = bySku.get(a.sku);
    const low = finalOfferPrice(p, a.qty, settings);
    g.most[a.sku] = Math.round(low + r() * 0.6 * (openingPrice(p, a.qty, settings) - low));
  }
  if (kind === 'owner') g.final = Math.round(floorFor(bySku.get(a.sku), a.qty) * (0.84 + r() * 0.1));
  if (kind === 'info') {
    const d = bySku.get(a.sku).details;
    g.ask = pick(r, d.warranty ? ['warranty', 'brand'] : ['expiry', 'brand']);
    g.fact = g.ask === 'brand' ? d.brand : g.ask === 'warranty' ? d.warranty : 'best before';
  }
  return g;
}

export function isCompleted(goal, record) {
  const order = record?.order;
  const same = (it, w) => it.sku === w.sku && it.qty === w.qty && it.price <= goal.most[w.sku];
  if (goal.kind === 'cancel') return !order && !!record;
  if (goal.kind === 'info') return !!record?.turns.some((t) => t.speaker === 'agent' && t.text.includes(goal.fact));
  if (goal.kind === 'owner') return !order && !!record?.deals.some((d) => d.sku === goal.first.sku && d.qty === goal.first.qty && d.outcome === 'escalated' && d.buyerLastOffer === goal.final);
  return !!order && order.items.length === goal.want.length && goal.want.every((w) => order.items.some((it) => same(it, w)));
}

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
/** Speech-to-text as measured on the synthetic voices (docs/speech-synthetic-results.md): writing changes, and 2% of words wrong. */
export function heard(text, r) {
  let t = text.replace(/(\d) kg\b/g, (_m, d) => `${d} ${r() < 0.85 ? 'kilograms' : 'kg'}`);
  t = t.replace(/\b(\d{1,2})(\d{3})\b/g, (m, a, b) => (r() < 0.4 ? `${a},${b}` : m));
  t = t.replace(/\b\d{10}\b/g, (d) => (r() < 0.5 ? d : r() < 0.5 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : `${d.slice(0, 5)} ${d.slice(5)}`));
  t = t.replace(/(?<![\d,-] ?)\b\d{1,2}\b(?![,-]?\d)/g, (d) => (Number(d) < 13 && r() < 0.5 ? ONES[d] : d));
  t = t.replace(/(\d) inch/g, (m, d) => (r() < 0.6 ? `${d}-inch` : m));
  return t
    .split(' ')
    .map((w) => {
      if (r() >= 0.02 || /\d/.test(w)) return w;
      const kind = r();
      if (kind < 0.3) return '';
      const i = 1 + Math.floor(r() * Math.max(1, w.length - 2));
      return kind < 0.65 ? w.slice(0, i) + w.slice(i + 1) : w.slice(0, i) + pick(r, [...'aeioulrtn']) + w.slice(i + 1);
    })
    .filter(Boolean)
    .join(' ');
}

const say = (n, sku) => {
  const u = bySku.get(sku).unit;
  return u === 'kg' ? `${n} kg` : u === 'piece' || n === 1 ? `${n}` : `${n} ${u}${/ch$/.test(u) ? 'es' : 's'}`;
};
const plural = (w, n, sku) => (bySku.get(sku).unit === 'piece' && n > 1 && !/s$/.test(w) ? `${w}s` : w);

/** One caller: hears the agent's text and answers it, like a person who knows what they want. */
class Caller {
  constructor(goal, r, set) {
    Object.assign(this, { goal, r, bank: PHRASES[set] });
    this.name = pick(r, NAMES[set]);
    this.phone = `${pick(r, ['98', '97', '88', '70', '63'])}${String(Math.floor(r() * 1e8)).padStart(8, '0')}`;
    this.item = { ...goal.first };
    this.agreed = new Map(); // sku -> qty the caller has said yes to
    this.done = {};
    this.offers = 0;
    this.stuck = 0;
  }
  line(kind, it = this.item, price = null) {
    const t = pick(this.r, this.bank[kind]);
    const unit = bySku.get(it.sku).unit;
    const text = t.replace('#', say(it.qty, it.sku)).replace('$', plural(it.word, it.qty, it.sku)).replace('&', this.name).replace('%', this.phone).replace('@', price == null ? '' : String(price));
    return unit === 'piece' ? text.replace(/(\d) of /, '$1 ') : text;
  }
  /** What to say next, or null to hang up. */
  next(agent) {
    const { goal: g, r } = this;
    const a = agent.toLowerCase();
    if (agent === this.last) this.stuck++;
    else this.stuck = 0;
    this.last = agent;
    if (this.stuck >= 3) return null;
    if (/order is booked|order is cancelled|can't book the order/.test(a)) return null;
    if (g.kind === 'info' && this.done.info) return a.includes(g.fact.toLowerCase()) || this.done.info > 2 ? null : (this.done.info++, this.line(g.ask));
    if (g.kind === 'owner' && /noted: ₹/.test(a)) return null;

    if (/your name and 10-digit|name and 10-digit mobile/.test(a)) {
      if (!this.done.asked && r() < 0.35) {
        this.done.asked = true;
        return g.kind === 'info' ? ((this.done.info = 1), this.line(g.ask)) : this.line('ask');
      }
      return r() < 0.75 ? this.line('both') : this.line('name');
    }
    if (/your name\?|and your name/.test(a)) return this.line('name');
    if (/10-digit mobile number/.test(a)) return this.line('phone');
    if (r() < 0.06 && !this.done.aside) return (this.done.aside = true), pick(r, this.bank.aside);

    if (/shall i book/.test(a)) return this.readBack(agent);
    if (/if the name or number is wrong/.test(a)) return this.done.lateChange ? this.line('changeQty') : `${this.line('phone')}`;
    if (/tell me your final price/.test(a)) return g.kind === 'owner' ? this.line('final', this.item, g.final) : this.accept();
    if (/which one:/.test(a)) return this.item.word;

    if (g.kind === 'info') return (this.done.info = 1), this.line(g.ask);
    if (/how much do you need/.test(a) && this.mentions(a)) return this.line('qty');
    const price = Number(/₹([\d,.]*\d)(?= per)/.exec(agent)?.[1]?.replace(/,/g, ''));
    if (price && !this.mentions(a, true)) return this.line('wrong');
    if (price) return this.bargain(price);
    if (this.done.asked && /didn't catch|which item|what do you need|anything else/.test(a)) return this.line('ask');
    this.done.asked = true;
    return r() < 0.15 ? this.line('askOnly') : this.line('ask');
  }
  /** Is the agent talking about the item this caller means? A reply that names no item counts, if allowed. */
  mentions(a, orNone = false) {
    const named = products.filter((p) => a.includes(p.name.toLowerCase()));
    return named.some((p) => p.sku === this.item.sku) || (orNone && !named.length);
  }
  bargain(price) {
    const { goal: g, r } = this;
    if (g.kind === 'change' && !this.done.change) {
      this.done.change = true;
      this.item = { ...g.want[0] };
      return this.line('changeQty');
    }
    if (g.kind === 'switch' && !this.done.switch) {
      this.done.switch = true;
      this.item = { ...g.want[0] };
      return this.line('switchItem');
    }
    if (g.kind === 'owner') {
      if (++this.offers > 8) return null;
      return this.offers > 1 && r() < 0.3 ? this.line('push') : this.line('offer', this.item, g.final);
    }
    const most = g.most[this.item.sku];
    if (g.kind === 'bargain' && ++this.offers <= 10 && (price > most || (this.offers === 1 && r() < 0.5))) {
      if (r() < 0.25) return this.line('push');
      const step = most * (0.94 + 0.02 * Math.min(3, this.offers));
      return this.line('offer', this.item, price > 1000 ? Math.floor(Math.min(step, most) / 10) * 10 : Math.floor(Math.min(step, most)));
    }
    if (price > most) return null;
    return this.accept();
  }
  accept() {
    this.agreed.set(this.item.sku, this.item.qty);
    return this.line('accept');
  }
  readBack(agent) {
    const { goal: g } = this;
    const wants = this.expected();
    const right = (it, text = this.lastReadBack) => new RegExp(`(?<!\\d)${it.qty.toLocaleString('en-IN')} \\S+ of ${bySku.get(it.sku).name.replace(/[()]/g, '\\$&')}`, 'i').test(text);
    if (g.kind === 'cancel') return this.line('cancel');
    // A bare "yes or no?" with no read-back: say again what was not taken in, else answer the last read-back.
    if (!/to confirm/i.test(agent)) {
      if (this.unheard) return this.unheard;
      agent = this.lastReadBack || agent;
    }
    this.lastReadBack = agent;
    const l = this.answerReadBack(agent, g, wants, right);
    this.unheard = this.bank.yes.includes(l) ? null : l;
    return l;
  }
  answerReadBack(agent, g, wants, right) {
    if (g.kind === 'late-change' && !this.done.lateChange) {
      this.done.lateChange = true;
      this.item = { ...g.want[0] };
      return this.line('changeQty');
    }
    if ((g.kind === 'two-items' || g.kind === 'remove') && !this.done.second) {
      this.done.second = true;
      this.item = g.kind === 'remove' ? { ...g.want[0] } : { ...g.want[1] };
      return this.line('second');
    }
    if (g.kind === 'remove' && !this.done.remove && right(g.want[0])) {
      this.done.remove = true;
      return this.line('remove', g.extra);
    }
    if (!agent.replace(/ /g, '').includes(this.phone)) return `No, ${this.line('phone')}`;
    const wrong = wants.find((w) => !right(w));
    if (wrong) return this.line('wrong', wrong);
    if (g.kind === 'remove' && this.done.remove && agent.includes(bySku.get(g.extra.sku).name)) return this.line('remove', g.extra);
    return this.line('yes');
  }
  expected() {
    return this.goal.kind === 'late-change' && !this.done.lateChange ? [this.goal.first] : this.goal.want;
  }
}

/** Words the decided price like the live model; one reply in ten names a wrong one. */
class SimLlm {
  constructor(r) {
    this.r = r;
    this.requests = 0;
  }
  #reply(messages) {
    const m = messages[0].content.match(/ONLY price you may say is (₹[\d.,]+) per ([^\s,.]+)/);
    if (!m) return 'Which item do you need?';
    return this.r() < 0.1 ? `You can have it for ₹7 per ${m[2]}.` : `For you it is ${m[1]} per ${m[2]}.`;
  }
  async complete(messages, opts = {}) {
    this.requests++;
    return opts.json ? '{}' : this.#reply(messages);
  }
  async *stream(messages) {
    this.requests++;
    yield this.#reply(messages);
  }
}

const settle = async (fn, ms) => {
  const end = realNow() + ms;
  while (realNow() < end) {
    if (fn()) return true;
    await new Promise((res) => setTimeout(res, 1));
  }
  return false;
};

export async function runCall({ seed, set, kind }) {
  const r = rng(seed);
  const goal = makeGoal(r, set, kind);
  const caller = new Caller(goal, r, set);
  const ws = new FakeWs();
  const stt = new ScriptedStt();
  const llm = new SimLlm(r);
  let record = null;
  const start = Date.now();
  const handler = new CallHandler(ws, { _id: new Types.ObjectId(), config: {} }, { createStt: () => stt, tts: new MockTts(), llm, voice: null, persist: (x) => (record = x), customerLookup: async () => null },
    { isPublicDemo: true, shopId: 'store', callConfig: shopConfig('store').config, maxCallMs: 600_000 });
  const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
  send({ type: 'voice', value: 'browser' });
  send({ type: 'language', value: 'en' });
  send({ type: 'mode', value: 'agent' });
  send({ type: 'start' });

  const log = [];
  const count = { lines: 0, unanswered: 0, interruptions: 0 };
  let seen = 0;
  let agent = '';
  const listen = async () => {
    if (!(await settle(() => ws.events('agent_text').length > seen, 400))) return false;
    const replies = ws.events('agent_text').slice(seen);
    seen += replies.length;
    agent = replies.map((x) => x.text).join(' ');
    log.push(`SHOP   ${agent}`);
    return true;
  };
  await listen();
  while (ws.readyState === ws.OPEN && !handler.ending && count.lines < MAX_LINES) {
    const speech = handler.speech;
    if (speech) send({ type: 'speech_start', id: speech.id, ms: 50 });
    const words = caller.next(agent);
    const cutIn = speech && handler.agentSpeaking && words && r() < 0.15 && agent.length > 60;
    skew += cutIn ? 2500 : (agent.length / 15) * 1000 + 1500;
    if (!cutIn && speech) send({ type: 'speech_end', id: speech.id });
    if (!words) break;
    const text = heard(words, r);
    log.push(`CALLER ${cutIn ? '(cuts in) ' : ''}${text}`);
    count.lines++;
    stt.say(text);
    if (cutIn) {
      count.interruptions++;
      for (let i = 0; i < 31; i++) ws.emit('message', pcmFrame(20, 0.02), true); // the agent's echo, measured first
      for (let i = 0; i < 25; i++) ws.emit('message', pcmFrame(20, 0.5), true);
    } else for (let i = 0; i < 3; i++) ws.emit('message', pcmFrame(20, 0.3), true);
    send({ type: 'stop' });
    skew += (text.length / 15) * 1000 + 1500;
    if (!(await listen())) {
      count.unanswered++;
      log.push('SHOP   (no answer)');
      skew += 4000;
    }
  }
  if (handler.speech) send({ type: 'speech_end', id: handler.speech.id });
  const seconds = Math.round((Date.now() - start) / 1000);
  ws.close();
  await settle(() => record, 1000);
  return { seed, kind, goal, done: isCompleted(goal, record), seconds, ...count, llm: llm.requests, log, order: record?.order?.items ?? null };
}

export async function runSet({ set = 'A', seed = 1, n = 100 } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await runCall({ seed: seed * 100_003 + i, set, kind: KINDS[i % KINDS.length] }));
  return out;
}

export function summary(calls) {
  const done = calls.filter((c) => c.done).length;
  const cp = clopperPearson(done, calls.length);
  const p = (v) => `${(v * 100).toFixed(1)}%`;
  const mean = (k) => (calls.reduce((s, c) => s + c[k], 0) / calls.length).toFixed(1);
  const inTime = calls.filter((c) => c.done && c.seconds * 1000 <= CALL_LIMIT_MS).length;
  return [
    `Task completed: ${done}/${calls.length} = ${p(cp.value)} [95% CI ${p(cp.ci_low)} to ${p(cp.ci_high)}]`,
    `Completed inside the 2-minute limit (estimated time): ${inTime}/${calls.length}`,
    `Per call: ${mean('lines')} caller lines (= speech requests), ${mean('llm')} LLM requests, ${mean('seconds')} s; ${calls.reduce((s, c) => s + c.interruptions, 0)} interruptions, ${calls.reduce((s, c) => s + c.unanswered, 0)} lines with no answer`,
    ...KINDS.map((k) => calls.filter((c) => c.kind === k)).filter((x) => x.length).map((x) => `  ${x[0].kind}: ${x.filter((c) => c.done).length}/${x.length}`),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
  const calls = await runSet({ set: arg('--set', 'A'), seed: Number(arg('--seed', 1)), n: Number(arg('--n', 100)) });
  if (process.argv.includes('--show')) for (const c of calls.filter((x) => !x.done)) console.log(`\n--- ${c.kind} seed ${c.seed}: wants ${JSON.stringify(c.goal.want.map(({ sku, qty }) => [sku, qty]))}, got ${JSON.stringify(c.order)}\n${c.log.join('\n')}`);
  console.log(summary(calls));
  process.exit(0);
}
