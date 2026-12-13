import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config/index.js';
import { synthesizePiper, checkPiper, resetPiper } from '../src/services/tts/PiperTts.js';
import { serverVoice, mostlyDevanagari } from '../src/services/tts/serverVoice.js';
import { devanagariName } from '../src/services/tts/devanagariName.js';
import { MOODS } from '../src/services/tts/moods.js';

const withPiper = async (url, key, fn) => {
  const old = { ...config.piperTts };
  Object.assign(config.piperTts, { url, key });
  resetPiper();
  try {
    return await fn();
  } finally {
    Object.assign(config.piperTts, old);
    resetPiper();
  }
};

test('names in Devanagari for the Hindi voice; Devanagari text is left alone', () => {
  assert.equal(devanagariName('Mokshit Sharma'), 'मोक्षित शर्मा');
  assert.equal(devanagariName('Seema'), 'सीमा');
  assert.equal(devanagariName('Rashmi Jain'), 'रश्मी जैन');
  assert.equal(devanagariName('Anand'), 'अनंद');
  assert.equal(devanagariName('आशा'), 'आशा');
  assert.equal(devanagariName(''), '');
});

test('the Hindi voice takes Devanagari sentences (a Latin name inside is fine), not English ones', () => {
  assert.ok(mostlyDevanagari('बासमती चावल का रेट ₹2300 प्रति बोरी है।'));
  assert.ok(mostlyDevanagari('पक्का, Asha जी, डन।'));
  assert.ok(!mostlyDevanagari('Basmati rice is ₹2300 per bag.'));
  assert.ok(!mostlyDevanagari('Basmati chawal ka rate 2300 hai.'));
  assert.ok(!mostlyDevanagari('2300'));
});

test('piper: posts the sentence with the key and the mood\'s length; caches repeats; 429 is RATE_LIMITED', async () => {
  await withPiper('https://voice.example/', 'k1', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, arrayBuffer: async () => new Uint8Array([0xff, 0xf3]).buffer };
    };
    const a = await synthesizePiper('पक्का, डन।', { mood: 'happy', fetchImpl });
    assert.deepEqual([...a], [0xff, 0xf3]);
    assert.equal(calls[0].url, 'https://voice.example/tts');
    assert.equal(calls[0].init.headers['X-TTS-Key'], 'k1');
    assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'पक्का, डन।', length_scale: MOODS.happy.length });
    await synthesizePiper('पक्का, डन।', { mood: 'happy', fetchImpl });
    assert.equal(calls.length, 1, 'cached');
    await synthesizePiper('पक्का, डन।', { mood: 'serious', fetchImpl });
    assert.equal(calls.length, 2, 'another mood is another clip');
    await assert.rejects(
      synthesizePiper('नमस्ते', { fetchImpl: async () => ({ ok: false, status: 429 }) }),
      (e) => e.code === 'RATE_LIMITED',
    );
  });
});

test('piper health: unset -> off; a quick /healthz -> on (remembered a minute); asleep -> off', async () => {
  assert.equal(await withPiper('', '', () => checkPiper(async () => ({ ok: true }))), false);
  await withPiper('https://voice.example', 'k1', async () => {
    let n = 0;
    const up = async () => {
      n++;
      return { ok: true };
    };
    assert.equal(await checkPiper(up), true);
    assert.equal(await checkPiper(up), true);
    assert.equal(n, 1);
  });
  await withPiper('https://voice.example', 'k1', async () => {
    assert.equal(await checkPiper(async () => { throw new Error('timeout'); }), false);
  });
});

test('server voice: Piper when its URL and key are set, Azure only without it, else none', async () => {
  const oldAzure = config.azureTts.key;
  try {
    config.azureTts.key = '';
    await withPiper('', '', () => assert.equal(serverVoice(), null));
    config.azureTts.key = 'az';
    await withPiper('', '', () => assert.equal(serverVoice().provider, 'Azure AI Speech'));
    await withPiper('https://voice.example', 'k1', () => {
      const v = serverVoice();
      assert.equal(v.name, 'Rohan');
      assert.equal(v.provider, 'Piper');
      assert.equal(v.playback('happy'), MOODS.happy.playback);
      assert.ok(v.playback('serious') < 1 && v.playback('happy') > 1);
      assert.equal(v.speaks('Basmati rice is ₹2300.'), false);
    });
  } finally {
    config.azureTts.key = oldAzure;
  }
});
