import mongoose from 'mongoose';

const { Schema } = mongoose;

const BookingSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', index: true, required: true },
    callSessionId: { type: Schema.Types.ObjectId, ref: 'CallSession' },
    customerName: { type: String, required: true },
    customerPhone: { type: String },
    slotTime: { type: Date, required: true },
    status: { type: String, enum: ['confirmed', 'cancelled'], default: 'confirmed' },
  },
  { timestamps: true },
);

BookingSchema.index({ clientId: 1, slotTime: 1 });

export const Booking = mongoose.model('Booking', BookingSchema);
