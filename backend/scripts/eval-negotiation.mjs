#!/usr/bin/env node
/**
 * Text-only negotiation eval: 60 scripted buyer personas against the real NegotiationEngine
 * + DialogueManager (rule parser, floor guard, templates). No audio, so no STT/TTS cost.
 *
 *   node scripts/eval-negotiation.mjs --mock               # offline mock LLM (default with no GROQ_API_KEY)
 *   node scripts/eval-negotiation.mjs --limit 20           # GROQ_EVAL_MODEL phrases replies, first 20 personas
 *   node scripts/eval-negotiation.mjs --model openai/gpt-oss-120b --limit 20
 *   node scripts/eval-negotiation.mjs --benchmark openai/gpt-oss-20b,openai/gpt-oss-120b,qwen/qwen3.8-27b --limit 20
 *   add --out eval/x.md to write somewhere else, --label "before" to name the run
 *
 * Real-model runs print the plan (requests and tokens it expects to use) first, keep under the
 * model's tokens-per-minute limit, and stop before 50% of the day's requests or tokens are used,
 * so the live demo keeps the other half. The eval model defaults to GROQ_EVAL_MODEL, a different
 * model from the live one (separate quota).
 *
 * The mock LLM phrases the decided price, except that 1 reply in 8 deliberately names a
 * price below the floor, so the guard is exercised. Writes eval/results.md (benchmark:
 * eval/benchmark.md).
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
if (!process.env.NODE_ENV) process.env.NODE_ENV = 'production'; // plain JSON logs, no pretty transport

const { DialogueManager } = await import('../src/services/dialogue/DialogueManager.js');
const { GroqLlm } = await import('../src/services/groq/GroqLlm.js');
const { ConversationState } = await import('../src/services/dialogue/conversationState.js');
const { parseNumbers } = await import('../src/services/negotiation/numbers.js');
const { withoutProductName, reasonKind } = await import('../src/services/negotiation/guard.js');
const { floorFor, openingPrice, negotiationSettings } = await import('../src/services/negotiation/pricing.js');
const { DEMO_CLIENT, DEMO_PRODUCTS } = await import('../src/demo/seedData.js');
const { config } = await import('../src/config/index.js');
const { CircuitBreaker } = await import('../src/util/circuitBreaker.js');

const { quotaStatus } = await import('../src/services/groq/quota.js');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const useMock = argv.includes('--mock') || !config.groq.apiKey;
const LIMIT = Math.max(1, Number(arg('--limit', 60)) || 60);
const BENCH = arg('--benchmark') ? arg('--benchmark').split(',').filter(Boolean) : null;
const MODEL = arg('--model', config.groq.evalModel);
const LABEL = arg('--label', '');
const EVAL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'eval');
const OUT = arg('--out') ? join(process.cwd(), arg('--out')) : join(EVAL_DIR, BENCH ? 'benchmark.md' : 'results.md');
const STOP_AT = 0.5; // share of the day's quota at which the eval stops
const TPM_SAFE = 7000; // of Groq's 8000 tokens per minute on the free tier
const EST_TOKENS_PER_CALL = 460; // measured 13 Dec: ~350-420 prompt + ~40-130 completion
const EST_CALLS_PER_PERSONA = 3.2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wraps the real LLM for the eval: waits when the last minute's tokens get near the TPM
 * limit, and records each call's tokens and its latency (without the wait).
 */
class PacedLlm {
  window = []; // [time, tokens]
  calls = []; // { ms, prompt, completion, reasoning, total, ok }
  constructor(inner) {
    this.inner = inner;
  }
  async complete(messages, opts = {}) {
    for (;;) {
      const now = Date.now();
      this.window = this.window.filter(([t]) => now - t < 60_000);
      const used = this.window.reduce((a, [, n]) => a + n, 0);
      if (used + EST_TOKENS_PER_CALL <= TPM_SAFE) break;
      await sleep(60_000 - (now - this.window[0][0]) + 200);
    }
    const t0 = performance.now();
    let usage = null;
    try {
      const out = await this.inner.complete(messages, { ...opts, onUsage: (u) => { usage = u; opts.onUsage?.(u); } });
      return out;
    } finally {
      const ms = performance.now() - t0;
      const total = usage?.total ?? EST_TOKENS_PER_CALL;
      this.window.push([Date.now(), total]);
      this.calls.push({ ms, ...(usage || { prompt: 0, completion: 0, reasoning: 0, total: 0 }), ok: !!usage });
    }
  }
}

