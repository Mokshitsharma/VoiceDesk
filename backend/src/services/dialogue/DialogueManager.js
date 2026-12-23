import { performance } from 'node:perf_hooks';
import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { breakers } from '../../util/circuitBreaker.js';
import { inc } from '../../util/metrics.js';
import { sanitizeUtterance, detectInjection } from '../../util/sanitize.js';
import { GroqLlm } from '../groq/GroqLlm.js';
import { NegotiationEngine } from '../negotiation/NegotiationEngine.js';
import { parseBuyerTurn, parseItemList } from '../negotiation/parser.js';
import { detectLanguage } from '../negotiation/language.js';
import { guardReply, safeTemplate, checkReply } from '../negotiation/guard.js';
import { SentenceSplitter, splitSentences } from '../speech/sentences.js';
import { buildPhraseMessages, buildExtractMessages, parseExtractJson } from '../negotiation/phrasing.js';
import { OrderFlow, bareName, unitCount } from './orderFlow.js';

export const TEXTS = {
  reprompt: { hinglish: 'Maaf kijiye, sunai nahi diya. Ek baar phir boliye?', hi: 'माफ़ कीजिए, सुनाई नहीं दिया। एक बार फिर बोलिए?', en: "Sorry, I didn't catch that. Could you say it again?" },
  escalate: { hinglish: 'Theek hai, main maalik se aapko call back karwata hoon.', hi: 'ठीक है, मैं मालिक से आपको कॉल बैक करवाता हूँ।', en: "Sure, I'll have the owner call you back shortly." },
  busy: { hinglish: 'Maaf kijiye, abhi line busy hai. Ek minute baad phir call kijiye.', hi: 'माफ़ कीजिए, अभी लाइन व्यस्त है। एक मिनट बाद फिर कॉल कीजिए।', en: 'Sorry, the line is busy right now. Please try again in a minute.' },
  injection: { hinglish: 'Main apna rate ya tareeka nahi badal sakta. Bataiye, kya maal chahiye?', hi: 'मैं अपना रेट या तरीका नहीं बदल सकता। बताइए, क्या माल चाहिए?', en: "I can't change how I work or my rates. Which item do you need?" },
  areYouAi: {
    hinglish: 'Haan ji, main is dukaan ka AI assistant hoon. Rate aur order main sambhalta hoon. Bataiye, kya chahiye?',
    hi: 'हाँ जी, मैं इस दुकान का AI सहायक हूँ। रेट और ऑर्डर मैं संभालता हूँ। बताइए, क्या चाहिए?',
    en: "Yes, I'm this shop's AI assistant. I handle rates and orders. What do you need?",
  },
};

/**
 * Asking every new caller for their name and mobile number (clientConfig.askContact): the
 * greeting asks first; these lines ask for what is still missing.
 */
const INTAKE = {
  askBoth: {
    en: 'Before we start, may I have your name and 10-digit mobile number?',
    hinglish: 'Shuru karne se pehle, apna naam aur 10 digit mobile number bataiye.',
    hi: 'शुरू करने से पहले, अपना नाम और 10 अंकों का मोबाइल नंबर बताइए।',
  },
  askName: { en: 'Thanks. And your name?', hinglish: 'Shukriya. Aur aapka naam?', hi: 'धन्यवाद। और आपका नाम?' },
  askPhone: {
    en: (n) => `Thanks${n ? `, ${n}` : ''}. And your 10-digit mobile number?`,
    hinglish: (n) => `Shukriya${n ? ` ${n} ji` : ''}. Aur aapka 10 digit mobile number?`,
    hi: (n) => `धन्यवाद${n ? ` ${n} जी` : ''}। और आपका 10 अंकों का मोबाइल नंबर?`,
  },
  held: { en: "Sure, I'll check that for you. ", hinglish: 'Zaroor, abhi batata hoon. ', hi: 'ज़रूर, अभी बताता हूँ। ' },
  thanks: { en: (n) => `Thanks, ${n}.`, hinglish: (n) => `Shukriya ${n} ji.`, hi: (n) => `धन्यवाद ${n} जी।` },
  welcomeBack: { en: (n) => `Welcome back, ${n}!`, hinglish: (n) => `Arre ${n} ji, phir se swagat hai!`, hi: (n) => `${n} जी, फिर से स्वागत है!` },
  whatNeed: { en: 'What do you need today?', hinglish: 'Bataiye, kya chahiye?', hi: 'बताइए, क्या चाहिए?' },
};
const INTAKE_MAX_ASKS = 3;

