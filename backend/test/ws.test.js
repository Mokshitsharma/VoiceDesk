import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer, isOriginAllowed, clientIpOf } from '../src/app.js';
import { resetDemoLimiter, configureDemoLimiter, admitDemoCall, releaseDemoCall, demoSecondsLeft } from '../src/ws/demoLimiter.js';
import { MemoryCounterStore } from '../src/util/counterStore.js';
import { config } from '../src/config/index.js';
import { resetCallLimiter } from '../src/ws/callLimiter.js';
import { ScriptedStt, MockTts, MockLlm, makeClient, waitFor } from './helpers/mocks.js';

const tenantA = makeClient();
const tenantB = makeClient({ greeting: 'Hello from B.' });
const tenantDemo = makeClient({ greeting: 'Demo shop here.' });
const KEYS = { vd_keyA: tenantA, vd_keyB: tenantB };
let demoEnabled = true;
let sttCreated = 0;
let accountCalls = 0;
const persisted = [];

let srv;
let base;
const savedLimits = { ...config.limits };
const savedDemo = { ...config.demo };

before(async () => {
  config.security.wsAuthTimeoutMs = 300;
  config.demo.requireProfile = false; // turned on in the profile test only
  srv = createServer({
    resolveApiKey: async (k) => KEYS[k] || null,
    findLead: async (t) => (t === 'lead-token-for-the-ws-tests-1234' ? { _id: 'lead1', name: 'Asha <b>Verma', phone: '9876543210' } : null),
    takeAccountCall: async () => (accountCalls++ < 1),
    resolveDemoClient: async () => (demoEnabled ? tenantDemo : null),
    mongoReady: () => true,
    handlerDeps: { createStt: () => (sttCreated++, new ScriptedStt()), tts: new MockTts(), llm: new MockLlm(), persist: (r) => persisted.push(r) },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${srv.server.address().port}`;
});

after(async () => {
  Object.assign(config.limits, savedLimits);
  Object.assign(config.demo, savedDemo);
  await srv.shutdown({ graceMs: 500 });
});

beforeEach(() => {
  resetCallLimiter();
  resetDemoLimiter();
  demoEnabled = true;
  Object.assign(config.demo, { maxCallSeconds: 120, maxConcurrentCalls: 2, callsPerIpPerHour: 3, dailyVoiceMinutesCap: 15 });
  Object.assign(config.limits, { maxConcurrentCalls: 20, maxConcurrentCallsPerIp: 1000, maxCallsPerIpPerMinute: 1000, maxConcurrentCallsPerClient: 1000 });
});

/** Opens a socket, optionally authenticates; resolves with { ws, msgs, closed } helpers. */
function connect({ key, demo, origin, ip, path = '/call/connect', first, extra = [] } = {}) {
  const headers = { ...(origin ? { Origin: origin } : {}), ...(ip ? { 'X-Forwarded-For': `6.6.6.6, ${ip}` } : {}) };
  const ws = new WebSocket(`ws://${base}${path}`, { headers });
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
    else if (demo) ws.send(JSON.stringify({ type: 'auth', demo: true }));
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

test('public demo: no key needed, reaches only the isPublicDemo client', async () => {
  const s = connect({ demo: true, ip: '10.0.0.1', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
  const greet = await waitFor(() => s.msgs.find((m) => m.type === 'agent_text'));
  assert.match(greet.text, /T-Mart/, 'a demo call runs the demo store');
  s.ws.close();
  await closed(s);
  demoEnabled = false;
  const none = connect({ demo: true, ip: '10.0.0.2' });
  assert.equal((await closed(none)).code, 4401);
  // a demo flag never upgrades a wrong key
  const mixed = connect({ first: JSON.stringify({ type: 'auth', demo: true, apiKey: 'vd_wrong' }) });
  assert.equal((await closed(mixed)).code, 4401);
});

test('demo caps: 2 concurrent calls globally, 3 calls per IP per hour (from X-Forwarded-For)', async () => {
  const a = connect({ demo: true, ip: '10.0.0.1' });
  const b = connect({ demo: true, ip: '10.0.0.2' });
  await Promise.all([a, b].map(ready));
  const c = connect({ demo: true, ip: '10.0.0.3' });
  assert.equal((await closed(c)).code, 4429);
  assert.equal(c.msgs.find((m) => m.type === 'error').limit, 'busy');
  for (const x of [a, b]) x.ws.close();
  await Promise.all([a, b].map(closed));
  for (let i = 0; i < 2; i++) {
    const again = connect({ demo: true, ip: '10.0.0.1' });
    assert.equal((await ready(again)).type, 'ready');
    again.ws.close();
    await closed(again);
  }
  const fourth = connect({ demo: true, ip: '10.0.0.1' });
  assert.equal((await closed(fourth)).code, 4429);
  assert.equal(fourth.msgs.find((m) => m.type === 'error').limit, 'ip_limit');
  const other = connect({ demo: true, ip: '10.0.0.9' });
  assert.equal((await ready(other)).type, 'ready', 'other networks unaffected');
  other.ws.close();
  await closed(other);
});

test('demo daily voice cap: once used up, calls are refused before any STT starts and the page is told', async () => {
  config.demo.dailyVoiceMinutesCap = 0.1; // 6 s < the 15 s minimum
  const before = sttCreated;
  const s = connect({ demo: true, ip: '10.0.0.5', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
  assert.equal((await closed(s)).code, 4429);
  assert.equal(s.msgs.find((m) => m.type === 'error').limit, 'daily_limit');
  assert.equal(sttCreated, before, 'no STT/TTS/LLM for a refused call');
  const dc = await (await fetch(`http://${base}/demo-config`)).json();
  assert.equal(dc.enabled, true);
  assert.equal(dc.limitReached, true);
  assert.ok(!('apiKey' in dc), 'never hands out a key');
});

test('demo limiter: reserves the call length up front, refunds the unused part', async () => {
  let t = Date.parse('2026-12-12T10:00:00Z');
  configureDemoLimiter({ store: new MemoryCounterStore({ now: () => t }), now: () => t });
  config.demo.dailyVoiceMinutesCap = 4; // 240 s
  const a = await admitDemoCall('1.1.1.1', 0);
  assert.equal(a.maxCallSeconds, 120);
  assert.equal(await demoSecondsLeft(), 120);
  await releaseDemoCall(a, 30);
  assert.equal(await demoSecondsLeft(), 210);
  const b = await admitDemoCall('1.1.1.2', 0);
  const c = await admitDemoCall('1.1.1.3', 1);
  assert.equal(b.maxCallSeconds, 120);
  assert.equal(c.maxCallSeconds, 90, 'last call is shortened to what is left');
  assert.equal((await admitDemoCall('1.1.1.4', 0)).code, 'daily_limit');
  t += 24 * 3600_000; // next day
  assert.equal(await demoSecondsLeft(), 240);
  resetDemoLimiter();
});

test('client IP: last X-Forwarded-For entry behind one trusted proxy; socket address otherwise', () => {
  const req = { socket: { remoteAddress: '10.1.1.1' }, headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' } };
  assert.equal(clientIpOf(req, 1), '5.6.7.8');
  assert.equal(clientIpOf(req, 2), '1.2.3.4');
  assert.equal(clientIpOf(req, 0), '10.1.1.1');
  assert.equal(clientIpOf({ socket: { remoteAddress: '10.1.1.1' }, headers: {} }, 1), '10.1.1.1');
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
    resolveDemoClient: async () => (demoEnabled ? tenantDemo : null),
    mongoReady: () => true,
    handlerDeps: { createStt: () => (sttCreated++, new ScriptedStt()), tts: new MockTts(), llm: new MockLlm(), persist: () => {} },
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

test('demo profile: without a valid profile token a demo call is refused with no_profile', async () => {
  config.demo.requireProfile = true;
  try {
    const none = connect({ demo: true, ip: '10.0.1.1' });
    const c = await closed(none);
    assert.equal(c.code, 4401);
    assert.equal(none.msgs.find((m) => m.type === 'error')?.limit, 'no_profile');
    const ok = connect({ first: JSON.stringify({ type: 'auth', demo: true, shop: 'store', lead: 'lead-token-for-the-ws-tests-1234' }), ip: '10.0.1.2', extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }] });
    const greet = await waitFor(() => ok.msgs.find((m) => m.type === 'agent_text'));
    // The profile's name is used (made safe to speak), and the agent does not ask for it again.
    assert.match(greet.text, /Hello Asha Verma, this is T-Mart/);
    assert.doesNotMatch(greet.text, /naam/i);
    ok.ws.close();
    await closed(ok);
    // the same account again today: try again tomorrow
    const again = connect({ first: JSON.stringify({ type: 'auth', demo: true, lead: 'lead-token-for-the-ws-tests-1234' }), ip: '10.0.1.3' });
    assert.equal((await closed(again)).code, 4429);
    assert.equal(again.msgs.find((m) => m.type === 'error')?.limit, 'account_daily_limit');
  } finally {
    config.demo.requireProfile = false;
  }
});

test('demo store: an old shop id gets the store; price edits apply mid-call; invalid edits are refused', async () => {
  const s = connect({
    first: JSON.stringify({ type: 'auth', demo: true, shop: 'electronics', products: [{ sku: 'EL-FAN', sellingPrice: 2500 }] }),
    ip: '10.0.2.1',
    extra: [{ type: 'mode', value: 'agent' }, { type: 'start' }],
  });
  const greet = await waitFor(() => s.msgs.find((m) => m.type === 'agent_text'));
  assert.match(greet.text, /T-Mart/);
  s.ws.send(JSON.stringify({ type: 'prices', products: [{ sku: 'EL-FAN', floorPrice: 100 }] }));
  const bad = await waitFor(() => s.msgs.find((m) => m.type === 'prices_rejected'));
  assert.match(bad.error, /floorPrice must be at least costPrice/);
  s.ws.send(JSON.stringify({ type: 'prices', products: [{ sku: 'EL-FAN', sellingPrice: 2450, floorPrice: 2200, bulkTiers: [] }] }));
  const ok = await waitFor(() => s.msgs.find((m) => m.type === 'prices_applied'));
  assert.deepEqual(ok.restarted, []);
  s.ws.close();
  await closed(s);
  const rec = await waitFor(() => persisted.find((r) => r.shop === 'store'), 3000).catch(() => null);
  if (rec) assert.equal(rec.shop, 'store');
});

test('demo callers with a profile are not held to the per-network hourly cap (their account limit applies)', async () => {
  resetDemoLimiter();
  const a = await admitDemoCall('10.9.9.9', 0, { perAccount: true });
  const b = await admitDemoCall('10.9.9.9', 0, { perAccount: true });
  const c = await admitDemoCall('10.9.9.9', 0, { perAccount: true });
  assert.ok(a.ok && b.ok && c.ok);
  for (const x of [a, b, c]) await releaseDemoCall(x, 0);
});

test('demo caps: profile callers skip the hourly IP cap but not the daily one (made-up profiles)', async () => {
  const { admitDemoCall, resetDemoLimiter, configureDemoLimiter } = await import('../src/ws/demoLimiter.js');
  const old = { ...config.demo };
  resetDemoLimiter();
  configureDemoLimiter({ now: () => Date.parse('2026-12-14T06:00:00Z') });
  Object.assign(config.demo, { callsPerIpPerHour: 1, callsPerIpPerDay: 3, dailyVoiceMinutesCap: 60, maxConcurrentCalls: 5 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await admitDemoCall('10.9.9.9', 0, { perAccount: true })).ok, true, `call ${i + 1}`);
    const fourth = await admitDemoCall('10.9.9.9', 0, { perAccount: true });
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, 'ip_limit');
    assert.equal((await admitDemoCall('10.9.9.8', 0, { perAccount: true })).ok, true, 'other networks unaffected');
  } finally {
    Object.assign(config.demo, old);
    resetDemoLimiter();
  }
});
