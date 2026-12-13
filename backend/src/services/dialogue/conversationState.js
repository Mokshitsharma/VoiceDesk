/**
 * Per-call conversation state machine.
 *
 * States:
 *   greeting   -> agent plays the configured greeting
 *   listening  -> waiting for / receiving caller speech
 *   thinking   -> STT final received, dialogue manager working
 *   speaking   -> agent audio streaming to caller (interruptible = barge-in)
 *   escalated  -> matched an escalation keyword; wind the call down
 *   ended
 */
export const State = Object.freeze({
  GREETING: 'greeting',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  ESCALATED: 'escalated',
  ENDED: 'ended',
});

/** Keywords that ask for a handover by themselves. */
const COMPLAINT_RE = /^(complaint|complain|shikayat|shikaayat|शिकायत)$/i;
/** A request to talk to someone: needed with a person keyword (owner, manager, human...). */
const HANDOVER_RE =
  /\b(baat|bat)\s*(karao|karwao|karvao|karwa|karva|kara|karaiye|karwaiye|karni|karna|karna hai|kar sakta|kar sakti|ho sakti)|\b(talk|speak)\s+(to|with)\b|\bconnect\b|\btransfer\b|\bput me through\b|\bcall\s*back\b|\bcallback\b|\bbula\s*(do|o|iye|ao|lo)\b|\bbulao\b|\bbulaiye\b|\bse milna\b|\bse milao\b|\bnumber (do|dijiye|dena)\b|बात करा|बात करवा|बात करनी|बात करना|बुलाओ|बुलाइए|बुला दो/i;

export class ConversationState {
  constructor(clientConfig) {
    this.clientConfig = clientConfig;
    this.state = State.GREETING;
    this.turns = []; // { speaker, text, timestamp }
    this.startedAt = Date.now();
  }

  transition(next) {
    this.state = next;
    return next;
  }

  addTurn(speaker, text) {
    const turn = { speaker, text, timestamp: new Date() };
    this.turns.push(turn);
    return turn;
  }

  /**
   * True if the caller asks to be handed over. A person keyword ("owner", "manager",
   * "human") counts only with a request to talk to them ("malik se baat karao", "connect
   * me to a human"): "I am a shop owner" or "are you a human?" is ordinary talk. A complaint
   * keyword ("complaint", "shikayat") is a request on its own. Keywords match whole words
   * (Devanagari too), so "human" never matches inside "humanities".
   */
  isEscalation(text) {
    const kws = this.clientConfig?.escalationKeywords || [];
    const t = text.toLowerCase();
    const hit = (kw) => {
      const escaped = String(kw).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u').test(t);
    };
    return kws.some((kw) => {
      if (!kw || !hit(kw)) return false;
      return COMPLAINT_RE.test(String(kw)) || HANDOVER_RE.test(t);
    });
  }

  get isSpeaking() {
    return this.state === State.SPEAKING || this.state === State.GREETING;
  }
}
