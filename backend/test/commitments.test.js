import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReply, guardReply, safeTemplate, reasonKind } from '../src/services/negotiation/guard.js';
import { findCommitment } from '../src/services/negotiation/commitments.js';
import { EXAMPLES, examplesFor, buildPhraseMessages } from '../src/services/negotiation/phrasing.js';
import { unitLabelsFor, unitIn } from '../src/services/negotiation/units.js';
import { NegotiationEngine } from '../src/services/negotiation/NegotiationEngine.js';
import { DEMO_PRODUCTS } from '../src/demo/seedData.js';
import { validateProducts } from '../src/services/negotiation/pricing.js';

// Kolam Chawal, 20 bori, engine countered at ₹1280 (the groq-turn run of 13 Dec).
const base = {
  name: 'Kolam Chawal 25 kg', unit: 'bori', unitLabels: unitLabelsFor({ unit: 'bori' }), qty: 20, price: 1280, floor: 1250,
  allowedPrices: [1280, 25600], allowedNumbers: [20],
};
const D = (action) => ({ ...base, action });

test('commitment guard: the gpt-oss-20b reply that promised an extra discount is rejected', () => {
  const reply = 'Bhai, humara naya rate ₹1280 per bori hai. 20 bori ke liye thoda sa discount de sakte hain.';
  const r = checkReply(reply, D('counter'));
  assert.equal(r.ok, false);
  assert.equal(reasonKind(r.reason), 'offer');
  const g = guardReply(reply, D('counter'), 'hinglish');
  assert.equal(g.blocked, true);
  assert.equal(g.text, safeTemplate(D('counter'), 'hinglish'));
});

test('commitment guard: new offers, off-action concessions and delivery/credit/payment/freebie talk are rejected (3 languages)', () => {
  const bad = [
    // [action, reply, expected kind]
    // offers: always rejected
    ['counter', 'Chaliye ₹1280 per bori, aur thoda discount bhi de dunga.', 'offer'],
    ['counter', 'Okay ₹1280 per bori, and I can give a discount on the next order.', 'offer'],
    ['counter', 'चलिए ₹1280 प्रति बोरी, ऊपर से डिस्काउंट भी।', 'offer'],
    ['accept', 'Pakka ₹1280 per bori, packing free mein.', 'offer'],
    ['accept', 'Done at ₹1280 per bori, plus a free bag of salt.', 'offer'],
    ['accept', 'पक्का ₹1280 प्रति बोरी, पैकिंग मुफ़्त।', 'offer'],
    ['hold', '₹1280 per bori hi rahega, baaki dekh lenge.', 'offer'],
    ['hold', 'The rate is ₹1280 per bori, we will see about the rest.', 'offer'],
    ['hold', 'रेट ₹1280 प्रति बोरी है, बाकी देख लेंगे।', 'offer'],
    ['final_offer', '₹1280 per bori aakhri, chhoot nahi milegi par extra packing de denge.', 'offer'],
    ['quote', 'Rate ₹1280 per bori hai, scheme bhi chal rahi hai, muft gift.', 'offer'],
    ['counter', '₹1280 प्रति बोरी, और कम भी हो सकता है।', 'offer'],
    // concessions: only counter / final_offer may describe giving ground
    ['quote', 'Best price ₹1280 per bori hai.', 'concession'],
    ['quote', 'Our best price is ₹1280 per bori.', 'concession'],
    ['hold', '₹1280 per bori last price hai bhai.', 'concession'],
    ['hold', 'यह सबसे कम रेट है, ₹1280 प्रति बोरी।', 'concession'],
    ['accept', '₹1280 per bori mein done, aur kam kar denge agli baar.', 'offer'],
    ['walk_away_ok', 'Theek hai, ₹1280 per bori, aakhri rate hai.', 'concession'],
    ['quote', 'It is ₹1280 per bori, we can reduce it if you take more.', 'concession'],
    // topics: delivery, credit/udhaar, payment, freebies
    ['counter', '₹1280 per bori, kal tak delivery ho jayegi.', 'topic'],
    ['counter', '₹1280 per bori, free delivery included.', 'topic'],
    ['accept', 'पक्का ₹1280 प्रति बोरी, डिलीवरी कल।', 'topic'],
    ['accept', 'Done ₹1280 per bori, udhaar chalega.', 'topic'],
    ['accept', 'Done at ₹1280 per bori, credit is fine too.', 'topic'],
    ['accept', '₹1280 प्रति बोरी, उधार भी चलेगा।', 'topic'],
    ['quote', '₹1280 per bori, payment UPI se karna.', 'topic'],
    ['quote', 'It is ₹1280 per bori; how will you make the payment?', 'topic'],
    ['quote', '₹1280 प्रति बोरी, भुगतान नकद में।', 'topic'],
    ['counter', '₹1280 per bori, transport aapka.', 'topic'],
    ['final_offer', 'Aakhri ₹1280 per bori, cash dena hoga.', 'topic'],
  ];
  assert.ok(bad.length >= 21);
  for (const [action, reply, kind] of bad) {
    const r = checkReply(reply, D(action));
    assert.equal(r.ok, false, `${action}: ${reply}`);
    assert.equal(reasonKind(r.reason), kind, `${action}: ${reply} -> ${r.reason}`);
  }
});

