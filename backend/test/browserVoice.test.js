import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CallHandler } from '../src/ws/callHandler.js';
import { FakeWs, ScriptedStt, MockTts, MockStreamLlm, makeClient, pcmFrame, waitFor, tick } from './helpers/mocks.js';
import { SentenceSplitter, splitSentences } from '../src/services/speech/sentences.js';

/** One call in browser-voice mode; the fake browser answers speech_start / speech_end itself. */
function browserCall({ llm = new MockStreamLlm(), hindiVoice = true, autoSpeak = true } = {}) {
  const ws = new FakeWs();
  const stt = new ScriptedStt();
  const turns = [];
  const handler = new CallHandler(ws, makeClient(), { createStt: () => stt, tts: new MockTts(), llm, onTurn: (t) => turns.push(t), persist() {}, customerLookup: async () => null });
  const send = (m) => ws.emit('message', Buffer.from(JSON.stringify(m)), false);
  if (autoSpeak) {
    const orig = ws.send.bind(ws);
    ws.send = (data, opts) => {
      orig(data, opts);
      if (opts?.binary) return;
      const m = JSON.parse(data);
      if (m.type === 'agent_sentence' && m.index === 0) queueMicrotask(() => send({ type: 'speech_start', id: m.id, ms: 42 }));
      if (m.type === 'agent_text' && m.final) setTimeout(() => send({ type: 'speech_end', id: m.id }), 5);
    };
  }
  send({ type: 'voice', value: 'browser', hindiVoice });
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
  return { ws, stt, handler, llm, turns, send, say };
}

test('sentence splitter: streamed deltas, danda, decimals and abbreviations', () => {
  const sp = new SentenceSplitter();
  const out = [];
  for (const d of ['Mushkil ', 'hai, par ₹12', '80 per bori laga', ' dunga. Aur', ' kuch?']) out.push(...sp.push(d));
  assert.deepEqual(out, ['Mushkil hai, par ₹1280 per bori laga dunga.', 'Aur kuch?']);
  assert.equal(sp.flush(), null);
  assert.deepEqual(splitSentences('चावल का रेट ₹1300 प्रति बोरी है। कितना चाहिए?'), ['चावल का रेट ₹1300 प्रति बोरी है।', 'कितना चाहिए?']);
  assert.deepEqual(splitSentences('Rs. 12.50 per kg is fine! Done.'), ['Rs. 12.50 per kg is fine!', 'Done.']);
});

test('browser voice: no audio frames; reply arrives as sentences, greeting first', async () => {
  const call = browserCall();
  await waitFor(() => call.ws.events('agent_text').length);
  const greet = call.ws.events('agent_sentence');
  assert.ok(greet.length >= 1, 'greeting sent as sentences');
  await call.say('kolam chawal ka rate kya hai 20 bori');
  await call.say('1250 mein de do bhaiya');
  const sentences = call.ws.events('agent_sentence').map((e) => e.text);
  assert.ok(sentences.includes('Theek hai bhai, ₹1280 per bori.'), sentences.join(' | '));
  assert.ok(sentences.includes('Aur kuch?'));
  assert.equal(call.ws.sent.filter((m) => m.binary).length, 0, 'no PCM in browser voice');
  call.ws.close();
});

test('browser voice: turn metrics carry stt, first token, first sentence and client speech start', async () => {
  const call = browserCall();
  await waitFor(() => call.ws.events('agent_text').length);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  await call.say('1250 mein de do bhaiya');
  await waitFor(() => call.ws.events('turn_metrics').length >= 2);
  const m = call.ws.events('turn_metrics').at(-1);
  assert.equal(m.intent, 'counter');
  assert.ok(m.stt_ms >= 0);
  assert.ok(m.llm_first_token_ms >= 0, 'counter is phrased by the streamed LLM');
  assert.ok(m.first_sentence_ready_ms >= 0);
  assert.equal(m.speech_start_ms, 42, 'client-measured');
  assert.ok(m.total_ms >= 0);
  assert.equal(call.ws.events('turn_metrics')[0].llm_first_token_ms, null, 'quote is a template, no LLM');
  assert.equal(call.turns.length, 2);
  call.ws.close();
});

