#!/usr/bin/env node
/**
 * Provisions a new business + prints its API key. Client creation is
 * deliberately NOT exposed over HTTP (see api/clients.js) — a fresh client
 * has no key yet, so there's nothing a public POST endpoint could sensibly
 * authenticate; onboarding a business is an operator action, not
 * self-service. This is that operator action.
 *
 * Usage: npm run seed:client -- "Glow Salon" [industry]
 *    or: node scripts/create-client.mjs "Glow Salon" [industry]
 */
import mongoose from 'mongoose';
import { config } from '../src/config/index.js';
import { createClientWithKey } from '../src/services/apiKeys.js';

const [businessName, industry] = process.argv.slice(2);

if (!businessName) {
  console.error('Usage: npm run seed:client -- "<business name>" [industry]');
  process.exit(1);
}

if (!config.mongodbUri) {
  console.error('MONGODB_URI is not set in backend/.env — a database is required to create a client.');
  process.exit(1);
}

await mongoose.connect(config.mongodbUri);

const { client, apiKey } = await createClientWithKey({ businessName, industry });

console.log('Client created:');
console.log(`  id:      ${client._id}`);
console.log(`  name:    ${client.businessName}`);
console.log(`  apiKey:  ${apiKey}`);
console.log('\nSave this key now: only its hash is stored, so it cannot be shown again.');
console.log('Use this key as the x-api-key header on /api/clients/* requests,');
console.log('or as the first {"type":"auth","apiKey":"..."} message on the /call/connect WebSocket.');

await mongoose.disconnect();
process.exit(0);
