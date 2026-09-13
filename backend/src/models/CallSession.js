import mongoose from 'mongoose';

const { Schema } = mongoose;

const TranscriptTurnSchema = new Schema(
  {
    speaker: { type: String, enum: ['caller', 'agent'], required: true },
    text: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false },
);

const CallSessionSchema = new Schema({
  clientId: { type: Schema.Types.ObjectId, ref: 'Client', index: true },
  startedAt: { type: Date, default: Date.now },
  endedAt: { type: Date },
  transcript: { type: [TranscriptTurnSchema], default: [] },
  outcome: {
    type: String,
    enum: ['booked', 'faq_answered', 'escalated', 'abandoned', 'in_progress'],
    default: 'in_progress',
  },
});

export const CallSession = mongoose.model('CallSession', CallSessionSchema);
