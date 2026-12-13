import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config/index.js';
import { buildSsml, moodFor, synthesizeSentence, azureTtsAvailable, azureCharsUsed, resetAzureTts, configureAzureTts } from '../src/services/tts/AzureTts.js';
import { MemoryCounterStore } from '../src/util/counterStore.js';
import { CallHandler } from '../src/ws/callHandler.js';
import { shopConfig } from '../src/demo/shops.js';
import { validateProducts } from '../src/services/negotiation/pricing.js';
import { FakeWs, ScriptedStt, MockTts, makeClient, pcmFrame, waitFor } from './helpers/mocks.js';

const withKey = async (key, fn) => {
  const old = config.azureTts.key;
  config.azureTts.key = key;
  try {
    return await fn();
  } finally {
    config.azureTts.key = old;
  }
};

/** A fake Azure: voices/list with the given styles, and MP3 bytes for v1. */
function fakeAzure({ styles = [], status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith('voices/list')) {
      return { ok: true, json: async () => [{ ShortName: config.azureTts.voice, StyleList: styles }] };
    }
    if (status !== 200) return { ok: false, status };
    return { ok: true, arrayBuffer: async () => new Uint8Array([0xff, 0xf3, 1, 2]).buffer };
  };
  return { fetchImpl, calls };
}

test('SSML: one voice, text escaped, the mood as speed and pitch; a style only if the voice has it', () => {
  const plain = buildSsml('Rate ₹2260 <hai> & pakka', { mood: 'happy', styles: [] });
  assert.match(plain, /<voice name="hi-IN-MadhurNeural">/);
  assert.match(plain, /xml:lang="hi-IN"/);
  assert.match(plain, /Rate ₹2260 &lt;hai&gt; &amp; pakka/);
  assert.match(plain, /<prosody rate="\+8%" pitch="\+8%"/);
  assert.doesNotMatch(plain, /express-as/);
  const styled = buildSsml('आख़िरी बात।', { mood: 'serious', styles: ['cheerful', 'serious'] });
  assert.match(styled, /<mstts:express-as style="serious"/);
  assert.match(styled, /<break time="200ms"\/>/);
});

test('moods: agreeing is happy, the last price serious, holding firm, a counter reluctant', () => {
  assert.equal(moodFor('accept'), 'happy');
  assert.equal(moodFor('order_booked'), 'happy');
  assert.equal(moodFor('final_offer'), 'serious');
  assert.equal(moodFor('hold'), 'firm');
  assert.equal(moodFor('counter'), 'reluctant');
  assert.equal(moodFor('greeting'), 'friendly');
  assert.equal(moodFor('busy'), 'sorry');
  assert.equal(moodFor('quote'), 'neutral');
});

test('synthesis: posts SSML with the key, counts characters, caches repeats; 429 is RATE_LIMITED', async () => {
  resetAzureTts();
  await withKey('test-key', async () => {
    const az = fakeAzure({ styles: ['cheerful'] });
    const a = await synthesizeSentence('Pakka, done.', { mood: 'happy', fetchImpl: az.fetchImpl });
    assert.ok(a.length > 0);
    const post = az.calls.find((c) => c.url.endsWith('/v1'));
    assert.equal(post.init.headers['Ocp-Apim-Subscription-Key'], 'test-key');
    assert.equal(post.init.headers['X-Microsoft-OutputFormat'], config.azureTts.format);
    assert.match(post.init.body, /style="cheerful"/);
    assert.equal(await azureCharsUsed(), 'Pakka, done.'.length);
    await synthesizeSentence('Pakka, done.', { mood: 'happy', fetchImpl: az.fetchImpl });
    assert.equal(az.calls.filter((c) => c.url.endsWith('/v1')).length, 1, 'second time from the cache');
    const busy = fakeAzure({ status: 429 });
    await assert.rejects(synthesizeSentence('Naya vaakya.', { fetchImpl: busy.fetchImpl }), (e) => e.code === 'RATE_LIMITED');
  });
  resetAzureTts();
});

test('budget: no key or this month\'s cap used -> not available', async () => {
  resetAzureTts();
  const store = new MemoryCounterStore();
  configureAzureTts({ store });
  assert.equal(await withKey('', azureTtsAvailable), false);
  assert.equal(await withKey('k', azureTtsAvailable), true);
  await store.incrBy(`azure-tts:chars:${new Date().toISOString().slice(0, 7)}`, config.azureTts.monthlyCharCap, 60_000);
  assert.equal(await withKey('k', azureTtsAvailable), false);
  resetAzureTts();
});