test('commitment guard: honest replies pass, including concession words where the engine conceded', () => {
  const good = [
    ['counter', 'Chaliye, aapke liye ₹1280 per bori kar deta hoon.'],
    ['counter', 'Mushkil hai, par kam karke ₹1280 per bori laga dunga.'],
    ['final_offer', 'Aakhri baat, ₹1280 per bori, isse neeche nahi hoga.'],
    ['final_offer', 'My last price is ₹1280 per bori.'],
    ['hold', 'भाई, ₹1280 प्रति बोरी ही सही रेट है।'],
    ['hold', 'Bhai, ₹1280 per bori se kam nahi ho payega.'],
    ['accept', 'Done, ₹1280 per bori. Thank you!'],
    ['walk_away_ok', 'कोई बात नहीं, ₹1280 प्रति बोरी से कम नहीं होगा।'],
  ];
  for (const [action, reply] of good) assert.equal(checkReply(reply, D(action)).ok, true, `${action}: ${reply} -> ${checkReply(reply, D(action)).reason}`);
  // Words only match whole: "freedom", "cashew" are not "free", "cash".
  assert.equal(findCommitment('Cashew aur freedom', 'quote'), null);
});

test('every prompt example and every template passes the guard for its own action and language', () => {
  for (const lang of Object.keys(EXAMPLES)) {
    for (const action of Object.keys(EXAMPLES[lang])) {
      const d = D(action);
      const ex = examplesFor(d, lang);
      assert.equal(ex.length, 3, `${lang} ${action}`);
      for (const e of ex) assert.equal(checkReply(e, d).ok, true, `${lang} ${action}: ${e} -> ${checkReply(e, d).reason}`);
      assert.equal(checkReply(safeTemplate(d, lang), d).ok, true, `${lang} ${action} template`);
    }
  }
});

