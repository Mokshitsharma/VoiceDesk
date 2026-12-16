import './fonts';
import './styles.css';
import * as voice from './voice';
import { Call, type CallStatus, type ServerEvent } from './call';
import { Ledger } from './ledger';
import { renderTurn, type TurnMetrics } from './behind';
import { buildSummary, renderSlip, saveSlipImage, type Summary } from './summary';
import { PriceBook, renderRateList, renderEditor, goalTarget, units, type Shop } from './prices';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  profile: $('profile'),
  profileForm: $<HTMLFormElement>('profileForm'),
  profileError: $('profileError'),
  hello: $('hello'),
  shopDesc: $('shopDesc'),
  goal: $('goal'),
  notMe: $<HTMLButtonElement>('notMe'),
  editBtn: $<HTMLButtonElement>('editBtn'),
  editor: $('editor'),
  editorRows: $('editorRows'),
  resetPrices: $<HTMLButtonElement>('resetPrices'),
  rateNote: $('rateNote'),
  pricesBtn: $<HTMLButtonElement>('pricesBtn'),
  seller: $('seller'),
  sellerRows: $('sellerRows'),
  sellerStatus: $('sellerStatus'),
  intro: $('intro'),
  live: $('live'),
  after: $('after'),
  notice: $('notice'),
  call: $<HTMLButtonElement>('callBtn'),
  demoInfo: $('demoInfo'),
  rateRows: $('rateRows'),
  try1: $('try1'),
  try2: $('try2'),
  voiceEn: $<HTMLSelectElement>('voiceEn'),
  voiceNote: $('voiceNote'),
  mode: $<HTMLSelectElement>('modeSel'),
  orb: $('orb'),
  liveState: $('liveState'),
  timer: $('timer'),
  behindBtn: $<HTMLButtonElement>('behindBtn'),
  behind: $('behind'),
  hang: $<HTMLButtonElement>('hangBtn'),
  sayForm: $<HTMLFormElement>('sayForm'),
  sayInput: $<HTMLInputElement>('sayInput'),
  sayChips: $('sayChips'),
  voiceWarn: $('voiceWarn'),
  capYou: $('capYou'),
  capShop: $('capShop'),
  transcript: $('transcript'),
  turns: $('turns'),
  slipBody: $('slipBody'),
  again: $<HTMLButtonElement>('againBtn'),
  saveSlip: $<HTMLButtonElement>('saveSlip'),
  creditModel: $('creditModel'),
  storeName: $('storeName'),
  lineStatus: $('lineStatus'),
  railUser: $('railUser'),
  historyTable: $('historyTable'),
  historyRows: $('historyRows'),
  historyEmpty: $('historyEmpty'),
  historyClear: $<HTMLButtonElement>('historyClear'),
  historyClearWrap: $('historyClearWrap'),
};

// English only for now: the store replies in English and Whisper is told the caller speaks it.
type Lang = 'en';
interface DemoConfig {
  enabled: boolean;
  businessName: string | null;
  maxCallSeconds: number;
  limitReached: boolean;
  minutesLeftToday: number;
  videoUrl: string | null;
  llmModel?: string;
  requireProfile?: boolean;
  shops?: Shop[];
}

let demo: DemoConfig = { enabled: false, businessName: null, maxCallSeconds: 90, limitReached: false, minutesLeftToday: 0, videoUrl: null };
const LEAD_STORAGE = 'voicedesk_profile';

interface LeadInfo {
  token: string;
  name: string;
}
function storedLead(): LeadInfo | null {
  try {
    const v = JSON.parse(localStorage.getItem(LEAD_STORAGE) || 'null');
    return v && typeof v.token === 'string' ? v : null;
  } catch {
    return null;
  }
}
let lead = storedLead();
const book = new PriceBook();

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

/* ---------- try-saying lines ---------- */

const lang = (): Lang => 'en';
function showTry() {
  const lines = book.shop?.tryLines;
  if (!lines) return;
  const [a, b] = lines.en;
  els.try1.textContent = `“${a}”`;
  els.try2.textContent = `“${b}”`;
}

/* ---------- typing instead of talking, during the call ---------- */

