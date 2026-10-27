// Offline eval: intent routing, per-turn pipeline latency, booking success, fast-path share.
// Run: cd backend && npm run eval   (no API keys, mock STT/TTS/LLM, fixed seed)
import { readFileSync } from 'node:fs';
import { DialogueManager, FAST_PATH_INTENTS } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';
import { startCall } from '../test/helpers/harness.js';
import { MockLlm, makeClientConfig } from '../test/helpers/mocks.js';
import { metric, clopperPearson, quantile, saveRun, writeReadmeBlock, rng, SEED } from './lib.mjs';

const DATA = new URL('./data/intents.json', import.meta.url);
const LABELS = ['faq', 'booking', 'escalation', 'other'];
const BUDGET_MS = 1500;
const NOW = new Date('2026-10-26T04:30:00Z'); // Monday 10:00 IST
const startedAt = new Date();

const toLabel = (intent) =>
  ({ faq: 'faq', book_start: 'booking', escalate: 'escalation' })[intent] ?? 'other';

// ---- 1. Intent routing on the labelled set --------------------------------------------
const data = JSON.parse(readFileSync(DATA, 'utf8'));
const cfg = makeClientConfig();
const intentItems = [];
for (const label of LABELS) {
  for (const text of data[label]) {
    const dm = new DialogueManager(cfg, { llm: new MockLlm() });
    const { intent } = await dm.respond(text, new ConversationState(cfg));
    intentItems.push({ kind: 'intent', text, label, intent, pred: toLabel(intent), fast: FAST_PATH_INTENTS.has(intent) });
  }
}
const prec = (L) => (xs) => {
  const p = xs.filter((x) => x.pred === L);
  return p.length ? p.filter((x) => x.label === L).length / p.length : null;
};
const rec = (L) => (xs) => {
  const t = xs.filter((x) => x.label === L);
  return t.length ? t.filter((x) => x.pred === L).length / t.length : null;
};
const metrics = {};
metrics.intent_accuracy = metric(intentItems, (xs) => xs.filter((x) => x.pred === x.label).length / xs.length);
for (const L of LABELS) {
  metrics[`intent_${L}_precision`] = { ...metric(intentItems, prec(L)), n: intentItems.filter((x) => x.pred === L).length };
  metrics[`intent_${L}_recall`] = { ...metric(intentItems, rec(L)), n: intentItems.filter((x) => x.label === L).length };
}
const esc = intentItems.filter((x) => x.label === 'escalation');
metrics.escalation_recall_exact = clopperPearson(esc.filter((x) => x.pred === 'escalation').length, esc.length);
metrics.fast_path_share_labelled = metric(intentItems, (xs) => xs.filter((x) => x.fast).length / xs.length);
const confusion = Object.fromEntries(LABELS.map((l) => [l, Object.fromEntries(LABELS.map((p) => [p, 0]))]));
for (const x of intentItems) confusion[x.label][x.pred]++;

// ---- 2. Per-turn latency over scripted calls (mock providers => pipeline overhead) ------
const r = rng(SEED);
const pool = [...data.faq, ...data.other.filter((t) => !/ignore|you are now/i.test(t))];
const CALLS = 22;
const TURNS = 10;
const latItems = [];
for (let c = 0; c < CALLS; c++) {
  const call = startCall({ llm: new MockLlm(), now: () => NOW, onTurn: (s) => latItems.push({ kind: 'turn', call: c, ...s }) });
  for (let t = 0; t < TURNS; t++) await call.say(pool[Math.floor(r() * pool.length)]);
  call.ws.close();
}
const byCall = Object.values(Object.groupBy(latItems, (x) => x.call));
for (const stage of ['stt_ms', 'llm_ms', 'tts_ms', 'total_ms']) {
  for (const [q, name] of [[0.5, 'p50'], [0.95, 'p95'], [0.99, 'p99']]) {
    metrics[`latency_${stage}_${name}`] = metric(latItems, (xs) => quantile(xs.map((x) => x[stage]), q), byCall);
  }
}
metrics.latency_within_budget_share = metric(latItems, (xs) => xs.filter((x) => x.total_ms <= BUDGET_MS).length / xs.length, byCall);
metrics.fast_path_share_turns = metric(latItems, (xs) => xs.filter((x) => FAST_PATH_INTENTS.has(x.intent)).length / xs.length, byCall);
// Exact (Clopper-Pearson) intervals for proportions that can sit at 0 or 1, where a bootstrap CI collapses.
metrics.latency_within_budget_exact = clopperPearson(latItems.filter((x) => x.total_ms <= BUDGET_MS).length, latItems.length);
const escPred = intentItems.filter((x) => x.pred === 'escalation');
metrics.escalation_precision_exact = clopperPearson(escPred.filter((x) => x.label === 'escalation').length, escPred.length);

// ---- 3. Booking success over scripted valid booking dialogues -------------------------
const NAMES = ['Asha Rao', 'Vikram Singh', 'Meera Iyer', 'Rahul Verma', 'Fatima Khan'];
const PHONES = ['98765 43210', '+91 91234 56789', '9988776655', '080 2345 6789', '70000 11122'];
const WHEN = ['tomorrow at 3pm', 'next Tuesday at 11', 'Friday 10am', 'the day after tomorrow at 2:30 pm',
  'Monday at noon', '29th October at 4pm', 'Thursday at 5 in the evening', 'wednesday at half past ten'];
