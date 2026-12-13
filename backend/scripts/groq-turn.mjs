#!/usr/bin/env node
/**
 * One real end-to-end text turn per Groq model: the real rule parser, NegotiationEngine,
 * LLM phrasing and floor guard, then the same phrasing request streamed for first-token time.
 *
 *   node scripts/groq-turn.mjs                       # gpt-oss-20b, gpt-oss-120b, qwen3.8-27b
 *   node scripts/groq-turn.mjs --models openai/gpt-oss-20b
 *
 * Uses 3 requests per model (quote is a template: 0; counter: 1; streamed repeat: 1; plus a
 * Hindi counter: 1). Never prints the API key.
 */
const { config } = await import('../src/config/index.js');
const { DialogueManager } = await import('../src/services/dialogue/DialogueManager.js');
const { ConversationState } = await import('../src/services/dialogue/conversationState.js');
const { GroqLlm } = await import('../src/services/groq/GroqLlm.js');
const { buildPhraseMessages } = await import('../src/services/negotiation/phrasing.js');
const { quotaStatus } = await import('../src/services/groq/quota.js');
const { DEMO_CLIENT } = await import('../src/demo/seedData.js');
const { CircuitBreaker } = await import('../src/util/circuitBreaker.js');

if (!config.groq.apiKey) {
  console.error('GROQ_API_KEY is not set (backend/.env).');
  process.exit(1);
}
const i = process.argv.indexOf('--models');
const models = i > 0 ? process.argv[i + 1].split(',') : ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
const cfg = { ...DEMO_CLIENT.config, businessName: DEMO_CLIENT.businessName };

const CONVOS = {
  hinglish: ['chawal ka rate kya hai, 20 bori chahiye', '1250 mein de do bhaiya', 'nahi bhai 1200 mein do, warna jaata hoon'],
  hi: ['चावल का रेट क्या है, बीस बोरी चाहिए', 'बारह सौ पचास में दे दो', 'नहीं, बारह सौ में दो वरना मैं चला'],
  en: ['What is the rate for rice? I need 20 bags', 'Give it for 1250', 'No, 1200 or I am leaving'],
};

for (const model of models) {
  console.log(`\n=== ${model} ===`);
  for (const [lang, lines] of Object.entries(CONVOS)) {
    const llm = new GroqLlm({ model });
    const dm = new DialogueManager(cfg, { llm, breaker: new CircuitBreaker('turn', { failureThreshold: 100 }) });
    const convo = new ConversationState(cfg);
    let lastDecision = null;
    for (const line of lines) {
      convo.addTurn('caller', line);
      const before = dm.usage.length;
      const t0 = performance.now();
      const r = await dm.respond(line, convo);
      const ms = Math.round(performance.now() - t0);
      convo.addTurn('agent', r.text);
      lastDecision = r.decision ?? lastDecision;
      const u = dm.usage.slice(before);
      const tok = u.length ? u.map((x) => `prompt ${x.prompt} + completion ${x.completion} (reasoning ${x.reasoning}) = ${x.total}`).join('; ') : 'no LLM call (template)';
      console.log(`[${lang}] caller: ${line}`);
      if (r.guarded) console.log(`  GUARD: ${r.guardReason}`);
      console.log(`  engine: ${r.decision?.action ?? r.intent} ${r.decision?.price != null ? `₹${r.decision.price}/${r.decision.unit}` : ''}  guard rewrote: ${r.guarded ? 'yes' : 'no'}  turn: ${ms} ms`);
      console.log(`  tokens: ${tok}`);
      console.log(`  agent: ${r.text}`);
    }
    if (lang === 'hinglish') {
      // Same counter phrasing request, streamed: time to first token.
      const msgs = buildPhraseMessages({ decision: lastDecision, language: 'hinglish', callerText: lines.at(-1), turns: convo.turns.slice(0, -2), clientConfig: cfg });
      let out = '';
      let usage = null;
      for await (const d of llm.stream(msgs, { maxTokens: 80, temperature: 0.5, onUsage: (x) => (usage = x) })) out += d;
      console.log(`  stream: first token ${usage.firstTokenMs} ms, total ${usage.totalMs} ms, tokens ${usage.total} (reasoning ${usage.reasoning}) -> ${out.trim()}`);
    }
  }
  const q = await quotaStatus(model);
  console.log(`  quota: requests ${q.requests.used}/${q.requests.limit} (headers), tokens today ${q.tokens.used}/${q.tokens.limit} (counted)`);
}
