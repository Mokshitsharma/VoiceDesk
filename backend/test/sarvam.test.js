import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SarvamSttProvider, sarvamSttUrl } from '../src/services/stt/SarvamSttProvider.js';
import { SarvamTtsProvider, sarvamVoiceFor, stripWavHeader } from '../src/services/tts/SarvamTtsProvider.js';
import { config } from '../src/config/index.js';
import { tick } from './helpers/mocks.js';

/** Stand-in for the `ws` client: records what the provider sends; tests play the server. */
class FakeSocket extends EventEmitter {
  static last = null;
  constructor(url, opts) {
    super();
    Object.assign(this, { url, opts, sent: [], readyState: 0 });
    FakeSocket.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }
  send(m) {
    this.sent.push(JSON.parse(m));
  }
  close() {
    this.readyState = 3;
    this.emit('close', 1000, '');
  }
  serverSays(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }
}

test('Sarvam STT: realtime URL, auth header, ~100 ms base64 chunks, flush on end of utterance, partial/final', async () => {
  const url = new URL(sarvamSttUrl());
  assert.equal(url.origin + url.pathname, 'wss://api.sarvam.ai/speech-to-text-realtime/ws');
  for (const [k, v] of Object.entries({ model: 'saaras:v4', language_code: 'hi-IN', mode: 'codemix', endpointing: 'manual', encoding: 'linear16', sample_rate: '16000' })) {
    assert.equal(url.searchParams.get(k), v, k);
  }
  const stt = new SarvamSttProvider({ WebSocketImpl: FakeSocket, url: sarvamSttUrl() });
  const sock = FakeSocket.last;
  assert.ok('api-subscription-key' in sock.opts.headers);
  const partials = [];
  const finals = [];
  stt.on('partial', (p) => partials.push(p.text));
  stt.on('final', (f) => finals.push(f.text));
  await tick(0);
  for (let i = 0; i < 6; i++) stt.pushAudio(Buffer.alloc(640)); // 6 x 20 ms
  assert.equal(sock.sent.length, 1, 'five 20 ms frames make one 100 ms chunk');
  assert.equal(sock.sent[0].event, 'audio_input');
  assert.equal(Buffer.from(sock.sent[0].audio, 'base64').length, 3200);
  stt.endUtterance();
  assert.deepEqual(sock.sent.slice(1).map((m) => m.event), ['audio_input', 'flush']);
  sock.serverSays({ event: 'transcript.partial', text: 'chawal ka' });
  sock.serverSays({ event: 'transcript.final', data: { text: 'chawal ka rate kya hai' } });
  assert.deepEqual(partials, ['chawal ka']);
  assert.deepEqual(finals, ['chawal ka rate kya hai']);
  const errors = [];
  stt.on('error', (e) => errors.push(e.message));
  sock.serverSays({ event: 'error', code: 'chunk_too_large', is_fatal: false });
  assert.equal(errors.length, 0, 'non-fatal errors are logged only');
  sock.serverSays({ event: 'error', code: 'invalid_subscription_key', is_fatal: true });
  assert.equal(errors.length, 1);
  await stt.close();
  assert.equal(sock.sent.at(-1).event, 'end');
});

test('Sarvam TTS: config/text/flush, 16 kHz linear16, voice by language, audio re-chunked, abort closes', async () => {
  assert.deepEqual(sarvamVoiceFor('en'), { language_code: 'en-IN', speaker: config.sarvam.ttsSpeakerEn });
  assert.equal(sarvamVoiceFor('hinglish').language_code, 'hi-IN');
  const wav = Buffer.concat([Buffer.from('RIFF0000WAVE'), Buffer.alloc(32), Buffer.alloc(10, 1)]);
  assert.equal(stripWavHeader(wav).length, 10);

  const tts = new SarvamTtsProvider({ WebSocketImpl: FakeSocket });
  const it = tts.synthesize('Chawal ₹1300 per bori', { language: 'hinglish' });
  const first = it.next();
  await tick(0);
  const sock = FakeSocket.last;
  assert.match(sock.url, /^wss:\/\/api\.sarvam\.ai\/text-to-speech\/ws\?model=bulbul%3Av4-flash&send_completion_event=true$/);
  const [cfg, text, flush] = sock.sent;
  assert.equal(cfg.type, 'config');
  assert.equal(cfg.data.speech_sample_rate, 16000);
  assert.equal(cfg.data.output_audio_codec, 'linear16');
  assert.equal(cfg.data.language_code, 'hi-IN');
  assert.deepEqual(text, { type: 'text', data: { text: 'Chawal ₹1300 per bori' } });
  assert.deepEqual(flush, { type: 'flush' });
  sock.serverSays({ type: 'audio', data: { content_type: 'audio/pcm', audio: Buffer.alloc(1281).toString('base64') } });
  sock.serverSays({ type: 'audio', data: { audio: Buffer.alloc(1279).toString('base64') } });
  sock.serverSays({ type: 'event', data: { event_type: 'final' } });
  const chunks = [(await first).value];
  for await (const c of it) chunks.push(c);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  assert.equal(total, 2560, 'odd byte carried over, nothing lost');
  assert.ok(chunks.every((c) => c.length % 2 === 0 && c.length <= 640));

  const bad = new SarvamTtsProvider({ WebSocketImpl: FakeSocket });
  const it2 = bad.synthesize('x', { language: 'en' });
  const p2 = it2.next();
  await tick(0);
  FakeSocket.last.serverSays({ type: 'error', data: { code: 422, message: 'speaker not valid' } });
  await assert.rejects(p2, /sarvam tts 422/);

  const ac = new AbortController();
  const it3 = new SarvamTtsProvider({ WebSocketImpl: FakeSocket }).synthesize('long text', { signal: ac.signal });
  const p3 = it3.next();
  await tick(0);
  const s3 = FakeSocket.last;
  ac.abort();
  assert.equal((await p3).done, true);
  assert.equal(s3.readyState, 3, 'barge-in closes the socket');
});
