const TARGET_SR = 16000; // must match backend AUDIO_SAMPLE_RATE
const FRAME_MS = 20;
const BAR_COUNT = 28;

const API_KEY_STORAGE = 'voicedesk_call_api_key';
const WAKE_HINT_MS = 3000; // free hosting sleeps when idle; say so if the server is slow to answer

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
  demoInfo: document.getElementById('demoInfo'),
  limitBanner: document.getElementById('limitBanner'),
  timer: document.getElementById('timer'),
  dealCard: document.getElementById('dealCard'),
  dealProduct: document.getElementById('dealProduct'),
  dealPrice: document.getElementById('dealPrice'),
  dealAction: document.getElementById('dealAction'),
  voiceHi: document.getElementById('voiceHi'),
  voiceEn: document.getElementById('voiceEn'),
  voiceNote: document.getElementById('voiceNote'),
  metricsBody: document.getElementById('metricsBody'),
  creditModel: document.getElementById('creditModel'),
};
const voice = window.VoiceDesk.voice;

let demo = { enabled: false, limitReached: false };
let timerHandle = null;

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

/* ---------- the agent's voice: pick per language, warn when Hindi is missing ---------- */

function fillVoices() {
  voice.loadVoices();
  const fill = (sel, list, kind) => {
    const current = voice.voiceFor(kind);
    sel.innerHTML = '';
    if (!list.length) {
      const o = document.createElement('option');
      o.textContent = 'none in this browser';
      o.value = '';
      sel.append(o);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    for (const v of list) {
      const o = document.createElement('option');
      o.value = v.voiceURI;
      o.textContent = `${v.name} (${v.lang})`;
      if (current && v.voiceURI === current.voiceURI) o.selected = true;
      sel.append(o);
    }
  };
  fill(els.voiceHi, voice.hindiVoices(), 'hi');
  fill(els.voiceEn, voice.englishVoices(), 'en');
  if (!voice.supported) {
    els.voiceNote.textContent = 'This browser cannot speak (no speechSynthesis). You will see the replies as text only.';
  } else if (!voice.hasHindiVoice()) {
    els.voiceNote.textContent = 'This browser has no Hindi voice, so the agent will reply in Hinglish (Roman script) with an Indian English voice. Chrome or Edge have Hindi voices.';
  } else {
    els.voiceNote.textContent = '';
  }
}
if (voice.supported) {
  fillVoices();
  speechSynthesis.addEventListener?.('voiceschanged', fillVoices);
} else {
  fillVoices();
}
els.voiceHi.addEventListener('change', () => voice.setChoice('hi', els.voiceHi.value));
els.voiceEn.addEventListener('change', () => voice.setChoice('en', els.voiceEn.value));
let browserTalking = false; // speechSynthesis gives no audio levels: the waveform is animated instead
voice.onSpeaking = (on) => {
  browserTalking = on;
  agentSpeaking = on;
  els.speaking.hidden = !on;
};

function showMetrics(m) {
  const tr = document.createElement('tr');
  const cell = (v) => {
    const td = document.createElement('td');
    td.textContent = v == null ? '–' : String(v);
    return td;
  };
  tr.append(
    cell(`${m.intent}${m.interrupted ? ' (cut)' : ''}`),
    cell(m.stt_ms),
    cell(m.llm_first_token_ms),
    cell(m.first_sentence_ready_ms),
    cell(m.speech_start_ms),
    cell(m.total_ms),
  );
  els.metricsBody.prepend(tr);
}

/* ---------- who to call: the public demo, or your own business's key ---------- */

els.apiKey.value = localStorage.getItem(API_KEY_STORAGE) || '';
const ownKey = () => els.apiKey.value.trim();
const canCall = () => !!ownKey() || (demo.enabled && !demo.limitReached);
els.apiKey.addEventListener('input', () => {
  if (ownKey()) localStorage.setItem(API_KEY_STORAGE, ownKey());
  else localStorage.removeItem(API_KEY_STORAGE);
  els.call.disabled = !canCall();
});

function showLimit(message) {
  els.limitBanner.innerHTML = '';
  els.limitBanner.append(message);
  if (demo.videoUrl) {
    const a = document.createElement('a');
    a.href = demo.videoUrl;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = ' Watch the video instead.';
    els.limitBanner.append(a);
  }
  els.limitBanner.hidden = false;
}

async function loadDemoConfig() {
  const slow = setTimeout(() => (els.demoInfo.textContent = 'Waking up the server… free hosting sleeps when idle, this can take up to a minute.'), WAKE_HINT_MS);
  try {
    const res = await fetch('/demo-config');
    demo = res.ok ? await res.json() : demo;
  } catch {
    // offline: own key still works
  } finally {
    clearTimeout(slow);
  }
  if (demo.llmModel) els.creditModel.textContent = demo.llmModel;
  if (!demo.enabled) els.demoInfo.textContent = 'No public demo on this server. Use your own API key below.';
  else if (demo.limitReached) {
    els.demoInfo.textContent = `Calling ${demo.businessName}.`;
    showLimit('Demo limit reached for today.');
  } else {
    els.demoInfo.textContent = `Calling ${demo.businessName}. Calls last up to ${Math.round(demo.maxCallSeconds / 60)} min; about ${demo.minutesLeftToday} demo minutes left today.`;
  }
  els.call.disabled = !canCall();
}
loadDemoConfig();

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
  if (browserTalking) playLevel = Math.max(playLevel, 0.04 + 0.05 * Math.abs(Math.sin(t / 130)));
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

function startTimer(seconds) {
  clearInterval(timerHandle);
  if (!seconds) return;
  let left = seconds;
  els.timer.hidden = false;
  const show = () => (els.timer.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);
  show();
  timerHandle = setInterval(() => {
    left = Math.max(0, left - 1);
    show();
  }, 1000);
}

function showDeal(msg) {
  els.dealCard.hidden = false;
  els.dealCard.className = `deal-card ${msg.action}`;
  els.dealProduct.textContent = `${msg.product} · ${msg.qty} ${msg.unit}`;
  els.dealPrice.textContent = `₹${msg.price} / ${msg.unit}`;
  els.dealAction.textContent = msg.action.replace(/_/g, ' ');
}

async function startCall() {
  const apiKey = ownKey();
  if (!canCall()) return;

  els.call.disabled = true;
  voice.unlock(); // inside the click: browsers only allow speech after a user gesture
  els.metricsBody.innerHTML = '';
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
  // The API key goes in the first WebSocket message, never the URL (URLs end up in
  // proxy logs and history). The server closes the socket if auth isn't first.
  setStatus('connecting…');
  const wake = setTimeout(() => setStatus('waking up the server…'), WAKE_HINT_MS);
  ws = new WebSocket(`${proto}://${location.host}/call/connect`);
  ws.binaryType = 'arraybuffer';
  const sock = ws;
  voice.setSender((m) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(m)));
  let rejection = null;

  ws.onopen = () => {
    clearTimeout(wake);
    // Public demo: no key, the server picks the demo business and applies the demo caps.
    ws.send(JSON.stringify(apiKey ? { type: 'auth', apiKey } : { type: 'auth', demo: true }));
    // The agent's replies come as text sentences; this browser speaks them.
    ws.send(JSON.stringify({ type: 'voice', value: 'browser', hindiVoice: voice.supported && voice.hasHindiVoice() }));
    ws.send(JSON.stringify({ type: 'mode', value: els.mode.value }));
    ws.send(JSON.stringify({ type: 'start' }));
    wireMic();
    setStatus('connected', 'ok');
    els.hang.disabled = false;
    const modeLabel = els.mode.value === 'agent' ? 'live agent' : 'echo test';
    els.dealCard.hidden = true;
    logLine('info', `call started in ${modeLabel} mode`);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) return playPcm16(ev.data);
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'error') rejection = msg;
    handleEvent(msg);
  };

  ws.onclose = () => {
    clearTimeout(wake);
    // Rejections after the upgrade arrive as an {type:"error"} message before the close;
    // an upgrade-stage rejection (origin, server busy) is just an immediate close.
    if (!gotReady) {
      if (rejection?.limit === 'daily_limit') {
        demo.limitReached = true;
        showLimit('Demo limit reached for today.');
      } else if (rejection?.limit) {
        logLine('info', `call refused: ${rejection.reason}`);
      } else {
        logLine('info', apiKey ? 'connection rejected — check your API key' : 'connection rejected — try again shortly');
      }
      endCall(false);
      return;
    }
    endCall(true);
  };
  ws.onerror = () => {
    clearTimeout(wake);
    setStatus('connection error', 'err');
  };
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
      if (msg.disclosure) logLine('info', msg.disclosure);
      if (!ownKey() && demo.maxCallSeconds) startTimer(demo.maxCallSeconds);
      break;
    case 'negotiation':
      showDeal(msg);
      break;
    case 'error':
      if (msg.limit === 'daily_limit') showLimit('Demo limit reached for today.');
      break;
    case 'partial_transcript':
      els.partial.textContent = msg.text;
      break;
    case 'transcript':
      els.partial.textContent = '';
      logLine('caller', msg.text);
      break;
    case 'agent_sentence':
      voice.speak(msg);
      break;
    case 'agent_text':
      if (msg.text) logLine('agent', msg.text);
      if (msg.final && msg.id) voice.replyComplete(msg.id);
      break;
    case 'agent_speaking':
      // Browser voice: the indicator follows the browser's own speech (voice.onSpeaking);
      // the server's flag only matters for echo mode audio.
      if (!msg.value && voice.supported) break;
      agentSpeaking = msg.value;
      els.speaking.hidden = !msg.value;
      break;
    case 'interrupted':
      playCursor = 0;
      voice.cancel();
      logLine('info', `interrupted — ${msg.reason}`);
      break;
    case 'turn_metrics':
      showMetrics(msg);
      break;
    case 'call_should_end':
      logLine('info', `call ending: ${msg.reason}`);
      endCall(false);
      break;
    default:
      break;
  }
}

function endCall(fromServer = false) {
  voice.cancel();
  browserTalking = false;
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
  clearInterval(timerHandle);
  els.timer.hidden = true;
  els.call.disabled = !canCall();
  els.hang.disabled = true;
  els.speaking.hidden = true;
  els.partial.textContent = '';
  setStatus(fromServer ? 'call ended' : 'hung up');
}

els.call.addEventListener('click', startCall);
els.hang.addEventListener('click', () => endCall(false));
