import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createServer } from '../src/app.js';
import { Client, hashApiKey } from '../src/models/Client.js';
import { createClientWithKey, hashPlainKeys, rotateKey } from '../src/services/apiKeys.js';
import { Deal } from '../src/models/Deal.js';
import { Customer } from '../src/models/Customer.js';
import { Order } from '../src/models/Order.js';
import { Lead } from '../src/models/Lead.js';
import { CallSession, CallTurn } from '../src/models/CallSession.js';
import { persistCall, enqueuePersistCall } from '../src/services/calls/postCall.js';
import { findCustomer, findOpenOrder } from '../src/services/customers.js';
import { MongoCounterStore } from '../src/util/counterStore.js';
import { resolveApiKey, cacheStats, clearClientCache, attachInvalidationBus, invalidateClient } from '../src/middleware/auth.js';
import { JobQueue } from '../src/util/jobQueue.js';
import { makeClientConfig, DEMO_PRODUCTS } from './helpers/mocks.js';

let mongod;
let srv;
let base;
let A;
let B;

/** A stored business plus the key it was issued (the database has only the hash). */
const makeBusiness = async (fields) => {
  const { client, apiKey } = await createClientWithKey(fields);
  return { _id: client._id, apiKey };
};

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri('vdtest'));
  await Promise.all([Client.syncIndexes(), Deal.syncIndexes(), Customer.syncIndexes(), CallSession.syncIndexes(), CallTurn.syncIndexes(), Order.syncIndexes(), Lead.syncIndexes()]);
  A = await makeBusiness({ businessName: 'A Traders', config: makeClientConfig({ greeting: 'A' }) });
  B = await makeBusiness({ businessName: 'B Kirana', config: makeClientConfig({ greeting: 'B' }) });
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

const deal = (over = {}) => ({
  sku: 'POHA-25', productName: 'Indori Poha 25 kg', unit: 'bori', qty: 20, finalPrice: 1200, floorPrice: 1170, listPrice: 1220, buyerLastOffer: 1180, rounds: 2, outcome: 'closed', ...over,
});

