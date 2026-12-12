import mongoose from 'mongoose';

const { Schema } = mongoose;

const PurchaseSchema = new Schema(
  { sku: String, productName: String, unit: String, qty: Number, price: Number, at: { type: Date, default: Date.now } },
  { _id: false },
);

/** A buyer of one business, recognised on later calls by phone or by name. */
const CustomerSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    name: { type: String, default: '' },
    nameKey: { type: String, default: '' }, // lowercased name for lookup
    phone: { type: String, default: '' },
    lastPurchases: { type: [PurchaseSchema], default: [] }, // newest last, capped at 10
    typicalQty: { type: Number, default: null }, // median qty of lastPurchases
    notes: { type: String, default: '' },
  },
  { timestamps: true },
);
CustomerSchema.index({ clientId: 1, phone: 1 });
CustomerSchema.index({ clientId: 1, nameKey: 1 });

export const Customer = mongoose.model('Customer', CustomerSchema);
