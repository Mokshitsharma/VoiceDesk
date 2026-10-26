import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createServer } from '../src/app.js';
import { Client } from '../src/models/Client.js';
import { Booking } from '../src/models/Booking.js';
import { CallSession, CallTurn } from '../src/models/CallSession.js';
import { persistCall, enqueuePersistCall } from '../src/services/calls/postCall.js';
import { createBooking, BookingValidationError } from '../src/services/booking/bookingService.js';
import { resolveApiKey, cacheStats, clearClientCache, attachInvalidationBus, invalidateClient } from '../src/middleware/auth.js';
import { JobQueue } from '../src/util/jobQueue.js';
import { makeClientConfig } from './helpers/mocks.js';

let mongod;
let srv;
let base;
let A;
let B;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri('vdtest'));
  await Promise.all([Client.syncIndexes(), Booking.syncIndexes(), CallSession.syncIndexes(), CallTurn.syncIndexes()]);
  A = await Client.create({ businessName: 'A Clinic', config: makeClientConfig({ greeting: 'A' }) });
  B = await Client.create({ businessName: 'B Salon', config: makeClientConfig({ greeting: 'B' }) });
  srv = createServer();
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
});

after(async () => {
  await srv.shutdown({ graceMs: 200 });
  await mongoose.disconnect();
  await mongod.stop();
});