function say(text: string) {
  const t = text.trim();
  if (!t || !call) return;
  call.say(t);
  els.sayInput.value = '';
}
els.sayForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  say(els.sayInput.value);
});
/** One-tap lines for a typed call: the try-saying lines plus a yes and a goodbye. */
function showChips() {
  const lines = book.shop?.tryLines?.en || [];
  const extra = ['Okay, done.', 'Yes, book it.'];
  els.sayChips.replaceChildren(
    ...[...lines, ...extra].map((line) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = line;
      b.addEventListener('click', () => say(line));
      return b;
    }),
  );
}
showTry();

/* ---------- voices ---------- */

function fillVoices() {
  voice.loadVoices();
  const fill = (sel: HTMLSelectElement, list: SpeechSynthesisVoice[], kind: 'en') => {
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
  fill(els.voiceEn, voice.englishVoices(), 'en');
  els.voiceNote.textContent = !voice.supported ? 'This browser cannot speak, so replies appear as text only. Chrome or Edge can speak them.' : '';
  // Shown next to the call button too, not only inside "Voice and options".
  els.voiceWarn.textContent = els.voiceNote.textContent;
  els.voiceWarn.hidden = !els.voiceNote.textContent;
}
fillVoices();
voice.onVoicesChanged(fillVoices);
els.voiceEn.addEventListener('change', () => voice.setChoice('en', els.voiceEn.value));

const canCall = () => demo.enabled && !demo.limitReached;
localStorage.removeItem('voicedesk_call_api_key'); // the page no longer takes a business key

/* ---------- the store and its prices ---------- */

function selectShop(shop: Shop) {
  els.shopDesc.textContent = shop.description;
  els.storeName.textContent = shop.businessName || shop.label;
  book.setShop(shop);
  renderEditor(els.editorRows, book, 'pre');
  showTry();
  showGoal();
}

/** The challenge: the goal product at its quantity, below a price between its rate and the lowest. */
function showGoal() {
  const g = book.shop?.goal;
  const p = g && book.products().find((x) => x.sku === g.sku);
  if (!g || !p) {
    els.goal.hidden = true;
    return;
  }
  const t = goalTarget(p, g.qty);
  els.goal.textContent = `Your challenge: buy ${units(g.qty, p.unit)} of ${p.name} for ₹${t.target.toLocaleString('en-IN')} a ${p.unit} or less. The shop starts at ₹${t.list.toLocaleString('en-IN')}.`;
  els.goal.hidden = false;
}

let pushTimer = 0;
book.onChange((_edits, sku) => {
  renderRateList(els.rateRows, book);
  showGoal();
  const n = book.list().length;
  els.rateNote.textContent = n
    ? `You changed ${n === 1 ? 'one item' : `${n} items`}. The agent uses your prices on your calls.`
    : 'What callers can ask for. Buy more and the bulk rate applies.';
  // A change from one editor is shown in the other too.
  if (sku) {
    if (!els.editor.hidden && document.activeElement && !els.editorRows.contains(document.activeElement)) renderEditor(els.editorRows, book, 'pre');
    if (!els.seller.hidden && document.activeElement && !els.sellerRows.contains(document.activeElement)) renderEditor(els.sellerRows, book, 'live');
  } else {
    renderEditor(els.editorRows, book, 'pre');
    renderEditor(els.sellerRows, book, 'live');
  }
  if (call) {
    clearTimeout(pushTimer);
    els.sellerStatus.textContent = 'Sending your prices…';
    pushTimer = window.setTimeout(() => call?.send({ type: 'prices', products: book.list() }), 400);
  }
});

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
  if (demo.shops?.length) selectShop(demo.shops[0]);
  showStart();
  if (!demo.enabled) {
    els.demoInfo.textContent = 'The demo line is not open on this server right now.';
    setLine('Line closed', 'off');
  } else if (demo.limitReached) {
    els.demoInfo.textContent = '';
    limitNotice();
    setLine("Today's calls used up", 'off');
  } else {
    els.demoInfo.textContent = `Calls last up to ${Math.round(demo.maxCallSeconds)} seconds. Use headphones so the shop does not hear itself.`;
    setLine(`Line open, ${Math.round(demo.minutesLeftToday)} min left today`, 'on');
  }
  els.call.disabled = !canCall();
}
loadDemo();

function setLine(text: string, state: 'on' | 'off') {
  els.lineStatus.textContent = text;
  els.lineStatus.dataset.state = state;
}

/* ---------- sections of the app: #call, #catalog, #history ---------- */

