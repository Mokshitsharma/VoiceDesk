#!/usr/bin/env node
/**
 * One-command local demo: `npm run start:demo`.
 *
 * - No MONGODB_URI -> starts an in-memory MongoDB (wiped on exit).
 * - Creates the public demo wholesaler (src/demo/seedData.js) if it is missing, so the
 *   call page works straight away without a key. Admin edits survive restarts when a real
 *   MONGODB_URI is used.
 * - Then boots the normal server (src/index.js). Demo caps from .env apply.
 */
import mongoose from 'mongoose';

if (!process.env.MONGODB_URI) {
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('voicedesk');
  console.log('[demo] in-memory MongoDB at', process.env.MONGODB_URI);
  const stop = () => mongod.stop().catch(() => {});
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const { Client } = await import('../src/models/Client.js');
const { createClientWithKey } = await import('../src/services/apiKeys.js');
const { DEMO_CLIENT } = await import('../src/demo/seedData.js');

await mongoose.connect(process.env.MONGODB_URI);
let demo = await Client.findOne({ isPublicDemo: true });
let apiKey = null; // known only when created here: the database keeps just its hash
if (!demo) ({ client: demo, apiKey } = await createClientWithKey(DEMO_CLIENT));
await mongoose.disconnect();
console.log(`[demo] ${demo.businessName} ready (${demo.config.products.length} products). Admin key: ${apiKey ?? 'shown when it was created; replace it with npm run seed:demo -- --new-key'}`);

await import('../src/index.js');
