import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';

/** Deterministic offline STT: each endUtterance() emits the next scripted transcript. */
export class ScriptedStt extends EventEmitter {
  constructor(script = []) {
    super();
    this.script = [...script];
    this.frames = 0;
  }
  say(text) {
    this.script.push(text);
  }
  pushAudio() {
    this.frames++;
  }
  endUtterance() {
    const text = this.script.shift();
    this.frames = 0;
    if (text != null) queueMicrotask(() => this.emit('final', { text }));
  }
  async close() {}
}

/** Offline TTS: yields `chunks` 20 ms PCM chunks, optionally waiting `delayMs` between them. */
export class MockTts {
  constructor({ chunks = 3, delayMs = 0, failFirst = false } = {}) {
    Object.assign(this, { chunks, delayMs, failFirst });
    this.calls = [];
  }
  async *synthesize(text, { signal } = {}) {
    this.calls.push(text);
    if (this.failFirst) throw new Error('tts down');
    for (let i = 0; i < this.chunks; i++) {
      if (signal?.aborted) return;
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      if (signal?.aborted) return;
      yield Buffer.alloc(640);
    }
  }
  async close() {}
}

/** Offline LLM. `reply` may be a string or (text) => string; `fail` throws. */
export class MockLlm {
  constructor({ reply = 'Happy to help with that.', fail = false, delayMs = 0 } = {}) {
    Object.assign(this, { reply, fail, delayMs });
    this.calls = [];
  }
  async respond(text) {
    this.calls.push(text);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.fail) throw new Error('llm down');
    return typeof this.reply === 'function' ? this.reply(text) : this.reply;
  }
}

/** In-memory stand-in for a ws WebSocket, for driving CallHandler without a network. */
export class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.sent = [];
  }
  send(data, opts) {
    this.sent.push(opts?.binary ? { binary: true, bytes: data.length } : JSON.parse(data));
  }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
  events(type) {
    return this.sent.filter((m) => !m.binary && (!type || m.type === type));
  }
}

export const DEMO_FAQ = [
  { question: 'What are your opening hours?', answer: 'We are open Monday to Friday, 9 AM to 6 PM.' },
  { question: 'Where are you located?', answer: 'We are at 12 MG Road, Indore, next to the City Mall.' },
  { question: 'How much is a consultation?', answer: 'A general consultation is 500 rupees.' },
  { question: 'Do you take walk-ins?', answer: 'Yes, but booking an appointment avoids waiting.' },
];

export function makeClientConfig(overrides = {}) {
  return {
    greeting: 'Hi, thanks for calling Demo Clinic.',
    voicePersona: 'friendly',
    language: 'en',
    timezone: 'Asia/Kolkata',
    businessHours: { open: '09:00', close: '18:00', days: [1, 2, 3, 4, 5] },
    slotDurationMinutes: 30,
    faqKnowledgeBase: DEMO_FAQ,
    escalationKeywords: ['emergency', 'human', 'representative', 'manager'],
    ...overrides,
  };
}

export function makeClient(overrides = {}) {
  return { _id: new mongoose.Types.ObjectId(), businessName: 'Demo Clinic', config: makeClientConfig(overrides) };
}

/** PCM16 frame of `ms` duration at 16 kHz; `amp` 0 = silence. */
export function pcmFrame(ms = 20, amp = 0.2, sampleRate = 16000) {
  const n = Math.round((sampleRate * ms) / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(amp * 32767 * Math.sin(i / 3)), i * 2);
  return buf;
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await tick(5);
  }
  throw new Error('waitFor timeout');
}
