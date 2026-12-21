/**
 * One call: mic -> 16 kHz PCM16 frames over the WebSocket, server events back.
 * The API key (if any) goes in the first message, never the URL.
 * Echo mode plays the server's PCM back; agent replies arrive as text (plus an MP3 per sentence
 * when the server has a voice) and are spoken by voice.ts.
 */
import * as voice from './voice';

const TARGET_SR = 16000; // must match backend AUDIO_SAMPLE_RATE
const FRAME_MS = 20;
const WAKE_HINT_MS = 3000;

export type ServerEvent = { type: string; [k: string]: any };
export interface CallOptions {
  apiKey: string;
  /** Demo calls: the visitor's profile token, the shop picked and their price edits. */
  demo?: { lead: string | null; shop: string; products: unknown[] };
  mode: 'agent' | 'echo';
  language: 'auto' | 'hi' | 'en' | 'hinglish';
  onEvent: (e: ServerEvent) => void;
  onStatus: (s: CallStatus, detail?: string) => void;
  onLevel: (mic: number, agent: number) => void;
}
export type CallStatus = 'mic' | 'mic_denied' | 'no_mic' | 'connecting' | 'waking' | 'live' | 'rejected' | 'ended' | 'error';

function rms(f: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
  return Math.sqrt(sum / (f.length || 1));
}

export class Call {
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private remainder = new Float32Array(0);
  private playCursor = 0;
  private gotReady = false;
  private rejection: ServerEvent | null = null;
  private ended = false;

  constructor(private o: CallOptions) {}

  async start() {
    voice.unlock(); // inside the click: browsers only allow speech after a user gesture
    this.o.onStatus('mic');
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      // No microphone (blocked or none): an agent call still works with typed lines.
      if (this.o.mode !== 'agent') {
        this.o.onStatus('mic_denied');
        return;
      }
      this.mic = null;
    }
    this.ctx = new AudioContext();
    if (this.mic) await this.ctx.audioWorklet.addModule('/recorder-worklet.js');

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    this.o.onStatus('connecting');
    const wake = setTimeout(() => this.o.onStatus('waking'), WAKE_HINT_MS);
    const ws = (this.ws = new WebSocket(`${proto}://${location.host}/call/connect`));
    ws.binaryType = 'arraybuffer';
    voice.setSender((m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m)));

    ws.onopen = () => {
      clearTimeout(wake);
      const key = this.o.apiKey.trim();
      ws.send(JSON.stringify(key ? { type: 'auth', apiKey: key } : { type: 'auth', demo: true, ...(this.o.demo || {}) }));
      ws.send(JSON.stringify({ type: 'voice', value: 'browser', hindiVoice: voice.supported && voice.hasHindiVoice(), serverAudio: true }));
      ws.send(JSON.stringify({ type: 'language', value: this.o.language }));
      ws.send(JSON.stringify({ type: 'mode', value: this.o.mode }));
      ws.send(JSON.stringify({ type: 'start' }));
      this.wireMic();
      this.o.onStatus(this.mic ? 'live' : 'no_mic');
    };
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) return this.play(ev.data);
      let msg: ServerEvent;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'ready') this.gotReady = true;
      if (msg.type === 'error') this.rejection = msg;
      this.handle(msg);
      this.o.onEvent(msg);
    };
    ws.onclose = () => {
      clearTimeout(wake);
      if (!this.gotReady) {
        const r = this.rejection;
        // The server names the limit; with no reason at all the connection itself failed.
        this.o.onStatus('rejected', r?.limit || (this.o.apiKey && r?.code === 401 ? 'bad_key' : r?.reason || 'no_connection'));
      }
      this.stop(false);
    };
    ws.onerror = () => {
      clearTimeout(wake);
      this.o.onStatus('error');
    };
  }

  /** A line typed instead of spoken; the server treats it like a transcript. */
  say(text: string) {
    this.send({ type: 'text', text });
  }

  /** A control message during the call (e.g. new prices). */
  send(msg: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private handle(msg: ServerEvent) {
    switch (msg.type) {
      case 'agent_sentence':
        voice.speak(msg as any);
        break;
      case 'agent_audio':
        voice.audio(msg as any);
        break;
      case 'agent_text':
        if (msg.final && msg.id) voice.replyComplete(msg.id);
        break;
      case 'interrupted':
        this.playCursor = 0;
        voice.cancel();
        break;
      case 'call_should_end':
        // Let the last sentence be spoken; the server closes the socket shortly.
        break;
    }
  }

  private wireMic() {
    if (!this.ctx || !this.mic) return;
    const ctx = this.ctx;
    this.src = ctx.createMediaStreamSource(this.mic);
    this.node = new AudioWorkletNode(ctx, 'recorder-processor');
    const inRate = ctx.sampleRate;
    const target = (inRate * FRAME_MS) / 1000;
    let batch: Float32Array[] = [];
    let n = 0;
    this.node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      batch.push(e.data);
      n += e.data.length;
      if (n < target) return;
      const merged = new Float32Array(n);
      let o = 0;
      for (const b of batch) {
        merged.set(b, o);
        o += b.length;
      }
      batch = [];
      n = 0;
      this.o.onLevel(rms(merged), 0);
      ws.send(this.toPcm16(merged, inRate));
    };
    this.src.connect(this.node);
    // Keeps the node running without routing the mic to the speakers.
    this.node.connect(ctx.destination);
  }

  private toPcm16(f: Float32Array, inRate: number): ArrayBuffer {
    const merged = new Float32Array(this.remainder.length + f.length);
    merged.set(this.remainder, 0);
    merged.set(f, this.remainder.length);
    const ratio = inRate / TARGET_SR;
    const outLen = Math.floor(merged.length / ratio);
    const view = new DataView(new ArrayBuffer(outLen * 2));
    for (let i = 0; i < outLen; i++) {
      const idx = i * ratio;
      const i0 = Math.floor(idx);
      const frac = idx - i0;
      const s = Math.max(-1, Math.min(1, (merged[i0] || 0) * (1 - frac) + (merged[i0 + 1] || 0) * frac));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    this.remainder = merged.slice(Math.floor(outLen * ratio));
    return view.buffer;
  }

  /** Echo mode: the server sends the caller's own audio back. */
  private play(buf: ArrayBuffer) {
    const ctx = this.ctx;
    if (!ctx) return;
    const view = new DataView(buf);
    const n = buf.byteLength / 2;
    const ab = ctx.createBuffer(1, n, TARGET_SR);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 0x8000;
    this.o.onLevel(0, rms(ch));
    const s = ctx.createBufferSource();
    s.buffer = ab;
    s.connect(ctx.destination);
    if (this.playCursor < ctx.currentTime + 0.05) this.playCursor = ctx.currentTime + 0.05;
    s.start(this.playCursor);
    this.playCursor += ab.duration;
  }

  stop(byUser = true) {
    if (this.ended) return;
    this.ended = true;
    voice.cancel();
    try {
      if (this.node) this.node.port.onmessage = null;
      this.src?.disconnect();
      this.node?.disconnect();
    } catch {
      /* already gone */
    }
    this.mic?.getTracks().forEach((t) => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
    this.ws = null;
    if (this.gotReady || byUser) this.o.onStatus('ended', byUser ? 'hung_up' : 'server');
  }
}