const bookItems = [];
for (const when of WHEN) {
  for (let i = 0; i < NAMES.length; i++) {
    const call = startCall({ llm: new MockLlm(), now: () => NOW });
    const transcript = [];
    for (const u of ["I'd like to book an appointment", NAMES[i], PHONES[i], when, 'yes']) {
      const ev = await call.say(u);
      transcript.push({ u, intent: ev.intent, a: ev.text });
    }
    bookItems.push({ kind: 'booking', when, name_idx: i, ok: call.ws.events('booking_confirmed').length === 1, transcript });
    call.ws.close();
  }
}
const okN = bookItems.filter((b) => b.ok).length;
metrics.booking_success_rate = { ...metric(bookItems, (xs) => xs.filter((x) => x.ok).length / xs.length), exact: clopperPearson(okN, bookItems.length) };

// ---- Save -----------------------------------------------------------------------------
const f = (m, d = 3) => (m.value == null ? 'n/a' : `${m.value.toFixed(d)} [${m.ci_low?.toFixed(d)}, ${m.ci_high?.toFixed(d)}]`);
const ms = (m) => `${m.value.toFixed(2)} [${m.ci_low.toFixed(2)}, ${m.ci_high.toFixed(2)}]`;
const failedWhen = [...new Set(bookItems.filter((b) => !b.ok).map((b) => b.when))];
const table = [
  '| Metric | n | Value [95% CI] |',
  '|---|---|---|',
  `| Intent accuracy (4-way) | ${metrics.intent_accuracy.n} | ${f(metrics.intent_accuracy)} |`,
  ...LABELS.map((L) => `| ${L} precision / recall | ${metrics[`intent_${L}_recall`].n} | ${f(metrics[`intent_${L}_precision`])} / ${f(metrics[`intent_${L}_recall`])} |`),
  `| Escalation recall (exact CP) | ${esc.length} | ${f(metrics.escalation_recall_exact)} |`,
  `| Escalation precision (exact CP) | ${escPred.length} | ${f(metrics.escalation_precision_exact)} |`,
  `| Booking success (valid requests) | ${bookItems.length} | ${f(metrics.booking_success_rate)} |`,
  `| Zero-LLM fast-path share (labelled set) | ${intentItems.length} | ${f(metrics.fast_path_share_labelled)} |`,
  `| Pipeline overhead total p50 / p95 / p99 ms (mock providers) | ${latItems.length} | ${ms(metrics.latency_total_ms_p50)} / ${ms(metrics.latency_total_ms_p95)} / ${ms(metrics.latency_total_ms_p99)} |`,
  `| Turns within ${BUDGET_MS} ms budget (mock providers, exact CP) | ${latItems.length} | ${f(metrics.latency_within_budget_exact)} |`,
  `| Zero-LLM fast-path share (scripted turns) | ${latItems.length} | ${f(metrics.fast_path_share_turns)} |`,
].join('\n');
const conf = ['| label \\ predicted | ' + LABELS.join(' | ') + ' |', '|---' + '|---'.repeat(LABELS.length) + '|',
  ...LABELS.map((l) => `| ${l} | ${LABELS.map((p) => confusion[l][p]).join(' | ')} |`)].join('\n');
const report = `# VoiceDesk offline eval

Synthetic, hand-labelled data; mock STT/TTS/LLM (no API keys). Seed ${SEED}, 10,000 bootstrap resamples
(latency CIs: cluster bootstrap by call, ${CALLS} calls x ${TURNS} turns).

${table}

## Confusion matrix (rows = label)

${conf}

## Per-stage latency (ms, p50 / p95 / p99)

${['stt_ms', 'llm_ms', 'tts_ms', 'total_ms'].map((s) => `- ${s}: ${ms(metrics[`latency_${s}_p50`])} / ${ms(metrics[`latency_${s}_p95`])} / ${ms(metrics[`latency_${s}_p99`])}`).join('\n')}

Booking phrasings that failed: ${failedWhen.length ? failedWhen.join('; ') : 'none'}.

## Limitations

- Latency uses in-process mock providers, so it measures pipeline overhead only. Real Deepgram/Groq
  latency is NOT measured here (needs API keys and network); the 1.5 s budget check is therefore not
  evidence that real calls meet the budget.
- Utterances are synthetic text (no ASR errors), written by the developer, n=${intentItems.length}.
  Intent routing is keyword/FAQ-overlap based; "other" turns go to the LLM, which is mocked.
- Booking success covers only well-formed requests on valid slots, one fixed clock (${NOW.toISOString()}).
`;
const { runId } = await saveRun({
  name: 'offline-eval',
  startedAt,
  config: { calls: CALLS, turns: TURNS, budget_ms: BUDGET_MS, now: NOW.toISOString(), providers: 'mock' },
  datasetPaths: [DATA],
  metrics,
  items: [...intentItems, ...latItems, ...bookItems],
  report,
});
writeReadmeBlock(`Run \`${runId}\` (\`cd backend && npm run eval\`). Synthetic data, mock providers; see
[report](results/runs/${runId}/report.md) for confusion matrix, per-stage latency and limitations.

${table}`);
console.log(report);
console.log(`saved results/runs/${runId}`);
process.exit(0);
