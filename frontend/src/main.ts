import './fonts';
import './styles.css';
import * as voice from './voice';
import { Call, type CallStatus, type ServerEvent } from './call';
import { Ledger } from './ledger';
import { renderTurn, type TurnMetrics } from './behind';
import { buildSummary, renderSlip, saveSlipImage } from './summary';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  intro: $('intro'),
  live: $('live'),
  after: $('after'),
  notice: $('notice'),
  call: $<HTMLButtonElement>('callBtn'),
  demoInfo: $('demoInfo'),
  shopName: $('shopName'),
  rateRows: $('rateRows'),
  try1: $('try1'),
  try2: $('try2'),
  voiceHi: $<HTMLSelectElement>('voiceHi'),
  voiceEn: $<HTMLSelectElement>('voiceEn'),
  voiceNote: $('voiceNote'),
  mode: $<HTMLSelectElement>('modeSel'),
  apiKey: $<HTMLInputElement>('apiKeyInput'),
  orb: $('orb'),
  liveState: $('liveState'),
  timer: $('timer'),
  behindBtn: $<HTMLButtonElement>('behindBtn'),
  behind: $('behind'),
  hang: $<HTMLButtonElement>('hangBtn'),
  capYou: $('capYou'),
  capShop: $('capShop'),
  transcript: $('transcript'),
  turns: $('turns'),
  slipBody: $('slipBody'),
  again: $<HTMLButtonElement>('againBtn'),
  saveSlip: $<HTMLButtonElement>('saveSlip'),
  creditModel: $('creditModel'),
};

type Lang = 'auto' | 'hi' | 'en' | 'hinglish';
interface Product {
  name: string;
  unit: string;
  price: number;
  mrp: number | null;
  tiers: { minQty: number; price: number }[];
}
interface DemoConfig {
  enabled: boolean;
  businessName: string | null;
  maxCallSeconds: number;
  limitReached: boolean;
  minutesLeftToday: number;
  videoUrl: string | null;
  llmModel?: string;
  products?: Product[];
}

let demo: DemoConfig = { enabled: false, businessName: null, maxCallSeconds: 90, limitReached: false, minutesLeftToday: 0, videoUrl: null };
const API_KEY_STORAGE = 'voicedesk_call_api_key';

/* ---------- notices: what went wrong and what to do ---------- */

function notice(text: string, link?: { href: string; label: string }) {
  els.notice.textContent = text;
  if (link) {
    const a = document.createElement('a');
    a.href = link.href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = link.label;
    els.notice.append(' ', a);
  }
  els.notice.hidden = false;
}
const clearNotice = () => (els.notice.hidden = true);
const limitNotice = () =>
  notice(
    "Today's free demo calls are used up. The line opens again tomorrow.",
    demo.videoUrl ? { href: demo.videoUrl, label: 'Watch a recorded call' } : undefined,
  );

/* ---------- try-saying lines per language ---------- */

const TRY: Record<Lang, [string, string]> = {
  auto: ['“Chawal ka rate kya hai? 20 bori chahiye.”', '“1250 mein de do bhaiya.”'],
  hinglish: ['“Chawal ka rate kya hai? 20 bori chahiye.”', '“1250 mein de do bhaiya.”'],
  hi: ['“चावल का रेट क्या है? बीस बोरी चाहिए।”', '“बारह सौ पचास में दे दो।”'],
  en: ['“What is the rate for rice? I need 20 bags.”', '“Can you do 1250?”'],
};
const lang = (): Lang => ((document.querySelector('input[name=lang]:checked') as HTMLInputElement)?.value as Lang) || 'auto';
function showTry() {
  const [a, b] = TRY[lang()];
  els.try1.textContent = a;
  els.try2.textContent = b;
  els.try1.lang = els.try2.lang = lang() === 'hi' ? 'hi' : 'en';
}
document.querySelectorAll('input[name=lang]').forEach((r) => r.addEventListener('change', showTry));
showTry();

/* ---------- voices ---------- */

