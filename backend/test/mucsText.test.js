import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errors, numbers, sameWord, words } from '../eval/mucs/text.mjs';

const wrong = (a, b) => errors(a, b).errors;
const vals = (t) => words(t).filter((x) => x.counted).map((x) => x.num);

test('mucs text: the same speech written two ways has no errors', () => {
  for (const [ref, hyp] of [
    ['सेव dialog box खुलेगा', 'Save डायलॉग बॉक्स खुलेगा।'],
    ['gnu/लिनक्स और लिबर ऑफिस version 334', 'GNU Linux और LibreOffice version 3.3.4'],
    ['output zero है', 'output 0 है।'],
    ['हम यहाँ 1204 पर हैं', 'हम यहां 12.04 पर हैं'],
    ['by 1st level', 'by first level'],
    ['auto save करना', 'autosave karna'],
    ['एमएचआरडी के', 'MHRD के'],
    ['2 minutes में', 'दो मिनट्स में'],
  ]) assert.equal(wrong(ref, hyp), 0, `${ref} / ${hyp}`);
});

test('mucs text: different words stay different', () => {
  for (const [a, b] of [['tab', 'तब'], ['set', 'सात'], ['की', 'के'], ['है', 'हैं'], ['open', 'पानी'], ['type', 'तब'], ['करता', 'करती'], ['file', 'फूल'], ['20', '12'], ['1204', '1404']])
    assert.equal(sameWord(words(a)[0], words(b)[0]), false, `${a} / ${b}`);
  assert.deepEqual(errors('नया document खोलें', 'नया खोलें अब'), { errors: 2, words: 3 });
  assert.deepEqual(errors('एक दो', ''), { errors: 2, words: 2 });
});

test('mucs text: number values', () => {
  assert.deepEqual(vals('twenty five और दो सौ पचास और 5 हज़ार'), ['25', '250', '5000']);
  assert.deepEqual(vals('three point three point four'), ['3', '3', '4']);
  assert.deepEqual(vals('इसे कर दो और दो फाइल'), ['2']);
  assert.deepEqual(vals('एक फाइल पहले talk टू teacher do it'), []); // "a", "before", "to", English "do"
  assert.deepEqual(vals('1 2 3 pop3'), ['1', '2', '3', '3']);
});

test('mucs text: a number is right only when every digit is, wherever the text is split', () => {
  const right = (a, b, o) => {
    const { right: r, n } = numbers(a, b, o);
    return [r, n];
  };
  assert.deepEqual(right('version 334 और 20', 'version three point three point four aur 20'), [2, 2]);
  assert.deepEqual(right('1 2 3', '123'), [3, 3]);
  assert.deepEqual(right('पोर्ट 465', 'port 456'), [0, 1]);
  assert.deepEqual(right('10 फिर 20', '20 फिर 10'), [1, 2]);
  assert.deepEqual(right('एक फाइल', 'file'), [0, 0]);
  assert.deepEqual(right('एक फाइल', 'file', { ek: true }), [0, 1]);
});