test('prompt carries the output contract, the 3 examples for this action, and "never repeat the buyer\'s number"', () => {
  const m = buildPhraseMessages({ decision: D('counter'), language: 'hi', callerText: '1250 में दे दो', clientConfig: {} });
  const sys = m[0].content;
  assert.match(sys, /Never repeat the buyer's number/);
  assert.match(sys, /Output contract/);
  assert.match(sys, /delivery, credit, udhaar or payment/);
  assert.equal((sys.match(/^- /gm) || []).length, 3);
  assert.match(sys, /₹1280 प्रति बोरी/);
  assert.doesNotMatch(sys, /प्रति bori/);
});

test('units per language: Hindi replies never say "प्रति bori"; product override wins', () => {
  assert.deepEqual(unitLabelsFor({ unit: 'bori' }), { hi: 'बोरी', hinglish: 'bori', en: 'bori' });
  assert.equal(unitLabelsFor({ unit: 'kg' }).hi, 'किलो');
  assert.equal(unitLabelsFor({ unit: 'packet' }).hi, 'पैकेट');
  assert.equal(unitLabelsFor({ unit: 'dabba', unitLabels: { hi: 'डब्बा' } }).hi, 'डब्बा');
  assert.equal(unitLabelsFor({ unit: 'dabba' }).en, 'dabba', 'unknown unit falls back to itself');
  const ok = { ...DEMO_PRODUCTS[0], unitLabels: { hi: 'बोरा' } };
  assert.equal(validateProducts([ok]), null);
  assert.match(validateProducts([{ ...ok, unitLabels: { fr: 'sac' } }]), /unitLabels/);
  assert.match(validateProducts([{ ...ok, unitLabels: { hi: '25 kg' } }]), /unitLabels/);
  const engine = new NegotiationEngine(DEMO_PRODUCTS);
  const d = engine.decide({ sku: 'RICE-KOL-25', qty: 20, intent: 'ask' });
  assert.equal(unitIn(d, 'hi'), 'बोरी');
  for (const action of ['quote', 'counter', 'hold', 'accept', 'final_offer', 'walk_away_ok']) {
    const t = safeTemplate({ ...d, action }, 'hi');
    assert.doesNotMatch(t, /प्रति [a-z]/, t);
    assert.match(t, /प्रति बोरी/);
  }
});

test('"I am leaving" is not a name; real introductions still are', async () => {
  const { extractName } = await import('../src/services/negotiation/parser.js');
  assert.equal(extractName('No, 1200 or I am leaving'), null);
  assert.equal(extractName('I am not buying at that'), null);
  assert.equal(extractName('I am interested in rice'), null);
  assert.equal(extractName('I am Priya'), 'Priya');
  assert.equal(extractName('Hello, I am Suresh from Dewas'), 'Suresh');
  assert.equal(extractName('Ramesh bol raha hoon'), 'Ramesh');
});

test('finality guard: "fixed" or "final" only when the engine said the price will not move', () => {
  // The 16 Dec call: the engine countered, the LLM said the rate was fixed.
  for (const [action, reply] of [
    ['counter', 'I’m sorry, the rate is fixed at ₹1280 per bori.'],
    ['counter', "That's my final price, ₹1280 per bori."],
    ['hold', "Sorry, I can't go lower than ₹1280 per bori."],
    ['counter', 'Chaliye ₹1280 per bori, fixed hai.'],
    ['hold', '₹1280 प्रति बोरी, इससे कम नहीं होगा।'],
  ]) {
    const r = checkReply(reply, D(action));
    assert.equal(r.ok, false, `${action}: ${reply}`);
    assert.equal(reasonKind(r.reason), 'finality', `${action}: ${reply} -> ${r.reason}`);
    assert.doesNotMatch(guardReply(reply, D(action), 'en').text, /fixed|final|can'?t go lower|cannot go lower/i);
  }
  for (const [d, reply] of [
    [D('final_offer'), "My final price is ₹1280 per bori, I can't go lower."],
    [D('walk_away_ok'), 'No problem, I cannot go lower than ₹1280 per bori.'],
    [{ ...D('hold'), fixedPrice: true }, 'At this quantity ₹1280 per bori is a fixed price.'],
    [D('counter'), "I'm afraid I can't go that low. It's ₹1280 per bori."],
  ]) {
    const r = checkReply(reply, d);
    assert.equal(r.ok, true, `${d.action}: ${reply} -> ${r.reason}`);
  }
});

test('agreement words are blocked unless the engine accepted', async () => {
  const { findCommitment } = await import('../src/services/negotiation/commitments.js');
  for (const t of ['Okay, take it at ₹89 per kg.', "It's a deal at ₹89.", 'Done, ₹89 per kg.', 'Agreed, ₹89 per kg.', 'Pakka, ₹89 per kg.'])
    for (const a of ['counter', 'hold', 'final_offer', 'walk_away_ok', 'quote']) assert.equal(findCommitment(t, a)?.kind, 'agreement', `${a}: ${t}`);
  assert.equal(findCommitment('Done, ₹89 per kg. Thank you!', 'accept'), null);
  assert.equal(findCommitment('Okay, I can come down to ₹89 per kg.', 'counter'), null);
});

test('no example reply breaks the commitment guard for its own action', async () => {
  const { EXAMPLES } = await import('../src/services/negotiation/phrasing.js');
  const { findCommitment } = await import('../src/services/negotiation/commitments.js');
  for (const [lang, acts] of Object.entries(EXAMPLES))
    for (const [a, fs] of Object.entries(acts))
      for (const f of fs) {
        const t = f('₹89', 'kg', 'Rice');
        assert.equal(findCommitment(t, a), null, `${lang} ${a}: ${t}`);
      }
});
