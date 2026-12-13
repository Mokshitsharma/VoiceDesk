/**
 * The agent's voice: the browser's own speechSynthesis. The server streams the reply as
 * sentences (agent_sentence); each is queued here and spoken with a voice that fits its
 * language. Hindi in Devanagari needs a hi-IN voice; English and romanised Hinglish use an
 * en-IN voice (an Indian English voice reads Hinglish far better than a Hindi one does).
 *
 * Reports back to the server: speech_start (ms from the first sentence arriving to the
 * browser starting to speak) and speech_end (queue empty and the reply complete).
 */
type Kind = 'hi' | 'en';
type Send = (m: Record<string, unknown>) => void;
interface Reply {
  id: string;
  pending: number;
  final: boolean;
  startedSent: boolean;
  firstAt: number;
}

const STORE = 'voicedesk_voice_choice';
const synth: SpeechSynthesis | undefined = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
export const supported = !!synth && typeof SpeechSynthesisUtterance !== 'undefined';

let voices: SpeechSynthesisVoice[] = [];
let choice: Partial<Record<Kind, string>> = {};
try {
  choice = JSON.parse(localStorage.getItem(STORE) || '{}');
} catch {
  choice = {};
}

const isHindi = (v: SpeechSynthesisVoice) => /^hi(-|_|$)/i.test(v.lang);
const isIndianEnglish = (v: SpeechSynthesisVoice) => /^en[-_]IN$/i.test(v.lang);
const isEnglish = (v: SpeechSynthesisVoice) => /^en/i.test(v.lang);

export function loadVoices(): SpeechSynthesisVoice[] {
  voices = supported ? synth!.getVoices() : [];
  return voices;
}

/** The voice for 'hi' (Devanagari) or 'en' (English / Hinglish). */
export function voiceFor(kind: Kind): SpeechSynthesisVoice | null {
  const picked = voices.find((v) => v.voiceURI === choice[kind]);
  if (picked) return picked;
  // Online (natural-sounding) voices first when the browser has them.
  const ranked = [...voices].sort((a, b) => Number(a.localService) - Number(b.localService));
  if (kind === 'hi') return ranked.find(isHindi) || null;
  return ranked.find(isIndianEnglish) || ranked.find((v) => /^en[-_]GB$/i.test(v.lang)) || ranked.find(isEnglish) || null;
}

export const hasHindiVoice = () => voices.some(isHindi);
export const hindiVoices = () => voices.filter(isHindi);
export const englishVoices = () => voices.filter(isEnglish);

const kindOf = (language: string, text: string): Kind => (language === 'hi' || /[ऀ-ॿ]/.test(text) ? 'hi' : 'en');

let current: Reply | null = null;
let send: Send = () => {};
let onSpeaking: (on: boolean) => void = () => {};

export function setSender(fn: Send) {
  send = fn;
}
export function setSpeakingListener(fn: (on: boolean) => void) {
  onSpeaking = fn;
}

export function speak(msg: { id: string; text: string; language: string }) {
  if (!supported) return;
  if (!current || current.id !== msg.id) {
    current = { id: msg.id, pending: 0, final: false, startedSent: false, firstAt: performance.now() };
  }
  const reply = current;
  const kind = kindOf(msg.language, msg.text);
  const u = new SpeechSynthesisUtterance(msg.text);
  const v = voiceFor(kind) || (kind === 'hi' ? voiceFor('en') : null);
  if (v) {
    u.voice = v;
    u.lang = v.lang;
  } else {
    u.lang = kind === 'hi' ? 'hi-IN' : 'en-IN';
  }
  reply.pending++;
  u.onstart = () => {
    if (reply.startedSent || current !== reply) return;
    reply.startedSent = true;
    send({ type: 'speech_start', id: reply.id, ms: Math.round(performance.now() - reply.firstAt) });
    onSpeaking(true);
  };
  const done = () => {
    reply.pending--;
    maybeEnd(reply);
  };
  u.onend = done;
  u.onerror = done;
  synth!.speak(u);
}

function maybeEnd(reply: Reply) {
  if (current !== reply || reply.pending > 0 || !reply.final) return;
  send({ type: 'speech_end', id: reply.id });
  onSpeaking(false);
  current = null;
}

/** agent_text final: the server has sent every sentence of this reply. */
export function replyComplete(id: string) {
  if (!supported) return send({ type: 'speech_end', id });
  if (!current || current.id !== id) {
    if (!current) send({ type: 'speech_end', id });
    return;
  }
  current.final = true;
  maybeEnd(current);
}

/** Barge-in, hang-up: stop talking now. */
export function cancel() {
  current = null;
  if (supported) synth!.cancel();
  onSpeaking(false);
}

export function setChoice(kind: Kind, voiceURI: string) {
  if (voiceURI) choice[kind] = voiceURI;
  else delete choice[kind];
  localStorage.setItem(STORE, JSON.stringify(choice));
}

/** Browsers only speak after a user gesture; a silent utterance at "Call" unlocks it. */
export function unlock() {
  if (!supported) return;
  synth!.cancel();
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  synth!.speak(u);
}

export function onVoicesChanged(fn: () => void) {
  if (supported) synth!.addEventListener?.('voiceschanged', fn);
}
