import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { GroqDialogueProvider } from './GroqDialogueProvider.js';

const FALLBACK_TEXT =
  'I can help with our hours, services, and booking an appointment. What would you like to know?';

/**
 * Turns a caller utterance + client config into an agent reply.
 *
 * Escalation keywords and FAQ/booking triggers stay rule-based fast paths —
 * zero LLM latency for the common cases. Anything else falls through to
 * GroqDialogueProvider (spec §10.6) when DIALOGUE_PROVIDER=groq, otherwise a
 * static fallback. The `respond` signature stays stable so the pipeline and
 * latency marks in callHandler don't change as the LLM step is swapped in.
 */
export class DialogueManager {
  constructor(clientConfig) {
    this.clientConfig = clientConfig || {};
    this.llm = null;
    if (config.providers.dialogue === 'groq') {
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
    const text = (userText || '').trim();
    if (!text) return { text: "Sorry, I didn't catch that. Could you say it again?", intent: 'reprompt' };

    if (convo.isEscalation(text)) {
      return {
        text: "I understand. I'll have someone from the team call you back as soon as possible.",
        intent: 'escalate',
      };
    }

    const faq = this.#matchFaq(text);
    if (faq) return { text: faq.answer, intent: 'faq' };

    if (/\b(book|appointment|schedule|reserve|slot)\b/i.test(text)) {
      return { text: 'Sure, I can help you book an appointment. What name should I put it under?', intent: 'book_start' };
    }

    if (this.llm) {
      try {
        const reply = await this.llm.respond(text, convo, this.clientConfig);
        return { text: reply, intent: 'llm_reply' };
      } catch (err) {
        logger.warn({ err: err.message }, 'groq dialogue call failed — using fallback reply');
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
