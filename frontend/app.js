const TARGET_SR = 16000; // must match backend AUDIO_SAMPLE_RATE
const FRAME_MS = 20;

const els = {
  call: document.getElementById('callBtn'),
  hang: document.getElementById('hangBtn'),
  mode: document.getElementById('modeSel'),
  client: document.getElementById('clientSel'),
  status: document.getElementById('status'),
  speaking: document.getElementById('speaking'),
  partial: document.getElementById('partial'),
  log: document.getElementById('log'),
};

/* ---------- client list (optional — links a call to a business) ---------- */

async function loadClients() {
  try {
    const res = await fetch('/api/clients');
    if (!res.ok) return; // e.g. DB not connected — demo still works without a client
    const clients = await res.json();
    for (const c of clients) {
      const opt = document.createElement('option');
      opt.value = c._id;
      opt.textContent = c.businessName;
      els.client.appendChild(opt);
    }
  } catch {
    // network hiccup — leave the "none" option in place
  }
}
loadClients();

let ws = null;
let audioCtx = null;
let micStream = null;
let workletNode = null;
let sourceNode = null;
let playCursor = 0; // next scheduled playback time in audioCtx time
let resampleRemainder = new Float32Array(0);

function setStatus(s, cls = '') {
  els.status.textContent = s;
  els.status.className = cls;
}

function logLine(who, text) {
  const div = document.createElement('div');
  div.className = `line ${who}`;
  div.textContent = `${who === 'agent' ? '🤖' : who === 'caller' ? '🧑' : 'ℹ️'} ${text}`;
  els.log.prepend(div);
}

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
  for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 0x8000;

  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  const now = audioCtx.currentTime;
  if (playCursor < now + 0.05) playCursor = now + 0.05; // small jitter buffer
  src.start(playCursor);
  playCursor += buffer.duration;
}

/* ---------- connection ---------- */

async function startCall() {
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

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const clientId = els.client.value;
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  ws = new WebSocket(`${proto}://${location.host}/call/connect${qs}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'mode', value: els.mode.value }));
    ws.send(JSON.stringify({ type: 'start' }));
    wireMic();
    setStatus('connected', 'ok');
    els.hang.disabled = false;
    logLine('info', `call started in ${els.mode.value} mode — use headphones`);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) return playPcm16(ev.data);
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleEvent(msg);
  };

  ws.onclose = () => endCall(true);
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
    ws.send(floatTo16kPCM(merged, inRate));
  };

  sourceNode.connect(workletNode);
  // keep the node alive without routing mic to speakers (that'd be a feedback loop)
  workletNode.connect(audioCtx.destination);
}

function handleEvent(msg) {
  switch (msg.type) {
    case 'ready':
      logLine('info', `ready · callId ${msg.callId.slice(0, 8)} · ${msg.sampleRate} Hz`);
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
      els.speaking.hidden = !msg.value;
      break;
    case 'interrupted':
      playCursor = 0;
      logLine('info', `agent interrupted (${msg.reason})`);
      break;
    case 'call_should_end':
      logLine('info', `call ending: ${msg.reason}`);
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
  els.call.disabled = false;
  els.hang.disabled = true;
  els.speaking.hidden = true;
  setStatus(fromServer ? 'call ended' : 'hung up');
}

els.call.addEventListener('click', startCall);
els.hang.addEventListener('click', () => endCall(false));