type Pane = 'call' | 'catalog' | 'history';
const PANES: Pane[] = ['call', 'catalog', 'history'];
function route() {
  const want = location.hash.slice(1) as Pane;
  const pane: Pane = PANES.includes(want) ? want : 'call';
  document.querySelectorAll<HTMLElement>('[data-pane]').forEach((el) => (el.hidden = el.dataset.pane !== pane));
  document.querySelectorAll<HTMLAnchorElement>('.rail-nav a').forEach((a) => {
    if (a.dataset.view === pane) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (pane === 'history') renderHistory();
  document.title = `${pane === 'call' ? 'Live call' : pane === 'catalog' ? 'Catalog and prices' : 'Call history'}: VoiceDesk`;
}
window.addEventListener('hashchange', () => {
  route();
  $('main').focus({ preventScroll: true });
});

/* ---------- call history: this browser only ---------- */

const HISTORY = 'voicedesk_history';
interface HistoryEntry {
  at: number;
  s: Summary;
}
function loadHistory(): HistoryEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function saveHistory(s: Summary) {
  const list = [{ at: Date.now(), s }, ...loadHistory()].slice(0, 30);
  localStorage.setItem(HISTORY, JSON.stringify(list));
}
const inr = (n: number | null) => (n == null ? '–' : `₹${n.toLocaleString('en-IN')}`);
function renderHistory() {
  const list = loadHistory();
  els.historyTable.hidden = !list.length;
  els.historyEmpty.hidden = !!list.length;
  els.historyClearWrap.hidden = !list.length;
  els.historyRows.replaceChildren(
    ...list.map(({ at, s }) => {
      const tr = document.createElement('tr');
      const when = new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      const cells: [string, string?][] = [
        [when],
        [s.product ?? '–'],
        [s.qty ?? '–'],
        [inr(s.startPrice), 'num'],
        [inr(s.finalPrice), 'num'],
        [s.outcome, s.outcome === 'Deal' ? 'outcome deal' : 'outcome'],
        [`${s.seconds} s`, 'num'],
      ];
      for (const [text, cls] of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        if (cls) td.className = cls;
        tr.append(td);
      }
      return tr;
    }),
  );
}
els.historyClear.addEventListener('click', () => {
  localStorage.removeItem(HISTORY);
  renderHistory();
});

/* ---------- profile ---------- */

function showStart() {
  const needProfile = demo.enabled && demo.requireProfile && !lead;
  view(needProfile ? 'profile' : 'intro');
  const store = book.shop?.businessName || 'T-Mart';
  els.hello.textContent = lead ? `Hi ${lead.name}, call ${store} and bargain` : `Call ${store} and bargain`;
  els.railUser.textContent = lead ? `Signed in as ${lead.name}` : '';
  els.railUser.hidden = els.notMe.hidden = !lead;
}

els.profileForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(els.profileForm);
  const body = {
    name: String(f.get('name') || ''),
    phone: String(f.get('phone') || ''),
    email: String(f.get('email') || ''),
    role: String(f.get('role') || ''),
    company: String(f.get('company') || ''),
    consent: f.get('consent') === 'on',
    token: lead?.token, // updates this browser's account instead of making a new one
  };
  els.profileError.hidden = true;
  try {
    const res = await fetch('/demo/lead', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      els.profileError.textContent = out.error || 'That did not work. Try again.';
      els.profileError.hidden = false;
      const field = out.field && els.profileForm.querySelector<HTMLInputElement>(`[name="${out.field}"]`);
      field?.focus();
      return;
    }
    lead = { token: out.token, name: out.name };
    localStorage.setItem(LEAD_STORAGE, JSON.stringify(lead));
    showStart();
    els.call.focus();
  } catch {
    els.profileError.textContent = 'The server did not answer. Check your connection and try again.';
    els.profileError.hidden = false;
  }
});

function forgetProfile() {
  lead = null;
  localStorage.removeItem(LEAD_STORAGE);
  showStart();
}
els.notMe.addEventListener('click', forgetProfile);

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
  no_mic: 'No microphone, so type your lines below. The shop answers out loud.',
};

function view(which: 'profile' | 'intro' | 'live' | 'after') {
  els.profile.hidden = which !== 'profile';
  els.intro.hidden = which !== 'intro';
  els.live.hidden = which !== 'live';
  els.after.hidden = which !== 'after';
}

