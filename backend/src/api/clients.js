import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { Client } from '../models/Client.js';
import { CallSession } from '../models/CallSession.js';
import { Deal } from '../models/Deal.js';
import { Customer } from '../models/Customer.js';
import { Order } from '../models/Order.js';
import { Lead } from '../models/Lead.js';
import { validateProducts, negotiationSettings } from '../services/negotiation/pricing.js';
import { mongoReady } from '../config/db.js';
import { config } from '../config/index.js';
import mongoose from 'mongoose';
import { requireApiKey, invalidateClient } from '../middleware/auth.js';
import { CallTurn } from '../models/CallSession.js';
import { quotaSnapshot } from '../services/groq/quota.js';

/**
 * REST surface from spec §7 — now entirely scoped to the authenticated
 * client (spec audit §4 follow-up: per-client API keys, not a shared admin
 * token). Every route reads/writes `req.client` (resolved by requireApiKey
 * from the `x-api-key` header) and NEVER a client id taken from the URL or
 * body — that's what makes it impossible for one business's key to touch
 * another business's config, transcripts, deals or customers.
 *
 * There is deliberately no POST here to create a client — provisioning a new
 * business is an onboarding operation, not a public self-service endpoint a
 * held API key could ever need. Use `npm run seed:client` (scripts/create-client.mjs).
 */
export const clientsRouter = Router();

const CONFIG_KEYS = new Set(['greeting', 'voicePersona', 'language', 'products', 'negotiation', 'faqKnowledgeBase', 'escalationKeywords']);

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
    if ('products' in patch) {
      const err = validateProducts(patch.products);
      if (err) return res.status(400).json({ error: err });
    }
    if ('negotiation' in patch) {
      if (!patch.negotiation || typeof patch.negotiation !== 'object') return res.status(400).json({ error: 'negotiation must be an object' });
      set['config.negotiation'] = negotiationSettings(patch.negotiation);
    }
    const client = await Client.findByIdAndUpdate(req.client._id, { $set: set }, { new: true, runValidators: true });
    invalidateClient(req.client._id); // business config + FAQ cache, all instances
    res.json(client);
  } catch (err) {
    next(err);
  }
});

// Groq free-tier limits as the last response headers reported them, plus today's usage
// (the limits can change; this is what the admin page shows).
clientsRouter.get('/me/limits', async (_req, res, next) => {
  try {
    res.json(await quotaSnapshot());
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
    // Per-turn timings (no text) for the calls listed, in turn order.
    const ids = calls.map((c) => c.callId).filter(Boolean);
    const turns = ids.length
      ? await CallTurn.find({ clientId: req.client._id, callId: { $in: ids } }, { _id: 0, callId: 1, index: 1, intent: 1, sttMs: 1, llmMs: 1, firstSentenceMs: 1, ttsMs: 1, totalMs: 1 })
          .sort({ index: 1 })
          .lean()
      : [];
    const byCall = new Map();
    for (const t of turns) (byCall.get(t.callId) ?? byCall.set(t.callId, []).get(t.callId)).push(t);
    res.json(calls.map((c) => ({ ...c, timings: byCall.get(c.callId) ?? [] })));
  } catch (err) {
    next(err);
  }
});

// Deals, newest first, with the margin each one kept above its floor.
clientsRouter.get('/me/deals', async (req, res, next) => {
  try {
    const deals = await Deal.find({ clientId: req.client._id }).sort({ createdAt: -1 }).limit(200).lean();
    res.json(
      deals.map((d) => ({
        ...d,
        marginAboveFloor: Math.round((d.finalPrice - d.floorPrice) * 100) / 100,
        marginAboveFloorPct: d.floorPrice ? Math.round(((d.finalPrice - d.floorPrice) / d.floorPrice) * 1000) / 10 : null,
      })),
    );
  } catch (err) {
    next(err);
  }
});

// Visitors who filled in the demo profile: only the public demo business's key sees them.
clientsRouter.get('/me/leads', async (req, res, next) => {
  try {
    if (!req.client.isPublicDemo) return res.status(404).json({ error: 'leads exist only for the public demo' });
    const leads = await Lead.find({}, { tokenHash: 0 }).sort({ createdAt: -1 }).limit(500).lean();
    res.json(leads);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/me/orders', async (req, res, next) => {
  try {
    res.json(await Order.find({ clientId: req.client._id }).sort({ createdAt: -1 }).limit(200).lean());
  } catch (err) {
    next(err);
  }
});

const ORDER_STATUSES = ['confirmed', 'done', 'cancelled'];
clientsRouter.patch('/me/orders/:id', async (req, res, next) => {
  try {
    const status = req.body?.status;
    if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${ORDER_STATUSES.join(', ')}` });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not found' });
    const doc = await Order.findOneAndUpdate({ _id: req.params.id, clientId: req.client._id }, { $set: { status } }, { new: true }).lean();
    if (!doc) return res.status(404).json({ error: 'not found' });
    res.json(doc);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/me/customers', async (req, res, next) => {
  try {
    res.json(await Customer.find({ clientId: req.client._id }).sort({ updatedAt: -1 }).limit(200).lean());
  } catch (err) {
    next(err);
  }
});

// Notes / name / phone edits. The filter includes clientId, so another business's id 404s.
clientsRouter.patch('/me/customers/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'not found' });
    const set = {};
    for (const k of ['name', 'phone', 'notes']) {
      if (k in (req.body || {})) {
        if (typeof req.body[k] !== 'string' || req.body[k].length > 500) return res.status(400).json({ error: `${k} must be a short string` });
        set[k] = req.body[k].trim();
      }
    }
    if (set.name != null) set.nameKey = set.name.toLowerCase();
    const doc = await Customer.findOneAndUpdate({ _id: req.params.id, clientId: req.client._id }, { $set: set }, { new: true });
    if (!doc) return res.status(404).json({ error: 'not found' });
    res.json(doc);
  } catch (err) {
    next(err);
  }
});
