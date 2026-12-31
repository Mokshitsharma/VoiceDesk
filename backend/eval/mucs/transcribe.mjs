#!/usr/bin/env node
/**
 * Sends the chosen clips through the live app's speech-to-text (GroqWhisperSttProvider), one at a time.
 *   node eval/mucs/transcribe.mjs <dev|final> <setting> [how many clips]      needs GROQ_API_KEY
 *
 * Every answer is saved at once in transcripts/<split>-<setting>.jsonl; run the same command again to
 * continue. Requests are spaced to stay inside the free limits this key had in December 2026, for each
 * model: 100 requests a day (they come back one every 14.4 minutes), about 10 a minute, and 1,800 billed audio
 * seconds an hour (a request is billed as at least 10 s). 25 requests are always left for the live demo, which
 * stops offering voice at 80% used. What Groq last said is left is kept between runs, so a new run does not
 * have to spend a request to find out. So 300 clips take about three days: the script stops when
 * the day's requests are used, and goes on when it is run again.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIPS, DIR, clipPcm, loadCorpus } from './data.mjs';
import { SETTINGS } from './settings.mjs';
import { config } from '../../src/config/index.js';
import { prewarmGroq } from '../../src/services/groq/client.js';
import { quotaStatus } from '../../src/services/groq/quota.js';
import { GroqWhisperSttProvider, MIN_BILLED_SECONDS } from '../../src/services/stt/GroqWhisperSttProvider.js';

const [split, name, first] = process.argv.slice(2);
const setting = SETTINGS[name];
if (!['dev', 'final'].includes(split) || !setting) {
  console.error(`usage: node eval/mucs/transcribe.mjs <dev|final> <${Object.keys(SETTINGS).join('|')}>`);
  process.exit(1);
}
if (!config.groq.apiKey) {
  console.error('GROQ_API_KEY is not set (backend/.env).');
  process.exit(1);
}
const jsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const model = setting.model || config.groq.sttModel;
const out = join(dirname(fileURLToPath(import.meta.url)), 'transcripts', `${split}-${name}.jsonl`);
mkdirSync(dirname(out), { recursive: true });
const ledger = join(DIR, `sent-${model}.jsonl`); // what this machine has sent, for the hourly and daily limits
const done = new Set(jsonl(out).map((r) => r.id));
const corpus = loadCorpus();
const chosen = JSON.parse(readFileSync(CLIPS, 'utf8'));
const todo = chosen[split].ids.slice(0, Number(first) || undefined).filter((id) => !done.has(id));

const GAP_MS = 6500;
const KEEP = 25;
const HOUR = 3600_000;
const left = join(DIR, `left-${model}.json`); // { remaining, limit, at }: the last count from Groq
/** Requests free now: the last count, plus the whole ones that came back since. Null when never seen. */
function remainingNow() {
  if (!existsSync(left)) return null;
  const q = JSON.parse(readFileSync(left, 'utf8'));
  return Math.min(q.limit, q.remaining + Math.floor((Date.now() - q.at) / ((24 * HOUR) / q.limit)));
}
const sent = jsonl(ledger);
const billedSince = (ms) => sent.filter((x) => x.at > Date.now() - ms).reduce((n, x) => n + x.sec, 0);

await prewarmGroq(); // the app does this when a call starts
let last = 0;
let limited = 0;
while (todo.length) {
  const clip = corpus.get(todo[0]);
  const pcm = clipPcm(clip.recording, chosen.times[clip.id][0], chosen.times[clip.id][1]);
  const sec = Math.min(30, pcm.length / 32000);
  const billed = Math.max(MIN_BILLED_SECONDS, sec);
  const remaining = remainingNow();
  if (remaining != null && remaining <= KEEP) {
    console.log(`${split} ${name}: ${done.size} saved, ${todo.length} left. ${remaining} requests free, ${KEEP} kept for the live demo; run the same command again in some hours.`);
    process.exit(2);
  }
  if (billedSince(HOUR) + billed > 1_700) {
    await sleep(30_000);
    continue;
  }
  await sleep(Math.max(0, last + GAP_MS - Date.now()));
  last = Date.now();
  let waited = 0; // pause for a 429, which is the free limit and not response time
  const stt = new GroqWhisperSttProvider({ ...setting, model, sleep: (ms) => ((waited += ms), sleep(ms)) });
  const r = await new Promise((resolve) => {
    stt.on('final', (f) => resolve({ text: f.text, heardAs: f.languageRaw, ms: f.sttMs }));
    stt.on('skip', (s) => s.reason !== 'error' && resolve({ text: '', skipped: s.reason }));
    stt.on('error', (err) => resolve({ err }));
    for (let i = 0; i < pcm.length; i += 3200) stt.pushAudio(pcm.subarray(i, i + 3200)); // 100 ms frames, like the page
    stt.endUtterance();
  });
  await stt.close();
  const q = await quotaStatus(model);
  if (q.headers?.requestsRemaining != null) {
    const remaining = r.err?.code === 'RATE_LIMITED' ? 0 : q.headers.requestsRemaining;
    writeFileSync(left, JSON.stringify({ remaining, limit: q.headers.requestsPerDay, at: q.headersSeenAt }));
  }
  if (r.err) {
    if (++limited > 8 || (r.err.code !== 'RATE_LIMITED' && !/abort|fetch failed|groq 5/.test(r.err.message))) {
      console.error(`Stopped: ${r.err.message}. ${done.size} clips are saved; run the same command again to go on.`);
      process.exit(2);
    }
    await sleep(Math.min(r.err.retryAfterSec ?? 30, 900) * 1000);
    continue;
  }
  limited = 0;
  const entry = { at: Date.now(), sec: billed };
  sent.push(entry);
  appendFileSync(ledger, JSON.stringify(entry) + '\n');
  appendFileSync(out, JSON.stringify({ id: clip.id, sec, ...r, ...(waited ? { waited } : {}) }) + '\n');
  done.add(clip.id);
  todo.shift();
}
console.log(`${split} ${name}: ${done.size} clips done (${model})`);
