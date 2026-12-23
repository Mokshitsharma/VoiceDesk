#!/usr/bin/env node
/**
 * Speech accuracy (word error rate) and task completion from recordings of real people.
 * How to collect the data: docs/speech-evaluation.md. Prints a report; no results ship with the repo.
 *
 *   node eval/speech.mjs <folder>                        score <folder>/utterances.csv and calls.csv (offline)
 *   node eval/speech.mjs <folder> --transcribe [--lang en]
 *        first fill empty hypotheses by sending each WAV to the live speech-to-text (Groq key and quota)
 *
 * eval/fixtures/speech-synthetic is made-up text that only shows the script works.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { metric, clopperPearson } from './lib.mjs';

/** Rows of a CSV with a header line; quoted fields may hold commas, quotes ("") and line breaks. */
export function parseCsv(text) {
  const rows = [[]];
  let field = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (s[i + 1] === '"') field += s[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === '\n') {
      rows.at(-1).push(field);
      field = '';
      if (c === '\n') rows.push([]);
    } else field += c;
  }
  if (quoted) throw new Error('CSV: a quoted field is never closed');
  rows.at(-1).push(field);
  const [head, ...body] = rows.filter((r) => r.some((f) => f.trim()));
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

export function toCsv(rows) {
  const cols = [...new Set(rows.flatMap(Object.keys))];
  const cell = (v) => (/[",\n]/.test(v ?? '') ? `"${v.replace(/"/g, '""')}"` : (v ?? ''));
  return [cols, ...rows.map((r) => cols.map((c) => r[c]))].map((r) => r.map(cell).join(',')).join('\n') + '\n';
}

/** Words to compare: lower case, no punctuation, "1,200" as 1200. Spelling is otherwise as written. */
export const tokens = (t) =>
  String(t).normalize('NFKC').toLowerCase().replace(/(\d),(?=\d)/g, '$1').replace(/['’]/g, '').match(/\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu) || [];

/** Fewest word substitutions, deletions and insertions that turn the reference into the hypothesis. */
export function wordErrors(reference, hypothesis) {
  const a = tokens(reference);
  const b = tokens(hypothesis);
  let row = b.map((_, j) => j + 1);
  row.unshift(0);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), row[j] + 1, next[j - 1] + 1);
    row = next;
  }
  return { errors: row[b.length], words: a.length };
}

const numbersOf = (t) => tokens(t).filter((w) => /^\d/.test(w)).join(' ');

/** Checks and scores utterance rows. Intervals resample speakers, since one person's lines are alike. */
export function scoreSpeech(rows) {
  const items = rows.map((r, i) => {
    const at = `utterances.csv row ${i + 2}`;
    if (!r.speaker || !tokens(r.reference).length) throw new Error(`${at}: speaker and reference are required`);
    if (!r.hypothesis && !r.status && r.source === 'real') throw new Error(`${at}: no hypothesis yet; run with --transcribe`);
    if (r.status === 'error') throw new Error(`${at}: the last transcription failed; run --transcribe again`);
    return { speaker: r.speaker, ...wordErrors(r.reference, r.hypothesis), numbers: numbersOf(r.reference), heard: numbersOf(r.hypothesis) };
  });
  const bySpeaker = new Map();
  for (const x of items) bySpeaker.set(x.speaker, [...(bySpeaker.get(x.speaker) || []), x]);
  const groups = [...bySpeaker.values()];
  const wer = (xs) => (xs.length ? xs.reduce((n, x) => n + x.errors, 0) / xs.reduce((n, x) => n + x.words, 0) : null);
  const withNumbers = items.filter((x) => x.numbers);
  return {
    speakers: groups.length,
    words: items.reduce((n, x) => n + x.words, 0),
    wer: metric(items, wer, groups),
    numbers: { right: withNumbers.filter((x) => x.numbers === x.heard).length, n: withNumbers.length },
  };
}

/** Task completion from calls a person judged yes or no. */
export function scoreCalls(rows) {
  const done = rows.filter((r, i) => {
    if (!/^(yes|no)$/i.test(r.completed)) throw new Error(`calls.csv row ${i + 2}: completed must be yes or no`);
    return /^yes$/i.test(r.completed);
  });
  return { callers: new Set(rows.map((r) => r.caller)).size, ...clopperPearson(done.length, rows.length), done: done.length };
}

/** Mono 16-bit 16 kHz WAV -> its samples; anything else is refused with the reason. */
export function wavPcm(buf, name = 'file') {
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error(`${name}: not a WAV file`);
  let ok = false;
  for (let at = 12; at + 8 <= buf.length; ) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ') ok = buf.readUInt16LE(at + 8) === 1 && buf.readUInt16LE(at + 10) === 1 && buf.readUInt32LE(at + 12) === 16000 && buf.readUInt16LE(at + 22) === 16;
    if (id === 'data') {
      if (!ok) throw new Error(`${name}: must be mono, 16-bit PCM, 16 kHz`);
      return buf.subarray(at + 8, Math.min(at + 8 + size, buf.length));
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`${name}: no audio in the WAV file`);
}

/** Fills empty hypotheses, one request at a time. A dropped utterance counts as heard nothing (status "empty"). */
export async function transcribe(rows, readPcm, makeStt) {
  for (const r of rows) {
    if (r.hypothesis || r.status === 'empty') continue;
    const pcm = readPcm(r.file);
    const stt = makeStt();
    const result = await new Promise((resolve) => {
      stt.on('final', (f) => resolve({ text: f.text, status: 'ok' }));
      stt.on('skip', (s) => s.reason !== 'error' && resolve({ text: '', status: 'empty' }));
      stt.on('error', (err) => resolve({ text: '', status: 'error', err }));
      stt.pushAudio(pcm);
      stt.endUtterance();
    });
    await stt.close();
    Object.assign(r, { hypothesis: result.text, status: result.status });
    if (result.err) return result.err; // over the limit or offline: keep what is done, stop here
  }
  return null;
}

const pct = (v) => `${(v * 100).toFixed(1)}%`;

export function report(utterances, calls) {
  const all = [...utterances, ...calls];
  const real = all.filter((r) => r.source === 'real').length;
  const out = [];
  if (real < all.length) out.push(`NOT A RESULT: ${all.length - real} of ${all.length} rows are not marked source=real (synthetic or unlabelled).`, '');
  if (utterances.length) {
    const s = scoreSpeech(utterances);
    const ci = s.speakers > 1 ? ` [95% CI ${pct(s.wer.ci_low)} to ${pct(s.wer.ci_high)}, by speaker]` : ' (one speaker: no interval)';
    out.push(`Word error rate: ${pct(s.wer.value)}${ci}; ${utterances.length} utterances, ${s.words} words, ${s.speakers} speakers`);
    if (s.numbers.n) out.push(`Numbers all right: ${s.numbers.right} of ${s.numbers.n} utterances that contain digits`);
  }
  if (calls.length) {
    const c = scoreCalls(calls);
    out.push(`Task completion: ${pct(c.value)} (${c.done}/${c.n}) [95% CI ${pct(c.ci_low)} to ${pct(c.ci_high)}]; ${c.callers} callers`);
  }
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, ...flags] = process.argv.slice(2);
  const load = (f) => (dir && existsSync(join(dir, f)) ? parseCsv(readFileSync(join(dir, f), 'utf8')) : []);
  const utterances = load('utterances.csv');
  const calls = load('calls.csv');
  if (!utterances.length && !calls.length) {
    console.error('usage: node eval/speech.mjs <folder with utterances.csv and/or calls.csv> [--transcribe] [--lang en]');
    process.exit(1);
  }
  if (flags.includes('--transcribe')) {
    const { config } = await import('../src/config/index.js');
    if (!config.groq.apiKey) {
      console.error('GROQ_API_KEY is not set (backend/.env).');
      process.exit(1);
    }
    const { GroqWhisperSttProvider } = await import('../src/services/stt/GroqWhisperSttProvider.js');
    const i = flags.indexOf('--lang');
    const language = i >= 0 ? flags[i + 1] : 'en'; // the live demo is English only
    const err = await transcribe(utterances, (f) => wavPcm(readFileSync(join(dir, f)), f), () => new GroqWhisperSttProvider({ language }));
    writeFileSync(join(dir, 'utterances.csv'), toCsv(utterances));
    if (err) {
      console.error(`Stopped: ${err.message}. Finished rows are saved; run the same command again later.`);
      process.exit(1);
    }
  }
  console.log(report(utterances, calls));
}
