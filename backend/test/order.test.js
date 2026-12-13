import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCall } from './helpers/harness.js';
import { waitFor } from './helpers/mocks.js';
import { OrderFlow } from '../src/services/dialogue/orderFlow.js';
import { extractPhone } from '../src/services/negotiation/parser.js';

const deal = { sku: 'RICE-KOL-25', productName: 'Kolam Chawal 25 kg', unit: 'bori', qty: 20, finalPrice: 1270, outcome: 'closed' };
const p = (over = {}) => ({ phone: null, name: null, sku: null, offer: null, ...over });

test('phone numbers said as digits or digit words', () => {
  for (const t of ['98265 43210', '+91 98265-43210', 'nau aath do chhe paanch chaar teen do ek shunya', 'nine eight two six five four three two one zero', 'नौ आठ दो छह पांच चार तीन दो एक शून्य']) {
    assert.equal(extractPhone(t), '9826543210', t);
  }
  for (const t of ['do bori ek sau', '12345', 'ek do teen']) assert.equal(extractPhone(t), null, t);
});

test('order flow: ask contact, read back, book on yes', () => {
  const f = new OrderFlow();
  const c = { name: null, phone: null };
  assert.equal(f.start([deal], c, 'hinglish').intent, 'order_contact');
  // a bare name answers "your name and number"; then the number is asked
  let r = f.handle('Ramesh', p(), c, 'hinglish');
  assert.equal(c.name, 'Ramesh');
  assert.match(r.text, /mobile number/);
  r = f.handle('98265 43210', p({ phone: '9826543210' }), c, 'hinglish');
  assert.equal(r.intent, 'order_confirm');
  assert.match(r.text, /Kolam Chawal 25 kg, 20 bori, ₹1270 per bori/);
  assert.match(r.text, /Total ₹25,400/);
  assert.match(r.text, /9 8 2 6 5 4 3 2 1 0/);
  assert.equal(f.handle('haan', p(), c, 'hinglish').intent, 'order_booked');
  assert.deepEqual(
    { name: f.booked.name, phone: f.booked.phone, total: f.booked.total, qty: f.booked.items[0].qty },
    { name: 'Ramesh', phone: '9826543210', total: 25400, qty: 20 },
  );
});

test('order flow: no -> correct the number; cancel; another product is left to the engine; gives up after 3 asks', () => {
  const c = { name: 'Priya', phone: '9876543210' };
  const f = new OrderFlow();
  assert.equal(f.start([deal], c, 'en').intent, 'order_confirm'); // contact already known: straight to read-back
  assert.equal(f.handle('no', p(), c, 'en').intent, 'order_fix');
  const r = f.handle('it is 9123456780', p({ phone: '9123456780' }), c, 'en');
  assert.equal(r.intent, 'order_confirm');
  assert.match(r.text, /9 1 2 3 4 5 6 7 8 0/);
  assert.equal(f.handle('aur poha ka rate?', p({ sku: 'POHA-25' }), c, 'en'), null);
  assert.equal(f.handle('cancel it', p(), c, 'en').intent, 'order_cancelled');
  assert.equal(f.booked, null);

  const g = new OrderFlow();
  const d = { name: null, phone: null };
  g.start([deal], d, 'hi');
  g.handle('पता नहीं', p(), d, 'hi');
  g.handle('बाद में', p(), d, 'hi');
  assert.equal(g.handle('अभी नहीं', p(), d, 'hi').intent, 'order_no_contact');
});

test('a call books an order: accept, name and number, yes; the call ends and the order is in the record', async () => {
  let record = null;
  const call = startCall({ persist: (r) => (record = r) });
  await call.say('Ramesh bol raha hoon');
  await call.say('kolam chawal ka rate kya hai, 20 bori chahiye');
  const acc = await call.say('theek hai pakka');
  assert.equal(acc.intent, 'accept');
  assert.match(acc.text, /mobile number/);
  const rb = await call.say('mera number 98265 43210');
  assert.equal(rb.intent, 'order_confirm');
  assert.equal((await call.say('haan ji')).intent, 'order_booked');
  await waitFor(() => call.ws.events('call_should_end').length);
  assert.equal(call.ws.events('call_should_end')[0].reason, 'order_booked');
  call.ws.close();
  await waitFor(() => record);
  assert.equal(record.order.phone, '9826543210');
  assert.equal(record.order.name, 'Ramesh');
  assert.equal(record.order.items[0].sku, 'RICE-KOL-25');
  assert.equal(record.customer.phone, '9826543210');
});