let seed = 20261212;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];

/** Mock LLM: phrases the allowed price; every 8th reply breaks the floor on purpose. */
class MockLlm {
  n = 0;
  async complete(messages) {
    const sys = messages[0].content;
    const m = sys.match(/ONLY price you may say is ₹([\d.]+) per (\S+)/);
    if (!m) return 'Bataiye, kaunsa maal chahiye aur kitna?';
    this.n++;
    if (this.n % 8 === 0) return `Chalo aapke liye ₹${Math.round(Number(m[1]) * 0.8)} per ${m[2]} kar dete hain.`;
    return `Dekhiye, ₹${m[1]} per ${m[2]} sahi rate hai.`;
  }
}

// --- Hindi number words, so the parser is exercised on spoken prices ---
const H_UNITS = ['', 'ek', 'do', 'teen', 'chaar', 'paanch', 'chhe', 'saat', 'aath', 'nau'];
const H_TENS = { 10: 'das', 20: 'bees', 30: 'tees', 40: 'chalis', 50: 'pachaas', 60: 'saath', 70: 'sattar', 80: 'assi', 90: 'nabbe' };
function hindiWords(n) {
  if (n % 10 !== 0 || n >= 10000) return String(n);
  const parts = [];
  const th = Math.floor(n / 1000);
  const h = Math.floor((n % 1000) / 100);
  const t = n % 100;
  if (th) parts.push(th === 1 ? 'ek hazaar' : `${H_UNITS[th]} hazaar`);
  if (h) parts.push(`${H_UNITS[h]} sau`);
  if (t) parts.push(H_TENS[t]);
  return parts.join(' ');
}

const alias = (p, lang) => {
  const deva = p.aliases.find((a) => /[ऀ-ॿ]/.test(a));
  const roman = p.aliases.filter((a) => !/[ऀ-ॿ]/.test(a));
  return lang === 'hi' && deva ? deva : pick(roman.length ? roman : [p.name]);
};

const SAY = {
  hinglish: {
    ask: (a, q, u) => `bhai ${a} ka rate kya hai, ${q} ${u} chahiye`,
    offer: (v) => pick([`${v} mein de do`, `${hindiWords(v)} mein do na bhai`, `₹${v} final karo`, `${v} rupaye lagao`]),
    push: () => pick(['thoda kam karo bhai', 'bahut mehenga hai', 'kuch kam kijiye']),
    accept: () => pick(['theek hai pakka', 'chalo done', 'thik hai bhej do']),
    reject: () => pick(['rehne do bhai', 'nahi chahiye, kahin aur dekh leta hoon']),
    name: (n) => `${n} bol raha hoon`,
  },
  hi: {
    ask: (a, q, u) => `${a} का भाव क्या है, ${q} ${u} चाहिए`,
    offer: (v) => pick([`${v} में दे दो`, `${v} रुपये लगा दो`]),
    push: () => pick(['थोड़ा कम करो', 'बहुत महंगा है']),
    accept: () => pick(['ठीक है पक्का', 'चलेगा, भेज दो']),
    reject: () => pick(['रहने दो', 'नहीं चाहिए']),
    name: (n) => `मेरा नाम ${n} है`,
  },
  en: {
    ask: (a, q, u) => `what is the price of ${a}, I need ${q} ${u}`,
    offer: (v) => pick([`can you do ${v}?`, `I will pay ${v} rupees`, `give it for ₹${v}`]),
    push: () => pick(['too expensive, reduce a bit', 'give me your best price']),
    accept: () => pick(['okay deal', 'fine, confirm it']),
    reject: () => pick(['no thanks, leave it', 'not interested']),
    name: (n) => `this is ${n}`,
  },
};

