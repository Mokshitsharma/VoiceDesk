// Shared eval helpers: seeded RNG, bootstrap CIs, Clopper-Pearson, results/ storage.
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SEED = 20261026;
export const B = 10_000;

export function rng(seed = SEED) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantile(xs, q) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo);
}

/**
 * Percentile bootstrap. `groups` is an array of clusters (arrays of items); resampling is
 * by cluster (cluster bootstrap). For i.i.d. data pass each item as its own cluster.
 */
export function bootstrap(groups, stat, { b = B, seed = SEED } = {}) {
  const r = rng(seed);
  const vals = [];
  for (let i = 0; i < b; i++) {
    const sample = [];
    for (let j = 0; j < groups.length; j++) sample.push(...groups[Math.floor(r() * groups.length)]);
    const v = stat(sample);
    if (v != null && !Number.isNaN(v)) vals.push(v);
  }
  return [quantile(vals, 0.025), quantile(vals, 0.975)];
}

export function metric(items, stat, groups) {
  const g = groups || items.map((x) => [x]);
  const [ci_low, ci_high] = bootstrap(g, stat);
  return { value: stat(items), ci_low, ci_high, n: items.length };
}

function logChoose(n, k) {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}
function binomCdf(k, n, p) {
  if (k < 0) return 0;
  if (k >= n) return 1;
  let s = 0;
  for (let i = 0; i <= k; i++) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p));
  return s;
}
function bisect(f, lo = 0, hi = 1) {
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid)) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}
/** Exact (Clopper-Pearson) 95% CI for k successes out of n. */
export function clopperPearson(k, n, alpha = 0.05) {
  const lo = k === 0 ? 0 : bisect((p) => 1 - binomCdf(k - 1, n, p) >= alpha / 2);
  const hi = k === n ? 1 : bisect((p) => binomCdf(k, n, p) <= alpha / 2);
  return { value: k / n, ci_low: lo, ci_high: hi, n, method: 'clopper-pearson' };
}

const sh = (c) => {
  try {
    return execSync(c, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
};
export const sha256 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Writes results/runs/<ts>-<name>/{manifest,metrics,items,report}, index.sqlite, latest.json. */
export async function saveRun({ name, startedAt, config, datasetPaths, metrics, items, report }) {
  const ts = startedAt.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const runId = `${ts}-${name}`;
  const dir = join(ROOT, 'results', 'runs', runId);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    run_id: runId,
    project: 'voicedesk',
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    git_sha: sh('git rev-parse HEAD'),
    git_dirty: !!sh('git status --porcelain'),
    config_hash: sha256(JSON.stringify(config)),
    dataset_hash: sha256(datasetPaths.map((p) => readFileSync(p, 'utf8')).join('\n')),
    seed: SEED,
    bootstrap_resamples: B,
    versions: { node: process.version },
    command: 'cd backend && npm run eval',
    config,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify(metrics, null, 2));
  writeFileSync(join(dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
  writeFileSync(join(dir, 'report.md'), report);
  writeFileSync(join(ROOT, 'results', 'latest.json'), JSON.stringify({ run_id: runId, metrics }, null, 2));

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(ROOT, 'results', 'index.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, name TEXT, started_at TEXT, git_sha TEXT, git_dirty INTEGER, config_hash TEXT, dataset_hash TEXT, seed INTEGER);
           CREATE TABLE IF NOT EXISTS metrics (run_id TEXT, metric TEXT, value REAL, ci_low REAL, ci_high REAL, n INTEGER, PRIMARY KEY (run_id, metric));`);
  db.prepare('INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?,?,?,?)').run(runId, name, manifest.started_at, manifest.git_sha, manifest.git_dirty ? 1 : 0, manifest.config_hash, manifest.dataset_hash, SEED);
  const ins = db.prepare('INSERT OR REPLACE INTO metrics VALUES (?,?,?,?,?,?)');
  for (const [k, m] of Object.entries(metrics)) ins.run(runId, k, m.value, m.ci_low ?? null, m.ci_high ?? null, m.n ?? null);
  db.close();
  return { runId, dir };
}

/** Replaces the README block between the <!-- TAG:START --> / <!-- TAG:END --> markers. */
export function writeReadmeBlock(md, tag = 'RESULTS', heading = 'Measured results') {
  const p = join(ROOT, 'README.md');
  if (!existsSync(p)) return;
  const src = readFileSync(p, 'utf8');
  const re = new RegExp(`<!-- ${tag}:START -->[\\s\\S]*<!-- ${tag}:END -->`);
  const block = `<!-- ${tag}:START -->\n${md}\n<!-- ${tag}:END -->`;
  const out = re.test(src) ? src.replace(re, () => block) : `${src.trimEnd()}\n\n## ${heading}\n\n${block}\n`;
  writeFileSync(p, out);
}