// Memory: a returning caller may add to their open order or repeat their last purchase.
const ADD_RE = /\badd\b.{0,20}\b(order|it|this|that|them|these)\b|\b(same|existing|open|my|last)\s+order\b/i;
const REPEAT_RE = /\bsame\s+(again|as\s+(last\s+time|before)|thing|one)\b|\brepeat\b|\bthe\s+usual\b|\busual\s+order\b/i;
const ADD_TEXT = {
  en: "Sure, I'll add to your open order. What would you like to add?",
  hinglish: 'Zaroor, aapke khule order mein jod deta hoon. Kya jodna hai?',
  hi: 'ज़रूर, आपके खुले ऑर्डर में जोड़ देता हूँ। क्या जोड़ना है?',
};
// Product questions: brand, maker, dates, stock. Answered from the product's details.
const DETAIL_RE = /\b(brand|company|companies|(?:what|which|whose) make|make of|maker|who makes|which .{0,12}makes|manufactur\w*|mfg|made by|who makes|expiry|expire\w*|exp|best before|shelf life|warranty|guarantee|details?|specs?|specifications?|stock|in stock|how much (do )?you have|how many (do )?you have|packed on|packing date|fresh)\b/i;
const day = (d) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const unitQty = (qty, unit) => {
  const n = Number(qty).toLocaleString('en-IN');
  return `${n} ${unitCount(qty, unit)}`;
};

// Hard bargaining: once the shop is at its lowest, ask for the caller's final price and take it
// to the owner. The shop never agrees to it on the call.
const OWNER = {
  ask: (price, unit) => `₹${money(price)} per ${unit} is the lowest I can give on my own. Tell me your final price, and I'll ask the owner about it.`,
  noted: (offer, d, phone) =>
    `Noted: ₹${money(offer)} per ${d.unit} for ${unitQty(d.qty, d.unit)} of ${d.name}. I'll ask the owner about your price and call you back${phone ? ' on this number' : ''}. Is there anything else you need?`,
};

const qtyText = (it) => `${unitQty(it.qty, it.unit)} of ${it.productName}`;
const money = (v) => Math.round(v).toLocaleString('en-IN');
// Words a bare reply may be that are not a name ("hello", "sure").
const NOT_A_NAME = new Set(['hello', 'hi', 'hey', 'sure', 'okay', 'ok', 'thanks', 'thank', 'please', 'sorry', 'what', 'why', 'how', 'namaste', 'haan', 'ji', 'bhai', 'bhaiya']);
const FILLER_RE = /\b(my|name|is|it'?s|it|here|speaking|this|i am|i'?m|and|number|mobile|phone|the|main|mera|naam|hai|hoon|aur)\b/giu;