test('tenant isolation over REST: each key sees only its own config, calls, deals, customers, analytics', async () => {
  await persistCall(call(A, 'closed'));
  await persistCall(call(B, 'escalated', { deals: [deal()], customer: { name: 'Zed', phone: '9876543210' } }));

  const meA = await (await api('/me', A.apiKey)).json();
  assert.equal(meA.businessName, 'A Traders');
  const callsA = await (await api('/me/calls', A.apiKey)).json();
  assert.ok(callsA.length >= 1 && callsA.every((c) => c.clientId === String(A._id)));
  assert.equal((await (await api('/me/deals', A.apiKey)).json()).length, 0);
  const dealsB = await (await api('/me/deals', B.apiKey)).json();
  assert.equal(dealsB.length, 1);
  assert.equal(dealsB[0].marginAboveFloor, 30);
  assert.equal(dealsB[0].marginAboveFloorPct, 2.6);
  assert.equal(dealsB[0].customerName, 'Zed');
  assert.equal((await (await api('/me/customers', A.apiKey)).json()).length, 0);
  const custB = await (await api('/me/customers', B.apiKey)).json();
  assert.equal(custB.length, 1);
  // A cannot edit B's customer even with its id
  assert.equal((await api(`/me/customers/${custB[0]._id}`, A.apiKey, { method: 'PATCH', body: JSON.stringify({ notes: 'x' }) })).status, 404);
  const edited = await api(`/me/customers/${custB[0]._id}`, B.apiKey, { method: 'PATCH', body: JSON.stringify({ notes: 'pays on time' }) });
  assert.equal((await edited.json()).notes, 'pays on time');
  const anA = await (await api('/me/analytics', A.apiKey)).json();
  assert.deepEqual(Object.keys(anA.calls), ['closed']);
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
  const rec = call(A, 'closed', { deals: [deal()] });
  await persistCall(rec);
  await persistCall(rec); // retry after partial failure must not duplicate
  assert.equal(await CallSession.countDocuments({ callId: rec.callId }), 1);
  assert.equal(await CallTurn.countDocuments({ callId: rec.callId }), 1);
  const doc = await CallSession.findOne({ callId: rec.callId }).lean();
  assert.equal(doc.transcript[0].text, 'my number is [PHONE], card [CARD]');
  assert.equal(await Deal.countDocuments({ callId: rec.callId }), 1);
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

test('config PATCH validates products and negotiation settings', async () => {
  const patch = (body) => api('/me/config', A.apiKey, { method: 'PATCH', body: JSON.stringify(body) });
  const bad = structuredClone(DEMO_PRODUCTS.slice(0, 2));
  bad[0].floorPrice = bad[0].costPrice - 1;
  assert.equal((await patch({ products: bad })).status, 400);
  const dup = structuredClone(DEMO_PRODUCTS.slice(0, 2));
  dup[1].sku = dup[0].sku;
  assert.match((await (await patch({ products: dup })).json()).error, /duplicate sku/);
  const tier = structuredClone(DEMO_PRODUCTS.slice(0, 1));
  tier[0].bulkTiers = [{ minQty: 10, pricePerUnit: tier[0].floorPrice - 5 }];
  assert.equal((await patch({ products: tier })).status, 400);
  const good = await patch({ products: DEMO_PRODUCTS.slice(0, 3), negotiation: { maxRounds: 99, concessionStyle: 'weird' } });
  assert.equal(good.status, 200);
  const body = await good.json();
  assert.equal(body.config.products.length, 3);
  assert.equal(body.config.negotiation.maxRounds, 10);
  assert.equal(body.config.negotiation.concessionStyle, 'normal');
});

test('customers: created after a call, found again by phone or by name, purchases tracked', async () => {
  const rec = call(A, 'closed', { deals: [deal({ qty: 10 })], customer: { name: 'Suresh', phone: '9811122233' } });
  await persistCall(rec);
  const byPhone = await findCustomer(A._id, { phone: '9811122233' });
  assert.equal(byPhone.name, 'Suresh');
  const byName = await findCustomer(A._id, { name: 'suresh' });
  assert.equal(String(byName._id), String(byPhone._id));
  assert.equal(await findCustomer(B._id, { name: 'Suresh' }), null, 'never another business');
  await persistCall(call(A, 'closed', { deals: [deal({ qty: 30 }), deal({ sku: 'SALT-25', outcome: 'lost' })], customer: { name: 'Suresh', id: byPhone._id } }));
  const after = await Customer.findById(byPhone._id).lean();
  assert.equal(after.lastPurchases.length, 2, 'only closed deals are purchases');
  assert.equal(after.typicalQty, 10);
  assert.equal(await Customer.countDocuments({ clientId: A._id, nameKey: 'suresh' }), 1);
});

test('demo counters in MongoDB survive a restart and expire', async () => {
  let t = Date.parse('2026-12-12T10:00:00Z');
  const a = new MongoCounterStore(mongoose.connection.db, { now: () => t });
  assert.equal(await a.incrBy('demo:k', 120, 60_000), 120);
  assert.equal(await a.incrBy('demo:k', -90, 60_000), 30);
  const b = new MongoCounterStore(mongoose.connection.db, { now: () => t }); // "new process"
  assert.equal(await b.get('demo:k'), 30);
  t += 61_000;
  assert.equal(await b.get('demo:k'), 0);
  assert.equal(await b.incrBy('demo:k', 5, 60_000), 5, 'expired window starts over');
});

test('booked orders: stored once per call, listed per business, status editable only by the owner; demo orders expire', async () => {
  const order = { name: 'Ramesh', phone: '9826543210', total: 25400, items: [{ sku: 'RICE-KOL-25', productName: 'Kolam Chawal 25 kg', unit: 'bori', unitLabels: { hi: 'बोरी' }, qty: 20, price: 1270 }] };
  const rec = call(B, 'closed', { deals: [deal({ sku: 'RICE-KOL-25' })], customer: { name: 'Ramesh', phone: '9826543210' }, order });
  await persistCall(rec);
  await persistCall(rec); // retried job: still one order
  await persistCall(call(A, 'closed', { order, isPublicDemo: true }));

  const ordersB = await (await api('/me/orders', B.apiKey)).json();
  assert.equal(ordersB.length, 1);
  assert.equal(ordersB[0].phone, '9826543210');
  assert.equal(ordersB[0].total, 25400);
  assert.equal(ordersB[0].status, 'confirmed');
  assert.equal(ordersB[0].items[0].unitLabels, undefined);
  assert.equal(ordersB[0].expireAt, null);
  assert.ok(ordersB[0].customerId, 'linked to the customer record');
  const ordersA = await (await api('/me/orders', A.apiKey)).json();
  assert.equal(ordersA.length, 1);
  assert.ok(new Date(ordersA[0].expireAt) > new Date(), 'demo order has an expiry');

  const patch = (id, key, body) => api(`/me/orders/${id}`, key, { method: 'PATCH', body: JSON.stringify(body) });
  assert.equal((await patch(ordersB[0]._id, A.apiKey, { status: 'done' })).status, 404);
  assert.equal((await patch(ordersB[0]._id, B.apiKey, { status: 'shipped' })).status, 400);
  assert.equal((await (await patch(ordersB[0]._id, B.apiKey, { status: 'done' })).json()).status, 'done');
  assert.equal((await api('/me/orders')).status, 401);
});

test('memory: a returning caller\'s open order is found by phone; added items go onto it, not a new order', async () => {
  const first = { name: 'Sunita', phone: '9812345670', total: 45000, items: [{ sku: 'ST-RICE-25', productName: 'Basmati Rice', unit: 'kg', qty: 500, price: 90 }] };
  await persistCall(call(B, 'closed', { deals: [deal({ sku: 'ST-RICE-25' })], customer: { name: 'Sunita', phone: '9812345670' }, order: first }));
  const cust = await findCustomer(B._id, { phone: '9812345670' });
  const open = await findOpenOrder(B._id, { customerId: cust._id, phone: cust.phone });
  assert.equal(open.total, 45000);
  assert.equal(await findOpenOrder(A._id, { phone: '9812345670' }), null, 'another business never sees it');

  const added = { sku: 'ST-DAL-25', productName: 'Toor Dal', unit: 'kg', qty: 100, price: 127 };
  const order = { name: 'Sunita', phone: '9812345670', items: [...first.items, added], newItems: [added], addTo: String(open._id), total: 45000 + 12700 };
  await persistCall(call(B, 'closed', { deals: [deal({ sku: 'ST-DAL-25' })], customer: { name: 'Sunita', phone: '9812345670', id: cust._id }, order }));
  const mine = await Order.find({ clientId: B._id, phone: '9812345670' }).lean();
  assert.equal(mine.length, 1, 'still one order');
  assert.equal(mine[0].items.length, 2);
  assert.equal(mine[0].total, 57700);

  // Once the shop marks it done, it is no longer open: the next call starts a new order.
  await Order.updateOne({ _id: open._id }, { $set: { status: 'done' } });
  assert.equal(await findOpenOrder(B._id, { phone: '9812345670' }), null);
});

test('demo profile: validated, stored with a hashed token; only the demo business sees leads', async () => {
  const post = (body) => fetch(`${base}/demo/lead`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const good = { name: 'Asha Rao', email: 'Asha@Example.com', phone: '98265 43210', role: 'recruiter', company: 'Acme', consent: true };
  for (const [over, field] of [[{ name: '' }, 'name'], [{ email: 'nope' }, 'email'], [{ phone: '123' }, 'phone'], [{ phone: '' }, 'phone'], [{ role: 'ceo' }, 'role'], [{ consent: false }, 'consent']]) {
    const r = await post({ ...good, ...over });
    assert.equal(r.status, 400, field);
    assert.equal((await r.json()).field, field);
  }
  const r = await post(good);
  assert.equal(r.status, 201);
  const { token } = await r.json();
  assert.ok(token.length >= 20);
  const stored = await Lead.findOne({ email: 'asha@example.com' }).lean();
  assert.equal(stored.phone, '9826543210');
  assert.notEqual(stored.tokenHash, token);
  const { findLeadByToken } = await import('../src/models/Lead.js');
  assert.equal(String((await findLeadByToken(token))._id), String(stored._id));
  assert.equal(await findLeadByToken('x'.repeat(30)), null);

  // with its token: the same account is updated, the token stays
  const again = await post({ ...good, name: 'Asha R', token });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).token, token);
  assert.equal(await Lead.countDocuments({ phone: '9826543210' }), 1);
  const acct = await findLeadByToken(token);
  assert.equal(acct.name, 'Asha R');

  // someone else typing the same number: a new account; Asha's is untouched
  const other = await post({ ...good, name: 'Mallory', email: 'm@example.com' });
  assert.equal(other.status, 201);
  const otherToken = (await other.json()).token;
  assert.notEqual(otherToken, token);
  assert.equal((await findLeadByToken(token)).name, 'Asha R');
  assert.equal((await findLeadByToken(otherToken)).name, 'Mallory');
  assert.equal(await Lead.countDocuments({ phone: '9826543210' }), 2);
  // a made-up token is not an account: a new one is made
  assert.equal((await post({ ...good, token: 'x'.repeat(30) })).status, 201);

  // N calls a day per account, then refused until the next India day
  const { takeAccountCall } = await import('../src/models/Lead.js');
  const day1 = new Date('2026-12-13T10:00:00Z');
  assert.equal(await takeAccountCall(acct._id, 2, day1), true);
  assert.equal(await takeAccountCall(acct._id, 2, day1), true);
  assert.equal(await takeAccountCall(acct._id, 2, day1), false);
  assert.equal(await takeAccountCall(acct._id, 2, new Date('2026-12-13T19:00:00Z')), true, 'after midnight in India');

  assert.equal((await api('/me/leads', A.apiKey)).status, 404);
  const demo = await makeBusiness({ businessName: 'Demo', isPublicDemo: true, config: makeClientConfig() });
  const leads = await (await api('/me/leads', demo.apiKey)).json();
  assert.ok(leads.some((l) => l.name === 'Asha R') && leads.some((l) => l.name === 'Mallory'));
  assert.ok(leads.every((l) => l.tokenHash === undefined));
  await Client.deleteOne({ _id: demo._id });
});

test('API keys: only a hash is stored, and neither key nor hash is ever returned', async () => {
  const stored = await Client.collection.findOne({ _id: A._id });
  assert.equal(stored.apiKey, hashApiKey(A.apiKey));
  assert.ok(!JSON.stringify(stored).includes(A.apiKey));
  assert.ok(!('apiKey' in (await (await api('/me', A.apiKey)).json())));
  const patched = await (await api('/me/config', A.apiKey, { method: 'PATCH', body: JSON.stringify({ greeting: 'A' }) })).json();
  assert.ok(!('apiKey' in patched));
  assert.equal((await api('/me', stored.apiKey)).status, 401, 'the stored hash does not work as a key');
  await assert.rejects(Client.create({ businessName: 'Plain', apiKey: 'vd_plain' }), /stored hashed/);
});

test('API keys: a plain-text key from an earlier version keeps working and is hashed on first use', async () => {
  const { insertedId } = await Client.collection.insertOne({ businessName: 'Old', apiKey: 'vd_old', config: { greeting: 'old' } });
  try {
    clearClientCache();
    const rs = await Promise.all([api('/me', 'vd_old'), api('/me', 'vd_old')]);
    assert.deepEqual(rs.map((r) => r.status), [200, 200]);
    assert.equal((await Client.collection.findOne({ _id: insertedId })).apiKey, hashApiKey('vd_old'));
    clearClientCache();
    assert.equal((await (await api('/me', 'vd_old')).json()).businessName, 'Old', 'still works once hashed');

    const doc = await Client.findById(insertedId);
    const next = rotateKey(doc);
    await doc.save();
    clearClientCache();
    assert.equal((await api('/me', 'vd_old')).status, 401);
    assert.equal((await api('/me', next)).status, 200);
  } finally {
    await Client.deleteOne({ _id: insertedId });
    clearClientCache();
  }
});

test('API keys: a failed write while hashing an old key does not refuse the caller', async () => {
  const { insertedId } = await Client.collection.insertOne({ businessName: 'Old2', apiKey: 'vd_old2', config: {} });
  const orig = Client.updateOne;
  Client.updateOne = async () => { throw new Error('read only'); };
  try {
    clearClientCache();
    assert.equal(String((await resolveApiKey('vd_old2'))._id), String(insertedId));
  } finally {
    Client.updateOne = orig;
    await Client.deleteOne({ _id: insertedId });
    clearClientCache();
  }
});

test('API key migration: dry run changes nothing, apply hashes every plain key, a second run is a no-op', async () => {
  const { insertedIds } = await Client.collection.insertMany([
    { businessName: 'M1', apiKey: 'vd_m1', config: {} },
    { businessName: 'M2', apiKey: 'vd_m2', config: {} },
  ]);
  const ids = Object.values(insertedIds);
  try {
    const keys = async () => (await Client.collection.find({ _id: { $in: ids } }).sort({ businessName: 1 }).toArray()).map((c) => c.apiKey);
    const dry = await hashPlainKeys();
    assert.deepEqual([dry.plain.length, dry.changed], [2, 0]);
    assert.ok(!JSON.stringify(dry).includes('vd_m'), 'the report never contains a key');
    assert.deepEqual(await keys(), ['vd_m1', 'vd_m2']);
    assert.equal((await hashPlainKeys({ apply: true })).changed, 2);
    assert.deepEqual(await keys(), ['vd_m1', 'vd_m2'].map(hashApiKey));
    const again = await hashPlainKeys({ apply: true });
    assert.deepEqual([again.plain.length, again.changed], [0, 0]);
    clearClientCache();
    assert.equal((await api('/me', 'vd_m2')).status, 200);
  } finally {
    await Client.deleteMany({ _id: { $in: ids } });
    clearClientCache();
  }
});