test('browser voice: a streamed sentence that breaks the guard is never sent; template follows', async () => {
  const llm = new MockStreamLlm({ chunks: ['Bhai, ', '₹1200 ', 'chalega. ', 'Aur ₹1280 bhi.'] });
  const call = browserCall({ llm });
  await waitFor(() => call.ws.events('agent_text').length);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  const r = await call.say('1250 mein de do bhaiya');
  const all = call.ws.events('agent_sentence').map((e) => e.text).join(' ');
  assert.doesNotMatch(all, /1200/);
  assert.match(r.text, /₹1280/);
  assert.ok(llm.aborted || llm.streams === 1);
  call.ws.close();
});

test('browser voice: a promise in the second sentence stops the stream after the first', async () => {
  const llm = new MockStreamLlm({ chunks: ['Mushkil hai, par ₹1280 per bori laga dunga. ', 'Delivery free kar denge.'] });
  const call = browserCall({ llm });
  await waitFor(() => call.ws.events('agent_text').length);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  const r = await call.say('1250 mein de do bhaiya');
  assert.equal(r.text, 'Mushkil hai, par ₹1280 per bori laga dunga.');
  assert.doesNotMatch(call.ws.events('agent_sentence').map((e) => e.text).join(' '), /[Dd]elivery/);
  call.ws.close();
});

test('browser voice: barge-in cancels the speech and the LLM stream', async () => {
  const llm = new MockStreamLlm({ chunks: ['Mushkil hai, par ₹1280 per bori laga dunga. ', 'Itna ', 'kam ', 'mein ', 'nahi ', 'hoga.'], delayMs: 40 });
  const call = browserCall({ llm, autoSpeak: false });
  await waitFor(() => call.ws.events('agent_text').length);
  const greetId = call.ws.events('agent_text')[0].id;
  call.send({ type: 'speech_end', id: greetId });
  await waitFor(() => !call.handler.agentSpeaking);
  call.stt.say('kolam chawal ka rate kya hai 20 bori');
  call.ws.emit('message', pcmFrame(20, 0.3), true);
  call.send({ type: 'stop' });
  await waitFor(() => call.ws.events('agent_text').length >= 2);
  call.send({ type: 'speech_end', id: call.ws.events('agent_text').at(-1).id });
  await waitFor(() => !call.handler.agentSpeaking && !call.handler.speech);

  call.stt.say('1250 mein de do bhaiya');
  call.ws.emit('message', pcmFrame(20, 0.3), true);
  call.send({ type: 'stop' });
  await waitFor(() => call.handler.agentSpeaking, 3000); // first sentence out, stream still running
  for (let i = 0; i < 30; i++) call.ws.emit('message', pcmFrame(20, 0.6), true); // loud caller
  await waitFor(() => call.ws.events('interrupted').length);
  const cut = call.ws.events('interrupted')[0];
  assert.equal(cut.reason, 'barge-in');
  assert.ok(cut.id);
  await waitFor(() => llm.aborted, 2000);
  const after = call.ws.events('agent_sentence').filter((e) => e.id === cut.id).length;
  await tick(300);
  assert.equal(call.ws.events('agent_sentence').filter((e) => e.id === cut.id).length, after, 'nothing more after the cut');
  assert.equal(call.ws.events('turn_metrics').at(-1).interrupted, true);
  call.ws.close();
});

test('browser voice: quiet sound while the agent talks (its own voice) is not barge-in and not sent to STT', async () => {
  const call = browserCall({ autoSpeak: false });
  await waitFor(() => call.handler.agentSpeaking);
  for (let i = 0; i < 40; i++) call.ws.emit('message', pcmFrame(20, 0.03), true); // speaker bleed
  await tick(20);
  assert.equal(call.ws.events('interrupted').length, 0);
  assert.equal(call.stt.frames, 0);
  call.ws.close();
});

test('browser voice: no Hindi voice -> Hindi callers get romanised Hinglish', async () => {
  const call = browserCall({ hindiVoice: false });
  await waitFor(() => call.ws.events('agent_text').length);
  const r = await call.say('चावल का रेट क्या है, बीस बोरी चाहिए');
  assert.doesNotMatch(r.text, /[ऀ-ॿ]/);
  assert.match(r.text, /₹1300/);
  call.ws.close();
});

