/**
 * The parchi: the call summed up on a paper slip, and saved as a PNG drawn on a canvas.
 */
import type { Ledger } from './ledger';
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
    qty: p?.qty ? `${p.qty} ${p.unit}` : null,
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
    ['Spoken in', s.languages],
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
  const H = 170 + rows.length * 46 + 70;
  const canvas = document.createElement('canvas');
  const dpr = 2;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const g = canvas.getContext('2d')!;
  g.scale(dpr, dpr);
  g.fillStyle = c('--paper');
  g.fillRect(0, 0, W, H);
  // ledger rules
  g.strokeStyle = c('--rule');
  g.lineWidth = 1;
  for (let y = 150; y < H - 40; y += 46) {
    g.beginPath();
    g.moveTo(40, y + 0.5);
    g.lineTo(W - 40, y + 0.5);
    g.stroke();
  }
  // red margin line
  g.strokeStyle = c('--alta');
  g.beginPath();
  g.moveTo(W - 250.5, 120);
  g.lineTo(W - 250.5, H - 40);
  g.stroke();

  g.fillStyle = c('--alta');
  g.font = `48px ${c('--display')}`;
  g.fillText('Parchi', 40, 80);
  g.fillStyle = c('--ink');
  g.font = `18px ${c('--ui')}`;
  g.fillText('VoiceDesk demo call', 40, 112);

  rows.forEach(([k, v], i) => {
    const y = 140 + i * 46;
    g.fillStyle = c('--ink');
    g.font = `18px ${c('--ui')}`;
    g.fillText(k, 40, y);
    const deal = k === 'Deal at';
    g.fillStyle = deal ? c('--alta') : c('--ink');
    g.font = deal ? `26px ${c('--display')}` : `18px ${c('--ui')}`;
    const text = v.length > 30 ? `${v.slice(0, 29)}…` : v;
    g.fillText(text, W - 236, y);
    if (deal) {
      g.strokeStyle = c('--haldi');
      g.lineWidth = 3;
      g.beginPath();
      g.ellipse(W - 236 + g.measureText(text).width / 2, y - 8, g.measureText(text).width / 2 + 14, 20, -0.05, 0, Math.PI * 2);
      g.stroke();
    }
  });
  g.fillStyle = c('--ink');
  g.globalAlpha = 0.7;
  g.font = `14px ${c('--ui')}`;
  g.fillText('Prices set by fixed rules; the AI only spoke them.', 40, H - 18);

  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = 'voicedesk-parchi.png';
  a.click();
}
