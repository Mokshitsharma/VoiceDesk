import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CallHandler } from '../src/ws/callHandler.js';
import { GroqLlm } from '../src/services/groq/GroqLlm.js';
import { GroqBudgetError, GroqRateLimitError } from '../src/services/groq/client.js';
import { GroqWhisperSttProvider } from '../src/services/stt/GroqWhisperSttProvider.js';
import { configureQuota, liveBudget, quotaStatus, recordHeaders, resetQuota } from '../src/services/groq/quota.js';
import { breakers } from '../src/util/circuitBreaker.js';
import { config } from '../src/config/index.js';
import { shopConfig } from '../src/demo/shops.js';
import { FakeWs, MockTts, makeClient, pcmFrame, tick, waitFor } from './helpers/mocks.js';

// What a caller gets when Groq's free requests for the day run out (100 a day per model). No network.
const used = (model, n) => recordHeaders(model, { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': String(100 - n), 'x-ratelimit-reset-requests': `${n * 864}s` });
const HOUR = 3600_000;

class FailingStt extends EventEmitter {
  constructor(errors) {
    super();
    this.errors = errors;
    this.sent = 0;
  }
  pushAudio() {}
  endUtterance() {
    this.sent++;
    const e = this.errors.shift();
    queueMicrotask(() => (e instanceof Error ? (this.emit('skip', { reason: 'error' }), this.emit('error', e)) : this.emit('final', { text: e })));
  }
  async close() {}
}

function startCall({ errors = [], llm = null, opts = {}, browser = true } = {}) {
  const ws = new FakeWs();
  const stt = new FailingStt(errors);
  let record = null;
  const handler = new CallHandler(ws, makeClient(), { createStt: () => stt, tts: new MockTts(), llm, voice: null, persist: (r) => (record = r), customerLookup: async () => null }, { isPublicDemo: true, shopId: 'store', callConfig: shopConfig('store').config, ...opts });
  const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
  if (browser) send({ type: 'voice', value: 'browser' });
  send({ type: 'mode', value: 'agent' });
  send({ type: 'start' });
  const next = async (act) => {
    if (handler.speech) send({ type: 'speech_end', id: handler.speech.id });
    const n = ws.events('agent_text').length;
    handler.lastTypedAt = 0;
    act();
    await waitFor(() => ws.events('agent_text').length > n);
    return ws.events('agent_text').at(-1).text;
  };
  return {
    ws, stt, handler, record: () => record,
    speak: () => next(() => (ws.emit('message', pcmFrame(20, 0.3), true), send({ type: 'stop' }))),
    type: (text) => next(() => send({ type: 'text', text })),
    spoken: () => handler.speech && send({ type: 'speech_end', id: handler.speech.id }), // the page finished the last reply
  };
}

test('speech requests run out mid-call: the caller is told to type, and the order can still be booked', async () => {
  const c = startCall({ errors: ['My name is Asha and my number is 9876543210', 'I need 2 fans', new GroqBudgetError('whisper', 'requests')] });
  await waitFor(() => c.ws.events('agent_text').length);
  await c.speak();
  assert.match(await c.speak(), /₹2600/);
  assert.match(await c.speak(), /can't hear you any more. Please type/);
  assert.deepEqual(c.ws.events('speech_off').map((e) => e.reason), ['daily_limit']);
  assert.equal(c.ws.events('call_should_end').length, 0);
  c.ws.emit('message', pcmFrame(20, 0.5), true);
  assert.equal(c.stt.sent, 3, 'the microphone is no longer sent anywhere');
  assert.match(await c.type('Okay, done.'), /Shall I book the order/);
  assert.match(await c.type('Yes, book it.'), /booked/);
  c.spoken();
  await waitFor(() => c.handler.ending);
  c.ws.close();
  await waitFor(() => c.record());
  assert.deepEqual(c.record().order.items.map((i) => [i.sku, i.qty]), [['EL-FAN', 2]]);
});

test('one failed request asks the caller to repeat; three in a row, or a wait of minutes, turn to typing', async () => {
  const net = () => new Error('groq 500');
  let c = startCall({ errors: [net(), new GroqRateLimitError('whisper', 20), 'What is the rate for 50 kg of sugar?', net(), net(), net()] });
  await waitFor(() => c.ws.events('agent_text').length);
  assert.match(await c.speak(), /say it again, or type/);
  assert.match(await c.speak(), /say it again, or type/);
  assert.match(await c.speak(), /name and 10-digit/);
  await c.speak();
  await c.speak();
  assert.match(await c.speak(), /technical problem. Please type/);
  assert.equal(c.ws.events('speech_off').length, 1);
  c.ws.close();
  c = startCall({ errors: [new GroqRateLimitError('whisper', 900)] });
  await waitFor(() => c.ws.events('agent_text').length);
  assert.match(await c.speak(), /used up for today/);
  c.ws.close();
});

test('a call started after the speech requests are gone says so first and takes typed lines', async () => {
  const c = startCall({ opts: { typedOnly: true } });
  await waitFor(() => c.ws.events('agent_text').length);
  assert.match(c.ws.events('agent_text')[0].text, /I can't hear you. Please type.*T-Mart/);
  assert.equal(c.ws.events('speech_off').length, 1);
  assert.match(await c.type('What is the rate for 50 kg of sugar?'), /name and 10-digit/);
  c.ws.close();
});

test('without the page\'s voice there is no typing: the caller hears why before the call ends', async () => {
  for (const [err, says, reason] of [[new GroqBudgetError('whisper', 'requests'), /call again tomorrow/, 'daily_limit'], [new Error('groq 500'), /technical trouble/, 'stt_error']]) {
    const c = startCall({ errors: [err], browser: false });
    await waitFor(() => !c.handler.agentSpeaking && c.ws.events('agent_text').length);
    assert.match(await c.speak(), says);
    await waitFor(() => c.ws.events('call_should_end').length);
    assert.equal(c.ws.events('call_should_end')[0].reason, reason);
    c.ws.close();
  }
});

test('LLM requests run out: the same prices from templates, at once, with no request sent', async () => {
  resetQuota();
  let requests = 0;
  const llm = new GroqLlm({ fetchImpl: async () => (requests++, { ok: false, status: 429, headers: new Headers({ 'retry-after': '5', 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '86400s' }), text: async () => '' }) });
  const c = startCall({ llm, errors: [] });
  await waitFor(() => c.ws.events('agent_text').length);
  await c.type('My name is Asha and my number is 9876543210');
  await c.type('I need 100 kg of rice');
  const t0 = Date.now();
  assert.match(await c.type('Can you do 89?'), /I can do ₹9\d per kg/);
  assert.ok(Date.now() - t0 < 2000, 'no waiting for the retry time');
  assert.match(await c.type('Can you do 90?'), /₹9\d/);
  assert.equal(requests, 1, 'the headers of the first refusal stop further requests');
  c.ws.close();
  breakers.llm.onSuccess();
  resetQuota();
});

test('daily counts: 100 a day until headers say otherwise, a reserve for running calls, and requests come back with time', async () => {
  resetQuota();
  let t = Date.now();
  configureQuota({ now: () => t });
  const stt = config.groq.sttModel;
  assert.equal((await quotaStatus(stt)).requests.limit, 100);
  used(stt, 85);
  used(config.groq.llmModel, 100);
  assert.deepEqual(await liveBudget(), { speech: false, llm: false }, 'new calls are typed');
  assert.equal((await quotaStatus(stt, { threshold: 1 })).exhausted, false, 'a running call may use the last 15');
  t += 3 * HOUR;
  assert.deepEqual(await liveBudget(), { speech: true, llm: true }, 'about 12 requests have come back');
  t += 21 * HOUR;
  assert.ok((await quotaStatus(stt)).requests.used < 1);
  resetQuota();
});

test('Whisper is asked until the last request, then not at all', async () => {
  resetQuota();
  used(config.groq.sttModel, 99);
  let sent = 0;
  const fetchImpl = async () => {
    sent++;
    used(config.groq.sttModel, 100);
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ text: 'two fans please', language: 'English' }), text: async () => '' };
  };
  const stt = new GroqWhisperSttProvider({ language: 'en', fetchImpl });
  const got = [];
  stt.on('final', (f) => got.push(f.text));
  stt.on('error', (e) => got.push(e.code));
  for (let n = 0; n < 2; n++) {
    for (let i = 0; i < 30; i++) stt.pushAudio(pcmFrame(20));
    stt.endUtterance();
    await waitFor(() => got.length > n);
  }
  assert.deepEqual(got, ['two fans please', 'BUDGET_EXHAUSTED']);
  assert.equal(sent, 1);
  await stt.close();
  await tick();
  resetQuota();
});