function onStatus(s: CallStatus, detail?: string) {
  if (STATUS_TEXT[s]) els.liveState.textContent = STATUS_TEXT[s]!;
  if (s === 'no_mic') els.sayInput.focus();
  if (s === 'mic_denied') {
    view('intro');
    notice('The page cannot hear you: microphone access is blocked. Allow it from the lock icon in the address bar, then call again.');
    els.call.disabled = !canCall();
  } else if (s === 'rejected') {
    view('intro');
    if (detail === 'daily_limit') {
      demo.limitReached = true;
      limitNotice();
    } else if (detail === 'account_daily_limit') {
      notice('You have used today\'s demo calls. Try again tomorrow.');
    } else if (detail === 'ip_limit') {
      notice('Too many demo calls from your network for now. Try again later.');
    } else if (detail === 'no_profile') {
      forgetProfile();
      return;
    } else if (detail === 'busy') notice('The line is busy: someone else is on a demo call. Try again in a minute.');
    else notice('The call could not connect. Check your internet connection and call again.');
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
      if (demo.maxCallSeconds) startTimer(demo.maxCallSeconds);
      break;
    case 'transcript':
      els.capYou.textContent = e.text;
          addLine('you', e.text);
      els.liveState.textContent = 'The shop is thinking…';
      break;
    case 'agent_sentence':
      if (e.index === 0) els.capShop.textContent = '';
      els.capShop.textContent = `${els.capShop.textContent} ${e.text}`.trim();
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
    case 'prices_applied':
      els.sellerStatus.textContent = e.restarted?.length
        ? 'Applied. The item you were bargaining on starts again from your new rate.'
        : 'Applied. The agent uses your prices from its next reply.';
      addPriceNote();
      break;
    case 'prices_rejected':
      els.sellerStatus.textContent = `Not applied: ${e.error}`;
      break;
  }
}

/** A "you changed prices" entry in Behind the scenes, so the next reply can be read against it. */
function addPriceNote() {
  const li = document.createElement('li');
  li.className = 'turn price-note';
  const changed = book.products().filter((p) => book.edits[p.sku]);
  li.textContent = changed.length
    ? `You changed prices: ${changed.map((p) => `${p.name} ₹${p.sellingPrice.toLocaleString('en-IN')} (lowest ₹${p.floorPrice.toLocaleString('en-IN')})`).join('; ')}.`
    : 'You put back the shop\'s prices.';
  els.turns.prepend(li);
}

function addLine(who: 'you' | 'shop', text: string) {
  const li = document.createElement('li');
  li.className = who;
  const w = document.createElement('span');
  w.className = 'who';
  w.textContent = who === 'you' ? 'You' : 'Shop';
  const t = document.createElement('span');
  t.textContent = text;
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
  els.sayInput.value = '';
  showChips();
  els.call.disabled = true;
  calledAt = Date.now();
  if (location.hash && location.hash !== '#call') location.hash = '#call';
  view('live');
  els.sellerStatus.textContent = book.list().length ? 'Your prices are in use on this call.' : '';
  call = new Call({
    apiKey: '',
    demo: { lead: lead?.token ?? null, shop: book.shop?.id || 'store', products: book.list() },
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
  saveHistory(summary);
  view('after');
  els.again.focus();
  els.call.disabled = !canCall();
}

els.call.addEventListener('click', startCall);
els.hang.addEventListener('click', () => call?.stop(true));
els.again.addEventListener('click', () => {
  showStart();
  els.call.focus();
});
els.saveSlip.addEventListener('click', () => saveSlipImage($('slip')));
function togglePanel(btn: HTMLButtonElement, panel: HTMLElement, onOpen?: () => void) {
  const open = panel.hidden === true;
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) onOpen?.();
  els.live.classList.toggle('with-behind', !els.behind.hidden || !els.seller.hidden);
}
els.behindBtn.addEventListener('click', () => togglePanel(els.behindBtn, els.behind));
els.pricesBtn.addEventListener('click', () => togglePanel(els.pricesBtn, els.seller, () => renderEditor(els.sellerRows, book, 'live')));
els.editBtn.addEventListener('click', () => {
  const open = els.editor.hidden;
  els.editor.hidden = !open;
  $('rateTable').hidden = open; // the editor shows every price; the plain list comes back when it closes
  els.editBtn.setAttribute('aria-expanded', String(open));
  els.editBtn.textContent = open ? 'Done editing' : 'Edit prices';
  if (open) renderEditor(els.editorRows, book, 'pre');
});
els.resetPrices.addEventListener('click', () => book.reset());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && call) call.stop(true);
});

// Last, once everything route() uses (the history store included) is defined.
route();
