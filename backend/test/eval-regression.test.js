import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DialogueManager } from '../src/services/dialogue/DialogueManager.js';
import { ConversationState } from '../src/services/dialogue/conversationState.js';
import { MockLlm, makeClientConfig } from './helpers/mocks.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const data = read('../eval/data/intents.json');
const floor = read('../eval/thresholds.json');
const toLabel = (i) => ({ faq: 'faq', book_start: 'booking', escalate: 'escalation' })[i] ?? 'other';

test('intent routing does not regress below recorded thresholds', async () => {
  const cfg = makeClientConfig();
  const items = [];
  for (const label of ['faq', 'booking', 'escalation', 'other']) {
    for (const text of data[label]) {
      const { intent } = await new DialogueManager(cfg, { llm: new MockLlm() }).respond(text, new ConversationState(cfg));
      items.push({ label, pred: toLabel(intent) });
    }
  }
  assert.ok(items.length >= 150);
  const share = (xs, f) => xs.filter(f).length / xs.length;
  assert.ok(share(items, (x) => x.pred === x.label) >= floor.intent_accuracy);
  assert.ok(share(items.filter((x) => x.label === 'escalation'), (x) => x.pred === 'escalation') >= floor.escalation_recall);
  for (const L of ['booking', 'escalation']) {
    assert.ok(share(items.filter((x) => x.pred === L), (x) => x.label === L) >= floor[`${L}_precision`], L);
  }
});
