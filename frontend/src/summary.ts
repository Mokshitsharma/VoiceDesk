/**
 * The call summary: shown after each call, kept in the call history, and saved as a PNG drawn on a canvas.
 */
import type { Ledger } from './ledger';
import { units } from './prices';
import type { TurnMetrics } from './behind';

export interface Summary {
  product: string | null;
  qty: string | null;
  startPrice: number | null;
  finalPrice: number | null;
  rounds: number;
  outcome: string;
  languages: string;
  avgLatencyMs: number | null;
  tokens: number;
  seconds: number;
}

const LANG: Record<string, string> = { hi: 'Hindi', en: 'English', hinglish: 'Hinglish' };
const rupees = (n: number | null) => (n == null ? '–' : `₹${n.toLocaleString('en-IN')}`);

export function buildSummary(ledger: Ledger, metrics: TurnMetrics[], langs: Set<string>, seconds: number): Summary {
  const p = ledger.main();
  const rows = p?.rows ?? [];
  const closed = rows.find((r) => r.action === 'accept');
  const totals = metrics.map((m) => m.total_ms).filter((v): v is number => v != null);
  return {
    product: p?.product ?? null,
    qty: p?.qty ? units(p.qty, p.unit) : null,
    startPrice: rows[0]?.price ?? null,
    finalPrice: closed?.price ?? rows.at(-1)?.price ?? null,
    rounds: rows.filter((r) => r.action === 'counter' || r.action === 'final_offer').length,
    outcome: closed ? 'Deal' : rows.length ? 'No deal' : 'No price discussed',
    languages: [...langs].map((l) => LANG[l] || l).join(', ') || '–',
    avgLatencyMs: totals.length ? Math.round(totals.reduce((a, b) => a + b, 0) / totals.length) : null,
    tokens: metrics.reduce((a, m) => a + (m.tokens || 0), 0),
    seconds,
  };
}

function lines(s: Summary): [string, string][] {
  return [
    ['Item', s.product ?? '–'],
    ['Quantity', s.qty ?? '–'],
    ['First rate', rupees(s.startPrice)],
    [s.outcome === 'Deal' ? 'Deal at' : 'Last rate', rupees(s.finalPrice)],
    ['Times the shop came down', String(s.rounds)],
    ['Outcome', s.outcome],
    ['Average wait for a reply', s.avgLatencyMs == null ? '–' : `${(s.avgLatencyMs / 1000).toFixed(2)} s`],
    ['Cost of the call', `₹0 on Groq's free tier (${s.tokens.toLocaleString('en-IN')} tokens)`],
    ['Call length', `${s.seconds} s`],
  ];
}

export function renderSlip(dl: HTMLElement, s: Summary) {
  dl.replaceChildren();
  for (const [k, v] of lines(s)) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    if (k === 'Deal at') dd.className = 'deal';
    if (k === 'Outcome') dd.className = s.outcome === 'Deal' ? 'outcome deal' : 'outcome';
    dl.append(dt, dd);
  }
  (dl as any).__summary = s;
}

/** Draws the slip on a canvas in the page's own fonts and colours, then downloads it. */
export async function saveSlipImage(slip: HTMLElement) {
  const s: Summary | undefined = (slip.querySelector('dl') as any)?.__summary;
  if (!s) return;
  await document.fonts.ready;
  const css = getComputedStyle(document.documentElement);
  const c = (name: string) => css.getPropertyValue(name).trim();
  const rows = lines(s);
  const W = 720;
  const H = 150 + rows.length * 46 + 50;
  const canvas = document.createElement('canvas');
  const dpr = 2;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const g = canvas.getContext('2d')!;
  g.scale(dpr, dpr);
  g.fillStyle = c('--surface');
  g.fillRect(0, 0, W, H);
  // a band in the app's sidebar colour, with the store's name
  g.fillStyle = c('--rail');
  g.fillRect(0, 0, W, 104);
  g.fillStyle = c('--on-rail');
  g.font = `600 34px ${c('--font')}`;
  g.fillText('Call summary', 40, 58);
  g.globalAlpha = 0.75;
  g.font = `18px ${c('--font')}`;
  g.fillText('VoiceDesk demo call to T-Mart', 40, 86);
  g.globalAlpha = 1;

  g.strokeStyle = c('--line');
  g.lineWidth = 1;
  rows.forEach(([k, v], i) => {
    const y = 152 + i * 46;
    g.beginPath();
    g.moveTo(40, y + 16.5);
    g.lineTo(W - 40, y + 16.5);
    g.stroke();
    g.fillStyle = c('--ink-soft');
    g.font = `18px ${c('--font')}`;
    g.fillText(k, 40, y);
    const deal = k === 'Deal at';
    g.fillStyle = deal ? c('--accent') : c('--ink');
    g.font = deal ? `700 24px ${c('--font')}` : `500 18px ${c('--font')}`;
    const text = v.length > 30 ? `${v.slice(0, 29)}…` : v;
    g.textAlign = 'right';
    g.fillText(text, W - 40, y);
    g.textAlign = 'left';
  });
  g.fillStyle = c('--ink-soft');
  g.font = `14px ${c('--font')}`;
  g.fillText('Prices set by fixed rules; the AI only spoke them.', 40, H - 22);

  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = 'voicedesk-call-summary.png';
  a.click();
}
