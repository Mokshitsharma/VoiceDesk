import { CallSession, CallTurn } from '../../models/CallSession.js';
import { Deal } from '../../models/Deal.js';
import { Order, orderExpiry } from '../../models/Order.js';
import { upsertCustomerAfterCall } from '../customers.js';
import { mongoReady } from '../../config/db.js';
import { JobQueue } from '../../util/jobQueue.js';
import { logger } from '../../util/logger.js';
import { redactPii } from '../../util/redact.js';

/** Post-call persistence queue (bounded, retried, dead-lettered). */
export const postCallQueue = new JobQueue({ name: 'post-call', log: logger });

/**
 * Idempotent write of one finished call: upsert the session by callId, each turn by
 * (callId, index) and each deal by (callId, sku); create/update the caller's customer
 * record. Transcripts are redacted before they are stored.
 */
export async function persistCall({ callId, clientId, startedAt, endedAt, turns, timings, outcome, deals = [], customer = null, order = null, isPublicDemo = false, shop = null, leadId = null }) {
  if (!mongoReady() || !clientId) return;
  const transcript = turns.map((t) => ({ speaker: t.speaker, text: redactPii(t.text) || '-', timestamp: t.timestamp }));
  const durationSec = Math.round((new Date(endedAt) - new Date(startedAt)) / 1000);
  await CallSession.updateOne(
    { callId },
    { $set: { clientId, startedAt, endedAt, transcript, outcome, turnCount: timings.length, durationSec, isPublicDemo, shop, leadId } },
    { upsert: true },
  );
  const customerId = await upsertCustomerAfterCall(clientId, customer, deals);
  if (deals.length) {
    await Deal.bulkWrite(
      deals.map((d) => ({
        updateOne: {
          filter: { callId, sku: d.sku },
          update: { $set: { ...d, clientId, callId, customerId, customerName: customer?.name || '' } },
          upsert: true,
        },
      })),
    );
  }
  if (order?.items?.length) {
    await Order.updateOne(
      { callId },
      {
        $setOnInsert: {
          clientId,
          callId,
          customerId,
          customerName: order.name || customer?.name || '',
          phone: order.phone || customer?.phone || '',
          items: order.items.map(({ sku, productName, unit, qty, price }) => ({ sku, productName, unit, qty, price })),
          total: order.total,
          expireAt: orderExpiry(isPublicDemo),
        },
      },
      { upsert: true },
    );
  }
  if (timings.length) {
    await CallTurn.bulkWrite(
      timings.map((t, index) => ({
        updateOne: {
          filter: { callId, index },
          update: {
            $set: {
              clientId,
              intent: t.intent,
              sttMs: t.stt_ms,
              llmMs: t.llm_ms,
              ttsMs: t.tts_ms,
              totalMs: t.total_ms,
              ...(t.first_sentence_ms != null ? { firstSentenceMs: t.first_sentence_ms } : {}),
            },
          },
          upsert: true,
        },
      })),
    );
  }
}

export function enqueuePersistCall(record, queue = postCallQueue) {
  return queue.push({ id: record.callId, run: () => persistCall(record) });
}
