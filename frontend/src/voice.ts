/**
 * The agent's voice: the server's voice (Edge Neerja, an MP3 per sentence in the reply's mood)
 * when the server has one,
 * else the browser's own speechSynthesis, which also speaks any sentence whose MP3 fails.
 *
 * Browser voice: the browser's own speechSynthesis. The server streams the reply as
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

/**
 * One sentence of a reply. With the server voice (msg.audio) it waits for its MP3 (agent_audio);
 * without one, or if the MP3 fails or is late, the browser speaks it. Sentences play in order.
 */
interface Clip {
  index: number;
  text: string;
  language: string;
  url: string | null;
  playback: number; // the mood's playback rate (pitch without correction); 1 = as recorded
  browser: boolean; // speak with speechSynthesis
  timer: number;
}
const clips = new Map<number, Clip>();
let nextIndex = 0;
let playing: { stop: () => void } | null = null;
/** How long a sentence waits for its server audio before the browser speaks it instead. */
const AUDIO_WAIT_MS = 6000;

export function speak(msg: { id: string; index?: number; text: string; language: string; audio?: boolean }) {
  if (!current || current.id !== msg.id) startReply(msg.id);
  const reply = current!;
  const index = msg.index ?? reply.pending + nextIndex;
  const clip: Clip = { index, text: msg.text, language: msg.language, url: null, playback: 1, browser: !msg.audio, timer: 0 };
  if (msg.audio) {
    clip.timer = window.setTimeout(() => {
      clip.browser = true;
      pump();
    }, AUDIO_WAIT_MS);
  }
  clips.set(index, clip);
  reply.pending++;
  pump();
}

/** agent_audio: a sentence's MP3 from the server voice, or { error } to speak it in the browser. */
export function audio(msg: { id: string; index: number; data?: string; mime?: string; playback?: number; error?: boolean }) {
  if (!current || current.id !== msg.id) return;
  const clip = clips.get(msg.index);
  if (!clip || clip.url || clip.browser) return;
  clearTimeout(clip.timer);
  if (msg.error || !msg.data) clip.browser = true;
  else {
    const bytes = Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
    clip.url = URL.createObjectURL(new Blob([bytes], { type: msg.mime || 'audio/mpeg' }));
    const rate = Number(msg.playback);
    if (rate >= 0.8 && rate <= 1.2) clip.playback = rate;
  }
  pump();
}

function startReply(id: string) {
  stopPlayback();
  current = { id, pending: 0, final: false, startedSent: false, firstAt: performance.now() };
}

function started(reply: Reply) {
  if (reply.startedSent || current !== reply) return;
  reply.startedSent = true;
  send({ type: 'speech_start', id: reply.id, ms: Math.round(performance.now() - reply.firstAt) });
  onSpeaking(true);
}

/** Plays the next sentence if it is ready and nothing is playing. */
function pump() {
  const reply = current;
  if (!reply || playing) return;
  const clip = clips.get(nextIndex);
  if (!clip || (!clip.url && !clip.browser)) return;
  clearTimeout(clip.timer);
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    if (clip.url) URL.revokeObjectURL(clip.url);
    clips.delete(clip.index);
    playing = null;
    if (current !== reply) return;
    nextIndex++;
    reply.pending--;
    maybeEnd(reply);
    pump();
  };
  if (clip.url) {
    const a = new Audio(clip.url);
    if (clip.playback !== 1) {
      // Mood as pitch: a slightly faster clip sounds brighter, a slower one graver.
      a.preservesPitch = false;
      a.playbackRate = clip.playback;
    }
    playing = { stop: () => a.pause() };
    a.onplaying = () => started(reply);
    a.onended = done;
    a.onerror = () => {
      // A clip the browser cannot play: say it with the browser's voice instead.
      URL.revokeObjectURL(clip.url!);
      clip.url = null;
      clip.browser = true;
      finished = true;
      playing = null;
      pump();
    };
    a.play().catch(() => a.onerror?.(new Event('error')));
    return;
  }
  if (!supported) return done();
  const kind = kindOf(clip.language, clip.text);
  const u = new SpeechSynthesisUtterance(clip.text);
  const v = voiceFor(kind) || (kind === 'hi' ? voiceFor('en') : null);
  if (v) {
    u.voice = v;
    u.lang = v.lang;
  } else {
    u.lang = kind === 'hi' ? 'hi-IN' : 'en-IN';
  }
  playing = { stop: () => synth!.cancel() };
  u.onstart = () => started(reply);
  u.onend = done;
  u.onerror = done;
  synth!.speak(u);
}

function stopPlayback() {
  playing?.stop();
  playing = null;
  for (const c of clips.values()) {
    clearTimeout(c.timer);
    if (c.url) URL.revokeObjectURL(c.url);
  }
  clips.clear();
  nextIndex = 0;
}

function maybeEnd(reply: Reply) {
  if (current !== reply || reply.pending > 0 || !reply.final) return;
  send({ type: 'speech_end', id: reply.id });
  onSpeaking(false);
  current = null;
  nextIndex = 0;
}

/** agent_text final: the server has sent every sentence of this reply. */
export function replyComplete(id: string) {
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
  stopPlayback();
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
