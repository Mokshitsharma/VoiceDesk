import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { parseCsv, toCsv, wordErrors, scoreSpeech, scoreCalls, wavPcm, transcribe, report } from '../eval/speech.mjs';
import { pcm16ToWav } from '../src/services/stt/GroqWhisperSttProvider.js';

// Made-up rows: they check the arithmetic and say nothing about real speech accuracy.
const fixture = (f) => parseCsv(readFileSync(new URL(`../eval/fixtures/speech-synthetic/${f}`, import.meta.url), 'utf8'));

test('speech eval: word errors, CSV and WAV reading', () => {
  assert.deepEqual(wordErrors('I need 1,200 kg.', 'i need 1200 kg'), { errors: 0, words: 4 });
  assert.deepEqual(wordErrors('a b c d', 'a x c'), { errors: 2, words: 4 }); // one wrong, one missing
  assert.deepEqual(wordErrors('a b', 'a b c d e'), { errors: 3, words: 2 }); // insertions count: over 100% is possible
  assert.deepEqual(wordErrors('चावल का भाव', 'चावल का भाव'), { errors: 0, words: 3 });
  const rows = [{ a: 'x, "y"', b: 'two\nlines' }, { a: '', b: 'z' }];
  assert.deepEqual(parseCsv(toCsv(rows)), rows);
  const pcm = Buffer.from([1, 0, 2, 0]);
  assert.deepEqual(wavPcm(pcm16ToWav(pcm, 16000)), pcm);
  assert.throws(() => wavPcm(pcm16ToWav(pcm, 44100), 'a.wav'), /a\.wav: must be mono, 16-bit PCM, 16 kHz/);
  assert.throws(() => wavPcm(Buffer.from('not audio at all')), /not a WAV/);
});

test('speech eval: scores the synthetic fixture and says it is not a result', () => {
  const u = fixture('utterances.csv');
  const s = scoreSpeech(u);
  // errors 0 + 1 (89/99) + 2 ("the" missing, sealing) + 2 (nothing heard); words 7 + 6 + 8 + 2
  assert.equal(s.words, 23);
  assert.equal(s.wer.value, 5 / 23);
  assert.deepEqual(s.numbers, { right: 1, n: 2 });
  const c = scoreCalls(fixture('calls.csv'));
  assert.deepEqual([c.done, c.n, c.callers], [2, 3, 2]);
  assert.match(report(u, fixture('calls.csv')), /^NOT A RESULT: 7 of 7 rows/);
  assert.doesNotMatch(report([{ speaker: 'p1', reference: 'a b', hypothesis: 'a b', source: 'real' }], []), /NOT A RESULT/);
  assert.throws(() => scoreSpeech([{ speaker: 'p1', reference: 'a b', hypothesis: '', source: 'real' }]), /--transcribe/);
  assert.throws(() => scoreCalls([{ completed: 'maybe' }]), /yes or no/);
});

test('speech eval: transcription fills empty rows, keeps finished ones and stops at an error', async () => {
  const replies = [['final', { text: 'okay deal' }], ['skip', { reason: 'empty' }], ['error', new Error('limit')]];
  const makeStt = () => {
    const [event, value] = replies.shift();
    return Object.assign(new EventEmitter(), { pushAudio() {}, endUtterance() { this.emit(event, value); }, close: async () => {} });
  };
  const rows = [{ file: 'a', hypothesis: 'done' }, { file: 'b' }, { file: 'c' }, { file: 'd' }, { file: 'e' }];
  const err = await transcribe(rows, () => Buffer.alloc(2), makeStt);
  assert.equal(err.message, 'limit');
  assert.deepEqual(rows.map((r) => [r.hypothesis, r.status]), [['done', undefined], ['okay deal', 'ok'], ['', 'empty'], ['', 'error'], [undefined, undefined]]);
});