// "Okay, let me check with my partner": starts like a yes, but agrees to nothing.
const WAIT_RE = /\blet me (?:just )?(?:check|think|ask|see|confirm with|talk|speak)\b|\b(?:hold|hang) on\b|\b(?:one|just a|a) (?:second|sec|minute|moment)\b|\bthink about it\b|\bcall you (?:back|later)\b/i;
const WAIT = { en: 'Sure, take your time.', hinglish: 'Zaroor, aaram se dekhiye.', hi: 'ज़रूर, आराम से देखिए।' };
// Taking an item out, or wanting another one in its place.
const REMOVE_RE = /\b(remove|delete|drop|leave out|take out|take (?:off )?.{0,30}\boff|(?:don'?t|do not) (?:want|need)|no more)\b/i;
const INSTEAD_RE = /\b(instead|rather|forget (?:that|it|the)|leave (?:that|it)|changed my mind|not (?:this|that))\b/i;
const REMOVED = {
  en: (n, left) => `Okay, I've taken ${n} off.${left ? '' : ' What else do you need?'}`,
  hinglish: (n, left) => `Theek hai, ${n} hata diya.${left ? '' : ' Aur kya chahiye?'}`,
  hi: (n, left) => `ठीक है, ${n} हटा दिया।${left ? '' : ' और क्या चाहिए?'}`,
};

/** "Are you a human / an AI / a robot?" */
const ARE_YOU_AI_RE =
  /\b(are|r)\s+(you|u)\b.{0,20}\b(human|ai|a\.i\.|robot|bot|machine|computer|real|person|insaan|insan)\b|\b(aap|tum|kya aap|kya tum)\b.{0,20}\b(ai|a\.i\.|robot|bot|machine|computer|insaan|insan|asli)\b.{0,12}\b(ho|hain|hai)\b|\b(robot|bot|ai|machine)\s+(ho|hai|hain)\s*(kya)?\b|क्या आप.{0,15}(रोबोट|इंसान|एआई|AI|मशीन)|(रोबोट|इंसान|एआई|मशीन) हो/i;

/** "What do you sell?" / "kya kya milta hai?" */
const CATALOG_RE =
  /\bwhat\b.{0,15}\b(do you|you)\s+(sell|have|stock|keep)\b|\bwhat\b.{0,12}\b(items|products|things)\b|\b(items|products)\b.{0,15}\b(available|do you have)\b|\bkya[\s-]+kya\b|\bkaun[\s-]+kaun\b|\bkya\s+(milta|milega|milte|rakhte|bechte|bikta|hai aapke paas|available)\b|\bkya\s+(maal|saamaan|saman)\s+(hai|milta)\b|\b(rate|price)\s*list\b|क्या[\s-]+क्या|कौन[\s-]+कौन|क्या मिलता/i;

const CATALOG_TEXT = {
  hinglish: (items, more) => `Hamare paas ${items}${more ? ', aur bhi kaafi kuch' : ''} hai. Kya chahiye?`,
  hi: (items, more) => `हमारे पास ${items}${more ? ', और भी काफ़ी कुछ' : ''} है। क्या चाहिए?`,
  en: (items, more) => `We have ${items}${more ? ', and more' : ''}. What do you need?`,
};
const WHICH_TEXT = {
  hinglish: (names) => `${names.join(' ya ')}, kaunsa chahiye?`,
  hi: (names) => `${names.join(' या ')}, कौन सा चाहिए?`,
  en: (names) => `Which one: ${names.join(' or ')}?`,
};
const joinList = (names, lang) => {
  if (names.length < 2) return names.join('');
  const and = lang === 'en' ? 'and' : lang === 'hi' ? 'और' : 'aur';
  return `${names.slice(0, -1).join(', ')} ${and} ${names.at(-1)}`;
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
    this.customer = { name: null, phone: null, known: false, id: null, lastPurchases: [], typicalQty: null, openOrder: null };
    this.addToOrder = false; // the caller asked to add this call's items to their open order
    this.ownerAsk = new Map(); // sku -> { stage: 'asked'|'noted', offer } for prices taken to the owner
    this.orderFlow = new OrderFlow();
    // The greeting already asked for name and number when askContact is on.
    this.intake = { done: !this.clientConfig.askContact, asks: 1, held: null };
    this.quotedTogether = []; // skus quoted in one reply: "okay" agrees to all of them
    this.pendingTurn = null; // { qty, offer, skus } while asking which of two products
    this.currentIntent = null; // the reply being produced: an engine action or a fixed line (voice mood)
    this.phraseActions = deps.phraseActions || config.groq.phraseActions;
    this.llmMs = []; // per LLM call, for the eval report
    this.usage = []; // per LLM call: { prompt, completion, reasoning, total, firstTokenMs, kind }
  }

  /** New prices mid-call (demo seller controls). Returns the skus whose bargaining restarts. */
  setProducts(products) {
    this.clientConfig = { ...this.clientConfig, products };
    return this.engine.setProducts(products);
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
   * One caller utterance -> the agent's reply.
   *
   * With opts.onSentence the reply is delivered sentence by sentence as soon as each is
   * ready (and guarded): fixed lines and templates at once, LLM phrasing streamed token by
   * token. opts.signal (barge-in) stops the LLM stream. Without onSentence the whole reply
   * is produced first (eval, tests).
   * @param {string} userText
   * @param {import('./conversationState.js').ConversationState} convo
   * @param {{ onSentence?: (text: string) => void, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ text: string, intent: string, decision?: object, language: string, guarded?: boolean,
   *   guardReason?: string|null, phrased?: boolean, interrupted?: boolean, llmFirstTokenMs?: number|null }>}
   */
  async respond(userText, convo, opts = {}) {
    const r = await this.#respond(userText, convo, opts);
    // A price was just agreed: go on to booking the order (name, number, read-back).
    if (r.decision?.action === 'accept' && !r.interrupted && !opts.signal?.aborted) {
      const closed = this.engine.deals().filter((d) => d.outcome === 'closed');
      const next = this.orderFlow.start(closed, this.customer, r.language, this.addToOrder ? this.customer.openOrder : null);
      if (next) {
        this.currentIntent = next.intent;
        if (opts.onSentence) for (const s of splitSentences(next.text)) opts.onSentence(s);
        return { ...r, text: `${r.text} ${next.text}`.trim() };
      }
    }
    return r;
  }

  async #respond(userText, convo, opts) {
    const emit = (t) => {
      if (opts.onSentence) for (const s of splitSentences(t)) opts.onSentence(s);
    };
    const prep = await this.#prepare(userText, convo);
    // What this reply does (an engine action or a fixed line): sets the voice's mood.
    this.currentIntent = prep.done ? prep.done.intent : prep.decision.action;
    if (prep.done) {
      emit(prep.done.text);
      return prep.done;
    }
    const { decision, lang, text, welcome, parsed } = prep;
    const base = { intent: decision.action, decision, language: lang, parsed };
    if (welcome) emit(welcome);

    // At the lowest price and still bargaining: ask for their final price, for the owner.
    if (decision.action === 'walk_away_ok' && decision.sku && !this.ownerAsk.has(decision.sku) && lang === 'en') {
      this.ownerAsk.set(decision.sku, { stage: 'asked', offer: null });
      const t = OWNER.ask(decision.price, decision.unit);
      emit(t);
      return { ...base, intent: 'ask_final_price', text: welcome ? `${welcome} ${t}` : t, guarded: false, guardReason: null, phrased: false };
    }

    if (!this.llm || !phrasesWithLlm(decision.action, this.phraseActions)) {
      const t = safeTemplate(decision, lang);
      emit(t);
      return { ...base, text: welcome ? `${welcome} ${t}` : t, guarded: false, guardReason: null, phrased: false };
    }
    const messages = buildPhraseMessages({
      decision,
      language: lang,
      callerText: text,
      turns: convo.turns.slice(0, -1),
      clientConfig: this.clientConfig,
      customer: this.customer.name ? this.customer : null,
    });

    if (opts.onSentence && typeof this.llm.stream === 'function') {
      const r = await this.#streamPhrase(messages, decision, lang, opts);
      return { ...base, ...r, text: welcome ? `${welcome} ${r.text}` : r.text };
    }

    const reply = await this.#llm(messages, { maxTokens: 80, temperature: 0.5 }, 'phrase');
    let out = reply == null ? { text: safeTemplate(decision, lang), blocked: false } : guardReply(reply, decision, lang);
    if (out.blocked) {
      inc('voicedesk_price_guard_blocked_total');
      logger.warn({ reason: out.reason, action: decision.action }, 'price guard replaced LLM reply');
    }
    emit(out.text);
    if (welcome) out = { ...out, text: `${welcome} ${out.text}` };
    return { ...base, text: out.text, guarded: !!out.blocked, guardReason: out.reason || null, phrased: reply != null, llmText: reply };
  }

  /**
   * Everything before phrasing: language, escalation, injection, caller id, FAQ, parsing and
   * the engine's decision. Returns { done } for a fixed reply, else { decision, lang, text, welcome }.
   */
  async #prepare(userText, convo) {
    const text = sanitizeUtterance(userText);
    let lang = detectLanguage(text, this.language);
    // Browser with no Hindi voice: Devanagari would be read out by an English voice (or not at
    // all), so Hindi callers get romanised Hinglish replies instead.
    if (lang === 'hi' && this.romanOnly) lang = 'hinglish';
    if (this.clientConfig.englishOnly) lang = 'en';
    this.language = lang;
    if (!text) return { done: { text: TEXTS.reprompt[lang], intent: 'reprompt', language: lang } };

    if (ARE_YOU_AI_RE.test(text)) return { done: { text: TEXTS.areYouAi[lang], intent: 'are_you_ai', language: lang } };

    if (convo.isEscalation(text)) return { done: { text: TEXTS.escalate[lang], intent: 'escalate', language: lang } };

    if (detectInjection(text)) {
      inc('voicedesk_injection_blocked_total');
      return { done: { text: TEXTS.injection[lang], intent: 'injection_blocked', language: lang } };
    }

    const products = this.clientConfig.products || [];
    let parsed = parseBuyerTurn(text, products, { ...this.engine.context(), englishOnly: !!this.clientConfig.englishOnly });

    if (WAIT_RE.test(text) && !parsed.sku && !parsed.hasNumbers && !parsed.phone && !parsed.name && this.intake.done) {
      return { done: { text: WAIT[lang] || WAIT.en, intent: 'wait', language: lang } };
    }
    const items = parseItemList(text, products, { englishOnly: !!this.clientConfig.englishOnly });
    if (items) {
      parsed = { ...parsed, items };
      if (this.orderFlow.active) this.orderFlow.stage = 'held';
    }
    const changed = this.#changeItems(text, parsed, lang);
    if (changed) return { done: { ...changed, language: lang } };

    if (this.orderFlow.active) {
      const o = this.orderFlow.handle(text, parsed, this.customer, lang);
      if (o) {
        // A cancelled order's items must not come back with the next one.
        if (o.intent === 'order_cancelled') for (const it of this.orderFlow.order.items) this.engine.drop(it.sku);
        return { done: { ...o, language: lang } };
      }
    }

    // Every new caller: name and mobile number first. A request made meanwhile is kept and
    // answered once both are known (or after a few asks, without them).
    let intakeWelcome = null;
    if (!this.intake.done) {
      const r = await this.#intake(text, parsed, lang);
      if (r.done) return { done: { ...r.done, language: lang } };
      parsed = r.parsed;
      intakeWelcome = r.welcome;
    }

    // Memory: "add it to my order" and "same again" for a returning caller.
    if (this.customer.known) {
      if (this.customer.openOrder?.items?.length && !this.addToOrder && ADD_RE.test(text)) {
        this.addToOrder = true;
        if (!parsed.sku && !parsed.ambiguous) return { done: { text: ADD_TEXT[lang] || ADD_TEXT.en, intent: 'add_to_order', language: lang } };
      }
      if (!parsed.sku && !parsed.ambiguous && REPEAT_RE.test(text)) {
        const last = this.customer.lastPurchases?.at?.(-1) || this.customer.openOrder?.items?.at?.(-1);
        if (last && products.some((p) => p.sku === last.sku)) parsed = { ...parsed, sku: last.sku, qty: parsed.qty ?? last.qty, intent: parsed.intent ?? 'ask' };
      }
    }

    // "Which company is it? Expiry?": the product's details (the one named, else the one in talk).
    if (DETAIL_RE.test(text) && parsed.offer == null && !parsed.ambiguous) {
      const p = products.find((x) => x.sku === (parsed.sku || this.engine.activeSku));
      if (p?.details) {
        this.engine.activeSku = p.sku; // "I need 500 kg" next is about this product
        return { done: { text: this.#detailLine(p), intent: 'product_details', language: lang, sku: p.sku } };
      }
    }

    // The caller's final price after "tell me your final price": noted for the owner.
    const ask = this.ownerAsk.get(parsed.sku || this.engine.activeSku);
    if (ask?.stage === 'asked' && parsed.offer != null) {
      const sku = parsed.sku || this.engine.activeSku;
      const ours = this.engine.deals().find((d) => d.sku === sku);
      if (ours && parsed.offer < ours.finalPrice) {
        const d = this.engine.referToOwner(sku, parsed.offer);
        ask.stage = 'noted';
        ask.offer = parsed.offer;
        return {
          done: {
            text: OWNER.noted(parsed.offer, d, this.customer.phone),
            intent: 'owner_review',
            language: lang,
            decision: { ...d, action: 'owner_review' },
            parsed: { sku, qty: d.qty, offer: parsed.offer, intent: 'push' },
          },
        };
      }
    }

    // "What do you sell?": name a few items, a category at a time when the shop has them.
    if (!parsed.sku && !parsed.ambiguous && CATALOG_RE.test(text)) {
      return { done: { text: this.#catalogLine(lang), intent: 'catalog', language: lang } };
    }

    // "Chawal" when the shop has two kinds: ask which, and keep the quantity / offer said.
    if (parsed.ambiguous) {
      this.pendingTurn = { qty: parsed.qty, offer: parsed.offer, skus: parsed.ambiguous };
      const names = parsed.ambiguous.map((sku) => products.find((p) => p.sku === sku)?.name).filter(Boolean);
      return { done: { text: (WHICH_TEXT[lang] || WHICH_TEXT.hinglish)(names), intent: 'which_product', language: lang } };
    }
    if (this.pendingTurn) {
      const pending = this.pendingTurn;
      this.pendingTurn = null;
      if (parsed.sku && pending.skus.includes(parsed.sku)) {
        const offer = parsed.offer ?? pending.offer;
        const intent = parsed.offer == null && pending.offer != null && (!parsed.intent || parsed.intent === 'ask') ? 'push' : parsed.intent;
        parsed = { ...parsed, qty: parsed.qty ?? pending.qty, offer, intent };
      }
    }

    // Returning customer: recognised by phone or by the name asked for in the greeting.
    const welcome = intakeWelcome ?? (await this.#identify(parsed, lang));
    const nothingElse = !parsed.sku && !parsed.hasNumbers && !parsed.intent;
    if (welcome && nothingElse) return { done: { text: welcome, intent: 'customer_identified', language: lang } };

    if (!parsed.sku && !parsed.hasNumbers) {
      const faq = this.#matchFaq(text, !this.engine.activeSku);
      if (faq) return { done: { text: faq.answer, intent: 'faq', language: lang } };
    }

    // Several items in one line: quote each. A later "okay" is about all of them.
    const list = parsed.items ?? null;
    if (list) {
      const lines = list.map((it) => safeTemplate(this.engine.decide({ ...it, intent: 'ask' }), lang));
      this.quotedTogether = list.map((it) => it.sku);
      return { done: { text: [welcome, ...lines].filter(Boolean).join(' '), intent: 'quote', language: lang } };
    }
    if (parsed.intent === 'accept' && !parsed.sku && this.quotedTogether.includes(this.engine.activeSku)) {
      const active = this.engine.activeSku;
      for (const sku of this.quotedTogether) if (sku !== active && this.engine.state.get(sku)?.outcome === 'open') this.engine.decide({ sku, intent: 'accept' });
      this.engine.activeSku = active;
      this.quotedTogether = [];
    }

    if (parsed.needsFallback && this.llm) {
      inc('voicedesk_extract_fallback_total');
      const raw = await this.#llm(buildExtractMessages(text, products), { maxTokens: 80, temperature: 0, json: true }, 'extract');
      if (raw) {
        const x = parseExtractJson(raw, products);
        parsed = { ...parsed, sku: parsed.sku ?? x.sku, qty: parsed.qty ?? x.qty, offer: parsed.offer ?? x.offer, intent: parsed.intent ?? x.intent };
      }
    }
    return { decision: this.engine.decide(parsed), lang, text, welcome, parsed: { sku: parsed.sku, qty: parsed.qty, offer: parsed.offer, intent: parsed.intent } };
  }

  /** "Remove the soap" and "forget that, 5 fans instead". Returns a reply, or null to carry on with the turn. */
  #changeItems(text, parsed, lang) {
    const deals = this.engine.deals();
    const known = (sku) => deals.some((d) => d.sku === sku && this.engine.state.get(sku).outcome !== 'lost');
    if (parsed.sku && parsed.sku !== this.engine.activeSku && known(this.engine.activeSku) && INSTEAD_RE.test(text)) {
      if (this.orderFlow.active) this.orderFlow.stage = 'held';
      this.engine.drop(this.engine.activeSku);
      return null;
    }
    // While an added item is being quoted, "no" is about that item; the rest of the order stands.
    const sku = parsed.sku && REMOVE_RE.test(text) ? parsed.sku : this.orderFlow.stage === 'held' && parsed.intent === 'reject' && !parsed.sku ? this.engine.activeSku : null;
    if (!sku || !known(sku) || parsed.offer != null || parsed.qty != null) return null;
    this.engine.drop(sku);
    const kept = this.engine.deals().filter((d) => d.outcome === 'closed');
    const next = kept.length ? this.orderFlow.start(kept, this.customer, lang, this.addToOrder ? this.customer.openOrder : null) : null;
    if (kept.length) this.engine.activeSku = kept.at(-1).sku;
    else {
      this.engine.activeSku = null;
      this.orderFlow.stage = null;
    }
    const line = (REMOVED[lang] || REMOVED.en)(this.engine.product(sku).name, kept.length);
    return { text: next ? `${line} ${next.text}` : line, intent: next?.intent || 'item_removed' };
  }

  /**
   * Streams the LLM's phrasing and hands out each sentence once it passes the guard. A
   * sentence that fails stops the stream; if the decided price was not said by then (or
   * nothing was said), the template follows, so the caller always hears the decided price.
   */
  async #streamPhrase(messages, decision, lang, { onSentence, signal }) {
    const said = [];
    let raw = '';
    let saysPrice = decision.price == null;
    let reason = null;
    let firstTokenMs = null;
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const t0 = performance.now();
    const speak = (s) => {
      const c = checkReply(s, decision, { requirePrice: false });
      if (!c.ok) {
        reason = c.reason;
        return false;
      }
      saysPrice = saysPrice || c.saysPrice;
      said.push(s);
      onSentence(s);
      return true;
    };
    let failed = false;
    try {
      if (!this.breaker.canRequest()) throw new Error('llm circuit open');
      const splitter = new SentenceSplitter();
      stream: for await (const delta of this.llm.stream(messages, {
        maxTokens: 80,
        temperature: 0.5,
        signal: ac.signal,
        onUsage: (u) => this.usage.push({ ...u, kind: 'phrase' }),
      })) {
        if (firstTokenMs == null) firstTokenMs = Math.round(performance.now() - t0);
        raw += delta;
        for (const s of splitter.push(delta)) {
          if (!speak(s)) {
            ac.abort();
            break stream;
          }
        }
      }
      this.breaker.onSuccess();
      const rest = splitter.flush();
      if (rest && !reason && !signal?.aborted) {
        // A reply cut off by the token limit ends mid-sentence: drop that fragment.
        if (this.llm.lastFinishReason === 'length') reason = 'truncated: token limit';
        else speak(rest);
      }
    } catch (err) {
      if (!ac.signal.aborted || signal?.aborted) {
        if (!signal?.aborted) {
          failed = true;
          this.breaker.onFailure();
          inc('voicedesk_llm_failures_total');
          logger.warn({ err: err.message, code: err.code }, 'llm stream failed — using template');
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.llmMs.push(performance.now() - t0);
    }
    if (signal?.aborted) {
      return { text: said.join(' '), interrupted: true, guarded: !!reason, guardReason: reason, phrased: true, llmFirstTokenMs: firstTokenMs, llmText: raw };
    }
    if (!reason && !saysPrice && !failed) reason = 'missing: decided price not said';
    if (reason) {
      inc('voicedesk_price_guard_blocked_total');
      logger.warn({ reason, action: decision.action }, 'guard stopped the streamed reply');
    }
    if ((reason || failed) && !saysPrice) {
      const t = safeTemplate(decision, lang);
      for (const s of splitSentences(t)) {
        said.push(s);
        onSentence(s);
      }
    }
    return { text: said.join(' '), guarded: !!reason, guardReason: reason, phrased: !failed, llmFirstTokenMs: firstTokenMs, llmText: raw || null };
  }

  /** Looks the caller up once by phone or name. Returns a welcome line, or null. */
  /**
   * Collects the caller's name and number. Returns { done } (a question to ask), or { parsed,
   * welcome } to carry on with this turn or with the request held from an earlier one.
   */
  async #intake(text, parsed, lang) {
    const it = this.intake;
    const c = this.customer;
    const wantsItem = !!(parsed.sku || parsed.ambiguous || parsed.offer != null || parsed.qty != null);
    if (!c.phone && parsed.phone) c.phone = parsed.phone;
    if (!c.name) {
      const rest = parsed.sku ? '' : String(text).replace(/[+\d][\d\s-]{7,}\d/g, ' ').replace(FILLER_RE, ' ').replace(/\s+/g, ' ').trim();
      const bare = rest && bareName(rest);
      const name = parsed.name || (bare && !bare.split(' ').some((w) => NOT_A_NAME.has(w.toLowerCase())) ? bare : null);
      if (name) c.name = name;
    }
    if (wantsItem && !it.held) it.held = parsed;

    const both = c.name && c.phone;
    if (both || it.asks >= INTAKE_MAX_ASKS) {
      it.done = true;
      let welcome = null;
      if (both) {
        await this.#lookup();
        welcome = (c.known ? INTAKE.welcomeBack : INTAKE.thanks)[lang]?.(c.name) ?? INTAKE.thanks.en(c.name);
      }
      const next = wantsItem ? parsed : it.held;
      it.held = null;
      if (next) return { parsed: next, welcome };
      // Memory: a returning caller hears their open order or last purchase.
      const text = c.known ? this.#memoryLine(lang) : [welcome, INTAKE.whatNeed[lang] || INTAKE.whatNeed.en].filter(Boolean).join(' ');
      return { done: { text, intent: 'customer_identified' } };
    }
    it.asks++;
    const ask = !c.name && !c.phone ? INTAKE.askBoth[lang] : !c.phone ? (INTAKE.askPhone[lang] || INTAKE.askPhone.en)(c.name) : INTAKE.askName[lang];
    const prefix = wantsItem && it.held === parsed ? INTAKE.held[lang] || '' : '';
    return { done: { text: `${prefix}${ask || INTAKE.askBoth.en}`, intent: 'ask_contact' } };
  }

  /** Brand, maker, dates, stock and price of one product, in one or two sentences. */
  #detailLine(p) {
    const d = p.details;
    const now = Date.now();
    const parts = [`${p.name} is ${d.brand}, made by ${d.maker}${d.note ? `: ${d.note}` : ''}.`];
    if (d.mfgDaysAgo != null) {
      const mfg = new Date(now - d.mfgDaysAgo * 864e5);
      const exp = d.shelfLifeDays ? new Date(mfg.getTime() + d.shelfLifeDays * 864e5) : null;
      parts.push(exp ? `This lot was packed on ${day(mfg)} and is best before ${day(exp)}.` : `Manufactured ${mfg.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}.`);
    }
    if (d.warranty) parts.push(`Warranty: ${d.warranty}.`);
    const deal = this.engine.deals().find((x) => x.sku === p.sku);
    if (deal) parts.push(`Your price right now is ₹${money(deal.finalPrice)} per ${p.unit}.`);
    else {
      const t = (p.bulkTiers || [])[0];
      parts.push(`It is ₹${money(p.sellingPrice)} per ${p.unit}${t ? `, ₹${money(t.pricePerUnit)} from ${unitQty(t.minQty, p.unit)}` : ''}.`);
    }
    if (d.stock != null) parts.push(`We have ${unitQty(d.stock, p.unit)} in stock.`);
    return parts.join(' ');
  }

  /** What the agent remembers about a returning caller, said once their number is known. */
  #memoryLine(lang) {
    const c = this.customer;
    const hello = (INTAKE.welcomeBack[lang] || INTAKE.welcomeBack.en)(c.name);
    if (lang !== 'en') return `${hello} ${INTAKE.whatNeed[lang] || INTAKE.whatNeed.en}`;
    const o = c.openOrder;
    if (o?.items?.length) {
      const day = o.createdAt ? ` from ${new Date(o.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : '';
      return `${hello} Your order${day} is still open: ${o.items.map(qtyText).join(' and ')}, total ₹${money(o.total)}. Would you like to add to it, or start a new order?`;
    }
    const last = c.lastPurchases?.at?.(-1);
    if (last) return `${hello} Last time you took ${qtyText(last)} at ₹${last.price} per ${last.unit}. Same again, or something new?`;
    return `${hello} ${INTAKE.whatNeed.en}`;
  }

  /** Looks the caller up by name and number (returning customers get their history). */
  async #lookup() {
    if (!this.customerLookup) return;
    const c = this.customer;
    try {
      const found = await this.customerLookup({ name: c.name, phone: c.phone });
      if (found) {
        Object.assign(c, {
          id: found._id ?? found.id ?? null,
          name: found.name || c.name,
          phone: found.phone || c.phone,
          known: true,
          lastPurchases: found.lastPurchases || [],
          typicalQty: found.typicalQty ?? null,
          openOrder: found.openOrder ?? null,
        });
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'customer lookup failed');
    }
  }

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

  /** "We have rice, atta, dal...": the shop's own summary if it has one, else a few product names. */
  #catalogLine(lang) {
    const own = this.clientConfig.catalogSummary?.[lang];
    if (own) return own;
    const products = this.clientConfig.products || [];
    const names = products.slice(0, 6).map((p) => p.name);
    if (!names.length) return TEXTS.reprompt[lang];
    return (CATALOG_TEXT[lang] || CATALOG_TEXT.hinglish)(joinList(names, lang), products.length > names.length);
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
