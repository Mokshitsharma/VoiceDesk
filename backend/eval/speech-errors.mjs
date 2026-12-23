#!/usr/bin/env node
/**
 * Where the speech-to-text errors come from, for a folder already scored by eval/speech.mjs (offline).
 *   node eval/speech-errors.mjs <folder>      prints Markdown
 *
 * Three counts, from strict to what matters on a call:
 *   raw       every difference in writing is an error ("kg" / "kilograms", "6" / "six")
 *   words     the same after writing units, small numbers and "okay" one way: words heard wrong
 *   meaning   the parser reads the same item, quantity, offer, phone number and intent from both texts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clopperPearson, metric } from './lib.mjs';
import { parseCsv, wordErrors } from './speech.mjs';
import { extractPhone, parseBuyerTurn } from '../src/services/negotiation/parser.js';
import { DEMO_SHOPS } from '../src/demo/shops.js';

const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** One spelling for things that are only written differently. */
export function sameWriting(text) {
  return String(text)
    .toLowerCase()
    .replace(/(\d)[\s-](?=\d{3})/g, '$1') // 980-001-2345
    .replace(/(\d)-(?=\p{L})/gu, '$1 ') // 43-inch
    .replace(/\b(?:kilograms?|kilos?|kgs)\b/g, 'kg')
    .replace(/\bok\b/g, 'okay')
    .replace(/\p{L}+/gu, (w) => (SMALL.includes(w) ? String(SMALL.indexOf(w)) : w));
}

export function numberType(reference) {
  if (extractPhone(reference)) return 'phone number';
  if (/\d+ inch/.test(reference)) return 'size in a name (43 inch)';
  const price = /\bper kg\b|\beach\b|\brupees\b|final offer/i.test(reference);
  const qty = /\d+ kg of|\d+ kg\b(?!\?)|\b\d+ (?:ceiling|packets)|take \d+/i.test(reference) && !/^Can you do/i.test(reference);
  if (price && qty) return 'price and quantity';
  if (price) return 'price';
  return /\d/.test(reference) ? 'quantity' : null;
}

const store = DEMO_SHOPS.store.products;
/** What the shop would act on. Bare prices are read as on a call about that item at its usual rate. */
export function meaning(text, reference = text) {
  const said = String(reference);
  const sku = /89 per kg|41 rupees/.test(said) ? (/41/.test(said) ? 'ST-SUGAR-50' : 'ST-RICE-25') : /2400/.test(said) ? 'EL-FAN' : /27000/.test(said) ? 'EL-TV-43' : /3300/.test(said) ? 'EL-MIXER' : null;
  const p = store.find((x) => x.sku === sku);
  const r = parseBuyerTurn(text, store, { englishOnly: true, activeSku: sku, lastOffer: p?.sellingPrice ?? null, qty: null });
  return JSON.stringify([r.sku, r.ambiguous, r.qty, r.offer, r.phone, r.name, r.intent]);
}

export function analyse(rows) {
  return rows.map((r) => {
    const raw = wordErrors(r.reference, r.hypothesis);
    const w = wordErrors(sameWriting(r.reference), sameWriting(r.hypothesis));
    return { ...r, raw: raw.errors, rawWords: raw.words, errors: w.errors, words: w.words, type: numberType(r.reference), kept: meaning(r.reference) === meaning(r.hypothesis, r.reference) };
  });
}

const pct = (v) => `${(v * 100).toFixed(1)}%`;
const rate = (e, n) => (xs) => xs.reduce((s, x) => s + x[e], 0) / xs.reduce((s, x) => s + x[n], 0);
const bySpeaker = (items) => [...items.reduce((m, x) => m.set(x.speaker, [...(m.get(x.speaker) || []), x]), new Map()).values()];
const withCi = (m) => `${pct(m.value)} [${pct(m.ci_low)} to ${pct(m.ci_high)}]`;

export function markdown(items) {
  const groups = bySpeaker(items);
  const kept = items.filter((x) => x.kept).length;
  const cp = clopperPearson(kept, items.length);
  const row = (name, xs) => `| ${name} | ${xs.length} | ${xs.reduce((n, x) => n + x.raw, 0)}/${xs.reduce((n, x) => n + x.rawWords, 0)} (${pct(rate('raw', 'rawWords')(xs))}) | ${xs.reduce((n, x) => n + x.errors, 0)}/${xs.reduce((n, x) => n + x.words, 0)} (${pct(rate('errors', 'words')(xs))}) | ${xs.filter((x) => x.kept).length}/${xs.length} |`;
  const table = (first, rows) => `| ${first} | Lines | Raw errors | Words heard wrong | Meaning kept |\n|---|---|---|---|---|\n${rows.join('\n')}`;
  const types = [...new Set(items.map((x) => x.type))].filter(Boolean).sort();
  const wrong = items.filter((x) => x.errors || !x.kept);
  return [
    `${items.length} lines, ${groups.length} voices. Intervals are 95%, resampled by voice.`,
    '',
    `- Raw word error rate: ${withCi(metric(items, rate('raw', 'rawWords'), groups))}`,
    `- Words heard wrong, after writing units and small numbers one way: ${withCi(metric(items, rate('errors', 'words'), groups))}`,
    `- Meaning kept (same item, quantity, offer, phone and intent read by the parser): ${kept} of ${items.length}, ${pct(cp.value)} [${pct(cp.ci_low)} to ${pct(cp.ci_high)}, exact, lines treated as independent]`,
    '',
    table('Noise', [row('clean', items.filter((x) => x.noise !== 'yes')), row('pink noise, 10 dB below the voice', items.filter((x) => x.noise === 'yes'))]),
    '',
    table('Numbers in the line', [...types.map((t) => row(t, items.filter((x) => x.type === t))), row('none', items.filter((x) => !x.type))]),
    '',
    table('Voice', groups.map((g) => row(g[0].speaker, g)).sort()),
    '',
    'Lines with a word heard wrong or a changed meaning:',
    '',
    ...wrong.map((x) => `- ${x.speaker}${x.noise === 'yes' ? ', noise' : ''}: "${x.reference}" heard as "${x.hypothesis}"${x.kept ? '' : ' (**meaning changed**)'}`),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node eval/speech-errors.mjs <folder with utterances.csv>');
  console.log(markdown(analyse(parseCsv(readFileSync(join(dir, 'utterances.csv'), 'utf8')).filter((r) => r.hypothesis || r.status === 'empty'))));
}
