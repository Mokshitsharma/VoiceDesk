#!/usr/bin/env node
/**
 * Creates (or resets) the public demo business: a fictional Indore FMCG wholesaler with
 * 20 products, a Hinglish greeting and isPublicDemo=true, so the public call page can
 * reach it without a key. Prints the business's admin API key once, when it is created or
 * replaced (--new-key); only its hash is stored.
 *
 * Usage: MONGODB_URI=... npm run seed:demo           (keeps admin edits to products)
 *        MONGODB_URI=... npm run seed:demo -- --reset (overwrites config with the seed data)
 */
import mongoose from 'mongoose';
import { config } from '../src/config/index.js';
import { Client, hashApiKey, isHashedKey } from '../src/models/Client.js';
import { createClientWithKey, rotateKey } from '../src/services/apiKeys.js';
import { DEMO_CLIENT } from '../src/demo/seedData.js';

if (!config.mongodbUri) {
  console.error('MONGODB_URI is not set — point it at your MongoDB (e.g. a free Atlas cluster).');
  process.exit(1);
}
const reset = process.argv.includes('--reset');
// --new-key: replace the demo business's admin key (e.g. after it was shared by mistake).
const newKey = process.argv.includes('--new-key');

await mongoose.connect(config.mongodbUri);
// Only one public demo client may exist. An existing one (even under an old name) is kept and
// renamed, so its id, admin key, calls and orders carry over.
let client = (await Client.findOne({ businessName: DEMO_CLIENT.businessName })) || (await Client.findOne({ isPublicDemo: true }));
await Client.updateMany({ isPublicDemo: true, ...(client ? { _id: { $ne: client._id } } : {}) }, { $set: { isPublicDemo: false } });
if (client && client.businessName !== DEMO_CLIENT.businessName) {
  console.log(`Renaming demo business "${client.businessName}" to "${DEMO_CLIENT.businessName}".`);
  client.businessName = DEMO_CLIENT.businessName;
  client.config.greeting = DEMO_CLIENT.config.greeting;
}
let apiKey = null; // shown only when issued by this run
if (!client) {
  ({ client, apiKey } = await createClientWithKey(DEMO_CLIENT));
  console.log('Demo business created.');
} else {
  client.isPublicDemo = true;
  if (reset) client.config = DEMO_CLIENT.config;
  if (newKey) apiKey = rotateKey(client);
  else if (!isHashedKey(client.apiKey)) client.apiKey = hashApiKey(client.apiKey); // stored by an earlier version; still works
  await client.save();
  console.log(reset ? 'Demo business reset to seed data.' : 'Demo business already exists (use --reset to overwrite its config).');
  if (newKey) console.log('New admin key issued; the old one no longer works (allow up to a minute on a running server).');
}
console.log(`  id:        ${client._id}`);
console.log(`  name:      ${client.businessName}`);
console.log(`  products:  ${client.config.products.length}`);
console.log(
  apiKey
    ? `  apiKey:    ${apiKey}   (seller's REST API only; the public call page needs no key). Save it now: it is not shown again.`
    : '  apiKey:    unchanged and not stored in readable form; run with --new-key to replace it',
);
await mongoose.disconnect();
process.exit(0);
