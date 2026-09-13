import { Router } from 'express';
import { Client } from '../models/Client.js';
import { CallSession } from '../models/CallSession.js';
import { Booking } from '../models/Booking.js';
import { mongoReady } from '../config/db.js';

/**
 * REST surface from spec §7. All admin-panel edits to per-client behavior go
 * through PATCH /api/clients/:id/config — the running call reads Client.config
 * fresh on each new connection, so changes take effect on the next call.
 */
export const clientsRouter = Router();

const requireDb = (_req, res, next) =>
  mongoReady() ? next() : res.status(503).json({ error: 'database not connected' });

clientsRouter.use(requireDb);

clientsRouter.get('/', async (_req, res, next) => {
  try {
    const clients = await Client.find().sort({ createdAt: -1 }).limit(200).lean();
    res.json(clients);
  } catch (err) {
    next(err);
  }
});

clientsRouter.post('/', async (req, res, next) => {
  try {
    const { businessName, industry, config } = req.body || {};
    if (!businessName) return res.status(400).json({ error: 'businessName is required' });
    const client = await Client.create({ businessName, industry, ...(config ? { config } : {}) });
    res.status(201).json(client);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/:id', async (req, res, next) => {
  try {
    const client = await Client.findById(req.params.id).lean();
    if (!client) return res.status(404).json({ error: 'not found' });
    res.json(client);
  } catch (err) {
    next(err);
  }
});

// Deep-merges into config so the admin panel can send only changed fields.
clientsRouter.patch('/:id/config', async (req, res, next) => {
  try {
    const patch = req.body || {};
    const set = {};
    for (const [k, v] of Object.entries(patch)) set[`config.${k}`] = v;
    const client = await Client.findByIdAndUpdate(req.params.id, { $set: set }, { new: true });
    if (!client) return res.status(404).json({ error: 'not found' });
    res.json(client);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/:id/calls', async (req, res, next) => {
  try {
    const calls = await CallSession.find({ clientId: req.params.id }).sort({ startedAt: -1 }).limit(100).lean();
    res.json(calls);
  } catch (err) {
    next(err);
  }
});

clientsRouter.get('/:id/bookings', async (req, res, next) => {
  try {
    const bookings = await Booking.find({ clientId: req.params.id }).sort({ slotTime: 1 }).limit(200).lean();
    res.json(bookings);
  } catch (err) {
    next(err);
  }
});
