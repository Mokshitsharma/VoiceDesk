import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';

const { Schema } = mongoose;

/** vd_ prefix makes a leaked key greppable/identifiable in logs, same idea as stripe's sk_/pk_. */
export const generateApiKey = () => `vd_${randomBytes(24).toString('hex')}`;

const BulkTierSchema = new Schema(
  { minQty: { type: Number, required: true, min: 2 }, pricePerUnit: { type: Number, required: true, min: 0 } },
  { _id: false },
);

/** One catalog item. All prices are per `unit`, in rupees. See negotiation/pricing.js for the rules. */
const ProductSchema = new Schema(
  {
    sku: { type: String, required: true },
    name: { type: String, required: true },
    aliases: { type: [String], default: [] }, // spoken names: "chawal", "चावल", "basmati"
    unit: { type: String, required: true }, // "bori (25 kg)", "kg", "peti"
    // How the unit is said per reply language; defaults come from negotiation/units.js.
    unitLabels: { hi: String, en: String, hinglish: String },
    mrp: { type: Number, default: 0 },
    sellingPrice: { type: Number, required: true },
    costPrice: { type: Number, required: true },
    floorPrice: { type: Number, required: true }, // never sold below this
    bulkTiers: { type: [BulkTierSchema], default: [] },
    // false: the retail price (below the first bulk tier) is fixed; bulk prices stay bargainable.
    retailBargain: { type: Boolean, default: true },
  },
  { _id: false },
);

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
      greeting: { type: String, default: 'Namaste! Bataiye, kya maal chahiye? Aur aapka shubh naam?' },
      voicePersona: { type: String, default: 'friendly, sharp, respectful wholesale seller' },
      language: { type: String, default: 'hinglish' }, // register before the caller speaks: hinglish | hi | en
      products: { type: [ProductSchema], default: [] },
      negotiation: {
        maxRounds: { type: Number, default: 4, min: 1, max: 10 },
        concessionStyle: { type: String, enum: ['slow', 'normal'], default: 'normal' },
        openingMarginPct: { type: Number, default: 0, min: 0, max: 50 }, // opening quote above list price
        allowFinalOffer: { type: Boolean, default: true },
      },
      faqKnowledgeBase: { type: [FaqSchema], default: [] },
      escalationKeywords: { type: [String], default: ['manager', 'malik', 'owner', 'human', 'complaint', 'shikayat'] },
    },
    // The one client the public call page reaches without a key (see app.js / demoLimiter.js).
    isPublicDemo: { type: Boolean, default: false, index: true },
  },
  { timestamps: true },
);

export const Client = mongoose.model('Client', ClientSchema);
