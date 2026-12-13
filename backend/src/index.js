import Redis from 'ioredis';
import { config } from './config/index.js';
import { logger } from './util/logger.js';
import { connectMongo, getRedis } from './config/db.js';
import { createServer } from './app.js';
import { attachInvalidationBus } from './middleware/auth.js';
import { configureDemoLimiter } from './ws/demoLimiter.js';
import mongoose from 'mongoose';
import { RedisCounterStore, MongoCounterStore } from './util/counterStore.js';
import { configureQuota, startLimitLogging } from './services/groq/quota.js';
import { configureAzureTts } from './services/tts/AzureTts.js';
import { GroqLlm } from './services/groq/GroqLlm.js';

async function main() {
  await connectMongo();
  const redis = getRedis();
  if (redis) {
    // Cross-instance cache invalidation (pub/sub needs its own connection).
    const sub = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 1 });
    sub.on('error', (err) => logger.warn({ err: err.message }, 'redis sub error'));
    attachInvalidationBus(redis, sub);
    // Demo rate limits survive restarts / span instances when Redis is there; memory otherwise.
    configureDemoLimiter({ store: new RedisCounterStore(redis) });
    configureQuota({ store: new RedisCounterStore(redis) });
    configureAzureTts({ store: new RedisCounterStore(redis) });
  } else if (mongoose.connection.readyState === 1) {
    // No Redis: keep demo counters in MongoDB so a sleeping/restarted instance keeps today's usage.
    configureDemoLimiter({ store: new MongoCounterStore(mongoose.connection.db) });
    configureQuota({ store: new MongoCounterStore(mongoose.connection.db) });
    configureAzureTts({ store: new MongoCounterStore(mongoose.connection.db) });
  }

  // Groq's free limits may change: read them from the headers now and once a day, and log them.
  startLimitLogging(() => new GroqLlm().complete([{ role: 'user', content: 'ok' }], { maxTokens: 4 }).catch(() => {}));

  const { server, shutdown } = createServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error({ port: config.port }, `port ${config.port} is already in use — set PORT in .env or stop the other process`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(config.port, () => {
    logger.info(
      { port: config.port, ws: '/call/connect', demo: `http://localhost:${config.port}/` },
      'VoiceDesk backend listening',
    );
  });

  let stopping = false;
  const onSignal = async () => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down (draining calls)');
    setTimeout(() => process.exit(0), 10_000).unref();
    await shutdown({ graceMs: 5000 }).catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal startup error');
  process.exit(1);
});
