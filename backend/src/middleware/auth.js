import { Client } from '../models/Client.js';

/**
 * Resolves an API key to its Client document. Shared by the REST auth
 * middleware below and the WebSocket upgrade handler (index.js) so there's
 * exactly one place that defines what a valid key is.
 *
 * @returns {Promise<import('mongoose').Document|null>}
 */
export async function resolveApiKey(apiKey) {
  if (!apiKey) return null;
  return Client.findOne({ apiKey });
}

/**
 * Express middleware: validates `x-api-key`, attaches the resolved client to
 * `req.client`, 401s otherwise. Every route handler under /api/clients
 * operates on `req.client` — never on req.params.id or req.body.clientId —
 * so one client's key can never read or write another client's data.
 */
export async function requireApiKey(req, res, next) {
  try {
    const client = await resolveApiKey(req.headers['x-api-key']);
    if (!client) return res.status(401).json({ error: 'invalid or missing API key' });
    req.client = client;
    next();
  } catch (err) {
    next(err);
  }
}
