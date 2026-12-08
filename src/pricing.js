// Pricing engine. All money is integer paise, so totals never drift.
// Order: list price (excl. GST) → quantity slab → owner price override →
//        extra bill discount (negotiation / owner) → GST → round off.
// The AI never calculates any number; it only reads what this returns.
import { rules } from './config.js';

const P = (rupees) => Math.round(rupees * 100);
export const rupees = (paise) => paise / 100;
export const fmt = (paise) => 'Rs. ' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });

export function slabFor(qty, r = rules()) {
  let pct = 0;
  for (const s of r.quantitySlabs || []) if (qty >= s.minQty) pct = Math.max(pct, s.discountPct);
  return pct;
}

/**
 * params: { lines: [{ sku, qty, overrideUnitPaise? }], extraDiscountPct }
 * catalogBySku: from catalog() (live files)
 */
export function priceQuote(params, catalogBySku, r = rules()) {
  const extra = Math.max(0, Number(params.extraDiscountPct || 0));
  const minMargin = Number(r.minMarginOverCostPct ?? 0);
  const out = [];
  let subtotal = 0;
  for (const l of params.lines) {
    const item = catalogBySku[l.sku];
    if (!item || !item.price) throw new Error(`No price for ${l.sku} in the price list`);
    const listUnit = P(item.price.priceExGst);
    const slabPct = l.overrideUnitPaise != null ? 0 : slabFor(l.qty, r);
    const unit = l.overrideUnitPaise != null ? l.overrideUnitPaise : Math.round(listUnit * (1 - slabPct / 100));
    const amount = unit * l.qty;
    subtotal += amount;
    const cost = item.price.unitCost ?? item.unitCost;
    const effectiveUnit = Math.round(unit * (1 - extra / 100));
    const floorUnit = cost != null ? Math.round(P(cost) * (1 + minMargin / 100)) : null;
    out.push({
      sku: l.sku, name: item.name, qty: l.qty, listUnit, slabPct, unit, amount,
      overridden: l.overrideUnitPaise != null, gstRate: item.price.gstRate,
      floorUnit, belowFloor: floorUnit != null && effectiveUnit < floorUnit,
    });
  }
  const discount = Math.round(subtotal * extra / 100);
  const taxable = subtotal - discount;
  // GST per line on its share of the taxable value (lines may have different rates)
  let gst = 0;
  for (const l of out) {
    const share = subtotal ? l.amount / subtotal : 0;
    l.gst = Math.round(taxable * share * l.gstRate);
    gst += l.gst;
  }
  const beforeRound = taxable + gst;
  const total = Math.round(beforeRound / 100) * 100;
  const rates = [...new Set(out.map((l) => l.gstRate))];
  return {
    lines: out, subtotal, extraDiscountPct: extra, discount, taxable, gst,
    gstLabel: rates.length === 1 ? `GST ${Math.round(rates[0] * 100)}%` : 'GST',
    roundOff: total - beforeRound, total,
    listTotal: out.reduce((s, l) => s + l.listUnit * l.qty, 0),
  };
}

// Largest extra % that keeps every line at or above cost + minimum margin.
export function maxSafeExtraPct(params, catalogBySku, r = rules()) {
  const priced = priceQuote({ ...params, extraDiscountPct: 0 }, catalogBySku, r);
  let max = 100;
  for (const l of priced.lines) {
    if (l.floorUnit == null) continue;
    max = Math.min(max, (1 - l.floorUnit / l.unit) * 100);
  }
  return Math.max(0, Math.floor(max * 2) / 2);
}

// Stable fingerprint of what the price/stock looked like, to detect changes.
export function priceFingerprint(priced) {
  return priced.lines.map((l) => `${l.sku}:${l.qty}:${l.unit}:${l.gstRate}`).join('|') + `|${priced.total}`;
}
