import mongoose from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';

const { Schema } = mongoose;

/**
 * A visitor who filled in the profile before trying the public demo. The page keeps a random
 * token; only its SHA-256 hash is stored here, and a demo call must present the token.
 * Name, email and phone are what the visitor typed; nothing verifies them.
 */
export const LEAD_ROLES = ['recruiter', 'founder', 'business_owner', 'other'];

const LeadSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true },
    phone: { type: String, default: '' },
    role: { type: String, enum: LEAD_ROLES, required: true },
    company: { type: String, default: '' },
    tokenHash: { type: String, required: true, unique: true },
    calls: { type: Number, default: 0 },
    shopsTried: { type: [String], default: [] },
    lastCallAt: { type: Date, default: null },
  },
  { timestamps: true },
);
LeadSchema.index({ createdAt: -1 });

export const hashLeadToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newLeadToken = () => randomBytes(24).toString('base64url');

export const Lead = mongoose.model('Lead', LeadSchema);

/** The lead for a token from the page, or null. */
export async function findLeadByToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  return Lead.findOne({ tokenHash: hashLeadToken(token) }).lean();
}
