import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { DEMO_CLIENT, DEMO_PRODUCTS } from '../../src/demo/seedData.js';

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
    queueMicrotask(() => (text != null ? this.emit('final', { text }) : this.emit('skip', { reason: 'empty' })));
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

/**
 * Offline LLM with the providers' complete(messages, opts) shape. `reply` may be a string or
 * (callerText, messages, opts) => string; `fail` throws. `calls` records the caller text.
 */
export class MockLlm {
  constructor({ reply = null, fail = false, delayMs = 0 } = {}) {
    Object.assign(this, { reply, fail, delayMs });
    this.calls = [];
  }
  async complete(messages, opts = {}) {
    const last = messages.at(-1)?.content ?? '';
    const text = last.replace(/^Caller said: "/, '').replace(/"$/, '');
    this.calls.push(text);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.fail) throw new Error('llm down');
    if (typeof this.reply === 'function') return this.reply(text, messages, opts);
    if (this.reply != null) return this.reply;
    // Default: echo the decided price the system prompt allows, like a well-behaved model.
    const m = messages[0].content.match(/ONLY price you may say is (₹[\d.]+ per \S+)/);
    return m ? `Theek hai bhai, ${m[1]}.` : 'Bataiye, kaunsa maal chahiye?';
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

export { DEMO_PRODUCTS };

export function makeClientConfig(overrides = {}) {
  return structuredClone({
    ...DEMO_CLIENT.config,
    greeting: 'Namaste, Demo Traders. Kya maal chahiye?',
    ...overrides,
  });
}

export function makeClient(overrides = {}) {
  return { _id: new mongoose.Types.ObjectId(), businessName: 'Demo Traders', config: makeClientConfig(overrides) };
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

/**
 * Offline streaming LLM: stream() yields `chunks` (or chunks(messages)) one by one, `delayMs`
 * apart, and records whether it was aborted. complete() joins the same chunks.
 */
export class MockStreamLlm {
  constructor({ chunks, delayMs = 0 } = {}) {
    Object.assign(this, { chunks, delayMs });
    this.aborted = false;
    this.streams = 0;
  }
  #parts(messages) {
    if (typeof this.chunks === 'function') return this.chunks(messages);
    if (this.chunks) return this.chunks;
    const m = messages[0].content.match(/ONLY price you may say is (₹[\d.]+ per [^\s,.]+)/);
    return m ? ['Theek hai ', `bhai, ${m[1]}.`, ' Aur kuch?'] : ['Bataiye.'];
  }
  async complete(messages) {
    return this.#parts(messages).join('');
  }
  async *stream(messages, { signal, onUsage } = {}) {
    this.streams++;
    for (const c of this.#parts(messages)) {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      if (signal?.aborted) {
        this.aborted = true;
        return;
      }
      yield c;
    }
    onUsage?.({ prompt: 300, completion: 20, reasoning: 0, total: 320, firstTokenMs: 1, model: 'mock' });
  }
}