function fillVoices() {
  voice.loadVoices();
  const fill = (sel: HTMLSelectElement, list: SpeechSynthesisVoice[], kind: 'hi' | 'en') => {
    const cur = voice.voiceFor(kind);
    sel.replaceChildren();
    if (!list.length) {
      sel.append(new Option('None in this browser', ''));
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    for (const v of list) sel.append(new Option(`${v.name} (${v.lang})`, v.voiceURI, false, cur?.voiceURI === v.voiceURI));
  };
  fill(els.voiceHi, voice.hindiVoices(), 'hi');
  fill(els.voiceEn, voice.englishVoices(), 'en');
  els.voiceNote.textContent = !voice.supported
    ? 'This browser cannot speak, so replies appear as text only. Chrome or Edge can speak them.'
    : !voice.hasHindiVoice()
      ? 'This browser has no Hindi voice, so the shop replies in Hinglish (Roman script). Chrome and Edge have Hindi voices.'
      : '';
}
fillVoices();
voice.onVoicesChanged(fillVoices);
els.voiceHi.addEventListener('change', () => voice.setChoice('hi', els.voiceHi.value));
els.voiceEn.addEventListener('change', () => voice.setChoice('en', els.voiceEn.value));

/* ---------- own key ---------- */

els.apiKey.value = localStorage.getItem(API_KEY_STORAGE) || '';
const ownKey = () => els.apiKey.value.trim();
const canCall = () => !!ownKey() || (demo.enabled && !demo.limitReached);
els.apiKey.addEventListener('input', () => {
  if (ownKey()) localStorage.setItem(API_KEY_STORAGE, ownKey());
  else localStorage.removeItem(API_KEY_STORAGE);
  els.call.disabled = !canCall();
});

/* ---------- demo line + rate list ---------- */

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

function renderRates(products: Product[]) {
  els.rateRows.replaceChildren();
  if (!products.length) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="2" class="small">No rate list on this line.</td>';
    els.rateRows.append(tr);
    return;
  }
  for (const p of products) {
    const tr = document.createElement('tr');
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = p.name;
    if (p.tiers.length) {
      const bulk = document.createElement('span');
      bulk.className = 'bulk';
      bulk.textContent = p.tiers.map((t) => `${t.minQty} ${p.unit} or more: ${rupees(t.price)}`).join('; ');
      name.append(bulk);
    }
    const rate = document.createElement('td');
    rate.className = 'num price';
    rate.textContent = `${rupees(p.price)} / ${p.unit}`;
    tr.append(name, rate);
    els.rateRows.append(tr);
  }
}

async function loadDemo() {
  const slow = setTimeout(() => (els.demoInfo.textContent = 'Waking up the server. Free hosting sleeps when idle; this can take up to a minute.'), 3000);
  try {
    const res = await fetch('/demo-config');
    if (res.ok) demo = await res.json();
  } catch {
    /* offline: an own key can still work */
  } finally {
    clearTimeout(slow);
  }
  if (demo.llmModel) els.creditModel.textContent = demo.llmModel;
  if (demo.businessName) els.shopName.textContent = demo.businessName;
  renderRates(demo.products || []);
  if (!demo.enabled) els.demoInfo.textContent = 'No public demo on this server. Add your business API key under "Voices and options".';
  else if (demo.limitReached) {
    els.demoInfo.textContent = '';
    limitNotice();
  } else {
    els.demoInfo.textContent = `Calls last up to ${Math.round(demo.maxCallSeconds)} seconds. Use headphones so the shop does not hear itself.`;
  }
  els.call.disabled = !canCall();
}
loadDemo();

/* ---------- the call ---------- */

let call: Call | null = null;
let ledger = new Ledger($('ledgerRows'));
let metrics: TurnMetrics[] = [];
let languages = new Set<string>();
let timerHandle = 0;
let micLevel = 0;
let agentLevel = 0;
let agentTalking = false;
let endReason = '';
let calledAt = 0;

const STATUS_TEXT: Partial<Record<CallStatus, string>> = {
  mic: 'Waiting for your microphone…',
  connecting: 'Dialling…',
  waking: 'Waking up the server. Free hosting sleeps when idle; this can take up to a minute.',
  live: 'Connected. The shop answers first.',
};

function view(which: 'intro' | 'live' | 'after') {
  els.intro.hidden = which !== 'intro';
  els.live.hidden = which !== 'live';
  els.after.hidden = which !== 'after';
}

function onStatus(s: CallStatus, detail?: string) {
  if (STATUS_TEXT[s]) els.liveState.textContent = STATUS_TEXT[s]!;
  if (s === 'mic_denied') {
    view('intro');
    notice('The page cannot hear you: microphone access is blocked. Allow it from the lock icon in the address bar, then call again.');
    els.call.disabled = !canCall();
  } else if (s === 'rejected') {
    view('intro');
    if (detail === 'daily_limit') {
      demo.limitReached = true;
      limitNotice();
    } else if (detail === 'bad_key') notice('That API key was not accepted. Check it, or clear it to call the demo shop.');
    else notice('The line is busy: someone else is on a demo call. Try again in a minute.');
    els.call.disabled = !canCall();
  } else if (s === 'error') {
    els.liveState.textContent = 'The connection dropped.';
  } else if (s === 'ended') {
    finish();
  }
}

