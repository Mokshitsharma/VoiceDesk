#!/usr/bin/env node
/**
 * The MUCS 2021 Hindi-English test set (openslr.org/104, CC BY-SA 4.0): download, and the choice of clips.
 *   node eval/mucs/data.mjs download          443 MB into eval/recordings/mucs/ (git ignores it), checked by SHA-256
 *   node eval/mucs/data.mjs select            writes eval/mucs/clips.json again; the same seed gives the same clips
 *
 * The audio is never committed. clips.json holds only clip ids.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rng } from '../lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DIR = process.env.MUCS_DIR || join(HERE, '..', 'recordings', 'mucs');
const URLS = ['https://www.openslr.org/resources/104/Hindi-English_test.tar.gz', 'https://openslr.elda.org/resources/104/Hindi-English_test.tar.gz'];
const SHA256 = '93e358b3bf8233a897fcd353c1f4f98fdda6b8c01b7eed17a70c7dd26e984b37';
export const CLIPS = join(HERE, 'clips.json');

export const SELECT_SEED = 104;
const DEV_SPEAKERS = 8;
const DEV_CLIPS = 100;
const FINAL_CLIPS = 300;

/**
 * Number words that make a clip a "number clip" for the choice only. Fixed before any transcription and kept apart
 * from the scoring rules, so tuning those cannot change which clips are used. Left out because they are
 * mostly not numbers here: एक ("a"), one, and ordinals (पहले is "before").
 */
const NUMBER_WORDS = new Set(
  ('शून्य ज़ीरो जीरो दो तीन चार पांच पाँच छह छः छे सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह पन्द्रह सोलह सत्रह अठारह अट्ठारह उन्नीस बीस ' +
    'इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस ' +
    'पैंतालीस पचास पचपन साठ पैंसठ सत्तर पचहत्तर अस्सी पचासी नब्बे पंचानवे सौ हज़ार हजार लाख करोड़ डेढ़ ढाई साढ़े टू थ्री फोर फाइव सिक्स सेवन एट नाइन टेन ' +
    'zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen ' +
    'twenty thirty forty fifty sixty seventy eighty ninety hundred thousand').split(' ').map((w) => w.normalize('NFC')),
);
const isNumberClip = (text) => /[0-9०-९]/.test(text) || text.normalize('NFC').split(/\s+/).some((w) => NUMBER_WORDS.has(w));

/** Every clip: id -> { id, speaker, recording, start, end, reference }. */
export function loadCorpus(dir = DIR) {
  const file = (f) => join(dir, 'test', 'transcripts', f);
  if (!existsSync(file('text'))) throw new Error(`No data in ${dir}. Run: node eval/mucs/data.mjs download`);
  const rows = (f) => readFileSync(file(f), 'utf8').split('\n').filter(Boolean).map((l) => l.trim().split(/\s+/));
  const text = new Map(rows('text').map(([id, ...w]) => [id, w.join(' ')]));
  const speaker = new Map(rows('utt2spk'));
  return new Map(rows('segments').map(([id, recording, start, end]) => [id, { id, speaker: speaker.get(id), recording, start: +start, end: +end, reference: text.get(id) }]));
}

/** The clip's samples: mono 16-bit 16 kHz, cut out of the long recording without reading all of it. */
export function clipPcm({ recording, start, end }, shift = 0, dir = DIR) {
  const at = Math.max(0, start + shift);
  const fd = openSync(join(dir, 'test', `${recording}.wav`), 'r');
  try {
    const head = Buffer.alloc(4096);
    readSync(fd, head, 0, head.length, 0);
    const fmt = head.indexOf('fmt ') + 8;
    const data = head.indexOf('data') + 8;
    if (fmt < 8 || data < 8 || head.readUInt16LE(fmt + 2) !== 1 || head.readUInt32LE(fmt + 4) !== 16000 || head.readUInt16LE(fmt + 14) !== 16) throw new Error(`${recording}: not mono 16-bit 16 kHz`);
    const pcm = Buffer.alloc(Math.round((end + shift - at) * 16000) * 2);
    const n = readSync(fd, pcm, 0, pcm.length, data + Math.round(at * 16000) * 2);
    return pcm.subarray(0, n - (n % 2));
  } finally {
    closeSync(fd);
  }
}

/**
 * Some recordings have every published clip time off by about a second, so the words of one clip are in
 * the audio of the next. Clip borders should fall in pauses: for each shift from -5 to +5 s, count the borders
 * with a pause within 0.3 s. A recording is shifted only when that is clear: at least MIN_FIT of its borders fit
 * after the shift, and MIN_GAIN more than before. This looks at loudness only, never at a transcript or a score,
 * and it was fixed before any final clip was transcribed.
 */
