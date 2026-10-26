import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { Client } from '../models/Client.js';
import { CallSession } from '../models/CallSession.js';
import { Booking } from '../models/Booking.js';
import { mongoReady } from '../config/db.js';
import { config } from '../config/index.js';
import { requireApiKey } from '../middleware/auth.js';

/**
 * REST surface from spec §7 — now entirely scoped to the authenticated
 * client (spec audit §4 follow-up: per-client API keys, not a shared admin
 * token). Every route reads/writes `req.client` (resolved by requireApiKey
 * from the `x-api-key` header) and NEVER a client id taken from the URL or
 * body — that's what makes it impossible for one business's key to touch
 * another business's config, transcripts, or bookings.
 *
 * There is deliberately no POST here to create a client — provisioning a new
 * business is an onboarding operation, not a public self-service endpoint a
 * held API key could ever need. Use `npm run seed:client` (scripts/create-client.mjs).
 */
export const clientsRouter = Router();

const requireDb = (_req, res, next) =>
  mongoReady() ? next() : res.status(503).json({ error: 'database not connected' });

// Keyed by client id, not IP — a client's own key is what should be capped,
// regardless of how many different networks/IPs it's used from.
const perClientLimiter = rateLimit({
  windowMs: config.clientRateLimit.windowMs,
  limit: config.clientRateLimit.max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.client._id.toString(),
});

clientsRouter.use(requireDb, requireApiKey, perClientLimiter);

clientsRouter.get('/me', (req, res) => {
  res.json(req.client);
});

// Deep-merges into config so the admin panel can send only changed fields.
clientsRouter.patch('/me/config', async (req, res, next) => {
  try {
    const patch = req.body || {};
    const set = {};
    for (const [k, v] of Object.entries(patch)) set[`config.${k}`] = v;
    const client = await Client.findByIdAndUpdate(req.client._id, { $set: set }, { new: true });
    res.json(client);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/me/calls', async (req, res, next) => {
  try {
    const calls = await CallSession.find({ clientId: req.client._id }).sort({ startedAt: -1 }).limit(100).lean();
    res.json(calls);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/me/bookings', async (req, res, next) => {
  try {
    const bookings = await Booking.find({ clientId: req.client._id }).sort({ slotTime: 1 }).limit(200).lean();
    res.json(bookings);
  } catch (err) {
    next(err);
  }
});
