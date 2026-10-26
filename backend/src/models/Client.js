import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { config as appConfig } from '../config/index.js';

const { Schema } = mongoose;

/** vd_ prefix makes a leaked key greppable/identifiable in logs, same idea as stripe's sk_/pk_. */
export const generateApiKey = () => `vd_${randomBytes(24).toString('hex')}`;

const FaqSchema = new Schema(
  { question: { type: String, required: true }, answer: { type: String, required: true } },
  { _id: false },
);

/**
 * All per-business behavior lives in `config` and is read at runtime (spec §3,
 * §10.5). Nothing here is hardcoded per client anywhere else in the codebase.
 */
const ClientSchema = new Schema(
  {
    businessName: { type: String, required: true },
    industry: { type: String, default: 'general' },
    // Identifies + authenticates this business on every /api/clients/* and
    // /call/connect request — see middleware/auth.js. Generated server-side
    // only; never accepted as client input (see api/clients.js create script).
    apiKey: { type: String, required: true, unique: true, default: generateApiKey },
    config: {
      greeting: { type: String, default: 'Hi, thanks for calling. How can I help you today?' },
      voicePersona: { type: String, default: 'friendly, concise, professional' },
      language: { type: String, default: 'en' },
      // IANA zone for business hours + spoken dates. Added 2026-10 (optional; default from BUSINESS_TZ).
      timezone: { type: String, default: () => appConfig.defaultTimezone },
      businessHours: {
        open: { type: String, default: '09:00' }, // "HH:MM" 24h, business local time
        close: { type: String, default: '18:00' },
        days: { type: [Number], default: [1, 2, 3, 4, 5] }, // 0=Sun .. 6=Sat
      },
      slotDurationMinutes: { type: Number, default: 30 },
      faqKnowledgeBase: { type: [FaqSchema], default: [] },
      escalationKeywords: { type: [String], default: ['emergency', 'human', 'representative', 'manager'] },
    },
  },
  { timestamps: true },
);

export const Client = mongoose.model('Client', ClientSchema);