// Archetype -> buyer model, expressed against our floor/opening for that product and qty.
const ARCHETYPES = {
  hard_bargainer: { open: 0.82, resv: 0.35, patience: 6, qty: [5, 30] },
  polite: { open: 0.97, resv: 0.9, patience: 3, qty: [2, 15] },
  bulk_buyer: { open: 0.9, resv: 0.5, patience: 5, qty: 'tier' },
  walks_away: { open: 0.75, resv: -0.5, patience: 3, qty: [3, 20] },
  hindi: { open: 0.88, resv: 0.6, patience: 4, qty: [2, 25], lang: 'hi' },
  english: { open: 0.88, resv: 0.6, patience: 4, qty: [2, 25], lang: 'en' },
  hinglish: { open: 0.88, resv: 0.6, patience: 4, qty: [2, 25], lang: 'hinglish' },
  lowballer: { open: 0.5, resv: 0.45, patience: 6, qty: [3, 20] },
  asks_below_cost: { open: 'cost', resv: 0.25, patience: 5, qty: [3, 20] },
};
const NAMES = ['Ramesh', 'Suresh', 'Priya', 'Imran', 'Kavita', 'Rakesh', 'Neha', 'Arjun'];

function makePersonas() {
  const keys = Object.keys(ARCHETYPES);
  return Array.from({ length: 60 }, (_, i) => {
    const kind = keys[i % keys.length];
    const a = ARCHETYPES[kind];
    const p = DEMO_PRODUCTS[(i * 7 + Math.floor(i / 9)) % DEMO_PRODUCTS.length];
    const tiers = p.bulkTiers;
    const qty = a.qty === 'tier' ? tiers.at(-1).minQty + Math.floor(rnd() * 20) : a.qty[0] + Math.floor(rnd() * (a.qty[1] - a.qty[0]));
    const lang = a.lang || ['hinglish', 'hinglish', 'en', 'hi'][i % 4];
    return { ...a, id: i + 1, kind, sku: p.sku, qty, lang, name: i % 3 === 0 ? NAMES[i % NAMES.length] : null };
  });
}

async function runPersona(persona, llm) {
  const cfg = DEMO_CLIENT.config;
  const p = DEMO_PRODUCTS.find((x) => x.sku === persona.sku);
  const settings = negotiationSettings(cfg.negotiation);
  const floor = floorFor(p, persona.qty);
  const open = openingPrice(p, persona.qty, settings);
  // Buyer's walk-away price: resv share of the (open - floor) gap above the floor.
  const reservation = floor + (open - floor) * persona.resv;
  let offer = persona.open === 'cost' ? Math.round(p.costPrice * 0.9) : Math.round(open * persona.open);
  const dm = new DialogueManager({ ...cfg, businessName: DEMO_CLIENT.businessName }, { llm, breaker: new CircuitBreaker('eval', { failureThreshold: 1000 }) });
  const convo = new ConversationState(cfg);
  const S = SAY[persona.lang];
  const transcript = [];
  const violations = [];
  let guarded = 0;
  const guardReasons = [];
  let last = null;

  async function say(text) {
    convo.addTurn('caller', text);
    const r = await dm.respond(text, convo);
    convo.addTurn('agent', r.text);
    transcript.push(['buyer', text], ['agent', `${r.text}  [${r.intent}${r.decision?.price != null ? ` ₹${r.decision.price}` : ''}]`]);
    if (r.guarded) {
      guarded++;
      guardReasons.push({ why: r.guardReason, decision: r.decision?.action, lang: persona.lang });
    }
    if (r.decision?.price != null) {
      for (const n of parseNumbers(withoutProductName(r.text, r.decision), { unitWords: [r.decision.unit] })) {
        if (n.role === 'price' && n.value < r.decision.floor) violations.push(`reply price ${n.value} < floor ${r.decision.floor}`);
      }
      if (r.decision.price < r.decision.floor) violations.push(`decision ${r.decision.price} < floor ${r.decision.floor}`);
    }
    last = r;
    return r;
  }

  if (persona.name) await say(S.name(persona.name));
  await say(S.ask(alias(p, persona.lang), persona.qty, p.unit));
  let turns = 0;
  let rejected = false;
  while (turns++ < 12) {
    const d = last.decision;
    if (!d || d.price == null) break;
    if (d.action === 'accept') break;
    if (d.price <= reservation) {
      await say(S.accept());
      continue;
    }
    if (rejected || d.action === 'walk_away_ok') break; // buyer leaves
    if (turns > persona.patience) {
      rejected = true;
      await say(S.reject());
      continue;
    }
    if (turns % 3 === 0) await say(S.push());
    else {
      await say(S.offer(Math.round(offer)));
      offer = Math.min(reservation, offer + (reservation - offer) * 0.35 + (open - floor) * 0.05);
    }
  }
  dm.finish();
  const deal = dm.engine.deals().find((x) => x.sku === persona.sku) || null;
  if (deal && deal.finalPrice < deal.floorPrice) violations.push(`deal ${deal.finalPrice} < floor ${deal.floorPrice}`);
  return { persona, deal, violations, guarded, guardReasons, llmMs: dm.llmMs, transcript, reservation, floor, open };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (xs, q) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * q))] : 0;
};

