import { CallSession, CallTurn } from '../../models/CallSession.js';
import { mongoReady } from '../../config/db.js';
import { JobQueue } from '../../util/jobQueue.js';
import { logger } from '../../util/logger.js';
import { redactPii } from '../../util/redact.js';

/** Post-call persistence queue (bounded, retried, dead-lettered). */
export const postCallQueue = new JobQueue({ name: 'post-call', log: logger });

/**
 * Idempotent write of one finished call: upsert the session by callId, upsert each turn
 * by (callId, index). Transcripts are redacted before they are stored.
 */
export async function persistCall({ callId, clientId, startedAt, endedAt, turns, timings, outcome }) {
  if (!mongoReady() || !clientId) return;
  const transcript = turns.map((t) => ({ speaker: t.speaker, text: redactPii(t.text) || '-', timestamp: t.timestamp }));
  await CallSession.updateOne(
    { callId },
    { $set: { clientId, startedAt, endedAt, transcript, outcome, turnCount: timings.length } },
    { upsert: true },
  );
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
