#!/usr/bin/env node
/**
 * One real voice call, end to end, without a browser: caller WAV files (16 kHz mono PCM16)
 * are streamed in real time, 20 ms frames, through the real CallHandler in browser-voice
 * mode, with real Groq Whisper and the real Groq LLM. The script plays the browser: it
 * answers speech_start at once (no real speechSynthesis here, so speech_start_ms is 0 and
 * total_ms stops at "first sentence on the wire") and speech_end after a speaking-time estimate.
 *
 *   node scripts/voice-call.mjs line0.wav line1.wav ...
 *
 * Uses one Whisper request per line and up to one LLM request per line. Never prints the key.
 */
import fs from 'node:fs';
const { config } = await import('../src/config/index.js');
const { CallHandler } = await import('../src/ws/callHandler.js');
const { prewarmGroq } = await import('../src/services/groq/client.js');
const { createStt } = await import('../src/services/stt/index.js');
const { quotaStatus } = await import('../src/services/groq/quota.js');
const { FakeWs, MockTts, makeClient } = await import('../test/helpers/mocks.js');

const files = process.argv.slice(2);
if (!config.groq.apiKey || !files.length) {
  console.error(config.groq.apiKey ? 'usage: node scripts/voice-call.mjs a.wav b.wav ...' : 'GROQ_API_KEY is not set (backend/.env).');
  process.exit(1);
}
const FRAME = 640; // 20 ms at 16 kHz
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const at = () => `${String(Math.round(performance.now() - t0)).padStart(6)} ms`;

const ws = new FakeWs();
const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
const orig = ws.send.bind(ws);
ws.send = (data, opts) => {
  orig(data, opts);
  if (opts?.binary) return;
  const m = JSON.parse(data);
  if (m.type === 'transcript') console.log(`${at()}  caller: ${m.text}   [whisper language: ${m.language ?? '?'}]`);
  if (m.type === 'agent_sentence') {
    console.log(`${at()}  agent sentence ${m.index}: ${m.text}`);
    if (m.index === 0) send({ type: 'speech_start', id: m.id, ms: 0 });
  }
  if (m.type === 'agent_text' && m.final) setTimeout(() => send({ type: 'speech_end', id: m.id }), Math.min(4000, m.text.length * 60));
  if (m.type === 'turn_metrics') console.log(`${at()}  METRICS ${JSON.stringify(m)}`);
  if (m.type === 'interrupted') console.log(`${at()}  interrupted: ${m.reason}`);
};

console.log(`prewarm: ${await prewarmGroq()} ms`);
const handler = new CallHandler(ws, makeClient(), { createStt, tts: new MockTts(), persist() {}, customerLookup: async () => null });
send({ type: 'voice', value: 'browser', hindiVoice: true });
send({ type: 'mode', value: 'agent' });
send({ type: 'start' });

const idle = async () => {
  while (handler.agentSpeaking || handler.speech) await sleep(20);
};
for (const f of files) {
  await idle();
  await sleep(300);
  const b = fs.readFileSync(f);
  const pcm = b.toString('ascii', 0, 4) === 'RIFF' ? b.subarray(44) : b;
  const start = performance.now();
  let i = 0;
  for (let o = 0; o + FRAME <= pcm.length; o += FRAME, i++) {
    ws.emit('message', Buffer.from(pcm.subarray(o, o + FRAME)), true);
    const due = start + (i + 1) * 20;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
  }
  // Trailing silence: the server's VAD ends the utterance after VAD_SILENCE_MS.
  for (let k = 0; k < 60; k++) {
    ws.emit('message', Buffer.alloc(FRAME), true);
    await sleep(20);
  }
  await sleep(200);
  await idle();
}
await sleep(500);
ws.close();
await sleep(300);
for (const m of [config.groq.sttModel, config.groq.llmModel]) {
  const q = await quotaStatus(m);
  console.log(`quota ${m}: requests ${q.requests?.used ?? '?'}/${q.requests?.limit ?? '?'}`);
}
