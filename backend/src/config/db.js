import mongoose from 'mongoose';
import Redis from 'ioredis';
import { config } from './index.js';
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
    await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 3000 });
    logger.info('MongoDB connected');
    return mongoose.connection;
  } catch (err) {
    logger.warn({ err: err.message }, 'MongoDB unavailable — continuing without it');
    return null;
  }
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
