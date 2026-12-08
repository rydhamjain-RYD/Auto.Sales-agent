// Owner's quick questions ("stock airdopes", "price jbl go 3") — used by the
// owner chat in the app and by the Telegram connector.
import { catalog } from '../catalog/files.js';
import { matchProduct } from '../catalog/match.js';
import { inventoryView } from '../inventory.js';
import { fmt } from '../pricing.js';

export function ownerLookup(text) {
  const q = String(text).replace(/^(stock|price|rate|check)\s*(of|for)?\s*/i, '');
  const cat = catalog();
  const inv = Object.fromEntries(inventoryView().map((i) => [i.sku, i]));
  const m = matchProduct(q, cat.items);
  const hits = m.best ? [m.best] : m.candidates;
  if (!hits.length) return "I couldn't find that product. Try *stock airdopes* or *price jbl go 3*. Quotes waiting for you appear here as cards.";
  return hits.map((h) => {
    const i = inv[h.sku];
    return `*${h.name}* (${h.sku})\nStock ${i.stock} · held ${i.held} · ordered ${i.ordered} · *available ${i.available}*\nRate ${h.price ? fmt(Math.round(h.price.priceExGst * 100)) + ' + GST' : 'not in price list'}`;
  }).join('\n\n');
}
