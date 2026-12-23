import { Client, hashApiKey, isHashedKey } from '../models/Client.js';
import { hashStoredKey } from '../services/apiKeys.js';
import { config } from '../config/index.js';
import { inc } from '../util/metrics.js';
import { logger } from '../util/logger.js';

/**
 * Client (business config + FAQ) cache, keyed by a SHA-256 of the API key so raw keys are
 * never held as map keys. Each entry holds exactly one tenant's document, so a lookup can
 * only ever return the tenant whose key was presented.
 *
 *   where:         per-process memory
 *   TTL:           CLIENT_CACHE_TTL_MS (default 60 s) — bounds staleness if an
 *                  invalidation message is lost
 *   invalidation:  invalidateClient(id) on every admin PATCH; broadcast to other
 *                  instances over Redis pub/sub when Redis is configured
 *   stampede:      single-flight — concurrent misses for one key share one DB query
 */
const cache = new Map(); // keyHash -> { client, expires }
const inflight = new Map(); // keyHash -> Promise
const stats = { hits: 0, misses: 0 };
let publish = null; // (clientId) => void, set by attachInvalidationBus

/**
 * Finds the business by the hash of its key. A key stored in plain text by an earlier version
 * still works, and is replaced by its hash the first time it is used.
 */
async function findByKey(apiKey, hash) {
  // The stored hash itself is not a key: without this, a leaked database would be a working login.
  if (isHashedKey(apiKey)) return null;
  const client = await Client.findOne({ apiKey: { $in: [hash, apiKey] } });
  if (client && client.apiKey === apiKey) {
    try {
      await hashStoredKey(client._id, apiKey);
    } catch (err) {
      logger.warn({ err: err.message }, 'could not hash a stored API key; retried on a later lookup');
    }
  }
  return client;
}

export async function resolveApiKey(apiKey, { now = Date.now() } = {}) {
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length > 128) return null;
  const h = hashApiKey(apiKey);
  const hit = cache.get(h);
  if (hit && hit.expires > now) {
    stats.hits++;
    inc('voicedesk_client_cache_hits_total');
    return hit.client;
  }
  stats.misses++;
  inc('voicedesk_client_cache_misses_total');
  if (inflight.has(h)) return inflight.get(h);
  const p = findByKey(apiKey, h)
    .then((client) => {
      if (client) cache.set(h, { client, expires: now + config.clientCacheTtlMs });
      return client;
    })
    .finally(() => inflight.delete(h));
  inflight.set(h, p);
  return p;
}

/** Drops every cached entry for this client id (local only). */
export function invalidateLocal(clientId) {
  const id = String(clientId);
  for (const [h, e] of cache) if (String(e.client._id) === id) cache.delete(h);
}

/** Drops the client locally and tells other instances to do the same. */
export function invalidateClient(clientId) {
  invalidateLocal(clientId);
  publish?.(String(clientId));
}

export const INVALIDATION_CHANNEL = 'voicedesk:client-invalidate';

/**
 * Wires cross-instance invalidation. `pub` / `sub` are ioredis clients (sub must be a
 * dedicated connection). Safe to skip: without Redis, the TTL bounds staleness.
 */
export function attachInvalidationBus(pub, sub) {
  if (!pub || !sub) return;
  publish = (id) => pub.publish(INVALIDATION_CHANNEL, id).catch(() => {});
  sub.subscribe(INVALIDATION_CHANNEL).catch(() => {});
  sub.on('message', (channel, id) => {
    if (channel === INVALIDATION_CHANNEL) invalidateLocal(id);
  });
}

export function cacheStats() {
  const total = stats.hits + stats.misses;
  return { ...stats, size: cache.size, hitRatio: total ? stats.hits / total : 0 };
}

export function clearClientCache() {
  cache.clear();
  inflight.clear();
  stats.hits = 0;
  stats.misses = 0;
  publish = null;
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
