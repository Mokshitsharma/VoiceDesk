#!/usr/bin/env node
/**
 * Sends a WAV file (or 1 s of silence) through the real GroqWhisperSttProvider and prints
 * what it returns. Each request is billed as at least 10 s of Whisper audio.
 *   node scripts/whisper-check.mjs [file.wav] [hi|en|hinglish]
 */
import fs from 'node:fs';
const { GroqWhisperSttProvider } = await import('../src/services/stt/GroqWhisperSttProvider.js');
const { prewarmGroq } = await import('../src/services/groq/client.js');
const [, , file, lang] = process.argv;
let pcm = Buffer.alloc(32000, 0);
if (file) {
  const b = fs.readFileSync(file);
  pcm = b.toString('ascii', 0, 4) === 'RIFF' ? b.subarray(44) : b;
}
console.log('prewarm', await prewarmGroq(), 'ms');
const stt = new GroqWhisperSttProvider({ language: lang || null });
stt.on('final', (f) => console.log('final', JSON.stringify(f)));
stt.on('error', (e) => console.log('error', e.code, e.message));
stt.pushAudio(Buffer.from(pcm.map((v, i) => (file ? v : (i % 2 ? 0 : (i % 64) - 32)))));
stt.endUtterance();
await stt.close();
console.log('done');
