#!/usr/bin/env node
/**
 * Scores saved transcripts, offline. Prints Markdown.
 *   node eval/mucs/score.mjs dev [how many clips]     every setting on the same dev clips
 *   node eval/mucs/score.mjs final <setting>          the final result; refuses until all 300 clips are done
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clopperPearson, metric, quantile } from '../lib.mjs';
import { wordErrors } from '../speech.mjs';
import { config } from '../../src/config/index.js';
import { CLIPS, loadCorpus } from './data.mjs';
import { errors, numbers } from './text.mjs';

const TARGET = { wer: 0.25, numbers: 0.9 }; // fixed before the first run
const DIR = join(dirname(fileURLToPath(import.meta.url)), 'transcripts');
const [split, arg] = process.argv.slice(2);
if (!['dev', 'final'].includes(split) || (split === 'final' && !arg)) {
  console.error('usage: node eval/mucs/score.mjs dev [how many clips] | final <setting>');
  process.exit(1);
}
const corpus = loadCorpus();
const chosen = JSON.parse(readFileSync(CLIPS, 'utf8'));
const load = (name) => new Map(readFileSync(join(DIR, `${split}-${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]));
const pct = (v) => `${(v * 100).toFixed(1)}%`;
const ci = (m) => `${pct(m.value)} [${pct(m.ci_low)} to ${pct(m.ci_high)}]`;
const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);

const score = (ids, got) =>
  ids.map((id) => {
    const { reference, speaker } = corpus.get(id);
    const r = got.get(id);
    return { ...r, reference, speaker, match: chosen.times[id][2], raw: wordErrors(reference, r.text), same: errors(reference, r.text), num: numbers(reference, r.text), ek: numbers(reference, r.text, { ek: true }) };
  });
const bySpeaker = (xs) => [...Map.groupBy(xs, (x) => x.speaker).values()];
const wer = (key) => (xs) => sum(xs, (x) => x[key].errors) / sum(xs, (x) => x[key].words);
const right = (key) => (xs) => sum(xs, (x) => x[key].right) / sum(xs, (x) => x[key].n);
// Intervals resample speakers: one person's clips are alike.
const est = (xs, f) => metric(xs, f, bySpeaker(xs));
const ms = (xs) => xs.filter((x) => x.ms && !x.waited).map((x) => x.ms);

if (split === 'dev') {
  const ids = chosen.dev.ids.slice(0, Number(arg) || undefined);
  console.log(`Dev, first ${ids.length} clips\n\n| Setting | Raw WER | Normalised WER | Numbers right | Dropped | Request p50 |\n|---|---|---|---|---|---|`);
  for (const f of readdirSync(DIR).filter((x) => x.startsWith('dev-'))) {
    const name = f.slice(4, -6);
    const got = load(name);
    if (!ids.every((id) => got.has(id))) {
      console.log(`| ${name} | ${ids.filter((id) => got.has(id)).length} of ${ids.length} clips done | | | | |`);
      continue;
    }
    const xs = score(ids, got);
    console.log(`| ${name} | ${pct(wer('raw')(xs))} | ${ci(est(xs, wer('same')))} | ${sum(xs, (x) => x.num.right)} of ${sum(xs, (x) => x.num.n)} | ${xs.filter((x) => !x.text).length} | ${Math.round(quantile(ms(xs), 0.5))} ms |`);
  }
} else {
  if (!existsSync(join(DIR, `final-${arg}.jsonl`))) throw new Error('No final transcripts for this setting.');
  const got = load(arg);
  const left = chosen.final.ids.filter((id) => !got.has(id)).length;
  if (left) {
    console.error(`${left} of ${chosen.final.ids.length} final clips are not transcribed yet; no score until all are.`);
    process.exit(2);
  }
  const xs = score(chosen.final.ids, got);
  const w = est(xs, wer('same'));
  const n = est(xs, right('num'));
  const nr = sum(xs, (x) => x.num.right);
  const nn = sum(xs, (x) => x.num.n);
  const cp = clopperPearson(nr, nn);
  const verdict = (ok) => (ok ? '**PASS**' : '**FAIL**');
  console.log(`${xs.length} clips, ${bySpeaker(xs).length} speakers, ${sum(xs, (x) => x.same.words)} words, ${nn} spoken numbers in ${xs.filter((x) => x.num.n).length} clips\n`);
  console.log('| | Target | Result [95% interval] | |\n|---|---|---|---|');
  console.log(`| Word error rate, normalised | at most ${pct(TARGET.wer)} | ${ci(w)} | ${verdict(w.value <= TARGET.wer)} |`);
  console.log(`| Spoken numbers correct | at least ${pct(TARGET.numbers)} | ${ci(n)} (${nr} of ${nn}) | ${verdict(n.value >= TARGET.numbers)} |`);
  console.log(`\nRaw word error rate: ${ci(est(xs, wer('raw')))}. Numbers with एक counted: ${ci(est(xs, right('ek')))} (${sum(xs, (x) => x.ek.right)} of ${sum(xs, (x) => x.ek.n)}). Numbers, exact interval with numbers treated as independent: ${pct(cp.ci_low)} to ${pct(cp.ci_high)}.`);
  console.log('\n| Clips | Count | Speakers | Raw WER | Normalised WER | Numbers right |\n|---|---|---|---|---|---|');
  const row = (label, ys) => ys.length && console.log(`| ${label} | ${ys.length} | ${bySpeaker(ys).length} | ${pct(wer('raw')(ys))} | ${ci(est(ys, wer('same')))} | ${sum(ys, (x) => x.num.right)} of ${sum(ys, (x) => x.num.n)} |`);
  row('with a spoken number', xs.filter((x) => x.num.n));
  row('without', xs.filter((x) => !x.num.n));
  row('clip times found from their own words', xs.filter((x) => x.match));
  row('clip times taken from neighbouring clips', xs.filter((x) => !x.match));
  const t = ms(xs);
  const q = (p) => Math.round(quantile(t, p));
  console.log(`\nResponse time, ${t.length} requests with no free-limit pause: p50 ${q(0.5)} ms, p95 ${q(0.95)} ms, slowest ${Math.max(...t)} ms. With the ${config.audio.vadSilenceMs} ms of silence that ends a turn: p50 ${q(0.5) + config.audio.vadSilenceMs} ms, p95 ${q(0.95) + config.audio.vadSilenceMs} ms.`);
  const dropped = xs.filter((x) => !x.text);
  console.log(`\nDropped by the app (every word counted as missing): ${dropped.length}${dropped.length ? ` (${Object.entries(Object.groupBy(dropped, (x) => x.skipped)).map(([k, v]) => `${k} ${v.length}`).join(', ')})` : ''}.`);
  console.log('\n## The 10 worst clips\n\nMost wrong words first.\n');
  for (const x of [...xs].sort((a, b) => b.same.errors - a.same.errors || a.same.words - b.same.words).slice(0, 10))
    console.log(`- \`${x.id}\` ${x.same.errors} errors, ${x.same.words} words, timing ${x.match ? `match ${x.match}` : 'from neighbours'}\n  - said: ${x.reference}\n  - heard: ${x.text || `(dropped: ${x.skipped})`}`);
}
