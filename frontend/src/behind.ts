/**
 * "Behind the scenes": one entry per caller turn, built from the server's turn_metrics event.
 * Shows what the system heard, what it extracted, what the engine decided and why, what the
 * LLM wrote, whether the guard replaced it, and where the time went.
 */
export interface TurnMetrics {
  turnId: string;
  intent: string;
  stt_ms: number | null;
  llm_first_token_ms: number | null;
  first_sentence_ready_ms: number | null;
  speech_start_ms: number | null;
  total_ms: number | null;
  guarded: boolean;
  interrupted?: boolean;
  tokens?: number;
  detail?: {
    language: string;
    whisperLanguage: string | null;
    caller: string;
    parsed: { sku: string | null; qty: number | null; offer: number | null; intent: string | null } | null;
    decision: { action: string; product: string | null; unit: string | null; qty: number | null; price: number | null; floor: number | null; round: number | null } | null;
    reason: string | null;
    llmText: string | null;
    reply: string;
    guardReason: string | null;
  };
}

const LANG: Record<string, string> = { hi: 'Hindi', en: 'English', hinglish: 'Hinglish' };
const rupees = (n: number | null | undefined) => (n == null ? '–' : `₹${n.toLocaleString('en-IN')}`);
const ms = (n: number | null | undefined) => (n == null ? '–' : `${n} ms`);

function row(dl: HTMLElement, term: string, value: string, opts: { lang?: string; cls?: string } = {}) {
  const dt = document.createElement('dt');
  dt.textContent = term;
  const dd = document.createElement('dd');
  dd.textContent = value;
  if (opts.lang) dd.lang = opts.lang;
  if (opts.cls) dd.className = opts.cls;
  dl.append(dt, dd);
}

export function renderTurn(m: TurnMetrics, n: number): HTMLElement {
  const li = document.createElement('li');
  li.className = 'turn';
  const d = m.detail;
  const h = document.createElement('h3');
  h.textContent = `${n}. ${d?.caller ?? m.intent}`;
  if (d?.caller && /[ऀ-ॿ]/.test(d.caller)) h.lang = 'hi';
  li.append(h);

  const dl = document.createElement('dl');
  if (d) {
    const heard = d.whisperLanguage && d.whisperLanguage !== d.language ? ` (Whisper heard ${LANG[d.whisperLanguage] || d.whisperLanguage})` : '';
    row(dl, 'Language', `${LANG[d.language] || d.language}${heard}`);
    const p = d.parsed;
    if (p) row(dl, 'Understood', [p.sku ? `item ${p.sku}` : null, p.qty ? `qty ${p.qty}` : null, p.offer != null ? `offer ${rupees(p.offer)}` : null, p.intent].filter(Boolean).join(', ') || 'nothing to price');
    if (d.decision) {
      const dec = d.decision;
      row(dl, 'Engine', `${dec.action.replace(/_/g, ' ')}${dec.price != null ? ` at ${rupees(dec.price)}` : ''}`);
      if (dec.floor != null) row(dl, 'Floor (seller-side)', rupees(dec.floor), { cls: 'seller' });
    }
    if (d.reason) row(dl, 'Why', d.reason);
    row(dl, 'LLM wrote', d.llmText ?? 'nothing: fixed wording, no LLM call', { lang: d.llmText && /[ऀ-ॿ]/.test(d.llmText) ? 'hi' : undefined });
    row(dl, 'Guard', m.guarded ? `replaced it (${d.guardReason})` : d.llmText ? 'passed' : 'not needed');
  } else {
    row(dl, 'Engine', m.intent);
  }
  row(dl, 'Tokens', m.tokens ? String(m.tokens) : '0');
  if (m.interrupted) row(dl, 'Interrupted', 'you cut in, the rest was not said');
  li.append(dl);
  li.append(latencyBar(m));
  return li;
}

/** Stacked bar: speech to text, then first sentence ready, then the browser starting to speak. */
function latencyBar(m: TurnMetrics): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'lat';
  const parts: [string, number | null][] = [
    ['stt', m.stt_ms],
    ['llm', m.first_sentence_ready_ms],
    ['say', m.speech_start_ms],
  ];
  const sum = parts.reduce((a, [, v]) => a + (v ?? 0), 0);
  const scale = Math.max(sum, 1500); // a full bar is 1.5 s, so turns compare at a glance
  const bar = document.createElement('div');
  bar.className = 'lat-bar';
  bar.setAttribute('role', 'img');
  bar.setAttribute(
    'aria-label',
    `Speech to text ${ms(m.stt_ms)}, first sentence ready ${ms(m.first_sentence_ready_ms)}, browser starts speaking ${ms(m.speech_start_ms)}`,
  );
  for (const [k, v] of parts) {
    if (!v) continue;
    const seg = document.createElement('span');
    seg.className = `seg k-${k}`;
    seg.style.width = `${(v / scale) * 100}%`;
    bar.append(seg);
  }
  const nums = document.createElement('p');
  nums.className = 'lat-nums small';
  nums.textContent = `stt ${ms(m.stt_ms)} · llm first token ${ms(m.llm_first_token_ms)} · first sentence ${ms(m.first_sentence_ready_ms)} · speech start ${ms(m.speech_start_ms)} · total ${ms(m.total_ms)}`;
  wrap.append(bar, nums);
  return wrap;
}
