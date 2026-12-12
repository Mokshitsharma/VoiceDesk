#!/usr/bin/env node
/**
 * Live smoke test against Sarvam's real APIs. Prints raw responses and saves trimmed copies to
 * test/fixtures/sarvam/ so the unit tests run against the true wire formats.
 *
 *   node scripts/sarvam-smoke.mjs                       # synthesise the 3 test clips with TTS
 *   node scripts/sarvam-smoke.mjs --wav hi=a.wav --wav en=b.wav --wav hinglish=c.wav
 *   node scripts/sarvam-smoke.mjs --only stt,tts,llm,text
 *
 * Needs SARVAM_API_KEY (backend/.env). Cost: about ₹1 (3 short TTS clips, ~15 s of STT,
 * 3 small LLM calls, 3 short text calls).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '..', '.env') });

const KEY = process.env.SARVAM_API_KEY;
if (!KEY) {
  console.error('SARVAM_API_KEY is not set (backend/.env).');
  process.exit(1);
}
const BASE = 'https://api.sarvam.ai';
const WSS = 'wss://api.sarvam.ai';
const FIX = path.join(here, '..', 'test', 'fixtures', 'sarvam');
fs.mkdirSync(FIX, { recursive: true });

const args = process.argv.slice(2);
const wavArgs = {};
let only = new Set(['tts', 'stt', 'llm', 'text']);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--wav') {
    const [k, v] = args[++i].split('=');
    wavArgs[k] = v;
  } else if (args[i] === '--only') only = new Set(args[++i].split(','));
}

const CLIPS = {
  hi: { lang: 'hi-IN', speaker: 'ritu_hi_conversation', text: 'चावल का रेट क्या है? मुझे बीस बोरी चाहिए, बारह सौ पचास में दे दो।' },
  en: { lang: 'en-IN', speaker: 'simran_en_customer', text: 'What is your rate for basmati rice? I need twenty bags at twelve fifty each.' },
  hinglish: { lang: 'hi-IN', speaker: 'shubh_enhi_ads', text: 'Bhaiya chawal ka rate kya hai? Twenty bags chahiye, twelve fifty mein de do.' },
};

const save = (name, obj) => fs.writeFileSync(path.join(FIX, name), JSON.stringify(obj, null, 2) + '\n');
const trimB64 = (s, keep = 64) => (typeof s === 'string' && s.length > keep ? `${s.slice(0, keep)}…(${s.length} chars)` : s);
const hdr = { 'api-subscription-key': KEY, 'Content-Type': 'application/json' };

/** Reads a WAV header: format, channels, rate, bits, offset of the data chunk. */
function wavInfo(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  const info = { header: true };
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      info.format = buf.readUInt16LE(off + 8); // 1 = PCM
      info.channels = buf.readUInt16LE(off + 10);
      info.sampleRate = buf.readUInt32LE(off + 12);
      info.bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      info.dataOffset = off + 8;
      info.dataBytes = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  return info;
}

async function post(p, body) {
  const t0 = performance.now();
  const res = await fetch(BASE + p, { method: 'POST', headers: hdr, body: JSON.stringify(body) });
  const ms = Math.round(performance.now() - t0);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: res.status, ms, json };
}

// ---------- TTS ----------
async function ttsRest(clip) {
  const r = await post('/text-to-speech', {
    text: clip.text,
    language_code: clip.lang,
    model: 'bulbul:v4-flash',
    speaker: clip.speaker,
    speech_sample_rate: 16000,
  });
  const b64 = r.json.audios?.[0];
  const buf = b64 ? Buffer.from(b64, 'base64') : null;
  return { ...r, buf, info: buf ? wavInfo(buf) : null };
}

function ttsWs(clip) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const url = `${WSS}/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true`;
    const ws = new WebSocket(url, { headers: { 'api-subscription-key': KEY } });
    const msgs = [];
    const chunks = [];
    let firstAudioMs = null;
    const done = (why) => {
      try {
        ws.close();
      } catch {
        /* closed */
      }
      resolve({ why, msgs, chunks, firstAudioMs, totalMs: Math.round(performance.now() - t0) });
    };
    const timer = setTimeout(() => done('timeout'), 20000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'config', data: { language_code: clip.lang, speaker: clip.speaker, speech_sample_rate: 16000, output_audio_codec: 'linear16' } }));
      ws.send(JSON.stringify({ type: 'text', data: { text: clip.text } }));
      ws.send(JSON.stringify({ type: 'flush' }));
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'audio') {
        if (firstAudioMs == null) firstAudioMs = Math.round(performance.now() - t0);
        chunks.push(Buffer.from(m.data.audio, 'base64'));
        msgs.push({ ...m, data: { ...m.data, audio: trimB64(m.data.audio) } });
      } else {
        msgs.push(m);
        if (m.type === 'event' && m.data?.event_type === 'final') {
          clearTimeout(timer);
          done('final');
        }
        if (m.type === 'error') {
          clearTimeout(timer);
          done('error');
        }
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      msgs.push({ httpStatus: res.statusCode });
      done('http ' + res.statusCode);
    });
    ws.on('error', (e) => msgs.push({ wsError: e.message }));
  });
}

