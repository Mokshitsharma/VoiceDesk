import { Client, generateApiKey, hashApiKey, isHashedKey } from '../models/Client.js';

/**
 * Creates a business and returns its API key. Only the hash is stored, so this return value
 * is the one chance to show the key.
 */
export async function createClientWithKey(fields) {
  const apiKey = generateApiKey();
  const client = await Client.create({ ...fields, apiKey: hashApiKey(apiKey) });
  return { client, apiKey };
}

/** Replaces the key on a loaded client (the caller saves it) and returns the new key. */
export function rotateKey(client) {
  const apiKey = generateApiKey();
  client.apiKey = hashApiKey(apiKey);
  return apiKey;
}

/**
 * Hashes a key stored in plain text by an earlier version. The filter includes the plain key,
 * so a key replaced or hashed meanwhile is left alone. Returns true if this call changed it.
 */
export async function hashStoredKey(id, plainKey) {
  const r = await Client.updateOne({ _id: id, apiKey: plainKey }, { $set: { apiKey: hashApiKey(plainKey) } });
  return r.modifiedCount === 1;
}

/**
 * Hashes every key still stored in plain text. Safe to run again: hashed keys are skipped.
 * With apply false (the default) it only counts.
 */
export async function hashPlainKeys({ apply = false } = {}) {
  const clients = await Client.find({}, { businessName: 1, apiKey: 1 }).lean();
  const plain = clients.filter((c) => c.apiKey && !isHashedKey(c.apiKey));
  let changed = 0;
  if (apply) for (const c of plain) if (await hashStoredKey(c._id, c.apiKey)) changed++;
  return { total: clients.length, plain: plain.map((c) => ({ id: String(c._id), businessName: c.businessName })), changed };
}
