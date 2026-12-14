import mongoose from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';

const { Schema } = mongoose;

/**
 * A visitor's account for the public demo, one per browser: the page keeps a random token (only
 * its SHA-256 hash is stored) and a demo call must present it. Filling in the profile again with
 * that token updates the same account. Not keyed by mobile number: nothing verifies the number,
 * so typing someone else's must not take over their account. Name, email and phone are what the
 * visitor typed. Fresh accounts cannot get round the limits: calls are also capped per network
 * per day (demoLimiter).
 */
export const LEAD_ROLES = ['recruiter', 'founder', 'business_owner', 'other'];

const LeadSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true },
    phone: { type: String, required: true, index: true },
    role: { type: String, enum: LEAD_ROLES, required: true },
    company: { type: String, default: '' },
    tokenHash: { type: String, required: true, unique: true },
    calls: { type: Number, default: 0 },
    shopsTried: { type: [String], default: [] },
    lastCallAt: { type: Date, default: null },
    callsDay: { type: String, default: '' }, // India date (YYYY-MM-DD) of callsToday
    callsToday: { type: Number, default: 0 },
  },
  { timestamps: true },
);
LeadSchema.index({ createdAt: -1 });

export const hashLeadToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newLeadToken = () => randomBytes(24).toString('base64url');

export const Lead = mongoose.model('Lead', LeadSchema);

/** Older databases have a unique index on phone (one account per number): replace it. */
export async function migrateLeadIndexes() {
  const indexes = await Lead.collection.indexes().catch(() => []);
  if (indexes.some((i) => i.name === 'phone_1' && i.unique)) await Lead.collection.dropIndex('phone_1');
  await Lead.createIndexes();
}

/** Today's date in India, so "try again tomorrow" means tomorrow for the visitor. */
export const indiaDay = (now = new Date()) => new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * Counts one demo call for this account if it is under today's cap. Atomic: two tabs
 * calling at once cannot both take the last call. Returns true if the call may go ahead.
 */
export async function takeAccountCall(leadId, cap, now = new Date()) {
  const day = indiaDay(now);
  const fresh = await Lead.updateOne({ _id: leadId, callsDay: { $ne: day } }, { $set: { callsDay: day, callsToday: 1, lastCallAt: now }, $inc: { calls: 1 } });
  if (fresh.modifiedCount) return true;
  const more = await Lead.updateOne({ _id: leadId, callsDay: day, callsToday: { $lt: cap } }, { $inc: { callsToday: 1, calls: 1 }, $set: { lastCallAt: now } });
  return more.modifiedCount > 0;
}

/** The lead for a token from the page, or null. */
export async function findLeadByToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  return Lead.findOne({ tokenHash: hashLeadToken(token) }).lean();
}