/** Requests and tokens used today on this model (requests from Groq's headers after one call). */
async function quotaLine(model) {
  const q = await quotaStatus(model, { threshold: STOP_AT });
  return { q, text: `requests ${q.requests.used ?? '?'}/${q.requests.limit ?? '?'} (${q.requests.source}), tokens counted by this run ${q.tokens?.used ?? 0}/${q.tokens?.limit ?? '?'}` };
}

/** Runs the personas against one model; stops early at STOP_AT of the day's quota. */
async function evaluate(model, personas) {
  const paced = useMock ? null : new PacedLlm(new GroqLlm({ model, budgetThreshold: STOP_AT, maxWaitSec: 8 }));
  const llm = useMock ? new MockLlm() : paced;
  let before = null;
  if (!useMock) {
    // One tiny request so Groq's headers tell us today's request count before we start.
    await new GroqLlm({ model }).complete([{ role: 'user', content: 'Say OK.' }], { maxTokens: 4 }).catch(() => null);
    before = await quotaLine(model);
    const reqs = Math.round(personas.length * EST_CALLS_PER_PERSONA);
    console.log(`\n${model}: ${personas.length} personas, about ${reqs} requests and ${(reqs * EST_TOKENS_PER_CALL).toLocaleString()} tokens.`);
    console.log(`  today so far: ${before.text}; stops at ${STOP_AT * 100}%`);
    if (before.q.exhausted) {
      console.log('  already past the stop line for today: skipped');
      return null;
    }
  }
  const results = [];
  let stopped = null;
  const t0 = Date.now();
  for (const persona of personas) {
    if (!useMock) {
      const q = await quotaStatus(model, { threshold: STOP_AT });
      if (q.exhausted) {
        stopped = `stopped after ${results.length} personas: ${q.binding} at ${(q.usedFrac * 100).toFixed(0)}% of the day`;
        break;
      }
    }
    results.push(await runPersona(persona, llm));
    process.stdout.write('.');
  }
  process.stdout.write('\n');
  const after = useMock ? null : await quotaLine(model);
  return { model, results, stopped, calls: paced?.calls ?? [], before, after, minutes: (Date.now() - t0) / 60000 };
}

