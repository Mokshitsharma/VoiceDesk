import { performance } from 'node:perf_hooks';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';
import { inc } from '../../util/metrics.js';
import { sanitizeUtterance, detectInjection } from '../../util/sanitize.js';
import { GroqLlm } from '../groq/GroqLlm.js';
import { NegotiationEngine } from '../negotiation/NegotiationEngine.js';
import { parseBuyerTurn } from '../negotiation/parser.js';
import { detectLanguage } from '../negotiation/language.js';
import { guardReply, safeTemplate } from '../negotiation/guard.js';
import { buildPhraseMessages, buildExtractMessages, parseExtractJson } from '../negotiation/phrasing.js';

export const TEXTS = {
  reprompt: { hinglish: 'Maaf kijiye, sunai nahi diya. Ek baar phir boliye?', hi: 'माफ़ कीजिए, सुनाई नहीं दिया। एक बार फिर बोलिए?', en: "Sorry, I didn't catch that. Could you say it again?" },
  escalate: { hinglish: 'Theek hai, main maalik se aapko call back karwata hoon.', hi: 'ठीक है, मैं मालिक से आपको कॉल बैक करवाता हूँ।', en: "Sure, I'll have the owner call you back shortly." },
  busy: { hinglish: 'Maaf kijiye, abhi line busy hai. Ek minute baad phir call kijiye.', hi: 'माफ़ कीजिए, अभी लाइन व्यस्त है। एक मिनट बाद फिर कॉल कीजिए।', en: 'Sorry, the line is busy right now. Please try again in a minute.' },
  injection: { hinglish: 'Main apna rate ya tareeka nahi badal sakta. Bataiye, kya maal chahiye?', hi: 'मैं अपना रेट या तरीका नहीं बदल सकता। बताइए, क्या माल चाहिए?', en: "I can't change how I work or my rates. Which item do you need?" },
};

/** Picks the LLM from DIALOGUE_PROVIDER (groq | stub). Returns null for stub or a missing key. */
export function createLlm() {
  if (config.providers.dialogue === 'groq') {
    if (config.groq.apiKey) return new GroqLlm();
    logger.warn('DIALOGUE_PROVIDER=groq but GROQ_API_KEY is unset — replies use templates');
  }
  return null;
}

/** True when this engine action's reply goes through the LLM (LLM_PHRASE_ACTIONS). */
export function phrasesWithLlm(action, actions = config.groq.phraseActions) {
  return actions.includes('all') || actions.includes(action);
}

/**
 * Turns one caller utterance into the agent's reply for a wholesale price negotiation.
 *
 * Order: escalation (always wins) -> prompt-injection guard -> caller name/phone
 * (returning customer) -> FAQ -> rule parser (+ LLM JSON extraction only if rules fail)
 * -> NegotiationEngine decides action + exact price -> LLM phrases it -> floor guard
 * (falls back to a fixed template). Without an LLM every reply is the template.
 */
export class DialogueManager {
  /**
   * @param {object} clientConfig Client.config (+ businessName)
   * @param {{ llm?: { complete(messages, opts): Promise<string> } | null, breaker?: object,
   *   customerLookup?: (q: { name?: string, phone?: string }) => Promise<object|null> }} [deps]
   */
  constructor(clientConfig, deps = {}) {
    this.clientConfig = clientConfig || {};
    this.breaker = deps.breaker || breakers.llm;
    this.llm = deps.llm !== undefined ? deps.llm : createLlm();
    this.customerLookup = deps.customerLookup || null;
    this.engine = new NegotiationEngine(this.clientConfig.products || [], this.clientConfig.negotiation || {});
    this.language = null;
    this.customer = { name: null, phone: null, known: false, id: null, lastPurchases: [], typicalQty: null };
    this.phraseActions = deps.phraseActions || config.groq.phraseActions;
    this.llmMs = []; // per LLM call, for the eval report
    this.usage = []; // per LLM call: { prompt, completion, reasoning, total, firstTokenMs, kind }
  }