function onEvent(e: ServerEvent) {
  switch (e.type) {
    case 'ready':
      if (!ownKey() && demo.maxCallSeconds) startTimer(demo.maxCallSeconds);
      break;
    case 'transcript':
      els.capYou.textContent = e.text;
      els.capYou.lang = /[ऀ-ॿ]/.test(e.text) ? 'hi' : 'en';
      addLine('you', e.text);
      els.liveState.textContent = 'The shop is thinking…';
      break;
    case 'agent_sentence':
      if (e.index === 0) els.capShop.textContent = '';
      els.capShop.textContent = `${els.capShop.textContent} ${e.text}`.trim();
      els.capShop.lang = /[ऀ-ॿ]/.test(els.capShop.textContent || '') ? 'hi' : 'en';
      break;
    case 'agent_text':
      if (e.text) addLine('shop', e.text);
      break;
    case 'agent_speaking':
      if (!voice.supported) agentTalking = !!e.value;
      break;
    case 'negotiation':
      ledger.add(e as any);
      break;
    case 'interrupted':
      els.liveState.textContent = 'You cut in. Go ahead.';
      break;
    case 'turn_metrics':
      metrics.push(e as unknown as TurnMetrics);
      if (e.detail?.language) languages.add(e.detail.language);
      els.turns.prepend(renderTurn(e as unknown as TurnMetrics, metrics.length));
      break;
    case 'call_should_end':
      endReason = e.reason;
      els.liveState.textContent =
        e.reason === 'daily_limit' ? "Today's free demo is used up." : e.reason === 'order_booked' ? 'Order booked. The call is ending.' : 'The call is ending.';
      break;
    case 'error':
      if (e.limit === 'daily_limit') endReason = 'daily_limit';
      break;
  }
}

function addLine(who: 'you' | 'shop', text: string) {
  const li = document.createElement('li');
  li.className = who;
  const w = document.createElement('span');
  w.className = 'who';
  w.textContent = who === 'you' ? 'You' : 'Shop';
  const t = document.createElement('span');
  t.textContent = text;
  if (/[ऀ-ॿ]/.test(text)) t.lang = 'hi';
  li.append(w, t);
  els.transcript.append(li);
}

function startTimer(seconds: number) {
  clearInterval(timerHandle);
  let left = seconds;
  els.timer.hidden = false;
  const show = () => (els.timer.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`);
  show();
  timerHandle = window.setInterval(() => {
    left = Math.max(0, left - 1);
    show();
  }, 1000);
}

voice.setSpeakingListener((on) => {
  agentTalking = on;
  if (on) els.liveState.textContent = 'The shop is speaking. Talk over it to cut in.';
  else if (call) els.liveState.textContent = 'Your turn.';
});

/* The orb: blue ink when you speak, red when the shop speaks. speechSynthesis gives no
   levels, so the shop's side is a steady pulse while it talks. */
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
(function tick(t: number) {
  micLevel *= 0.85;
  agentLevel *= 0.85;
  if (agentTalking) agentLevel = Math.max(agentLevel, reduceMotion ? 0.3 : 0.25 + 0.2 * Math.abs(Math.sin(t / 160)));
  const you = Math.min(1, micLevel * 6);
  const shop = Math.min(1, agentLevel);
  els.orb.style.setProperty('--you', you.toFixed(3));
  els.orb.style.setProperty('--shop', shop.toFixed(3));
  els.orb.dataset.who = shop > 0.05 ? 'shop' : you > 0.05 ? 'you' : '';
  requestAnimationFrame(tick);
})(0);

async function startCall() {
  if (!canCall()) return;
  clearNotice();
  ledger = new Ledger($('ledgerRows'));
  metrics = [];
  languages = new Set();
  endReason = '';
  els.turns.replaceChildren();
  els.transcript.replaceChildren();
  els.capYou.textContent = '';
  els.capShop.textContent = '';
  els.call.disabled = true;
  calledAt = Date.now();
  view('live');
  call = new Call({
    apiKey: ownKey(),
    mode: els.mode.value as 'agent' | 'echo',
    language: lang(),
    onEvent,
    onStatus,
    onLevel: (m, a) => {
      micLevel = Math.max(micLevel, m);
      agentLevel = Math.max(agentLevel, a);
    },
  });
  els.hang.focus();
  await call.start();
}

function finish() {
  if (!call) return;
  call = null;
  agentTalking = false;
  clearInterval(timerHandle);
  els.timer.hidden = true;
  if (endReason === 'daily_limit') {
    demo.limitReached = true;
    limitNotice();
  } else if (endReason === 'busy') {
    notice('The AI service is at its free limit right now. Try again in a few minutes.');
  }
  const summary = buildSummary(ledger, metrics, languages, Math.round((Date.now() - calledAt) / 1000));
  renderSlip(els.slipBody, summary);
  view('after');
  els.again.focus();
  els.call.disabled = !canCall();
}

els.call.addEventListener('click', startCall);
els.hang.addEventListener('click', () => call?.stop(true));
els.again.addEventListener('click', () => {
  view('intro');
  els.call.focus();
});
els.saveSlip.addEventListener('click', () => saveSlipImage($('slip')));
els.behindBtn.addEventListener('click', () => {
  const open = els.behind.hidden === true;
  els.behind.hidden = !open;
  els.behindBtn.setAttribute('aria-expanded', String(open));
  els.live.classList.toggle('with-behind', open);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && call) call.stop(true);
});
