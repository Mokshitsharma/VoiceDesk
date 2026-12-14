import mongoose from 'mongoose';
import Redis from 'ioredis';
import { config } from './index.js';
import { migrateLeadIndexes } from '../models/Lead.js';

/** One-off index changes on connect; a failure is logged, never fatal. */
async function migrate() {
  try {
    await migrateLeadIndexes();
  } catch (err) {
    logger.warn({ err: err.message }, 'lead index migration failed');
  }
}
import { logger } from '../util/logger.js';

/**
 * Datastores are OPTIONAL for the Phase 1 audio-pipeline demo. If a URI is
 * unset or the service is unreachable, we log a warning and continue — the
 * echo loop needs neither Mongo nor Redis.
 */

let redis = null;

export async function connectMongo() {
  if (!config.mongodbUri) {
    logger.warn('MONGODB_URI unset — running without MongoDB (call logs / configs disabled)');
    return null;
  }
  try {
    await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 10_000 });
    logger.info('MongoDB connected');
    await migrate();
    return mongoose.connection;
  } catch (err) {
    logger.warn({ err: err.message }, 'MongoDB unavailable — continuing without it, retrying in the background');
    retryMongo();
    return null;
  }
}

/**
 * Keeps trying to connect after a failed start (Atlas access list changed, a slow first DNS /
 * TLS handshake on a cold host), so the server does not stay without its database until the
 * next restart. Backs off from 5 s to 60 s.
 */
let retrying = false;
function retryMongo(delayMs = 5000) {
  if (retrying) return;
  retrying = true;
  const attempt = (wait) => {
    const t = setTimeout(async () => {
      if (mongoose.connection.readyState === 1) return void (retrying = false);
      try {
        await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 10_000 });
        await migrate();
        retrying = false;
        logger.info('MongoDB connected (after retry)');
      } catch (err) {
        logger.warn({ err: err.message, nextRetryMs: Math.min(wait * 2, 60_000) }, 'MongoDB still unavailable');
        attempt(Math.min(wait * 2, 60_000));
      }
    }, wait);
    t.unref?.();
  };
  attempt(delayMs);
}

export function getRedis() {
  if (redis) return redis;
  if (!config.redisUrl) {
    logger.warn('REDIS_URL unset — running without Redis (session state kept in-process)');
    return null;
  }
  redis = new Redis(config.redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  redis.on('error', (err) => logger.warn({ err: err.message }, 'Redis error'));
  redis.connect().then(
    () => logger.info('Redis connected'),
    (err) => logger.warn({ err: err.message }, 'Redis unavailable — continuing without it'),
  );
  return redis;
}

export function mongoReady() {
  return mongoose.connection?.readyState === 1;
}
