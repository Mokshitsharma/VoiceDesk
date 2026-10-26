/**
 * Tiny in-process Prometheus-style metrics (no extra dependency). Exposed on /metrics.
 */
const counters = new Map(); // name{labels} -> number
const gauges = new Map();
const histograms = new Map(); // name -> { counts, sum, count }

const BUCKETS_MS = [50, 100, 250, 500, 1000, 1500, 2500, 5000];

const key = (name, labels = {}) => {
  const l = Object.entries(labels)
    .map(([k, v]) => `${k}="${String(v).replace(/"/g, '')}"`)
    .join(',');
  return l ? `${name}{${l}}` : name;
};

export function inc(name, labels, by = 1) {
  const k = key(name, labels);
  counters.set(k, (counters.get(k) || 0) + by);
}

export function setGauge(name, value, labels) {
  gauges.set(key(name, labels), value);
}

export function observe(name, ms) {
  if (ms == null || !Number.isFinite(ms)) return;
  let h = histograms.get(name);
  if (!h) {
    h = { counts: BUCKETS_MS.map(() => 0), sum: 0, count: 0 };
    histograms.set(name, h);
  }
  BUCKETS_MS.forEach((b, i) => {
    if (ms <= b) h.counts[i]++;
  });
  h.sum += ms;
  h.count++;
}

export function counterValue(name, labels) {
  return counters.get(key(name, labels)) || 0;
}

export function renderMetrics(extraGauges = {}) {
  for (const [k, v] of Object.entries(extraGauges)) setGauge(k, v);
  const lines = [];
  for (const [k, v] of counters) lines.push(`${k} ${v}`);
  for (const [k, v] of gauges) lines.push(`${k} ${v}`);
  for (const [name, h] of histograms) {
    BUCKETS_MS.forEach((b, i) => lines.push(`${name}_bucket{le="${b}"} ${h.counts[i]}`));
    lines.push(`${name}_bucket{le="+Inf"} ${h.count}`, `${name}_sum ${h.sum}`, `${name}_count ${h.count}`);
  }
  return `${lines.join('\n')}\n`;
}

export function resetMetrics() {
  counters.clear();
  gauges.clear();
  histograms.clear();
}