const MIN_FIT = 0.8;
const MIN_GAIN = 0.2;
export function timing(clips, dir = DIR) {
  const wav = readFileSync(join(dir, 'test', `${clips[0].recording}.wav`));
  const from = wav.indexOf('data') + 8;
  const FRAME = 1600; // 0.1 s
  const energy = [];
  for (let f = 0; from + (f + 1) * FRAME * 2 <= wav.length; f++) {
    let sum = 0;
    for (let i = 0; i < FRAME; i += 8) sum += wav.readInt16LE(from + (f * FRAME + i) * 2) ** 2;
    energy.push(Math.sqrt(sum / (FRAME / 8)));
  }
  const limit = [...energy].sort((a, b) => a - b)[energy.length >> 1] * 0.25;
  const quiet = energy.map((e) => e < limit);
  const borders = [...new Set(clips.flatMap((c) => [c.start, c.end]))];
  const fit = (shift) => {
    let hit = 0;
    let n = 0;
    for (const b of borders) {
      const i = Math.round((b + shift) * 10);
      if (i < 3 || i >= quiet.length - 4) continue;
      n++;
      for (let j = i - 3; j < i + 3; j++) if (quiet[j] && quiet[j + 1]) {
        hit++;
        break;
      }
    }
    return n ? hit / n : 0;
  };
  const published = fit(0);
  let best = { shift: 0, fit: published };
  for (let k = -10; k <= 10; k++) if (fit(k / 2) > best.fit) best = { shift: k / 2, fit: fit(k / 2) };
  const use = best.fit >= MIN_FIT && best.fit - published >= MIN_GAIN;
  return { shift: use ? best.shift : 0, fitPublished: +published.toFixed(2), fit: +(use ? best.fit : published).toFixed(2) };
}

/** Dev and final have different speakers. Every number clip is used; the rest is filled in turn from each speaker. */
export function selectClips(corpus) {
  const r = rng(SELECT_SEED);
  const shuffle = (xs) => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const all = [...corpus.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const speakers = shuffle([...new Set(all.map((c) => c.speaker))].sort());
  const pick = (who, size) => {
    const mine = all.filter((c) => who.includes(c.speaker));
    const chosen = shuffle(mine.filter((c) => isNumberClip(c.reference))).slice(0, size);
    const numberClips = chosen.length;
    const count = (s) => chosen.filter((c) => c.speaker === s).length;
    const rest = new Map(who.map((s) => [s, shuffle(mine.filter((c) => c.speaker === s && !isNumberClip(c.reference)))]));
    while (chosen.length < size) {
      const s = who.filter((x) => rest.get(x).length).sort((a, b) => count(a) - count(b))[0];
      chosen.push(rest.get(s).pop());
    }
    // One clip of each speaker in turn, so that any first part of the list is spread across speakers too.
    const bySpeaker = who.map((x) => shuffle(chosen.filter((c) => c.speaker === x).sort((a, b) => (a.id < b.id ? -1 : 1))));
    const ids = [];
    for (let i = 0; ids.length < size; i++) for (const cs of bySpeaker) if (cs[i]) ids.push(cs[i].id);
    return { speakers: who.length, numberClips, ids };
  };
  return { seed: SELECT_SEED, dev: pick(speakers.slice(0, DEV_SPEAKERS), DEV_CLIPS), final: pick(speakers.slice(DEV_SPEAKERS), FINAL_CLIPS) };
}

async function download() {
  mkdirSync(DIR, { recursive: true });
  const tar = join(DIR, 'Hindi-English_test.tar.gz');
  const hash = async () => {
    const h = createHash('sha256');
    for await (const b of createReadStream(tar)) h.update(b);
    return h.digest('hex');
  };
  if (!existsSync(tar) || (await hash()) !== SHA256) {
    const ok = URLS.some((url) => {
      try {
        execFileSync('curl', ['-fL', '--retry', '5', '-C', '-', '-o', tar, url], { stdio: 'inherit' });
        return true;
      } catch {
        return false; // next mirror
      }
    });
    if (!ok) throw new Error('Download failed from every mirror.');
    if ((await hash()) !== SHA256) throw new Error(`${tar} is not the expected file (SHA-256 differs). Delete it and try again.`);
  }
  execFileSync('tar', ['xzf', tar, '-C', DIR, '--no-same-owner'], { stdio: 'inherit' });
  console.log(`Ready: ${loadCorpus().size} clips in ${DIR}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'download') await download();
  else if (process.argv[2] === 'select') {
    const corpus = loadCorpus();
    const s = selectClips(corpus);
    s.timing = {};
    for (const id of [...s.dev.ids, ...s.final.ids]) {
      const { speaker } = corpus.get(id);
      s.timing[speaker] ??= timing([...corpus.values()].filter((c) => c.speaker === speaker));
    }
    writeFileSync(CLIPS, JSON.stringify(s, null, 1) + '\n');
    for (const k of ['dev', 'final']) console.log(k, s[k].ids.length, 'clips,', s[k].numberClips, 'with numbers,', s[k].speakers, 'speakers');
  } else {
    console.error('usage: node eval/mucs/data.mjs download|select');
    process.exit(1);
  }
}
