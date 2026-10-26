const TARGET_SR = 16000; // must match backend AUDIO_SAMPLE_RATE
const FRAME_MS = 20;
const BAR_COUNT = 28;

const API_KEY_STORAGE = 'voicedesk_call_api_key';

const els = {
  call: document.getElementById('callBtn'),
  hang: document.getElementById('hangBtn'),
  mode: document.getElementById('modeSel'),
  apiKey: document.getElementById('apiKeyInput'),
  status: document.getElementById('status'),
  speaking: document.getElementById('speaking'),
  partial: document.getElementById('partial'),
  log: document.getElementById('log'),
  waveform: document.getElementById('waveform'),
  logEmpty: document.getElementById('logEmpty'),
  callMeta: document.getElementById('callMeta'),
  metaRate: document.getElementById('metaRate'),
  metaId: document.getElementById('metaId'),
};

let ws = null;
let audioCtx = null;
let micStream = null;
let workletNode = null;
let sourceNode = null;
let playCursor = 0; // next scheduled playback time in audioCtx time
let resampleRemainder = new Float32Array(0);
let agentSpeaking = false;

function setStatus(s, cls = '') {
  els.status.textContent = s;
  els.status.className = `status-pill ${cls}`;
}

function logLine(who, text) {
  const div = document.createElement('div');
  div.className = `entry ${who}`;
  const dot = document.createElement('span');
  dot.className = 'dot';
  const label = document.createElement('span');
  label.className = 'who';
  label.textContent = who === 'agent' ? 'agent' : who === 'caller' ? 'you' : '';
  const body = document.createElement('span');
  body.textContent = text;
  div.append(dot, label, body);
  els.log.prepend(div);
  els.logEmpty.hidden = true;
}

/* ---------- API key (identifies which business this call belongs to) ---------- */

els.apiKey.value = localStorage.getItem(API_KEY_STORAGE) || '';
els.call.disabled = !els.apiKey.value.trim();
els.apiKey.addEventListener('input', () => {
  const key = els.apiKey.value.trim();
  els.call.disabled = !key;
  if (key) localStorage.setItem(API_KEY_STORAGE, key);
  else localStorage.removeItem(API_KEY_STORAGE);
});

// On the public demo the server hands out the demo business's key, so visitors can press Call straight away.
if (!els.apiKey.value.trim()) {
  fetch('/demo-config')
    .then((res) => (res.ok ? res.json() : null))
    .then((demo) => {
      if (demo?.apiKey && !els.apiKey.value.trim()) {
        els.apiKey.value = demo.apiKey;
        els.call.disabled = false;
      }
    })
    .catch(() => {});
}

/* ---------- live waveform: reflects real mic / playback amplitude ---------- */

const bars = [];
const barWeights = [];
for (let i = 0; i < BAR_COUNT; i++) {
  const bar = document.createElement('div');
  bar.className = 'bar';
  els.waveform.appendChild(bar);
  bars.push(bar);
  barWeights.push(0.45 + Math.random() * 0.55);
}

let micLevel = 0;
let playLevel = 0;

function rms(float32) {
  let sum = 0;
  for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i];
  return Math.sqrt(sum / float32.length);
}

(function tick(t) {
  micLevel *= 0.86;
  playLevel *= 0.86;
  const active = agentSpeaking ? playLevel : micLevel;
  els.waveform.className = 'waveform' + (active > 0.01 ? (agentSpeaking ? ' signal' : ' wire') : '');
  for (let i = 0; i < BAR_COUNT; i++) {
    const wobble = 0.75 + 0.25 * Math.sin(t / 240 + i * 0.7);
    const h = 6 + Math.min(1, active * 5.5) * 80 * barWeights[i] * wobble;
    bars[i].style.height = `${h}px`;
  }
  requestAnimationFrame(tick);
})(0);

/* ---------- outbound: mic -> 16k PCM16 ---------- */

function floatTo16kPCM(float32, inRate) {
  // prepend leftover samples from the previous frame
  const merged = new Float32Array(resampleRemainder.length + float32.length);
  merged.set(resampleRemainder, 0);
  merged.set(float32, resampleRemainder.length);

  const ratio = inRate / TARGET_SR;
  const outLen = Math.floor(merged.length / ratio);
  const pcm = new DataView(new ArrayBuffer(outLen * 2));

  let pos = 0;
  for (let i = 0; i < outLen; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const frac = idx - i0;
    const s = (merged[i0] || 0) * (1 - frac) + (merged[i0 + 1] || 0) * frac;
    const clamped = Math.max(-1, Math.min(1, s));
    pcm.setInt16(pos, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    pos += 2;
  }
  const consumed = Math.floor(outLen * ratio);
  resampleRemainder = merged.slice(consumed);
  return pcm.buffer;
}

/* ---------- inbound: 16k PCM16 -> playback ---------- */

function playPcm16(arrayBuf) {
  if (!audioCtx) return;
  const view = new DataView(arrayBuf);
  const n = arrayBuf.byteLength / 2;
  const buffer = audioCtx.createBuffer(1, n, TARGET_SR);
  const ch = buffer.getChannelData(0);
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const s = view.getInt16(i * 2, true) / 0x8000;
    ch[i] = s;
    sumSq += s * s;
  }
  playLevel = Math.sqrt(sumSq / n);

  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  const now = audioCtx.currentTime;
  if (playCursor < now + 0.05) playCursor = now + 0.05; // small jitter buffer
  src.start(playCursor);
  playCursor += buffer.duration;
}