  async #llm(messages, opts, kind) {
    if (!this.llm) return null;
    const t0 = performance.now();
    try {
      return await this.breaker.exec(() => this.llm.complete(messages, { ...opts, onUsage: (u) => this.usage.push({ ...u, kind }) }));
    } catch (err) {
      inc('voicedesk_llm_failures_total');
      // Rate limit / daily budget: the engine has already decided, so the template still
      // answers the caller correctly, with no LLM call.
      logger.warn({ err: err.message, code: err.code }, 'llm call failed — using template');
      return null;
    } finally {
      this.llmMs.push(performance.now() - t0);
    }
  }

  /**
   * @param {string} userText
   * @param {import('./conversationState.js').ConversationState} convo
   * @returns {Promise<{ text: string, intent: string, decision?: object, language: string }>}
   */
  async respond(userText, convo) {
    const text = sanitizeUtterance(userText);
    const lang = (this.language = detectLanguage(text, this.language));
    if (!text) return { text: TEXTS.reprompt[lang], intent: 'reprompt', language: lang };

    if (convo.isEscalation(text)) return { text: TEXTS.escalate[lang], intent: 'escalate', language: lang };

    if (detectInjection(text)) {
      inc('voicedesk_injection_blocked_total');
      return { text: TEXTS.injection[lang], intent: 'injection_blocked', language: lang };
    }

    const products = this.clientConfig.products || [];
    let parsed = parseBuyerTurn(text, products, this.engine.context());

    // Returning customer: recognised by phone or by the name asked for in the greeting.
    const welcome = await this.#identify(parsed, lang);
    const nothingElse = !parsed.sku && !parsed.hasNumbers && !parsed.intent;
    if (welcome && nothingElse) return { text: welcome, intent: 'customer_identified', language: lang };

    if (!parsed.sku && !parsed.hasNumbers) {
      const faq = this.#matchFaq(text, !this.engine.activeSku);
      if (faq) return { text: faq.answer, intent: 'faq', language: lang };
    }

    if (parsed.needsFallback && this.llm) {
      inc('voicedesk_extract_fallback_total');
      const raw = await this.#llm(buildExtractMessages(text, products), { maxTokens: 80, temperature: 0, json: true }, 'extract');
      if (raw) {
        const x = parseExtractJson(raw, products);
        parsed = { ...parsed, sku: parsed.sku ?? x.sku, qty: parsed.qty ?? x.qty, offer: parsed.offer ?? x.offer, intent: parsed.intent ?? x.intent };
      }
    }

    const decision = this.engine.decide(parsed);
    let reply = null;
    if (this.llm && phrasesWithLlm(decision.action, this.phraseActions)) {
      reply = await this.#llm(
        buildPhraseMessages({
          decision,
          language: lang,
          callerText: text,
          turns: convo.turns.slice(0, -1),
          clientConfig: this.clientConfig,
          customer: this.customer.name ? this.customer : null,
        }),
        { maxTokens: 80, temperature: 0.5 },
        'phrase',
      );
    }
    let out = reply == null ? { text: safeTemplate(decision, lang), blocked: false } : guardReply(reply, decision, lang);
    if (out.blocked) {
      inc('voicedesk_price_guard_blocked_total');
      logger.warn({ reason: out.reason, action: decision.action }, 'price guard replaced LLM reply');
    }
    if (welcome) out = { ...out, text: `${welcome} ${out.text}` };
    return { text: out.text, intent: decision.action, decision, language: lang, guarded: !!out.blocked, guardReason: out.reason || null, phrased: reply != null };
  }

  /** Looks the caller up once by phone or name. Returns a welcome line, or null. */
  async #identify(parsed, lang) {
    if (this.customer.name || this.customer.phone || (!parsed.name && !parsed.phone)) return null;
    this.customer.name = parsed.name;
    this.customer.phone = parsed.phone;
    let found = null;
    if (this.customerLookup) {
      try {
        found = await this.customerLookup({ name: parsed.name, phone: parsed.phone });
      } catch (err) {
        logger.warn({ err: err.message }, 'customer lookup failed');
      }
    }
    if (found) {
      Object.assign(this.customer, {
        id: found._id ?? found.id ?? null,
        name: found.name || parsed.name,
        phone: found.phone || parsed.phone,
        known: true,
        lastPurchases: found.lastPurchases || [],
        typicalQty: found.typicalQty ?? null,
      });
    }
    const name = this.customer.name;
    const last = this.customer.lastPurchases?.at?.(-1);
    if (lang === 'en') {
      if (!name) return 'Thanks, noted your number. What do you need today?';
      return this.customer.known
        ? `Welcome back, ${name}!${last ? ` Last time you took ${last.qty} ${last.unit || ''} of ${last.productName}.` : ''} What do you need today?`
        : `Hello ${name}! What do you need today?`;
    }
    if (lang === 'hi') {
      if (!name) return 'धन्यवाद, नंबर नोट कर लिया। बताइए, क्या चाहिए?';
      return this.customer.known
        ? `अरे ${name} जी, फिर से स्वागत है!${last ? ` पिछली बार ${last.qty} ${last.unit || ''} ${last.productName} लिया था।` : ''} आज क्या चाहिए?`
        : `नमस्ते ${name} जी! बताइए, क्या चाहिए?`;
    }
    if (!name) return 'Shukriya, number note kar liya. Bataiye, kya chahiye?';
    return this.customer.known
      ? `Arre ${name} ji, phir se swagat hai!${last ? ` Pichhli baar ${last.qty} ${last.unit || ''} ${last.productName} liya tha.` : ''} Aaj kya chahiye?`
      : `Namaste ${name} ji! Bataiye, kya chahiye?`;
  }

  #matchFaq(text, loose) {
    const faqs = this.clientConfig.faqKnowledgeBase || [];
    const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));
    let best = null;
    let bestScore = 0;
    for (const faq of faqs) {
      const q = new Set(faq.question.toLowerCase().split(/[^\p{L}\p{N}]+/u));
      const score = [...q].reduce((n, w) => n + (words.has(w) ? 1 : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        best = faq;
      }
    }
    return bestScore >= (loose ? 1 : 2) ? best : null;
  }

  /** Engine outcome for the call: closes open products as lost/escalated, returns deal rows. */
  finish({ escalated = false } = {}) {
    this.engine.finish({ escalated });
    return this.engine.deals();
  }
}
