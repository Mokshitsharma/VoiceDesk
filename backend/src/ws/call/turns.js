/** One caller turn, spoken or typed, and what the page is told about it. `call` is the CallHandler. */
import { performance } from 'node:perf_hooks';
import { config } from '../../config/index.js';
import { State } from '../../services/dialogue/conversationState.js';
import { shopConfig } from '../../demo/shops.js';
import { validateProducts } from '../../services/negotiation/pricing.js';
import { explainDecision } from '../../services/negotiation/explain.js';
import { speak } from './speak.js';
import { armSpeechTimeout, beginSpeech, recordMetrics, round, sendSentence } from './speech.js';

/** The caller's name and number for the page's bill, once known or when they change. */
function sendCustomer(call) {
  const c = call.dialogue.customer;
  const o = c.openOrder;
  const adding = !!call.dialogue.addToOrder;
  const key = `${c.name || ''}|${c.phone || ''}|${c.known ? 1 : 0}|${o?._id || ''}|${adding ? 1 : 0}`;
  if (key === call.sentCustomer || (!c.name && !c.phone)) return;
  call.sentCustomer = key;
  call.send({
    type: 'customer',
    name: c.name || null,
    phone: c.phone || null,
    returning: !!c.known,
    openOrder: o?.items?.length
      ? { at: o.createdAt, total: o.total, items: o.items.map(({ productName, unit, qty, price }) => ({ productName, unit, qty, price })) }
      : null,
    adding,
  });
}

/**
 * A line typed on the page instead of spoken (a quiet office, no microphone): handled like a
 * transcript. Browser-voice agent calls only; one line every 1.5 s at most, 300 characters.
 */
export function onTyped(call, raw) {
  if (call.mode !== 'agent' || !call.browserVoice || call.closed || typeof raw !== 'string') return;
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
  const now = Date.now();
  if (!text || now - call.lastTypedAt < 1500) return;
  call.lastTypedAt = now;
  onCallerUtterance(call, text, { typed: true }).catch((err) => call.log.error({ err: err.message }, 'typed line handling failed'));
}

export async function onCallerUtterance(call, text, meta = {}) {
  if (call.closed) return;
  if (call.convo.turns.length >= config.callLimits.maxTurnsPerCall) {
    call.endCall('turn_limit');
    return;
  }
  call.convo.addTurn('caller', text);
  call.convo.transition(State.THINKING);
  call.send({ type: 'transcript', speaker: 'caller', text, ...(meta.language ? { language: meta.language } : {}), ...(meta.typed ? { typed: true } : {}) });
  if (call.browserVoice) return browserTurn(call, text, meta);

  const { text: reply, intent, decision, parsed } = await call.dialogue.respond(text, call.convo);
  call.turn?.mark('llm_done');
  if (call.turn) call.turn.intent = intent;

  if (intent === 'escalate') {
    call.escalated = true;
    call.convo.transition(State.ESCALATED);
  }
  if (decision?.price != null) {
    call.send({ type: 'negotiation', action: decision.action, product: decision.name, unit: decision.unit, qty: decision.qty, price: decision.price, offer: parsed?.offer ?? null });
  }
  sendCustomer(call);

  await speak(call, reply, intent);

  // Check the local `intent`, not `call.convo.state`: speak() resets state to LISTENING.
  if (intent === 'escalate') call.endCall('escalated');
  if (intent === 'order_booked' || intent === 'order_no_contact') call.endCall(intent);
}

/**
 * Browser voice: stream the reply sentence by sentence while the LLM generates it. The
 * speech state exists from the first sentence on, so barge-in (stopAgent) aborts the LLM
 * stream as well as the browser's speech.
 */
async function browserTurn(call, text, meta) {
  // A typed line has no utterance timer of its own (and must not take a spoken one's).
  const turn = meta.typed ? null : (call.endedTurns.shift() ?? null);
  const tFinal = performance.now();
  turn?.mark('stt_final');
  const sp = beginSpeech(call, 'reply');
  const usageBefore = call.dialogue.usage.length;
  let firstSentenceMs = null;
  const r = await call.dialogue.respond(text, call.convo, {
    signal: sp.abort.signal,
    onSentence: (s) => {
      if (firstSentenceMs == null) firstSentenceMs = round(performance.now() - tFinal);
      sendSentence(call, sp, s);
    },
  });
  if (r.intent === 'escalate') {
    call.escalated = true;
    call.convo.transition(State.ESCALATED);
  }
  if (r.text) call.convo.addTurn('agent', r.text);
  if (r.decision?.price != null) {
    const d = r.decision;
    call.send({ type: 'negotiation', action: d.action, product: d.name, unit: d.unit, qty: d.qty, price: d.price, offer: r.parsed?.offer ?? null });
  }
  sendCustomer(call);
  // Whisper's own request time when the provider reports it; else end of speech -> transcript.
  const sttMs = meta.sttMs ?? (turn ? round(turn.delta('stt_final', 'stt_done')) : null);
  sp.metrics = {
    turnId: turn?.turnId ?? sp.id.slice(0, 8),
    intent: r.intent,
    stt_ms: sttMs,
    llm_first_token_ms: r.llmFirstTokenMs ?? null,
    first_sentence_ready_ms: firstSentenceMs,
    speech_start_ms: null,
    total_ms: null,
    guarded: !!r.guarded,
    endOfSpeechAt: turn?.marks.get('stt_done') ?? null,
    detail: {
      language: r.language,
      whisperLanguage: meta.language ?? null,
      caller: text,
      parsed: r.parsed ?? null,
      decision: r.decision
        ? { action: r.decision.action, product: r.decision.name ?? null, unit: r.decision.unit ?? null, qty: r.decision.qty ?? null, price: r.decision.price, floor: r.decision.floor ?? null, round: r.decision.round ?? null }
        : null,
      reason: r.decision ? explainDecision(r.decision, r.parsed) : null,
      llmText: r.llmText ?? null,
      reply: r.text,
      guardReason: r.guardReason ?? null,
    },
    tokens: 0,
  };
  // Tokens are reported when the stream ends, which is before respond() returns.
  for (const u of call.dialogue.usage.slice(usageBefore)) sp.metrics.tokens += u.total || 0;
  if (r.interrupted || sp.abort.signal.aborted) {
    recordMetrics(call, sp);
    return;
  }
  call.send({ type: 'agent_text', text: r.text, intent: r.intent, id: sp.id, final: true });
  armSpeechTimeout(call, sp);
  await sp.done;
  if (r.intent === 'escalate') call.endCall('escalated');
  if (r.intent === 'order_booked' || r.intent === 'order_no_contact') call.endCall(r.intent);
}

/**
 * Demo seller controls: the visitor's edited prices, applied from the next reply on. Only
 * on demo shop calls; the edited list must still pass the product rules (floor >= cost...).
 */
export function onPrices(call, msg) {
  if (!call.shopId) return;
  const r = shopConfig(call.shopId, msg.products, validateProducts);
  if (r.error) {
    call.send({ type: 'prices_rejected', error: r.error });
    return;
  }
  const restarted = call.dialogue.setProducts(r.config.products);
  call.clientConfig = { ...call.clientConfig, products: r.config.products };
  call.send({ type: 'prices_applied', restarted });
  call.log.info({ edits: Array.isArray(msg.products) ? msg.products.length : 0, restarted: restarted.length }, 'demo prices changed');
}