/* ---------- connection ---------- */

let gotReady = false;

async function startCall() {
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) return;

  els.call.disabled = true;
  setStatus('requesting mic…');
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    setStatus('mic denied', 'err');
    els.call.disabled = false;
    return;
  }

  audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule('recorder-worklet.js');
  playCursor = 0;
  resampleRemainder = new Float32Array(0);
  gotReady = false;

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // Query param, not a WS subprotocol header — a browser WebSocket client
  // can't set arbitrary headers on the handshake at all, and a subprotocol
  // needs the server to echo it back correctly or some browsers refuse the
  // connection. A query param works identically here and in curl/node tests.
  ws = new WebSocket(`${proto}://${location.host}/call/connect?apiKey=${encodeURIComponent(apiKey)}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'mode', value: els.mode.value }));
    ws.send(JSON.stringify({ type: 'start' }));
    wireMic();
    setStatus('connected', 'ok');
    els.hang.disabled = false;
    const modeLabel = els.mode.value === 'agent' ? 'live agent' : 'echo test';
    logLine('info', `call started in ${modeLabel} mode`);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) return playPcm16(ev.data);
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleEvent(msg);
  };

  ws.onclose = () => {
    // The server rejects at the HTTP upgrade stage (bad key, rate limit) with
    // a real status code, but browsers don't expose that to JS for a
    // WebSocket — it just looks like an immediate close with no 'ready'.
    if (!gotReady) {
      logLine('info', 'connection rejected — check your API key, or try again shortly if you were rate limited');
      endCall(false);
      return;
    }
    endCall(true);
  };
  ws.onerror = () => setStatus('connection error', 'err');
}

function wireMic() {
  sourceNode = audioCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(audioCtx, 'recorder-processor');
  const inRate = audioCtx.sampleRate;
  let batch = [];
  let batchSamples = 0;
  const targetSamples = (inRate * FRAME_MS) / 1000;

  workletNode.port.onmessage = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    batch.push(e.data);
    batchSamples += e.data.length;
    if (batchSamples < targetSamples) return;
    const merged = new Float32Array(batchSamples);
    let o = 0;
    for (const b of batch) { merged.set(b, o); o += b.length; }
    batch = [];
    batchSamples = 0;
    micLevel = rms(merged);
    ws.send(floatTo16kPCM(merged, inRate));
  };

  sourceNode.connect(workletNode);
  // keep the node alive without routing mic to speakers (that'd be a feedback loop)
  workletNode.connect(audioCtx.destination);
}

function handleEvent(msg) {
  switch (msg.type) {
    case 'ready':
      gotReady = true;
      els.metaRate.textContent = `${msg.sampleRate} Hz`;
      els.metaId.textContent = `#${msg.callId.slice(0, 8)}`;
      els.callMeta.hidden = false;
      logLine('info', 'connected');
      break;
    case 'partial_transcript':
      els.partial.textContent = msg.text;
      break;
    case 'transcript':
      els.partial.textContent = '';
      logLine('caller', msg.text);
      break;
    case 'agent_text':
      logLine('agent', msg.text);
      break;
    case 'agent_speaking':
      agentSpeaking = msg.value;
      els.speaking.hidden = !msg.value;
      break;
    case 'interrupted':
      playCursor = 0;
      logLine('info', `interrupted — ${msg.reason}`);
      break;
    case 'call_should_end':
      logLine('info', `call ending: ${msg.reason}`);
      endCall(false);
      break;
    case 'booking_confirmed':
      logLine('info', `booking confirmed for ${msg.booking?.customerName || 'caller'}`);
      break;
    default:
      break;
  }
}

function endCall(fromServer = false) {
  try { workletNode?.port && (workletNode.port.onmessage = null); } catch {}
  try { sourceNode?.disconnect(); } catch {}
  try { workletNode?.disconnect(); } catch {}
  micStream?.getTracks().forEach((t) => t.stop());
  if (audioCtx && audioCtx.state !== 'closed') audioCtx.close();
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  ws = null; audioCtx = null; micStream = null; workletNode = null; sourceNode = null;
  agentSpeaking = false;
  micLevel = 0;
  playLevel = 0;
  els.callMeta.hidden = true;
  els.call.disabled = !els.apiKey.value.trim();
  els.hang.disabled = true;
  els.speaking.hidden = true;
  els.partial.textContent = '';
  setStatus(fromServer ? 'call ended' : 'hung up');
}

els.call.addEventListener('click', startCall);
els.hang.addEventListener('click', () => endCall(false));