// ---------- STT ----------
function sttStream(pcm, { language = 'auto', mode = 'codemix', endpointing = 'manual' } = {}) {
  return new Promise((resolve) => {
    const q = new URLSearchParams({ language_code: language, model: 'saaras:v4', mode, endpointing, encoding: 'linear16', sample_rate: '16000' });
    const t0 = performance.now();
    const ws = new WebSocket(`${WSS}/speech-to-text-realtime/ws?${q}`, { headers: { 'api-subscription-key': KEY } });
    const events = [];
    let sentEndAt = null;
    let finalMs = null;
    const done = (why) => {
      try {
        ws.close();
      } catch {
        /* closed */
      }
      resolve({ why, events, finalAfterEndMs: finalMs });
    };
    const timer = setTimeout(() => done('timeout'), 30000);
    ws.on('open', async () => {
      const CH = 3200; // 100 ms of 16 kHz Int16
      if (endpointing === 'manual') ws.send(JSON.stringify({ event: 'speech_start' }));
      for (let off = 0; off < pcm.length; off += CH) {
        ws.send(JSON.stringify({ event: 'audio_input', audio: pcm.subarray(off, off + CH).toString('base64') }));
        await new Promise((r) => setTimeout(r, 100)); // real time
      }
      if (endpointing === 'manual') {
        ws.send(JSON.stringify({ event: 'speech_end' }));
      } else {
        // a second of silence so VAD can close the turn
        for (let i = 0; i < 12; i++) {
          ws.send(JSON.stringify({ event: 'audio_input', audio: Buffer.alloc(CH).toString('base64') }));
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      sentEndAt = performance.now();
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      events.push({ atMs: Math.round(performance.now() - t0), ...m });
      if (m.event === 'transcript.final') {
        finalMs = sentEndAt ? Math.round(performance.now() - sentEndAt) : null;
        clearTimeout(timer);
        // ask for session.end so its billing fields are captured too
        ws.send(JSON.stringify({ event: 'end' }));
        setTimeout(() => done('final'), 1500);
      }
      if (m.event === 'error' && m.is_fatal) {
        clearTimeout(timer);
        done('fatal');
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      events.push({ httpStatus: res.statusCode });
      done('http ' + res.statusCode);
    });
    ws.on('close', (code, reason) => events.push({ close: code, reason: String(reason || '') }));
  });
}

// ---------- LLM ----------
async function chat(model, { stream = false, reasoning } = {}) {
  const body = {
    model,
    messages: [
      { role: 'system', content: 'You are a wholesale shopkeeper. Reply in one short Hinglish sentence. Say the price exactly as given.' },
      { role: 'user', content: 'Decision: counter at ₹1,280 per bag of rice. Buyer said: "1250 mein do na".' },
    ],
    max_tokens: 120,
    temperature: 0.4,
    ...(reasoning !== undefined ? { reasoning_effort: reasoning } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  const t0 = performance.now();
  const res = await fetch(`${BASE}/v2/chat/completions`, { method: 'POST', headers: hdr, body: JSON.stringify(body) });
  if (!stream) {
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ms: Math.round(performance.now() - t0), json };
  }
  const dec = new TextDecoder();
  let firstTokenMs = null;
  const chunks = [];
  let buf = '';
  for await (const part of res.body) {
    buf += dec.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        chunks.push('[DONE]');
        continue;
      }
      const j = JSON.parse(data);
      if (firstTokenMs == null && j.choices?.[0]?.delta?.content) firstTokenMs = Math.round(performance.now() - t0);
      chunks.push(j);
    }
  }
  return { status: res.status, firstTokenMs, totalMs: Math.round(performance.now() - t0), chunks };
}

// ---------- run ----------
const report = {};
const pcmFor = {};

if (only.has('tts') || only.has('stt')) {
  console.log('\n=== TTS REST (bulbul:v4-flash, 16 kHz) ===');
  for (const [name, clip] of Object.entries(CLIPS)) {
    if (wavArgs[name]) {
      const buf = fs.readFileSync(wavArgs[name]);
      const info = wavInfo(buf);
      pcmFor[name] = info ? buf.subarray(info.dataOffset) : buf;
      console.log(name, 'using', wavArgs[name], info);
      continue;
    }
    const r = await ttsRest(clip);
    console.log(name, r.status, `${r.ms} ms`, r.info, r.status !== 200 ? r.json : '');
    if (r.buf) {
      pcmFor[name] = r.info ? r.buf.subarray(r.info.dataOffset, r.info.dataOffset + r.info.dataBytes) : r.buf;
      fs.writeFileSync(path.join(FIX, `clip-${name}.wav`), r.buf);
    }
    if (name === 'hi') save('tts-rest-response.json', { status: r.status, ...r.json, audios: (r.json.audios || []).map((a) => trimB64(a)), wav: r.info });
  }
}

if (only.has('tts')) {
  console.log('\n=== TTS WebSocket (linear16, 16 kHz) ===');
  const r = await ttsWs(CLIPS.hinglish);
  const all = Buffer.concat(r.chunks);
  const first = r.chunks[0];
  const info = {
    why: r.why,
    messages: r.msgs.length,
    audioMessages: r.chunks.length,
    firstAudioMs: r.firstAudioMs,
    totalMs: r.totalMs,
    firstChunkStartsWithRIFF: first ? first.toString('ascii', 0, 4) === 'RIFF' : null,
    firstChunkWav: first ? wavInfo(first) : null,
    totalBytes: all.length,
    secondsIf16kInt16: +(all.length / 32000).toFixed(2),
  };
  console.log(info);
  console.log('first 3 messages:', JSON.stringify(r.msgs.slice(0, 3), null, 1));
  console.log('last 2 messages:', JSON.stringify(r.msgs.slice(-2), null, 1));
  report.ttsWs = info;
  save('tts-ws-messages.json', { summary: info, messages: [...r.msgs.slice(0, 3), ...r.msgs.slice(-2)] });
}

if (only.has('stt')) {
  for (const [name, pcm] of Object.entries(pcmFor)) {
    for (const opts of [
      { language: 'auto', mode: 'codemix', endpointing: 'manual' },
      ...(name === 'hinglish' ? [{ language: 'auto', mode: 'transcribe', endpointing: 'vad' }] : []),
    ]) {
      console.log(`\n=== STT realtime: ${name} ${JSON.stringify(opts)} (${(pcm.length / 32000).toFixed(1)} s) ===`);
      const r = await sttStream(pcm, opts);
      for (const e of r.events) console.log(JSON.stringify(e));
      console.log('result:', r.why, 'final after end of audio:', r.finalAfterEndMs, 'ms');
      save(`stt-${name}-${opts.endpointing}.json`, { opts, finalAfterEndMs: r.finalAfterEndMs, events: r.events });
    }
  }
}

if (only.has('llm')) {
  console.log('\n=== LLM /v2/chat/completions ===');
  for (const [model, reasoning] of [
    ['sarvam-105b', null],
    ['sarvam-105b-conversations', undefined],
  ]) {
    const r = await chat(model, { reasoning });
    console.log(model, `reasoning_effort=${reasoning}`, r.status, `${r.ms} ms`, JSON.stringify(r.json.choices?.[0]?.message), JSON.stringify(r.json.usage), r.status !== 200 ? JSON.stringify(r.json) : '');
    save(`llm-${model}.json`, { request: { model, reasoning_effort: reasoning }, ms: r.ms, response: r.json });
  }
  const s = await chat('sarvam-105b', { stream: true, reasoning: null });
  console.log('stream sarvam-105b: status', s.status, 'first token', s.firstTokenMs, 'ms, total', s.totalMs, 'ms,', s.chunks.length, 'chunks');
  console.log('first chunks:', JSON.stringify(s.chunks.slice(0, 2)));
  console.log('last chunks:', JSON.stringify(s.chunks.slice(-2)));
  save('llm-stream-sarvam-105b.json', { firstTokenMs: s.firstTokenMs, totalMs: s.totalMs, first: s.chunks.slice(0, 3), last: s.chunks.slice(-3) });
}

if (only.has('text')) {
  console.log('\n=== Text APIs ===');
  const src = 'चावल का रेट क्या है? बारह सौ पचास में दे दो।';
  const tr = await post('/translate', { input: src, source_language_code: 'auto', target_language_code: 'en-IN', model: 'mayura:v1', mode: 'formal' });
  console.log('translate', tr.status, `${tr.ms} ms`, JSON.stringify(tr.json));
  const tl = await post('/transliterate', { input: src, source_language_code: 'hi-IN', target_language_code: 'en-IN' });
  console.log('transliterate', tl.status, `${tl.ms} ms`, JSON.stringify(tl.json));
  const lid = await post('/text-lid', { input: 'chawal ka rate kya hai bhaiya' });
  console.log('text-lid', lid.status, `${lid.ms} ms`, JSON.stringify(lid.json));
  save('text-apis.json', { translate: tr, transliterate: tl, lid });
}

console.log(`\nFixtures written to ${FIX}`);
