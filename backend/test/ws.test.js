import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer, isOriginAllowed } from '../src/app.js';
import { config } from '../src/config/index.js';
import { resetCallLimiter } from '../src/ws/callLimiter.js';
import { ScriptedStt, MockTts, MockLlm, makeClient, waitFor } from './helpers/mocks.js';

const tenantA = makeClient();
const tenantB = makeClient({ greeting: 'Hello from B.' });
const KEYS = { vd_keyA: tenantA, vd_keyB: tenantB };
const persisted = [];

let srv;
let base;
const savedLimits = { ...config.limits };

before(async () => {
  config.security.wsAuthTimeoutMs = 300;
  srv = createServer({
    resolveApiKey: async (k) => KEYS[k] || null,
    mongoReady: () => true,
    handlerDeps: { createStt: () => new ScriptedStt(), tts: new MockTts(), llm: new MockLlm(), persist: (r) => persisted.push(r) },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${srv.server.address().port}`;
});

after(async () => {
  Object.assign(config.limits, savedLimits);
  await srv.shutdown({ graceMs: 500 });
});

beforeEach(() => {
  resetCallLimiter();
  Object.assign(config.limits, { maxConcurrentCalls: 20, maxConcurrentCallsPerIp: 1000, maxCallsPerIpPerMinute: 1000, maxConcurrentCallsPerClient: 1000 });
});

/** Opens a socket, optionally authenticates; resolves with { ws, msgs, closed } helpers. */
function connect({ key, origin, path = '/call/connect', first, extra = [] } = {}) {
  const ws = new WebSocket(`ws://${base}${path}`, origin ? { headers: { Origin: origin } } : {});
  const msgs = [];
  const state = { ws, msgs, close: null, httpStatus: null };
  ws.on('message', (d, bin) => {
    if (!bin) msgs.push(JSON.parse(d.toString()));
  });
  ws.on('close', (code, reason) => (state.close = { code, reason: reason.toString() }));
  ws.on('unexpected-response', (_req, res) => {
    state.httpStatus = res.statusCode;
    state.close = { code: -1 };
  });
  ws.on('error', () => {});
  ws.on('open', () => {
    if (first !== undefined) ws.send(first);
    else if (key) ws.send(JSON.stringify({ type: 'auth', apiKey: key }));
    for (const m of extra) ws.send(JSON.stringify(m));
  });
  return state;
}

const ready = (s) => waitFor(() => s.msgs.find((m) => m.type === 'ready') || s.close, 3000);
const closed = (s) => waitFor(() => s.close, 3000);

test('origin policy helper', () => {
  assert.ok(isOriginAllowed(undefined, 'a.com'));
  assert.ok(isOriginAllowed('https://a.com', 'a.com'));
  assert.ok(!isOriginAllowed('https://evil.com', 'a.com'));
  assert.ok(isOriginAllowed('https://app.b.com', 'a.com', ['https://app.b.com']));
  assert.ok(!isOriginAllowed('not a url', 'a.com'));
});

test('auth in first message succeeds; key never needed in the URL', async () => {
  const s = connect({ key: 'vd_keyA' });
  const m = await ready(s);
  assert.equal(m.type, 'ready');
  s.ws.close();
});

test('key in the URL is ignored: no auth message -> 4401 after timeout', async () => {
  const s = connect({ path: '/call/connect?apiKey=vd_keyA' });
  const c = await closed(s);
  assert.equal(c.code, 4401);
  assert.ok(!s.msgs.some((m) => m.type === 'ready'));
});

test('wrong key, non-auth first message and binary first frame are all rejected with 4401', async () => {
  for (const first of [JSON.stringify({ type: 'auth', apiKey: 'vd_nope' }), JSON.stringify({ type: 'start' }), Buffer.alloc(640), 'garbage']) {
    const s = connect({ first });
    const c = await closed(s);
    assert.equal(c.code, 4401, String(first).slice(0, 20));
  }
});

test('cross-site Origin is refused at the upgrade (403); same-origin and allowlisted pass', async () => {
  const bad = connect({ key: 'vd_keyA', origin: 'https://evil.example' });
  await closed(bad);
  assert.equal(bad.httpStatus, 403);
  const same = connect({ key: 'vd_keyA', origin: `http://${base}` });
  assert.equal((await ready(same)).type, 'ready');
  same.ws.close();
  config.security.allowedOrigins = ['https://app.example'];
  const listed = connect({ key: 'vd_keyA', origin: 'https://app.example' });
  assert.equal((await ready(listed)).type, 'ready');
  listed.ws.close();
  config.security.allowedOrigins = [];
});

test('unknown path is dropped', async () => {
  const s = connect({ path: '/other', key: 'vd_keyA' });
  await closed(s);
});

test('frames over WS_MAX_PAYLOAD_BYTES close the socket with 1009', async () => {
  const s = connect({ key: 'vd_keyA' });
  await ready(s);
  s.ws.send(Buffer.alloc(config.security.wsMaxPayloadBytes + 1024));
  const c = await closed(s);
  assert.equal(c.code, 1009);
});

test('messages sent right after auth are not lost (greeting with disclosure plays)', async () => {
  const s = connect({ key: 'vd_keyB', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
  const greet = await waitFor(() => s.msgs.find((m) => m.type === 'agent_text'));
  assert.ok(greet.text.endsWith('Hello from B.'));
  assert.ok(greet.text.startsWith(config.security.aiDisclosure));
  s.ws.close();
});

test('tenant isolation: a call is bound to the tenant of the key that authenticated it', async () => {
  persisted.length = 0;
  const a = connect({ key: 'vd_keyA', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
  const b = connect({ key: 'vd_keyB', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
  const ga = await waitFor(() => a.msgs.find((m) => m.type === 'agent_text'));
  const gb = await waitFor(() => b.msgs.find((m) => m.type === 'agent_text'));
  assert.ok(!ga.text.includes('Hello from B.'));
  assert.ok(gb.text.includes('Hello from B.'));
  a.ws.close();
  b.ws.close();
  const ids = () => new Set(persisted.map((r) => String(r.clientId)));
  await waitFor(() => ids().has(String(tenantA._id)) && ids().has(String(tenantB._id)));
  // each record's transcript greeting matches its own tenant
  for (const r of persisted) {
    const greet = r.turns[0].text;
    assert.equal(greet.includes('Hello from B.'), String(r.clientId) === String(tenantB._id));
  }
});

test('concurrency: exactly 20 calls accepted, the 21st gets 4429, a slot frees on hang-up', async () => {
  const calls = Array.from({ length: 20 }, () => connect({ key: 'vd_keyA' }));
  const results = await Promise.all(calls.map(ready));
  assert.equal(results.filter((m) => m.type === 'ready').length, 20);
  const extra = connect({ key: 'vd_keyB' });
  const c = await closed(extra);
  assert.equal(c.code, 4429);
  assert.equal(extra.msgs.find((m) => m.type === 'error').code, 429);
  calls[0].ws.close();
  await closed(calls[0]);
  await new Promise((r) => setTimeout(r, 50));
  const again = connect({ key: 'vd_keyB' });
  assert.equal((await ready(again)).type, 'ready');
  for (const s of [...calls.slice(1), again]) s.ws.close();
  await Promise.all([...calls.slice(1), again].map(closed));
});

test('per-tenant cap: one tenant at its cap does not block another tenant', async () => {
  config.limits.maxConcurrentCallsPerClient = 2;
  const a = [connect({ key: 'vd_keyA' }), connect({ key: 'vd_keyA' })];
  await Promise.all(a.map(ready));
  const a3 = connect({ key: 'vd_keyA' });
  assert.equal((await closed(a3)).code, 4429);
  const b = connect({ key: 'vd_keyB' });
  assert.equal((await ready(b)).type, 'ready');
  for (const s of [...a, b]) s.ws.close();
  await Promise.all([...a, b].map(closed));
});

test('REST: security headers, strict CORS, health, readiness, metrics', async () => {
  const r = await fetch(`http://${base}/healthz`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.ok(r.headers.get('x-request-id'));
  config.security.allowedOrigins = ['https://app.example'];
  const ok = await fetch(`http://${base}/healthz`, { headers: { Origin: 'https://app.example' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example');
  config.security.allowedOrigins = [];
  assert.equal((await fetch(`http://${base}/readyz`)).status, 200);
  const m = await (await fetch(`http://${base}/metrics`)).text();
  assert.match(m, /voicedesk_active_calls/);
  assert.match(m, /voicedesk_ws_rejected_total\{reason="origin"\}/);
  const big = await fetch(`http://${base}/api/clients/me/config`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ greeting: 'x'.repeat(200_000) }),
  });
  assert.equal(big.status, 413);
});

test('graceful shutdown tells live callers and refuses new ones', async () => {
  const local = createServer({
    resolveApiKey: async (k) => KEYS[k] || null,
    mongoReady: () => true,
    handlerDeps: { createStt: () => new ScriptedStt(), tts: new MockTts(), llm: new MockLlm(), persist: () => {} },
  });
  await new Promise((r) => local.server.listen(0, '127.0.0.1', r));
  const port = local.server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/call/connect`);
  const msgs = [];
  ws.on('message', (d, bin) => !bin && msgs.push(JSON.parse(d)));
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', apiKey: 'vd_keyA' })));
  await waitFor(() => msgs.find((m) => m.type === 'ready'));
  const done = local.shutdown({ graceMs: 1000 });
  await waitFor(() => msgs.find((m) => m.type === 'call_should_end'));
  assert.equal(msgs.find((m) => m.type === 'call_should_end').reason, 'server_shutdown');
  assert.equal(local.state.draining, true);
  await done;
});
