import { Customer } from '../models/Customer.js';
import { mongoReady } from '../config/db.js';

const nameKeyOf = (name) => String(name || '').trim().toLowerCase();

/** Finds a business's customer by phone first, then by name. Null without a DB. */
export async function findCustomer(clientId, { name, phone } = {}) {
  if (!mongoReady() || !clientId) return null;
  if (phone) {
    const byPhone = await Customer.findOne({ clientId, phone }).lean();
    if (byPhone) return byPhone;
  }
  if (name) return Customer.findOne({ clientId, nameKey: nameKeyOf(name) }).sort({ updatedAt: -1 }).lean();
  return null;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};

/**
 * Creates or updates the caller's customer record after a call: name/phone, closed deals
 * appended to lastPurchases (last 10 kept), typicalQty = median quantity bought.
 * @returns {Promise<import('mongoose').Types.ObjectId|null>} customer id
 */
export async function upsertCustomerAfterCall(clientId, customer, deals) {
  if (!customer || (!customer.name && !customer.phone)) return null;
  let doc = customer.id ? await Customer.findOne({ _id: customer.id, clientId }) : null;
  if (!doc && customer.phone) doc = await Customer.findOne({ clientId, phone: customer.phone });
  if (!doc && customer.name) doc = await Customer.findOne({ clientId, nameKey: nameKeyOf(customer.name) });
  if (!doc) doc = new Customer({ clientId });
  if (customer.name) {
    doc.name = customer.name;
    doc.nameKey = nameKeyOf(customer.name);
  }
  if (customer.phone) doc.phone = customer.phone;
  const bought = deals
    .filter((d) => d.outcome === 'closed')
    .map((d) => ({ sku: d.sku, productName: d.productName, unit: d.unit, qty: d.qty, price: d.finalPrice, at: new Date() }));
  doc.lastPurchases = [...(doc.lastPurchases || []), ...bought].slice(-10);
  doc.typicalQty = median(doc.lastPurchases.map((p) => p.qty).filter((q) => q > 0));
  await doc.save();
  return doc._id;
}
