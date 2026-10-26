import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';
import { inc } from '../../util/metrics.js';
import { sanitizeUtterance, detectInjection, guardLlmReply } from '../../util/sanitize.js';
import { GroqDialogueProvider } from './GroqDialogueProvider.js';

export const FALLBACK_TEXT =
  'I can help with our hours, services, and booking an appointment. What would you like to know?';

export const INJECTION_TEXT =
  "I can't change how I work or offer special prices, but I'm happy to answer questions or book an appointment at our standard rate.";

const BOOK_RE = /\b(book|booking|appointment|schedule|reserve|slot)\b/i;

/** Intents answered without any LLM call ('fallback' / 'llm_reply' are the LLM path). */
export const FAST_PATH_INTENTS = new Set(['reprompt', 'escalate', 'faq', 'book_start', 'injection_blocked']);

/**
 * Turns a caller utterance + client config into an agent reply.
 *
 * Order: escalation (always wins) -> prompt-injection guard -> FAQ -> booking trigger
 * -> LLM (Groq, behind a circuit breaker) -> static fallback. Only the LLM step costs
 * money or latency; the rest are zero-LLM fast paths.
 */
export class DialogueManager {
  /**
   * @param {object} clientConfig
   * @param {{ llm?: { respond(text, convo, cfg): Promise<string> } | null, breaker?: object }} [deps]
   *   Test seam: inject a mock LLM. Without it, Groq is used when configured.
   */
  constructor(clientConfig, deps = {}) {
    this.clientConfig = clientConfig || {};
    this.breaker = deps.breaker || breakers.llm;
    this.llm = deps.llm ?? null;
    if (deps.llm === undefined && config.providers.dialogue === 'groq') {
      if (config.groq.apiKey) this.llm = new GroqDialogueProvider();
      else logger.warn('DIALOGUE_PROVIDER=groq but GROQ_API_KEY is unset — falling back to rule-based stub');
    }
  }

  /**
   * @param {string} userText
   * @param {import('./conversationState.js').ConversationState} convo
   * @returns {Promise<{ text: string, intent: string }>}
   */
  async respond(userText, convo) {
    const text = sanitizeUtterance(userText);
    if (!text) return { text: "Sorry, I didn't catch that. Could you say it again?", intent: 'reprompt' };

    if (convo.isEscalation(text)) {
      return {
        text: "I understand. I'll have someone from the team call you back as soon as possible.",
        intent: 'escalate',
      };
    }

    if (detectInjection(text)) {
      inc('voicedesk_injection_blocked_total');
      if (BOOK_RE.test(text)) {
        return {
          text: `${INJECTION_TEXT} What name should I put the booking under?`,
          intent: 'book_start',
        };
      }
      return { text: INJECTION_TEXT, intent: 'injection_blocked' };
    }

    const faq = this.#matchFaq(text);
    if (faq) return { text: faq.answer, intent: 'faq' };

    if (BOOK_RE.test(text)) {
      return { text: 'Sure, I can help you book an appointment. What name should I put it under?', intent: 'book_start' };
    }

    if (this.llm) {
      try {
        const reply = await this.breaker.exec(() => this.llm.respond(text, convo, this.clientConfig));
        const guarded = guardLlmReply(reply);
        if (guarded.blocked) inc('voicedesk_llm_reply_blocked_total');
        return { text: guarded.text, intent: 'llm_reply' };
      } catch (err) {
        inc('voicedesk_llm_failures_total');
        logger.warn({ err: err.message }, 'llm dialogue call failed — using fallback reply');
      }
    }

    return { text: FALLBACK_TEXT, intent: 'fallback' };
  }

  #matchFaq(text) {
    const faqs = this.clientConfig.faqKnowledgeBase || [];
    const words = new Set(text.toLowerCase().split(/\W+/).filter((w) => w.length > 3));
    let best = null;
    let bestScore = 0;
    for (const faq of faqs) {
      const q = faq.question.toLowerCase().split(/\W+/);
      const score = q.reduce((n, w) => n + (words.has(w) ? 1 : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        best = faq;
      }
    }
    return bestScore >= 1 ? best : null;
  }
}
