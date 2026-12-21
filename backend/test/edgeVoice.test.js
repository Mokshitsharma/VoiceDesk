import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CallHandler } from '../src/ws/callHandler.js';
import { FakeWs, ScriptedStt, MockTts, MockStreamLlm, makeClient, pcmFrame, waitFor } from './helpers/mocks.js';
import { buildSsml, synthesizeEdge, edgeTtsAvailable, resetEdgeTts } from '../src/services/tts/EdgeTts.js';
import { MOODS, moodFor } from '../src/services/tts/moods.js';
import { config } from '../src/config/index.js';

test('moods: intents map to smile, soft, firm; unknown is neutral', () => {
  assert.equal(moodFor('accept'), 'smile');
  assert.equal(moodFor('order_booked'), 'smile');
  assert.equal(moodFor('reprompt'), 'soft');
  assert.equal(moodFor('busy'), 'soft');
  assert.equal(moodFor('final_offer'), 'firm');
  assert.equal(moodFor('counter'), 'reluctant');
  assert.equal(moodFor('greeting'), 'friendly');
  assert.equal(moodFor('something_new'), 'neutral');
  for (const m of Object.values(MOODS)) assert.ok(m.rate && m.pitch && m.volume);
});

test('edge ssml: prosody only (no speaking style, no break), escaped text', () => {
  const soft = buildSsml('Sorry <ji> & "you"', { voice: 'en-IN-NeerjaNeural', mood: 'soft' });
  assert.match(soft, /xml:lang="en-IN"/);
  assert.match(soft, /<voice name="en-IN-NeerjaNeural">/);
  assert.match(soft, /<prosody rate="-12%" pitch="-6%" volume="-45%">Sorry &lt;ji&gt; &amp; &quot;you&quot;<\/prosody>/);
  assert.doesNotMatch(soft, /express-as/);
  assert.doesNotMatch(buildSsml('No.', { mood: 'firm' }), /<break/);
  assert.match(buildSsml('Hi', { mood: 'nope' }), /rate="\+0%"/);
});

test('edge synth: caches a line, rests after three failures in a row', async () => {
  resetEdgeTts();
  let calls = 0;
  const ok = async () => {
    calls++;
    return Buffer.from('mp3');
  };
  assert.equal(String(await synthesizeEdge('Namaste', { mood: 'friendly', request: ok })), 'mp3');
  await synthesizeEdge('Namaste', { mood: 'friendly', request: ok });
  assert.equal(calls, 1, 'second time from the cache');

  const bad = async () => {
    throw new Error('closed');
  };
  config.edgeTts.enabled = true;
  try {
    assert.equal(edgeTtsAvailable(), true);
    for (let i = 0; i < 3; i++) await assert.rejects(synthesizeEdge(`line ${i}`, { request: bad }));
    assert.equal(edgeTtsAvailable(), false, 'resting');
    assert.equal(edgeTtsAvailable(Date.now() + 6 * 60 * 1000), true, 'back after the rest');
  } finally {
    config.edgeTts.enabled = false;
    resetEdgeTts();
  }
});

/** A call whose page can play server audio, with a fake server voice. */
function voiceCall(voice) {
  const ws = new FakeWs();
  const stt = new ScriptedStt();
  const handler = new CallHandler(ws, makeClient(), { createStt: () => stt, tts: new MockTts(), llm: new MockStreamLlm(), voice, persist() {}, customerLookup: async () => null });
  const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
  const orig = ws.send.bind(ws);
  ws.send = (data, opts) => {
    orig(data, opts);
    if (opts?.binary) return;
    const m = JSON.parse(data);
    if (m.type === 'agent_text' && m.final) setTimeout(() => send({ type: 'speech_end', id: m.id }), 5);
  };
  send({ type: 'voice', value: 'browser', hindiVoice: true, serverAudio: true });
  send({ type: 'mode', value: 'agent' });
  send({ type: 'start' });
  async function say(text) {
    await waitFor(() => !handler.agentSpeaking && !handler.speech, 3000);
    const before = ws.events('agent_text').length;
    stt.say(text);
    ws.emit('message', pcmFrame(20, 0.3), true);
    send({ type: 'stop' });
    await waitFor(() => ws.events('agent_text').length > before, 3000);
  }
  return { ws, handler, say };
}

test('server voice: each sentence gets an MP3 in the reply mood', async () => {
  const moods = [];
  const voice = {
    name: 'Neerja',
    provider: 'Microsoft Edge voice',
    available: () => true,
    synthesize: async (text, { mood }) => {
      moods.push(mood);
      return Buffer.from(`mp3:${text}`);
    },
  };
  const call = voiceCall(voice);
  await waitFor(() => call.ws.events('voice_info').length);
  assert.deepEqual(
    (({ server, name }) => ({ server, name }))(call.ws.events('voice_info')[0]),
    { server: true, name: 'Neerja' },
  );
  await waitFor(() => call.ws.events('agent_audio').length);
  assert.ok(call.ws.events('agent_sentence').every((s) => s.audio === true));
  const first = call.ws.events('agent_audio')[0];
  assert.equal(first.mood, 'friendly', 'greeting');
  assert.equal(first.mime, 'audio/mpeg');
  assert.equal(Buffer.from(first.data, 'base64').toString().startsWith('mp3:'), true);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  await call.say('1250 mein de do bhaiya');
  await waitFor(() => moods.includes('reluctant'), 3000);
  call.ws.close();
});

test('server voice: failures fall back to the browser, three switch the call over', async () => {
  const voice = { name: 'Neerja', provider: 'x', available: () => true, synthesize: async () => Promise.reject(new Error('closed')) };
  const call = voiceCall(voice);
  await waitFor(() => call.ws.events('agent_audio').length);
  assert.equal(call.ws.events('agent_audio')[0].error, true);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  await waitFor(() => call.ws.events('voice_info').some((v) => v.server === false), 3000);
  call.ws.close();
});

test('server voice: not used when the page cannot play audio or the voice is off', async () => {
  const call = voiceCall(null);
  await waitFor(() => call.ws.events('voice_info').length);
  assert.equal(call.ws.events('voice_info')[0].server, false);
  await waitFor(() => call.ws.events('agent_sentence').length);
  assert.ok(call.ws.events('agent_sentence').every((s) => s.audio === false));
  assert.equal(call.ws.events('agent_audio').length, 0);
  call.ws.close();
});