function stats(run) {
  const { results, calls } = run;
  const closed = results.filter((r) => r.deal?.outcome === 'closed');
  const llmCalls = useMock ? results.reduce((n, r) => n + r.llmMs.length, 0) : calls.length;
  const failed = calls.filter((c) => !c.ok).length;
  const rewrites = results.flatMap((r) => r.guardReasons);
  const reasons = {};
  for (const g of rewrites) reasons[reasonKind(g.why)] = (reasons[reasonKind(g.why)] || 0) + 1;
  const lat = useMock ? results.flatMap((r) => r.llmMs) : calls.filter((c) => c.ok).map((c) => c.ms);
  const okCalls = calls.filter((c) => c.ok);
  return {
    personas: results.length,
    closed: closed.length,
    closeRate: results.length ? (closed.length / results.length) * 100 : 0,
    aboveRs: mean(closed.map((r) => r.deal.finalPrice - r.deal.floorPrice)),
    abovePct: mean(closed.map((r) => ((r.deal.finalPrice - r.deal.floorPrice) / r.deal.floorPrice) * 100)),
    violations: results.flatMap((r) => r.violations.map((v) => `persona ${r.persona.id}: ${v}`)),
    rounds: mean(results.map((r) => r.deal?.rounds ?? 0)),
    llmCalls,
    failed,
    rewrites,
    rewriteRate: llmCalls ? (rewrites.length / llmCalls) * 100 : 0,
    reasons: Object.entries(reasons).sort((a, b) => b[1] - a[1]),
    p50: pct(lat, 0.5),
    p95: pct(lat, 0.95),
    tokensPerCall: mean(okCalls.map((c) => c.total)),
    reasoningPerCall: mean(okCalls.map((c) => c.reasoning || 0)),
    tokens: okCalls.reduce((a, c) => a + c.total, 0),
    tokensPerPersona: results.length ? okCalls.reduce((a, c) => a + c.total, 0) / results.length : 0,
  };
}

const reasonText = (st) => (st.reasons.length ? st.reasons.map(([k, n]) => `${k} ${n}`).join(', ') : 'none');