/** A browser-voice call whose page plays server audio; `synthesize` stands in for the voice. */
function serverVoiceCall(synthesize, { speaks = () => true, playback = () => 1 } = {}) {
  const voice = { name: 'Madhur', available: async () => true, speaks, synthesize, playback };
  const ws = new FakeWs();
  const stt = new ScriptedStt();
  const callConfig = shopConfig('store', [], validateProducts).config;
  const handler = new CallHandler(ws, makeClient(), { createStt: () => stt, tts: new MockTts(), llm: null, persist() {}, customerLookup: async () => null, voice }, { callConfig, shopId: 'store' });
  const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
  const orig = ws.send.bind(ws);
  ws.send = (data, opts) => {
    orig(data, opts);
    const m = JSON.parse(data);
    if (m.type === 'agent_sentence' && m.index === 0) queueMicrotask(() => send({ type: 'speech_start', id: m.id, ms: 10 }));
    if (m.type === 'agent_text' && m.final) setTimeout(() => send({ type: 'speech_end', id: m.id }), 5);
  };
  send({ type: 'voice', value: 'browser', hindiVoice: false, serverAudio: true });
  send({ type: 'language', value: 'auto' });
  send({ type: 'mode', value: 'agent' });
  send({ type: 'start' });
  async function say(text) {
    await waitFor(() => !handler.agentSpeaking && !handler.speech, 3000);
    const before = ws.events('agent_text').length;
    stt.say(text);
    ws.emit('message', pcmFrame(20, 0.3), true);
    send({ type: 'stop' });
    await waitFor(() => ws.events('agent_text').length > before, 3000);
    return ws.events('agent_text').at(-1);
  }
  return { ws, handler, say };
}

test('server voice: greeting in Devanagari, every sentence gets its MP3 with the turn\'s mood', async () => {
  const said = [];
  const call = serverVoiceCall(async (text, { mood }) => {
    said.push({ text, mood });
    return Buffer.from('mp3');
  });
  await waitFor(() => call.ws.events('voice_info').length);
  assert.deepEqual(call.ws.events('voice_info')[0], { type: 'voice_info', server: true, name: 'Madhur' });
  const greet = await waitFor(() => call.ws.events('agent_text')[0]);
  assert.match(greet.text, /मालवा मार्ट/);
  assert.match(greet.text, /^यह एक एआई डेमो कॉल है/);
  const r = await call.say('basmati chawal ka rate kya hai, 20 bori chahiye');
  assert.match(r.text, /[ऀ-ॿ]/, 'a Hinglish caller hears Devanagari Hindi');
  await call.say('2400 mein do');
  await waitFor(() => call.ws.events('agent_audio').length >= call.ws.events('agent_sentence').length);
  const sentences = call.ws.events('agent_sentence');
  assert.ok(sentences.every((s) => s.audio === true));
  const audio = call.ws.events('agent_audio');
  assert.ok(audio.every((a) => a.mime === 'audio/mpeg' && Buffer.from(a.data, 'base64').toString() === 'mp3'));
  assert.equal(said[0].mood, 'friendly', 'greeting');
  assert.ok(said.some((s) => s.mood === 'neutral'), 'quote');
  assert.ok(said.some((s) => s.mood === 'reluctant' || s.mood === 'happy'), 'counter or accept');
  call.ws.close();
});

test('server voice failures: the page speaks that sentence; after 3 in a row the browser takes over', async () => {
  const call = serverVoiceCall(async () => {
    throw Object.assign(new Error('azure tts 500'), {});
  });
  await waitFor(() => call.ws.events('agent_text').length);
  await waitFor(() => call.ws.events('agent_audio').length >= 3);
  assert.ok(call.ws.events('agent_audio').every((a) => a.error === true));
  await waitFor(() => call.ws.events('voice_info').some((v) => v.server === false));
  await call.say('atta ka rate kya hai');
  const last = call.ws.events('agent_sentence').at(-1);
  assert.equal(last.audio, false);
  call.ws.close();
});

test('server voice: a sentence it cannot read goes to the browser; MP3s carry the mood\'s playback rate', async () => {
  const said = [];
  const call = serverVoiceCall(
    async (text) => {
      said.push(text);
      return Buffer.from('mp3');
    },
    { speaks: (t) => !/मालवा/.test(t), playback: (m) => (m === 'friendly' ? 1.02 : 1) },
  );
  await waitFor(() => call.ws.events('agent_text').length);
  const shop = call.ws.events('agent_sentence').filter((s) => /मालवा/.test(s.text));
  assert.ok(shop.length && shop.every((s) => s.audio === false), 'the sentence naming the shop: browser');
  await call.say('basmati chawal ka rate kya hai, 20 bori chahiye');
  await waitFor(() => call.ws.events('agent_audio').length >= call.ws.events('agent_sentence').filter((s) => s.audio).length);
  assert.ok(!said.some((t) => /मालवा/.test(t)));
  assert.ok(call.ws.events('agent_audio').every((a) => a.playback === 1 || a.playback === 1.02));
  call.ws.close();
});
