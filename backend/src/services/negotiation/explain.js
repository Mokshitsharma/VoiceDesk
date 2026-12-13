/**
 * One plain sentence on why the engine chose its action, for the page's "Behind the scenes"
 * panel. Seller-side: it may mention the floor.
 * @param {object} d NegotiationEngine decision
 * @param {{ offer?: number|null, qty?: number|null, intent?: string|null }} parsed
 */
export function explainDecision(d, parsed = {}) {
  if (!d || d.action === 'clarify') return 'No product named yet: ask which item and how much.';
  const offer = parsed?.offer;
  const o = offer != null ? `buyer offered ₹${offer}` : 'no price offered';
  switch (d.action) {
    case 'quote':
      return `${o}; quote the list rate for ${d.qty ? `${d.qty} ${d.unit}` : 'one ' + d.unit}.`;
    case 'counter':
      return `${o}; concede one step (round ${d.round}), still above the floor ₹${d.floor}.`;
    case 'hold':
      if (d.fixedPrice) {
        return `${o}; fixed retail price for ${d.qty} ${d.unit}, no bargaining${d.tierHint ? `; bulk rate ₹${d.tierHint.price} from ${d.tierHint.minQty}` : ''}.`;
      }
      return offer != null && offer < d.floor
        ? `${o}, far below the floor ₹${d.floor}; hold the price.`
        : `${o}; no more room this round, hold the price.`;
    case 'final_offer':
      return `${o}; last concession: final price, floor is ₹${d.floor}.`;
    case 'accept':
      return `${o}; at or above what we would concede to next, close the deal.`;
    case 'walk_away_ok':
      return `${o}; no further concessions, let the buyer go politely.`;
    default:
      return d.action;
  }
}
