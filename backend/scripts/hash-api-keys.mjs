#!/usr/bin/env node
/**
 * Hashes business API keys that an earlier version stored in plain text. The keys themselves
 * keep working. Optional: the server also hashes each plain key the first time it is used.
 * Run it only after the version that reads hashed keys is live; older versions cannot.
 *
 * Usage: MONGODB_URI=... npm run migrate:keys             (dry run: lists, changes nothing)
 *        MONGODB_URI=... npm run migrate:keys -- --apply  (hashes them; safe to run again)
 */
import mongoose from 'mongoose';
import { config } from '../src/config/index.js';
import { hashPlainKeys } from '../src/services/apiKeys.js';

if (!config.mongodbUri) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}
const apply = process.argv.includes('--apply');

await mongoose.connect(config.mongodbUri, { autoIndex: false, autoCreate: false });
const r = await hashPlainKeys({ apply });
console.log(`${r.total} businesses, ${r.plain.length} with a plain-text key.`);
for (const c of r.plain) console.log(`  ${c.id}  ${c.businessName}`);
console.log(apply ? `Hashed ${r.changed}.` : 'Dry run: nothing changed. Add --apply to hash them.');
await mongoose.disconnect();
process.exit(0);
