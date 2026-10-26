/**
 * Per-call conversation state machine.
 *
 * States:
 *   greeting   -> agent plays the configured greeting
 *   listening  -> waiting for / receiving caller speech
 *   thinking   -> STT final received, dialogue manager working
 *   speaking   -> agent audio streaming to caller (interruptible = barge-in)
 *   booking    -> inside the slot-collection sub-flow
 *   escalated  -> matched an escalation keyword; wind the call down
 *   ended
 */
export const State = Object.freeze({
  GREETING: 'greeting',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  BOOKING: 'booking',
  ESCALATED: 'escalated',
  ENDED: 'ended',
});

export class ConversationState {
  constructor(clientConfig) {
    this.clientConfig = clientConfig;
    this.state = State.GREETING;
    this.turns = []; // { speaker, text, timestamp }
    // `active` tracks the booking sub-flow across turns independently of `state`,
    // since `state` reverts to LISTENING after every agent utterance (see
    // CallHandler#speak) and can't double as "still collecting slot info".
    this.booking = { active: false, name: null, phone: null, slotTime: null };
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
   * True if the caller's text hits a configured escalation keyword, matched
   * on word boundaries — plain substring matching would false-positive on
   * common words like "human" appearing inside "humanities" or "inhuman".
   */
  isEscalation(text) {
    const kws = this.clientConfig?.escalationKeywords || [];
    const t = text.toLowerCase();
    return kws.some((kw) => {
      if (!kw) return false;
      const escaped = String(kw).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`).test(t);
    });
  }

  get isSpeaking() {
    return this.state === State.SPEAKING || this.state === State.GREETING;
  }
}
