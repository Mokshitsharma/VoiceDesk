#!/usr/bin/env node
/**
 * Makes test recordings with machine voices, for eval/speech.mjs: 20 Edge voices, 6 lines each, every other
 * line with pink noise 10 dB below the voice. Not real people: rows are marked source=synthetic.
 *   node eval/synthetic-callers.mjs <out folder>        then: node eval/speech.mjs <out folder> --transcribe
 * Needs ffmpeg. Running it again keeps the transcripts already in utterances.csv. Lines were written before any transcription was seen.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { parseCsv, toCsv } from './speech.mjs';

const VOICES = ['en-IN-PrabhatNeural', 'hi-IN-MadhurNeural', 'hi-IN-SwaraNeural', 'en-US-GuyNeural', 'en-US-JennyNeural',
  'en-GB-RyanNeural', 'en-GB-SoniaNeural', 'en-AU-NatashaNeural', 'en-SG-WayneNeural', 'en-SG-LunaNeural', 'en-PH-JamesNeural',
  'en-KE-AsiliaNeural', 'en-NG-AbeoNeural', 'en-NG-EzinneNeural', 'en-ZA-LukeNeural', 'en-TZ-ElimuNeural', 'en-HK-YanNeural',
  'en-IE-ConnorNeural', 'en-NZ-MollyNeural', 'en-CA-LiamNeural'];
const LINES = ['What is the rate for 100 kg of basmati rice?', 'Can you do 89 per kg?', 'I need 250 kg of sugar, what is your best price?',
  'How much for 6 ceiling fans?', 'That is too costly, give me 2400 each.', 'Do you have a 43 inch TV in stock?',
  'I want 30 kg of toor dal and 50 kg of wheat flour.', 'What is the last price for one refrigerator?', 'Okay, 27000 is my final offer.',
  'Add 12 packets of tea to my order.', 'How many years of warranty on the mixer grinder?', 'Please remove the soap from my bill.',
  'Hello, I want to buy sunflower oil.', 'My name is Rahul and my number is 9800012345.', 'Make it 41 rupees and I will take 500 kg.',
  'Is the rice old or new?', 'No, that is all, thank you.', 'Same order as last time, please.', 'What is the total amount now?', 'I will take 3 at 3300 each.'];
const PER_VOICE = 6;

async function say(voice, text) {
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);
    const chunks = [];
    for await (const c of audioStream) chunks.push(c);
    return Buffer.concat(chunks);
  } finally {
    tts.close();
  }
}

const dir = process.argv[2];
if (!dir) throw new Error('usage: node eval/synthetic-callers.mjs <out folder>');
mkdirSync(dir, { recursive: true });
const csv = join(dir, 'utterances.csv');
const before = new Map((existsSync(csv) ? parseCsv(readFileSync(csv, 'utf8')) : []).map((r) => [r.file, r]));
const rows = [];
await Promise.all([0, 1, 2, 3].map(async (lane) => {
  for (let v = lane; v < VOICES.length; v += 4) {
    for (let i = 0; i < PER_VOICE; i++) {
      const text = LINES[(v * PER_VOICE + i * 7) % LINES.length];
      const noisy = i % 2 === 1;
      const file = `v${String(v).padStart(2, '0')}-${i}${noisy ? '-noise' : ''}.wav`;
      const mp3 = join(dir, `${file}.mp3`);
      try {
        if (!existsSync(join(dir, file))) {
          writeFileSync(mp3, await say(VOICES[v], text));
          const mix = noisy ? ['-filter_complex', `[0:a]loudnorm=I=-20[a];anoisesrc=c=pink:r=24000:d=30,loudnorm=I=-30[n];[a][n]amix=inputs=2:duration=first:normalize=0`] : [];
          const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', mp3, ...mix, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-fflags', '+bitexact', '-flags:a', '+bitexact', join(dir, file)]);
          if (r.status !== 0) throw new Error(String(r.stderr));
          rmSync(mp3);
        }
        rows.push({ file, speaker: VOICES[v], reference: text, hypothesis: before.get(file)?.hypothesis ?? '', status: before.get(file)?.status ?? '', source: 'synthetic', noise: noisy ? 'yes' : 'no' });
      } catch (e) {
        console.error(`${file} ${VOICES[v]}: ${e.message}`);
      }
    }
  }
}));
rows.sort((a, b) => a.file.localeCompare(b.file));
writeFileSync(csv, toCsv(rows));
console.log(`${rows.length} recordings, ${new Set(rows.map((r) => r.speaker)).size} voices`);
