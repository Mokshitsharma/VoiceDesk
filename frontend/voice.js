/**
 * The agent's voice: the browser's own speechSynthesis. The server streams the reply as
 * sentences (agent_sentence); each is queued here and spoken with a voice that fits its
 * language. Hindi in Devanagari needs a hi-IN voice; English and romanised Hinglish use an
 * en-IN voice (an Indian English voice reads Hinglish far better than a Hindi one does).
 *
 * Reports back to the server: speech_start (with the ms from the first sentence arriving to
 * the browser starting to speak) and speech_end (queue empty and the reply complete).
 */
(function () {
  const synth = window.speechSynthesis;
  const STORE = 'voicedesk_voice_choice';
  const supported = !!synth && typeof SpeechSynthesisUtterance !== 'undefined';

  let voices = [];
  let choice = {}; // { hi: voiceURI, en: voiceURI } picked by the user
  try { choice = JSON.parse(localStorage.getItem(STORE) || '{}'); } catch { choice = {}; }

  const isHindi = (v) => /^hi(-|_|$)/i.test(v.lang);
  const isIndianEnglish = (v) => /^en[-_]IN$/i.test(v.lang);
  const isEnglish = (v) => /^en/i.test(v.lang);

  function loadVoices() {
    voices = supported ? synth.getVoices() : [];
    return voices;
  }

  /** The voice for 'hi' (Devanagari) or 'en' (English / Hinglish). */
  function voiceFor(kind) {
    const picked = voices.find((v) => v.voiceURI === choice[kind]);
    if (picked) return picked;
    // Online (natural-sounding) voices first when the browser has them.
    const ranked = [...voices].sort((a, b) => Number(a.localService) - Number(b.localService));
    if (kind === 'hi') return ranked.find(isHindi) || null;
    // English and Hinglish: an Indian English voice if there is one.
    return ranked.find(isIndianEnglish) || ranked.find((v) => /^en[-_]GB$/i.test(v.lang)) || ranked.find(isEnglish) || null;
  }

  const kindOf = (language, text) => (language === 'hi' || /[ऀ-ॿ]/.test(text) ? 'hi' : 'en');

  // ---- the queue for the reply being spoken ----
  let current = null; // { id, pending, final, startedSent, firstAt, onSend }
  let send = () => {};

  function speak(msg) {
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
    u.rate = 1.0;
    reply.pending++;
    u.onstart = () => {
      if (reply.startedSent || current !== reply) return;
      reply.startedSent = true;
      send({ type: 'speech_start', id: reply.id, ms: Math.round(performance.now() - reply.firstAt) });
      VoiceDesk.voice.onSpeaking?.(true);
    };
    const done = () => {
      reply.pending--;
      maybeEnd(reply);
    };
    u.onend = done;
    u.onerror = done;
    synth.speak(u);
  }

  function maybeEnd(reply) {
    if (current !== reply || reply.pending > 0 || !reply.final) return;
    send({ type: 'speech_end', id: reply.id });
    VoiceDesk.voice.onSpeaking?.(false);
    current = null;
  }

  /** agent_text final: the server has sent every sentence of this reply. */
  function replyComplete(id) {
    if (!supported) return send({ type: 'speech_end', id });
    if (!current || current.id !== id) {
      // Nothing queued for it (empty reply): it is over already.
      if (!current) send({ type: 'speech_end', id });
      return;
    }
    current.final = true;
    maybeEnd(current);
  }

  /** Barge-in, hang-up: stop talking now. */
  function cancel() {
    current = null;
    if (supported) synth.cancel();
    VoiceDesk.voice.onSpeaking?.(false);
  }

  function setChoice(kind, voiceURI) {
    if (voiceURI) choice[kind] = voiceURI;
    else delete choice[kind];
    localStorage.setItem(STORE, JSON.stringify(choice));
  }

  /** Chrome only speaks after a user gesture; a silent utterance at "Call now" unlocks it. */
  function unlock() {
    if (!supported) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    synth.speak(u);
  }

  window.VoiceDesk = window.VoiceDesk || {};
  window.VoiceDesk.voice = {
    supported,
    loadVoices,
    voiceFor,
    hasHindiVoice: () => voices.some(isHindi),
    hindiVoices: () => voices.filter(isHindi),
    englishVoices: () => voices.filter(isEnglish),
    speak,
    replyComplete,
    cancel,
    setChoice,
    unlock,
    setSender: (fn) => (send = fn),
    onSpeaking: null,
  };
})();
