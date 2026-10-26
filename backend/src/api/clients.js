import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { Client } from '../models/Client.js';
import { CallSession } from '../models/CallSession.js';
import { Booking } from '../models/Booking.js';
import { mongoReady } from '../config/db.js';
import { config } from '../config/index.js';
import mongoose from 'mongoose';
import { requireApiKey, invalidateClient } from '../middleware/auth.js';
import { CallTurn } from '../models/CallSession.js';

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

const CONFIG_KEYS = new Set([
  'greeting',
  'voicePersona',
  'language',
  'timezone',
  'businessHours',
  'slotDurationMinutes',
  'faqKnowledgeBase',
  'escalationKeywords',
]);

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
    const patch = req.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return res.status(400).json({ error: 'body must be an object' });
    }
    const set = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!CONFIG_KEYS.has(k)) return res.status(400).json({ error: `unknown config field: ${k}` });
      set[`config.${k}`] = v;
    }
    const client = await Client.findByIdAndUpdate(req.client._id, { $set: set }, { new: true, runValidators: true });
    invalidateClient(req.client._id); // business config + FAQ cache, all instances
    res.json(client);
  } catch (err) {
    next(err);
  }
});

// Per-business analytics: only this client's calls/turns (clientId from the key, never input).
clientsRouter.get('/me/analytics', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const since = new Date(Date.now() - days * 24 * 3600_000);
    const clientId = new mongoose.Types.ObjectId(String(req.client._id));
    const [outcomes, intents, latency] = await Promise.all([
      CallSession.aggregate([
        { $match: { clientId, startedAt: { $gte: since } } },
        { $group: { _id: '$outcome', n: { $sum: 1 } } },
      ]),
      CallTurn.aggregate([
        { $match: { clientId, createdAt: { $gte: since } } },
        { $group: { _id: '$intent', n: { $sum: 1 } } },
      ]),
      CallTurn.aggregate([
        { $match: { clientId, createdAt: { $gte: since }, totalMs: { $ne: null } } },
        { $group: { _id: null, n: { $sum: 1 }, avgTotalMs: { $avg: '$totalMs' }, maxTotalMs: { $max: '$totalMs' } } },
      ]),
    ]);
    const toObj = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.n]));
    res.json({
      days,
      calls: toObj(outcomes),
      turnsByIntent: toObj(intents),
      latency: latency[0] ? { n: latency[0].n, avgTotalMs: latency[0].avgTotalMs, maxTotalMs: latency[0].maxTotalMs } : { n: 0 },
    });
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
