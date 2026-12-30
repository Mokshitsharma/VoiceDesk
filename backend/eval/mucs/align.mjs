#!/usr/bin/env node
/**
 * Finds where each reference sentence is really spoken, because the published clip times are off in many
 * recordings. Input: characters with times from a local speech model that is not the one under test
 * (decode.py, Meta Omnilingual CTC). Only the times are used; no text of that model reaches any score.
 *   node eval/mucs/align.mjs <folder of decode.py output>     writes the times into clips.json
 *
 * The consonants of the whole transcript are aligned with those heard in the whole recording, in order. A clip then
 * runs from the quietest moment before its first word to the quietest moment after its last. Every chosen
 * clip is kept. The same rule serves all of them, and it ran before any final clip was transcribed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLIPS, DIR, loadCorpus } from './data.mjs';
import { consonants } from './text.mjs';

const MIN_MATCH = 0.4; // below this share of matched consonants the published times are kept
const chars = process.argv[2];
const corpus = [...loadCorpus().values()];
const chosen = JSON.parse(readFileSync(CLIPS, 'utf8'));
const want = new Set([...chosen.dev.ids, ...chosen.final.ids]);

/** The local model often writes Hindi in Urdu script. Vowel letters and the breath mark ھ are left out. */
const URDU = { ب: 'b', پ: 'p', ت: 't', ٹ: 't', ط: 't', ث: 's', س: 's', ص: 's', ش: 's', ج: 'j', چ: 'c', ح: 'h', ہ: 'h', خ: 'k', ک: 'k', ق: 'k', د: 'd', ڈ: 'd', ڑ: 'd', ذ: 'j', ز: 'j', ظ: 'j', ض: 'j', ر: 'r', غ: 'g', گ: 'g', ف: 'f', ل: 'l', م: 'm', ن: 'n', ں: 'n' };

/** Pairs [i, j] of a best global alignment of two strings. */
function alignPairs(a, b) {
  const W = b.length + 1;
  const back = new Uint8Array((a.length + 1) * W);
  let row = Int32Array.from({ length: W }, (_, j) => -j);
  back.fill(2, 1, W);
  for (let i = 1; i <= a.length; i++) {
    const next = new Int32Array(W);
    next[0] = -i;
    back[i * W] = 1;
    for (let j = 1; j < W; j++) {
      const diag = row[j - 1] + (a[i - 1] === b[j - 1] ? 2 : -1);
      const up = row[j] - 1;
      const left = next[j - 1] - 1;
      const best = Math.max(diag, up, left);
      next[j] = best;
      back[i * W + j] = best === diag ? 0 : best === up ? 1 : 2;
    }
    row = next;
  }
  const pairs = [];
  for (let i = a.length, j = b.length; i > 0 && j > 0; ) {
    const m = back[i * W + j];
    if (m === 0) {
      if (a[i - 1] === b[j - 1]) pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (m === 1) i--;
    else j--;
  }
  return pairs.reverse();
}

function heard(recording) {
  const out = [];
  let word = [];
  const flush = () => {
    const text = word.map((x) => x[0]).join('').toLowerCase();
    if (/[\u0600-\u06FF]/.test(text)) {
      for (const [c, t] of word) if (URDU[c] && URDU[c] !== out.at(-1)?.c) out.push({ c: URDU[c], t });
      word = [];
      return;
    }
    const cs = [...text].every((ch) => (ch >= 'a' && ch <= 'z') || (ch >= '\u0900' && ch <= '\u097F')) ? consonants(text) : '';
    for (let k = 0; k < cs.length; k++) out.push({ c: cs[k], t: word[Math.min(word.length - 1, Math.floor((k * word.length) / cs.length))][1] });
    word = [];
  };
  for (const [c, t] of JSON.parse(readFileSync(join(chars, `${recording}.json`), 'utf8'))) {
    if (/^[\s▁]*$/.test(c)) flush();
    else word.push([c, t]);
  }
  flush();
  return out;
}

function quietest(recording) {
  const wav = readFileSync(join(DIR, 'test', `${recording}.wav`));
  const from = wav.indexOf('data') + 8;
  const F = 800; // 50 ms
  const n = Math.floor((wav.length - from) / 2 / F);
  const e = new Float64Array(n);
  for (let f = 0; f < n; f++) for (let i = 0; i < F; i += 4) e[f] += wav.readInt16LE(from + (f * F + i) * 2) ** 2;
  return (lo, hi) => {
    let at = Math.max(1, Math.round(lo * 20));
    let low = Infinity;
    for (let f = at; f <= Math.min(n - 2, Math.round(hi * 20)); f++) {
      const v = e[f - 1] + e[f] + e[f + 1];
      if (v < low) [low, at] = [v, f];
    }
    return (at + 0.5) / 20;
  };
}

chosen.times = {};
const summary = [];
for (const recording of new Set(corpus.filter((c) => want.has(c.id)).map((c) => c.recording))) {
  const clips = corpus.filter((c) => c.recording === recording).sort((a, b) => a.start - b.start);
  const said = clips.flatMap((c, i) => (c.reference.toLowerCase().match(/[a-z]+|[\u0900-\u097F]+/g) || []).flatMap((w) => [...consonants(w)].map((x) => ({ c: x, i }))));
  const got = heard(recording);
  const hit = clips.map(() => []);
  const seen = clips.map(() => 0);
  const order = said.map((x) => seen[x.i]++);
  for (const [i, j] of alignPairs(said.map((x) => x.c), got.map((x) => x.c))) hit[said[i].i].push({ k: order[i], t: got[j].t });
  // First and last word, allowing 0.07 s for each consonant before the first match and after the last.
  const span = clips.map((_, i) => (seen[i] && hit[i].length / seen[i] >= MIN_MATCH ? { from: hit[i][0].t - 0.07 * hit[i][0].k, to: hit[i].at(-1).t + 0.07 * (seen[i] - 1 - hit[i].at(-1).k), match: hit[i].length / seen[i] } : null));
  const quiet = quietest(recording);
  let kept = 0;
  const shifts = [];
  clips.forEach((c, i) => {
    if (!want.has(c.id)) return;
    const s = span[i];
    if (!s || s.to <= s.from) {
      kept++;
      chosen.times[c.id] = [c.start, c.end, 0];
      return;
    }
    const before = span[i - 1]?.to ?? s.from - 0.6;
    const after = span[i + 1]?.from ?? s.to + 0.8;
    const start = quiet(Math.max(before, s.from - 0.6), s.from);
    const end = quiet(s.to + 0.1, Math.max(s.to + 0.15, Math.min(after, s.to + 0.8)));
    chosen.times[c.id] = [+start.toFixed(2), +end.toFixed(2), +s.match.toFixed(2)];
    shifts.push(start - c.start);
  });
  shifts.sort((a, b) => a - b);
  summary.push(`${clips[0].speaker}: ${shifts.length + kept} clips, ${kept} kept as published, start moved by ${shifts.length ? `${shifts[0].toFixed(1)} to ${shifts.at(-1).toFixed(1)} s, median ${shifts[shifts.length >> 1].toFixed(1)} s` : '-'}`);
}
writeFileSync(CLIPS, JSON.stringify(chosen, null, 1) + '\n');
console.log(summary.join('\n'));