const api = (path, key, opts = {}) =>
  fetch(`${base}/api/clients${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}), ...(opts.headers || {}) },
  });

const call = (client, outcome, extra = {}) => ({
  callId: `call-${Math.random().toString(36).slice(2)}`,
  clientId: client._id,
  startedAt: new Date(),
  endedAt: new Date(),
  turns: [
    { speaker: 'caller', text: 'my number is 98765 43210, card 4111 1111 1111 1111', timestamp: new Date() },
    { speaker: 'agent', text: 'Thanks', timestamp: new Date() },
  ],
  timings: [{ intent: 'faq', stt_ms: 1, llm_ms: 2, tts_ms: 3, total_ms: 6 }],
  outcome,
  ...extra,
});

test('REST requires a valid key', async () => {
  assert.equal((await api('/me')).status, 401);
  assert.equal((await api('/me', 'vd_wrong')).status, 401);
  assert.equal((await api('/me', 'x'.repeat(500))).status, 401);
});

test('tenant isolation over REST: each key sees only its own config, calls, bookings, analytics', async () => {
  await persistCall(call(A, 'booked'));
  await persistCall(call(B, 'escalated'));
  await Booking.create({ clientId: B._id, customerName: 'Zed', customerPhone: '9876543210', slotTime: new Date('2027-01-05T05:00:00Z') });

  const meA = await (await api('/me', A.apiKey)).json();
  assert.equal(meA.businessName, 'A Clinic');
  const callsA = await (await api('/me/calls', A.apiKey)).json();
  assert.ok(callsA.length >= 1 && callsA.every((c) => c.clientId === String(A._id)));
  const bookingsA = await (await api('/me/bookings', A.apiKey)).json();
  assert.equal(bookingsA.length, 0);
  const bookingsB = await (await api('/me/bookings', B.apiKey)).json();
  assert.equal(bookingsB.length, 1);
  const anA = await (await api('/me/analytics', A.apiKey)).json();
  assert.deepEqual(Object.keys(anA.calls), ['booked']);
  assert.equal(anA.turnsByIntent.faq, 1);
  assert.equal(anA.latency.n, 1);
  const anB = await (await api('/me/analytics?days=7', B.apiKey)).json();
  assert.deepEqual(Object.keys(anB.calls), ['escalated']);

  // body/query ids are ignored: A cannot address B
  const sneaky = await (await api(`/me/calls?clientId=${B._id}`, A.apiKey)).json();
  assert.ok(sneaky.every((c) => c.clientId === String(A._id)));
});

test('config PATCH validates fields and invalidates the business-config cache', async () => {
  clearClientCache();
  assert.equal((await api('/me/config', A.apiKey, { method: 'PATCH', body: '[]' })).status, 400);
  assert.equal((await api('/me/config', A.apiKey, { method: 'PATCH', body: JSON.stringify({ apiKey: 'steal' }) })).status, 400);
  assert.equal((await api('/me/config', A.apiKey, { method: 'PATCH', body: '{bad' })).status, 400);
  const c1 = await resolveApiKey(A.apiKey);
  const c2 = await resolveApiKey(A.apiKey);
  assert.equal(c1, c2); // served from cache
  assert.ok(cacheStats().hits >= 1);
  const r = await api('/me/config', A.apiKey, { method: 'PATCH', body: JSON.stringify({ greeting: 'Updated A' }) });
  assert.equal(r.status, 200);
  const fresh = await resolveApiKey(A.apiKey);
  assert.equal(fresh.config.greeting, 'Updated A', 'stale config must not be served after an admin change');
  const other = await resolveApiKey(B.apiKey);
  assert.equal(other.config.greeting, 'B', 'never cross-tenant');
  assert.ok(cacheStats().hitRatio > 0);
});

test('cache: single-flight on concurrent misses, TTL expiry, cross-instance invalidation via pub/sub', async () => {
  clearClientCache();
  const spy = [];
  const orig = Client.findOne.bind(Client);
  Client.findOne = (q) => {
    spy.push(q);
    return orig(q);
  };
  try {
    const rs = await Promise.all(Array.from({ length: 10 }, () => resolveApiKey(B.apiKey)));
    assert.equal(spy.length, 1);
    assert.ok(rs.every((c) => String(c._id) === String(B._id)));
    await resolveApiKey(B.apiKey, { now: Date.now() + 10 * 60_000 }); // past TTL -> refetch
    assert.equal(spy.length, 2);

    const bus = new EventEmitter();
    const sent = [];
    const pub = { publish: async (ch, id) => sent.push([ch, id]) };
    const sub = Object.assign(new EventEmitter(), { subscribe: async () => {} });
    attachInvalidationBus(pub, sub);
    invalidateClient(B._id);
    assert.equal(sent.length, 1);
    await resolveApiKey(B.apiKey);
    const before = spy.length;
    sub.emit('message', sent[0][0], String(B._id)); // another instance invalidated B
    await resolveApiKey(B.apiKey);
    assert.equal(spy.length, before + 1);
    void bus;
  } finally {
    Client.findOne = orig;
    clearClientCache();
  }
});

test('post-call persistence is idempotent and stores redacted transcripts', async () => {
  const rec = call(A, 'faq_answered');
  await persistCall(rec);
  await persistCall(rec); // retry after partial failure must not duplicate
  assert.equal(await CallSession.countDocuments({ callId: rec.callId }), 1);
  assert.equal(await CallTurn.countDocuments({ callId: rec.callId }), 1);
  const doc = await CallSession.findOne({ callId: rec.callId }).lean();
  assert.equal(doc.transcript[0].text, 'my number is [PHONE], card [CARD]');
  const q = new JobQueue({ baseDelayMs: 1 });
  assert.ok(enqueuePersistCall(call(B, 'abandoned'), q));
  assert.equal(await q.drain(2000), true);
  assert.equal(q.processed, 1);
});

test('retention: TTL indexes exist on call and turn collections', async () => {
  const sIdx = await CallSession.collection.indexes();
  const tIdx = await CallTurn.collection.indexes();
  const ttl = (idx) => idx.find((i) => i.name === 'retention_ttl');
  assert.equal(ttl(sIdx).expireAfterSeconds, 30 * 24 * 3600);
  assert.equal(ttl(tIdx).expireAfterSeconds, 30 * 24 * 3600);
});

test('analytics query uses the clientId index (no collection scan)', async () => {
  const plan = await CallTurn.find({ clientId: A._id, createdAt: { $gte: new Date(0) } }).explain('queryPlanner');
  const s = JSON.stringify(plan.queryPlanner.winningPlan);
  assert.ok(s.includes('IXSCAN') && !s.includes('COLLSCAN'), s);
});

test('booking: validated, re-checked at write time, double-booking race has exactly one winner', async () => {
  const cfg = makeClientConfig();
  const now = new Date('2026-10-26T04:30:00Z');
  const slot = new Date('2026-10-28T06:30:00Z'); // Wed 12:00 IST
  const req = (name) => createBooking({ clientId: A._id, callSessionId: null, customerName: name, customerPhone: '9876543210', slotTime: slot }, cfg, now);
  const results = await Promise.allSettled([req('One'), req('Two'), req('Three')]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof BookingValidationError));
  assert.equal(ok[0].value.persisted, true);
  assert.equal(await Booking.countDocuments({ clientId: A._id, slotTime: slot }), 1);
  await assert.rejects(req('Four'), (e) => e.reason === 'slot already taken');
  // overlapping (not identical) slot is also refused
  await assert.rejects(
    createBooking({ clientId: A._id, customerName: 'Five', customerPhone: '9876543210', slotTime: new Date(slot.getTime() + 10 * 60_000) }, cfg, now),
    BookingValidationError,
  );
});
