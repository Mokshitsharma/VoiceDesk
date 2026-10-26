import mongoose from 'mongoose';
import { Booking } from '../../models/Booking.js';
import { mongoReady } from '../../config/db.js';
import { config } from '../../config/index.js';
import { isWithinBusinessHours } from './dates.js';

export { isWithinBusinessHours } from './dates.js';

/**
 * Availability + booking against the internal DB (no external calendar at MVP,
 * spec §6.4). All rules come from Client.config — never hardcoded.
 *
 * Every booking is validated here, server-side, right before it is written. Nothing an
 * LLM produces is ever passed in: BookingFlow collects the fields with deterministic
 * parsers, and this function re-checks all of them anyway.
 */

export class BookingValidationError extends Error {
  constructor(reason) {
    super(`invalid booking: ${reason}`);
    this.code = 'BOOKING_INVALID';
    this.reason = reason;
  }
}

export const tzOf = (clientConfig) => clientConfig?.timezone || config.defaultTimezone;

/**
 * @returns {Promise<{ available: boolean, reason?: string }>}
 */
export async function checkSlot(clientId, slotTime, clientConfig) {
  if (!isWithinBusinessHours(slotTime, clientConfig?.businessHours, tzOf(clientConfig))) {
    return { available: false, reason: 'outside business hours' };
  }
  if (!mongoReady()) return { available: true }; // Phase 1: optimistic without DB

  const durMs = (clientConfig?.slotDurationMinutes || 30) * 60_000;
  const clash = await Booking.findOne({
    clientId,
    status: 'confirmed',
    slotTime: { $gte: new Date(slotTime.getTime() - durMs + 1), $lt: new Date(slotTime.getTime() + durMs) },
  }).lean();

  return clash ? { available: false, reason: 'slot already taken' } : { available: true };
}

/** Pure field validation; throws BookingValidationError. */
export function validateBookingFields({ clientId, customerName, customerPhone, slotTime }, clientConfig, now = new Date()) {
  if (clientId && !mongoose.isValidObjectId(clientId)) throw new BookingValidationError('bad client id');
  const name = typeof customerName === 'string' ? customerName.trim() : '';
  if (!name || name.length > 60 || !/^\p{L}[\p{L}\p{M} .'-]*$/u.test(name)) throw new BookingValidationError('bad name');
  const phone = typeof customerPhone === 'string' ? customerPhone : '';
  if (!/^\+?\d{7,15}$/.test(phone)) throw new BookingValidationError('bad phone');
  if (!(slotTime instanceof Date) || Number.isNaN(slotTime.getTime())) throw new BookingValidationError('bad slot time');
  if (slotTime.getTime() <= now.getTime()) throw new BookingValidationError('slot in the past');
  if (slotTime.getTime() - now.getTime() > 366 * 24 * 3600_000) throw new BookingValidationError('slot too far ahead');
  if (!isWithinBusinessHours(slotTime, clientConfig?.businessHours, tzOf(clientConfig))) {
    throw new BookingValidationError('outside business hours');
  }
  return { customerName: name, customerPhone: phone };
}

export async function createBooking({ clientId, callSessionId, customerName, customerPhone, slotTime }, clientConfig, now) {
  const clean = validateBookingFields({ clientId, customerName, customerPhone, slotTime }, clientConfig, now);

  // Booking.clientId is required — a call not linked to a business (no clientId) can
  // never be persisted, so degrade the same way as the no-database case.
  if (!mongoReady() || !clientId) {
    return { _id: null, clientId, ...clean, slotTime, status: 'confirmed', persisted: false };
  }
  // Re-check the slot at write time (the caller may have taken a while to say "yes").
  const { available, reason } = await checkSlot(clientId, slotTime, clientConfig);
  if (!available) throw new BookingValidationError(reason);
  try {
    const doc = await Booking.create({ clientId, callSessionId, ...clean, slotTime });
    return { ...doc.toObject(), persisted: true };
  } catch (err) {
    // Unique partial index on (clientId, slotTime) for confirmed bookings: when two calls
    // race for the same slot, exactly one wins.
    if (err?.code === 11000) throw new BookingValidationError('slot already taken');
    throw err;
  }
}
