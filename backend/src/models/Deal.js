import mongoose from 'mongoose';

const { Schema } = mongoose;

/** Outcome of negotiating one product on one call. Written at call end. */
const DealSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    callId: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerName: { type: String, default: '' },
    sku: { type: String, required: true },
    productName: { type: String, required: true },
    unit: String,
    qty: { type: Number, required: true },
    finalPrice: { type: Number, required: true }, // per unit: agreed price, or our last offer if not closed
    floorPrice: { type: Number, required: true }, // floor at that qty
    listPrice: Number,
    buyerLastOffer: { type: Number, default: null },
    rounds: { type: Number, default: 0 },
    outcome: { type: String, enum: ['closed', 'lost', 'escalated'], required: true },
  },
  { timestamps: true },
);
DealSchema.index({ callId: 1, sku: 1 }, { unique: true });
DealSchema.index({ clientId: 1, createdAt: -1 });

export const Deal = mongoose.model('Deal', DealSchema);
