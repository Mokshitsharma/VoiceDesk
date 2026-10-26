import { Booking } from '../../models/Booking.js';
import { mongoReady } from '../../config/db.js';

/**
 * Availability + booking against the internal DB (no external calendar at MVP,
 * spec §6.4). All rules come from Client.config.businessHours — never hardcoded.
 */

function parseHM(hm) {
  const [h, m] = String(hm).split(':').map(Number);
  return { h: h || 0, m: m || 0 };
}

/** Is `date` inside the business's configured open days + hours? */
export function isWithinBusinessHours(date, businessHours) {
  const bh = businessHours || {};
  const days = bh.days || [1, 2, 3, 4, 5];
  if (!days.includes(date.getDay())) return false;
  const open = parseHM(bh.open || '09:00');
  const close = parseHM(bh.close || '18:00');
  const mins = date.getHours() * 60 + date.getMinutes();
  return mins >= open.h * 60 + open.m && mins < close.h * 60 + close.m;
}

/**
 * @returns {Promise<{ available: boolean, reason?: string }>}
 */
export async function checkSlot(clientId, slotTime, clientConfig) {
  if (!isWithinBusinessHours(slotTime, clientConfig?.businessHours)) {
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

export async function createBooking({ clientId, callSessionId, customerName, customerPhone, slotTime }) {
  // Booking.clientId is a required field — a call not linked to a business
  // (no clientId) can never be persisted, so degrade the same way as the
  // no-database case rather than let Mongoose's validation error crash the call.
  if (!mongoReady() || !clientId) {
    return { _id: null, clientId, customerName, customerPhone, slotTime, status: 'confirmed', persisted: false };
  }
  const doc = await Booking.create({ clientId, callSessionId, customerName, customerPhone, slotTime });
  return { ...doc.toObject(), persisted: true };
}
