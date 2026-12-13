import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroqWhisperSttProvider, pcm16ToWav } from '../src/services/stt/GroqWhisperSttProvider.js';
import { GroqLlm } from '../src/services/groq/GroqLlm.js';
import { GROQ_BASE, groqPost } from '../src/services/groq/client.js';
import { whisperLanguage, whisperHint } from '../src/services/groq/languages.js';
import { parseGroqDuration, parseRateHeaders, quotaStatus, recordHeaders, recordUsage, resetQuota } from '../src/services/groq/quota.js';
import { phrasesWithLlm } from '../src/services/dialogue/DialogueManager.js';
import { config } from '../src/config/index.js';
import { waitFor } from './helpers/mocks.js';

const pcmMs = (ms) => Buffer.alloc(Math.round((config.audio.sampleRate * ms) / 1000) * 2, 1);
const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test('Whisper language names map to codes; Hinglish gets a romanised prompt, not a language hint', () => {
  assert.deepEqual(whisperLanguage('English'), { code: 'en', raw: 'English' });
  assert.equal(whisperLanguage('Hindi').code, 'hi');
  assert.equal(whisperLanguage('urdu').code, 'hi', 'spoken Hindi often comes back as Urdu');
  assert.equal(whisperLanguage('Tamil').code, null);
  assert.equal(whisperLanguage(undefined).code, null);
  assert.deepEqual(whisperHint('hi'), { language: 'hi' });
  assert.deepEqual(whisperHint('en'), { language: 'en' });
  assert.ok(whisperHint('hinglish').prompt && !whisperHint('hinglish').language);
  assert.deepEqual(whisperHint(null), {});
});

test('Groq rate-limit headers and reset durations parse', () => {
  assert.equal(parseGroqDuration('1m26.4s'), 86_400);
  assert.equal(parseGroqDuration('607ms'), 607);
  assert.equal(parseGroqDuration('2h3m'), 7_380_000);
  assert.equal(parseGroqDuration(null), null);
  const h = parseRateHeaders(new Headers({
    'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '999', 'x-ratelimit-reset-requests': '1m26.4s',
    'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '7919', 'x-ratelimit-reset-tokens': '607ms',
  }));
  assert.deepEqual([h.requestsPerDay, h.requestsRemaining, h.tokensPerMinute, h.tokensRemaining, h.tokensResetMs], [1000, 999, 8000, 7919, 607]);
  const w = parseRateHeaders({ 'x-ratelimit-limit-audio-seconds': '7200', 'x-ratelimit-remaining-audio-seconds': '7199' });
  assert.deepEqual([w.audioSecondsPerHour, w.audioSecondsRemaining], [7200, 7199]);
});

test('daily budget: whichever of requests/day (headers) and tokens/day (counted) runs out first', async () => {
  resetQuota();
  const m = 'openai/gpt-oss-20b';
  recordHeaders(m, { 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '900' });
  let q = await quotaStatus(m);
  assert.equal(q.requests.used, 100);
  assert.equal(q.binding, 'requests');
  assert.equal(q.exhausted, false);
  await recordUsage(m, { tokens: 0.81 * config.groq.tokensPerDay });
  q = await quotaStatus(m);
  assert.equal(q.binding, 'tokens_per_day');
  assert.equal(q.exhausted, true, 'tokens/day passed 80% while requests are only at 10%');
  recordHeaders('whisper-large-v3-turbo', { 'x-ratelimit-limit-requests': '2000', 'x-ratelimit-remaining-requests': '300' });
  q = await quotaStatus('whisper-large-v3-turbo');
  assert.equal(q.kind, 'stt');
  assert.equal(q.binding, 'requests');
  assert.ok(q.exhausted);
  resetQuota();
});

test('429: retry-after honoured once, then GroqRateLimitError; long waits are not retried', async () => {
  resetQuota();
  const slept = [];
  let calls = 0;
  const twice429 = async () => (++calls, res(429, {}, { 'retry-after': '2' }));
  await assert.rejects(groqPost('/chat/completions', { model: 'x', json: {}, fetchImpl: twice429, sleep: async (ms) => slept.push(ms) }), (e) => e.code === 'RATE_LIMITED');
  assert.equal(calls, 2);
  assert.deepEqual(slept, [2000]);
  calls = 0;
  const thenOk = async () => (++calls === 1 ? res(429, {}, { 'retry-after': '1' }) : res(200, { ok: 1 }));
  assert.equal((await groqPost('/x', { model: 'x', json: {}, fetchImpl: thenOk, sleep: async () => {} })).status, 200);
  calls = 0;
  const long = async () => (++calls, res(429, {}, { 'retry-after': '60' }));
  await assert.rejects(groqPost('/x', { model: 'x', json: {}, fetchImpl: long, sleep: async () => {} }), /retry after 60s/);
  assert.equal(calls, 1);
});

