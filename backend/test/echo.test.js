import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEchoOf } from '../src/ws/callHandler.js';
import { plausibleLanguage, readableScript } from '../src/services/groq/languages.js';

test("the agent's own words heard back are recognised; the caller's are not", () => {
  const said = ['Which item do you need, and how much?', 'Kaunsa maal chahiye aur kitna?'];
  assert.equal(isEchoOf('Which item do you need?', said), true);
  assert.equal(isEchoOf('kaunsa maal chahiye', said), true);
  assert.equal(isEchoOf('Chawal ka rate kya hai, 20 bori chahiye', said), false);
  assert.equal(isEchoOf('1250 mein de do', said), false);
  assert.equal(isEchoOf('haan', ['Haan ya na?']), false, 'a one-word answer is not an echo');
});

test('Whisper output in other languages or scripts is not the caller', () => {
  for (const t of ['やっかいでも', 'كمسا عمال شهيد', 'Продолжение следует...']) assert.equal(readableScript(t), false, t);
  for (const t of ['Chawal ka rate kya hai?', 'चावल का रेट क्या है?', 'Can you do 1250?']) assert.equal(readableScript(t), true, t);
  for (const l of ['Spanish', 'Japanese', 'Russian', 'Arabic']) assert.equal(plausibleLanguage(l), false, l);
  for (const l of ['english', 'Hindi', 'urdu', 'Marathi', null]) assert.equal(plausibleLanguage(l), true, String(l));
});
