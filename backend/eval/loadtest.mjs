// Concurrency load test over real WebSockets against an in-process server (mock STT/TTS/LLM).
// Run: cd backend && npm run loadtest. Levels below, at and above the 20-call limit.
import WebSocket from 'ws';
import { performance } from 'node:perf_hooks';
import { createServer } from '../src/app.js';
import { config } from '../src/config/index.js';
import { resetCallLimiter } from '../src/ws/callLimiter.js';
import { ScriptedStt, MockTts, MockLlm, makeClient, pcmFrame, waitFor } from '../test/helpers/mocks.js';
import { metric, quantile, saveRun, writeReadmeBlock, SEED } from './lib.mjs';

const LEVELS = [10, 20, 25, 30];
const TURNS = 5;
const startedAt = new Date();
const tenant = makeClient();
const UTTER = ['what are your opening hours', 'where are you located', 'do you treat children', 'how much is a consultation', 'thank you'];

Object.assign(config.limits, { maxConcurrentCalls: 20, maxConcurrentCallsPerIp: 1000, maxCallsPerIpPerMinute: 10000, maxConcurrentCallsPerClient: 1000 });
const srv = createServer({
  resolveApiKey: async (k) => (k === 'vd_load' ? tenant : null),
  mongoReady: () => true,
  handlerDeps: { createStt: () => new ScriptedStt([...UTTER]), tts: new MockTts({ chunks: 5 }), llm: new MockLlm(), persist: () => {} },
});
await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
const url = `ws://127.0.0.1:${srv.server.address().port}/call/connect`;

function call(level, idx) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const out = { level, idx, accepted: false, close_code: null, turns: [] };
    ws.on('message', (d, bin) => !bin && msgs.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    ws.on('close', (code) => {
      out.close_code = code;
      resolve(out);
    });
    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'auth', apiKey: 'vd_load' }));
      ws.send(JSON.stringify({ type: 'mode', value: 'agent' }));
      ws.send(JSON.stringify({ type: 'start' }));
      try {
        await waitFor(() => msgs.find((m) => m.type === 'ready') || out.close_code != null, 5000);
        if (!msgs.find((m) => m.type === 'ready')) return;
        out.accepted = true;
        const idle = () => msgs.filter((m) => m.type === 'agent_speaking').at(-1)?.value === false;
        await waitFor(() => msgs.some((m) => m.type === 'agent_text') && idle(), 5000);
        for (let t = 0; t < TURNS; t++) {
          const before = msgs.filter((m) => m.type === 'agent_text').length;
          const t0 = performance.now();
          ws.send(pcmFrame(20, 0.3));
          ws.send(JSON.stringify({ type: 'stop' }));
          await waitFor(() => msgs.filter((m) => m.type === 'agent_text').length > before, 10000);
          out.turns.push(performance.now() - t0);
          await waitFor(idle, 10000);
        }
      } catch (e) {
        out.error = e.message;
      }
      ws.close();
    });
  });
}

const items = [];
const metrics = {};
const rows = [];
for (const level of LEVELS) {
  resetCallLimiter();
  const t0 = performance.now();
  const res = await Promise.all(Array.from({ length: level }, (_, i) => call(level, i)));
  const wall = performance.now() - t0;
  items.push(...res);
  const acc = res.filter((r) => r.accepted);
  const rejected = res.filter((r) => r.close_code === 4429).length;
  const errors = res.filter((r) => r.error).length;
  const turns = acc.flatMap((r) => r.turns.map((ms) => ({ ms })));
  const groups = acc.map((r) => r.turns.map((ms) => ({ ms })));
  const p = (q) => metric(turns, (xs) => quantile(xs.map((x) => x.ms), q), groups);
  metrics[`load_${level}_turn_rtt_p50_ms`] = p(0.5);
  metrics[`load_${level}_turn_rtt_p95_ms`] = p(0.95);
  metrics[`load_${level}_accepted`] = { value: acc.length, n: level };
  metrics[`load_${level}_rejected_4429`] = { value: rejected, n: level };
  metrics[`load_${level}_errors`] = { value: errors, n: level };
  const f = (m) => `${m.value.toFixed(1)} [${m.ci_low.toFixed(1)}, ${m.ci_high.toFixed(1)}]`;
  rows.push(`| ${level} | ${acc.length} | ${rejected} | ${errors} | ${turns.length} | ${f(p(0.5))} | ${f(p(0.95))} | ${(wall / 1000).toFixed(1)} |`);
  await new Promise((r) => setTimeout(r, 500));
}
await srv.shutdown({ graceMs: 200 });

const report = `# VoiceDesk WebSocket concurrency load test

In-process server, real WebSocket clients on loopback, mock STT/TTS/LLM (no network providers),
cap maxConcurrentCalls=20, ${TURNS} turns per accepted call. Turn RTT = client 'stop' -> agent_text.
CIs: cluster bootstrap by call, 10,000 resamples, seed ${SEED}.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
${rows.join('\n')}

## Limitations
- Measures server-side WS/session overhead and the admission limit only; real STT/LLM/TTS latency and
  provider rate limits dominate real calls and are not exercised. Single process, loopback, one machine.
`;
const { runId } = await saveRun({
  name: 'loadtest',
  startedAt,
  config: { levels: LEVELS, turns: TURNS, maxConcurrentCalls: 20, providers: 'mock' },
  datasetPaths: [],
  metrics,
  items,
  report,
});
writeReadmeBlock(`Run \`${runId}\` (\`cd backend && npm run loadtest\`). In-process server, loopback WebSockets, mock providers:
this measures session overhead and the 20-call admission limit, not real provider latency.

| Concurrent calls | Accepted | Rejected 4429 | Errors | Turns | RTT p50 ms [95% CI] | RTT p95 ms [95% CI] | Wall s |
|---|---|---|---|---|---|---|---|
${rows.join('\n')}`, 'LOADTEST', 'Load test');
console.log(report);
console.log(`saved results/runs/${runId}`);
process.exit(0);