test('Groq LLM stream: yields deltas, reads usage from the final chunk, counts tokens; refuses when over budget', async () => {
  resetQuota();
  const lines = [
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [{ delta: { content: 'Bhaiya, ' } }] },
    { choices: [{ delta: { content: '₹1280 last hai.' } }] },
    { choices: [], usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220, completion_tokens_details: { reasoning_tokens: 5 } } },
  ].map((j) => `data: ${JSON.stringify(j)}\n\n`).join('') + 'data: [DONE]\n\n';
  const fetchImpl = async () => ({ ok: true, status: 200, headers: new Headers(), body: [new TextEncoder().encode(lines)] });
  const llm = new GroqLlm({ model: 'openai/gpt-oss-20b', fetchImpl });
  const usage = [];
  let text = '';
  for await (const d of llm.stream([{ role: 'user', content: 'x' }], { onUsage: (u) => usage.push(u) })) text += d;
  assert.equal(text, 'Bhaiya, ₹1280 last hai.');
  assert.deepEqual([usage[0].total, usage[0].reasoning, usage[0].estimated], [220, 5, false]);
  assert.ok(usage[0].firstTokenMs != null);
  assert.equal((await quotaStatus('openai/gpt-oss-20b')).tokens.used, 220);

  await recordUsage('openai/gpt-oss-20b', { tokens: config.groq.tokensPerDay });
  await assert.rejects(llm.complete([{ role: 'user', content: 'x' }]), (e) => e.code === 'BUDGET_EXHAUSTED');
  resetQuota();
});

test('Groq Whisper: one WAV per utterance, hint + verbose_json, language mapped, short/hallucinated turns dropped, billed >= 10 s', async () => {
  resetQuota();
  const sent = [];
  const replies = [{ text: ' Chawal ka rate kya hai? ', language: 'Hindi' }, { text: 'Thank you.', language: 'English' }];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, form: opts.body });
    return res(200, replies.shift(), { 'x-ratelimit-limit-requests': '2000', 'x-ratelimit-remaining-requests': '1999' });
  };
  const stt = new GroqWhisperSttProvider({ model: 'whisper-large-v3-turbo', language: 'hinglish', fetchImpl });
  const finals = [];
  stt.on('final', (f) => finals.push(f));
  stt.pushAudio(pcmMs(100));
  stt.endUtterance(); // 100 ms: a click, not sent
  assert.equal(sent.length, 0);
  for (let i = 0; i < 50; i++) stt.pushAudio(pcmMs(20)); // 1 s
  stt.endUtterance();
  await waitFor(() => finals.length);
  assert.equal(sent[0].url, `${GROQ_BASE}/audio/transcriptions`);
  const form = sent[0].form;
  assert.equal(form.get('model'), 'whisper-large-v3-turbo');
  assert.equal(form.get('response_format'), 'verbose_json');
  assert.equal(form.get('language'), null, 'Hinglish: no language hint');
  assert.ok(form.get('prompt'));
  const wav = Buffer.from(await form.get('file').arrayBuffer());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(24), config.audio.sampleRate);
  assert.equal(wav.length, 44 + config.audio.sampleRate * 2);
  assert.equal(finals[0].text, 'Chawal ka rate kya hai?');
  assert.equal(finals[0].language, 'hi');
  assert.equal(finals[0].languageRaw, 'Hindi');
  assert.ok(finals[0].sttMs >= 0);
  assert.equal((await quotaStatus('whisper-large-v3-turbo')).audio.used, 10, '1 s is billed as 10 s');

  stt.setLanguage('en');
  for (let i = 0; i < 30; i++) stt.pushAudio(pcmMs(20));
  stt.endUtterance();
  await waitFor(() => sent.length === 2);
  await stt.close();
  assert.equal(sent[1].form.get('language'), 'en');
  assert.equal(finals.length, 1, '"Thank you." on its own is a known Whisper hallucination');
  resetQuota();
});

test('Groq Whisper: a 429 after one retry surfaces as an error with code RATE_LIMITED', async () => {
  resetQuota();
  const stt = new GroqWhisperSttProvider({ fetchImpl: async () => res(429, {}, { 'retry-after': '0' }), sleep: async () => {} });
  const errors = [];
  stt.on('error', (e) => errors.push(e));
  for (let i = 0; i < 30; i++) stt.pushAudio(pcmMs(20));
  stt.endUtterance();
  await waitFor(() => errors.length);
  assert.equal(errors[0].code, 'RATE_LIMITED');
  assert.ok(pcm16ToWav(Buffer.alloc(4), 16000).length === 48);
  await stt.close();
});

test('fixed lines skip the LLM: first quote and clarify are templates by default', () => {
  assert.equal(phrasesWithLlm('quote'), false);
  assert.equal(phrasesWithLlm('clarify'), false);
  assert.equal(phrasesWithLlm('counter'), true);
  assert.equal(phrasesWithLlm('quote', ['all']), true);
});

test('a reply cut off by the token limit is never used; qwen gets no reasoning headroom', async () => {
  resetQuota();
  let body;
  const fetchImpl = async (_u, opts) => {
    body = JSON.parse(opts.body);
    return res(200, { choices: [{ message: { content: 'ठीक है भाई, ₹1270' }, finish_reason: 'length' }], usage: { prompt_tokens: 400, completion_tokens: 80, total_tokens: 480 } });
  };
  await assert.rejects(new GroqLlm({ model: 'openai/gpt-oss-120b', fetchImpl }).complete([{ role: 'user', content: 'x' }]), /truncated/);
  await assert.rejects(new GroqLlm({ model: 'qwen/qwen3.8-27b', fetchImpl }).complete([{ role: 'user', content: 'x' }], { maxTokens: 80 }), /truncated/);
  assert.equal(body.max_completion_tokens, 80);
  resetQuota();
});
