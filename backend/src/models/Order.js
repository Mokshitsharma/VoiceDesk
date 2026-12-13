import mongoose from 'mongoose';
import { config } from '../config/index.js';

const { Schema } = mongoose;
const RETENTION_SECONDS = Math.max(1, config.retentionDays) * 24 * 3600;

/**
 * An order the caller confirmed on the call ("yes" after the read-back). The name and mobile
 * number are what the caller said; nothing verifies them. Orders from the public demo expire
 * after RETENTION_DAYS, like calls; a real business's orders are kept.
 */
const OrderSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    callId: { type: String, required: true, unique: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerName: { type: String, default: '' },
    phone: { type: String, default: '' },
    items: [
      {
        _id: false,
        sku: String,
        productName: String,
        unit: String,
        qty: Number,
        price: Number, // per unit, as agreed
      },
    ],
    total: { type: Number, required: true },
    status: { type: String, enum: ['confirmed', 'done', 'cancelled'], default: 'confirmed' },
    expireAt: { type: Date, default: null },
  },
  { timestamps: true },
);
OrderSchema.index({ clientId: 1, createdAt: -1 });
OrderSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: 'demo_retention_ttl' });

export const orderExpiry = (isPublicDemo, now = Date.now()) => (isPublicDemo ? new Date(now + RETENTION_SECONDS * 1000) : null);

export const Order = mongoose.model('Order', OrderSchema);