test('browser voice: a speech_end with a stale id is ignored; closing the call ends the speech', async () => {
  const call = browserCall({ autoSpeak: false });
  await waitFor(() => call.ws.events('agent_text').length);
  assert.ok(call.handler.agentSpeaking);
  // greeting timeout is >= 5 s; finish it by hand via a superseding reply instead
  call.handler.speech && call.send({ type: 'speech_end', id: 'wrong-id' });
  assert.ok(call.handler.agentSpeaking, 'a stale id is ignored');
  call.ws.close();
  await waitFor(() => !call.handler.agentSpeaking);
});

test('sentence splitter hands out a sentence at its mark, but waits on "₹12." (may be ₹12.50)', () => {
  const sp = new SentenceSplitter();
  assert.deepEqual(sp.push('Theek hai, ₹1280 per bori.'), ['Theek hai, ₹1280 per bori.']);
  assert.deepEqual(sp.push('Rate ₹12.'), []);
  assert.deepEqual(sp.push('50 per kg hai!'), ['Rate ₹12.50 per kg hai!']);
  assert.deepEqual(sp.push('...'), [], 'punctuation alone is not a sentence');
});

test('browser voice: caller keeps talking while the agent speaks -> barge-in counts speech with gaps', async () => {
  const call = browserCall({ autoSpeak: false });
  await waitFor(() => call.handler.agentSpeaking);
  for (let i = 0; i < 40; i++) call.ws.emit('message', pcmFrame(20, i % 4 === 3 ? 0 : 0.5), true); // syllables with gaps
  await waitFor(() => call.ws.events('interrupted').length);
  assert.ok(call.stt.frames > 0, 'the barge-in frames went to STT');
  call.ws.close();
});

test('turn_metrics carry the seller-side detail for "Behind the scenes"', async () => {
  const call = browserCall();
  await waitFor(() => call.ws.events('agent_text').length);
  await call.say('kolam chawal ka rate kya hai 20 bori');
  await call.say('1250 mein de do bhaiya');
  await waitFor(() => call.ws.events('turn_metrics').length >= 2);
  const d = call.ws.events('turn_metrics').at(-1).detail;
  assert.equal(d.parsed.offer, 1250);
  assert.equal(d.decision.action, 'counter');
  assert.ok(d.decision.floor > 0 && d.decision.price >= d.decision.floor);
  assert.match(d.reason, /buyer offered ₹1250; concede one step/);
  assert.match(d.llmText, /₹1280/);
  assert.equal(call.ws.events('negotiation').at(-1).offer, 1250);
  call.ws.close();
});

test('language pick from the page sets the reply language and the STT hint', async () => {
  const call = browserCall();
  call.stt.setLanguage = (l) => (call.stt.lang = l);
  call.send({ type: 'language', value: 'en' });
  assert.equal(call.handler.dialogue.language, 'en');
  assert.equal(call.stt.lang, 'en');
  call.send({ type: 'language', value: 'auto' });
  assert.equal(call.stt.lang, null);
  call.ws.close();
});

test('browser voice: a typed line is a turn like speech; empty, too fast or echo-mode lines are ignored', async () => {
  const call = browserCall();
  await waitFor(() => call.ws.events('agent_text').length);
  await waitFor(() => !call.handler.speech, 3000);
  const before = call.ws.events('agent_text').length;
  call.send({ type: 'text', text: '  kolam chawal ka rate kya hai   20 bori ' });
  call.send({ type: 'text', text: 'second line too soon' });
  call.send({ type: 'text', text: '   ' });
  await waitFor(() => call.ws.events('agent_text').length > before, 3000);
  const heard = call.ws.events('transcript');
  assert.equal(heard.length, 1);
  assert.equal(heard[0].text, 'kolam chawal ka rate kya hai 20 bori');
  assert.equal(heard[0].typed, true);
  assert.match(call.ws.events('agent_text').at(-1).text, /1300/);
  call.send({ type: 'mode', value: 'echo' });
  call.handler.lastTypedAt = 0;
  call.send({ type: 'text', text: 'echo mode: ignored' });
  await tick(20);
  assert.equal(call.ws.events('transcript').length, 1);
  call.ws.close();
});