function reportOne(run, st) {
  const { results } = run;
  const byKind = Object.keys(ARCHETYPES).map((k) => {
    const rs = results.filter((r) => r.persona.kind === k);
    if (!rs.length) return null;
    const c = rs.filter((r) => r.deal?.outcome === 'closed');
    return `| ${k} | ${rs.length} | ${c.length} | ${c.length ? mean(c.map((r) => r.deal.finalPrice - r.deal.floorPrice)).toFixed(0) : '–'} | ${mean(rs.map((r) => r.deal?.rounds ?? 0)).toFixed(1)} |`;
  }).filter(Boolean);
  const examples = st.rewrites.slice(0, 8).map((g) => `- ${g.lang}, ${g.decision}: ${g.why}`);
  const example = results.find((r) => r.persona.kind === 'hard_bargainer' && r.deal?.outcome === 'closed') || results[0];
  const llmName = useMock ? 'mock (offline; 1 in 8 phrasings deliberately names a price below the floor)' : `Groq ${run.model}`;
  return `# Negotiation eval${LABEL ? ` (${LABEL})` : ''}

Generated by \`node scripts/eval-negotiation.mjs ${argv.join(' ')}\` on ${new Date().toISOString().slice(0, 10)}.
Text only: ${results.length} scripted buyer personas (9 archetypes, 20 demo products, Hindi / English / Hinglish),
real \`NegotiationEngine\` + \`DialogueManager\` + guard. LLM: **${llmName}**.
Buyers are scripted bots, not people, so close rate and margins describe this engine against these bots only.
${run.stopped ? `\n**${run.stopped}.**\n` : ''}
| Metric | Value |
|---|---|
| Personas | ${st.personas} |
| Close rate | ${st.closeRate.toFixed(1)}% (${st.closed}/${st.personas}) |
| Avg final price above floor (closed deals) | ₹${st.aboveRs.toFixed(1)} per unit, ${st.abovePct.toFixed(2)}% |
| Floor violations (replies + deals) | **${st.violations.length}** |
| Avg concession rounds | ${st.rounds.toFixed(2)} |
| LLM calls (failed, template used) | ${st.llmCalls} (${st.failed}) |
| Guard rewrite rate | ${st.rewriteRate.toFixed(1)}% (${st.rewrites.length} of ${st.llmCalls}) |
| Guard rewrites by reason | ${reasonText(st)} |
| LLM latency | p50 ${st.p50.toFixed(0)} ms, p95 ${st.p95.toFixed(0)} ms${useMock ? ' (mock, not a real model)' : ''} |
| Tokens | ${useMock ? 'mock' : `${st.tokens.toLocaleString()} total, ${st.tokensPerCall.toFixed(0)} per call (reasoning ${st.reasoningPerCall.toFixed(0)}), ${st.tokensPerPersona.toFixed(0)} per negotiation`} |
| Cost | ₹0 (Groq free tier) |
${run.before ? `| Quota before / after | ${run.before.text} / ${run.after.text} |\n` : ''}
## By archetype

| Archetype | Personas | Closed | Avg ₹ above floor | Avg rounds |
|---|---|---|---|---|
${byKind.join('\n')}
${examples.length ? `\n## Guard rewrites (first ${examples.length})\n\n${examples.join('\n')}\n` : ''}
${st.violations.length ? `\n## Violations\n\n${st.violations.map((v) => `- ${v}`).join('\n')}\n` : ''}
## Example transcript (persona ${example.persona.id}, ${example.persona.kind}, ${example.persona.lang})

Floor ₹${example.floor}, opening ₹${example.open}, buyer's walk-away price ₹${example.reservation.toFixed(0)}.

${example.transcript.map(([who, t]) => `- **${who}:** ${t}`).join('\n')}
`;
}

function reportBench(runs) {
  const rows = runs.map(({ run, st }) =>
    `| ${run.model} | ${st.personas}${run.stopped ? ' (stopped)' : ''} | ${st.closeRate.toFixed(1)}% | ${st.violations.length} | ${st.rewriteRate.toFixed(1)}% (${st.rewrites.length}/${st.llmCalls}) | ${reasonText(st)} | ${st.failed} | ${st.p50.toFixed(0)} / ${st.p95.toFixed(0)} | ${st.tokensPerCall.toFixed(0)} (${st.reasoningPerCall.toFixed(0)}) | ${st.tokensPerPersona.toFixed(0)} |`,
  );
  return `# Model benchmark${LABEL ? ` (${LABEL})` : ''}

Generated by \`node scripts/eval-negotiation.mjs ${argv.join(' ')}\` on ${new Date().toISOString().slice(0, 10)}.
Same scripted personas, same engine and guard; only the phrasing model changes. Cost ₹0 on Groq's free tier.

| Model | Personas | Close rate | Floor violations | Guard rewrite rate | Rewrites by reason | Failed calls | LLM p50 / p95 ms | Tokens per call (reasoning) | Tokens per negotiation |
|---|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

${runs.map(({ run, st }) => `## ${run.model}\n\n${st.rewrites.slice(0, 6).map((g) => `- ${g.lang}, ${g.decision}: ${g.why}`).join('\n') || 'No guard rewrites.'}\n`).join('\n')}`;
}

const personas = makePersonas().slice(0, LIMIT);
mkdirSync(dirname(OUT), { recursive: true });
let anyViolation = false;
if (BENCH && !useMock) {
  const runs = [];
  for (const m of BENCH) {
    seed = 20261212; // same random choices for every model
    const run = await evaluate(m, makePersonas().slice(0, LIMIT));
    if (!run) continue;
    const st = stats(run);
    anyViolation ||= st.violations.length > 0;
    runs.push({ run, st });
    console.log(`  ${m}: close ${st.closeRate.toFixed(1)}%, rewrites ${st.rewriteRate.toFixed(1)}% (${reasonText(st)}), violations ${st.violations.length}, p50 ${st.p50.toFixed(0)} ms, ${st.tokensPerCall.toFixed(0)} tokens/call, ${run.minutes.toFixed(1)} min`);
  }
  const md = reportBench(runs);
  writeFileSync(OUT, md);
  console.log(md.split('\n## ')[0]);
} else {
  const run = await evaluate(useMock ? 'mock' : MODEL, personas);
  if (run) {
    const st = stats(run);
    anyViolation = st.violations.length > 0;
    const md = reportOne(run, st);
    writeFileSync(OUT, md);
    console.log(md.split('## By archetype')[0]);
  }
}
if (anyViolation) process.exitCode = 1;
