import mongoose from 'mongoose';
import { config } from '../config/index.js';

const { Schema } = mongoose;

const RETENTION_SECONDS = Math.max(1, config.retentionDays) * 24 * 3600;

const TranscriptTurnSchema = new Schema(
  {
    speaker: { type: String, enum: ['caller', 'agent'], required: true },
    text: { type: String, required: true }, // stored redacted (phone/card/email masked)
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false },
);

const CallSessionSchema = new Schema({
  // Added 2026-10: server-generated call id; post-call writes upsert on it (idempotent retries).
  callId: { type: String, unique: true, sparse: true },
  clientId: { type: Schema.Types.ObjectId, ref: 'Client', index: true },
  startedAt: { type: Date, default: Date.now },
  endedAt: { type: Date },
  transcript: { type: [TranscriptTurnSchema], default: [] },
  outcome: {
    type: String,
    enum: ['closed', 'lost', 'escalated', 'abandoned', 'in_progress'],
    default: 'in_progress',
  },
  turnCount: { type: Number, default: 0 },
  durationSec: { type: Number },
  isPublicDemo: { type: Boolean, default: false },
  shop: { type: String, default: null }, // demo shop type the caller picked
  leadId: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
});

// Retention: Mongo deletes call records RETENTION_DAYS after the call started.
CallSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS, name: 'retention_ttl' });
CallSessionSchema.index({ clientId: 1, startedAt: -1 });

export const CallSession = mongoose.model('CallSession', CallSessionSchema);

/** One row per agent turn: timings + intent, no transcript text. Same retention. */
const CallTurnSchema = new Schema({
  callId: { type: String, required: true },
  clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
  index: { type: Number, required: true },
  intent: { type: String, required: true },
  sttMs: Number,
  llmMs: Number,
  ttsMs: Number,
  totalMs: Number,
  firstSentenceMs: Number, // browser voice: transcript -> first guarded sentence sent
  createdAt: { type: Date, default: Date.now },
});
CallTurnSchema.index({ callId: 1, index: 1 }, { unique: true });
CallTurnSchema.index({ clientId: 1, createdAt: -1 });
CallTurnSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS, name: 'retention_ttl' });

export const CallTurn = mongoose.model('CallTurn', CallTurnSchema);
