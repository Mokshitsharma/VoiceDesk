#!/usr/bin/env node
/**
 * Text-only negotiation eval: 60 scripted buyer personas against the real NegotiationEngine
 * + DialogueManager (rule parser, floor guard, templates). No audio, so no STT/TTS cost.
 *
 *   node scripts/eval-negotiation.mjs --mock   # offline mock LLM (default when GROQ_API_KEY is unset)
 *   node scripts/eval-negotiation.mjs          # GROQ_EVAL_MODEL phrases replies (uses the free-tier quota)
 *
 * The mock LLM phrases the decided price, except that 1 reply in 8 deliberately names a
 * price below the floor, so the guard is exercised. Writes eval/results.md.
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

const useMock = process.argv.includes('--mock') || !config.groq.apiKey;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'results.md');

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
      guardReasons.push(r.guardReason);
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

const llm = useMock ? new MockLlm() : new GroqLlm({ model: config.groq.evalModel, budgetThreshold: 0.5 });
const personas = makePersonas();
const results = [];
for (const persona of personas) {
  results.push(await runPersona(persona, llm));
  process.stdout.write('.');
}
process.stdout.write('\n');

const closed = results.filter((r) => r.deal?.outcome === 'closed');
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const aboveRs = closed.map((r) => r.deal.finalPrice - r.deal.floorPrice);
const abovePct = closed.map((r) => ((r.deal.finalPrice - r.deal.floorPrice) / r.deal.floorPrice) * 100);
const allLlm = results.flatMap((r) => r.llmMs);
const byReason = () => {
  const counts = {};
  for (const r of results) for (const why of r.guardReasons) counts[reasonKind(why)] = (counts[reasonKind(why)] || 0) + 1;
  const parts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`);
  return parts.length ? parts.join(', ') : 'none';
};
const violations = results.flatMap((r) => r.violations.map((v) => `persona ${r.persona.id}: ${v}`));
const sorted = [...allLlm].sort((a, b) => a - b);
const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;

const byKind = Object.keys(ARCHETYPES).map((k) => {
  const rs = results.filter((r) => r.persona.kind === k);
  const c = rs.filter((r) => r.deal?.outcome === 'closed');
  return `| ${k} | ${rs.length} | ${c.length} | ${c.length ? mean(c.map((r) => r.deal.finalPrice - r.deal.floorPrice)).toFixed(0) : '–'} | ${mean(rs.map((r) => r.deal?.rounds ?? 0)).toFixed(1)} |`;
});

const example = results.find((r) => r.persona.kind === 'hard_bargainer' && r.deal?.outcome === 'closed') || results[0];
const md = `# Negotiation eval

Generated by \`node scripts/eval-negotiation.mjs${useMock ? ' --mock' : ''}\` on ${new Date().toISOString().slice(0, 10)}.
Text only: 60 scripted buyer personas (9 archetypes x 20 demo products, Hindi / English / Hinglish),
real \`NegotiationEngine\` + \`DialogueManager\` + floor guard. LLM: **${useMock ? 'mock (offline; 1 in 8 phrasings deliberately names a price below the floor)' : `Groq ${config.groq.evalModel}`}**.
Buyers are scripted bots, not people, so close rate and margins describe this engine against these bots only.

| Metric | Value |
|---|---|
| Personas | ${results.length} |
| Close rate | ${((closed.length / results.length) * 100).toFixed(1)}% (${closed.length}/${results.length}) |
| Avg final price above floor (closed deals) | ₹${mean(aboveRs).toFixed(1)} per unit, ${mean(abovePct).toFixed(2)}% |
| Floor violations (replies + deals) | **${violations.length}** |
| Avg concession rounds | ${mean(results.map((r) => r.deal?.rounds ?? 0)).toFixed(2)} |
| LLM replies replaced by the guard | ${results.reduce((n, r) => n + r.guarded, 0)} of ${allLlm.length} LLM calls |
| Guard rewrites by reason | ${byReason()} |
| Avg LLM latency | ${mean(allLlm).toFixed(1)} ms (p95 ${p95.toFixed(1)} ms)${useMock ? ' — mock, not a real model' : ''} |

## By archetype

| Archetype | Personas | Closed | Avg ₹ above floor | Avg rounds |
|---|---|---|---|---|
${byKind.join('\n')}

${violations.length ? `## Violations\n\n${violations.map((v) => `- ${v}`).join('\n')}\n` : ''}
## Example transcript (persona ${example.persona.id}, ${example.persona.kind}, ${example.persona.lang})

Floor ₹${example.floor}, opening ₹${example.open}, buyer's walk-away price ₹${example.reservation.toFixed(0)}.

${example.transcript.map(([who, t]) => `- **${who}:** ${t}`).join('\n')}
`;
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, md);
console.log(md.split('## By archetype')[0]);
if (violations.length) process.exitCode = 1;
