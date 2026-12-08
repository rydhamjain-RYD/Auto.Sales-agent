// Available stock = Closing Stock in the live stock list
//                 − units held for open quotes
//                 − units in confirmed orders not yet entered in the stock list.
// Reservations check and write in one synchronous transaction, so two buyers
// can never be promised the same units.
import { all, get, run, tx, audit } from './db.js';
import { readStock } from './catalog/files.js';
import { now } from './clock.js';
import { emit } from './events.js';

export function heldQty(sku, excludeQuoteId = null) {
  const r = get(`SELECT COALESCE(SUM(qty),0) AS q FROM holds WHERE sku = ? AND status = 'active' AND expires_at > ?
                 AND (? IS NULL OR quote_id <> ?)`, sku, now(), excludeQuoteId, excludeQuoteId);
  return Number(r.q);
}

export function pendingOrderQty(sku) {
  let q = 0;
  for (const o of all(`SELECT lines FROM orders WHERE status = 'confirmed'`)) {
    for (const l of JSON.parse(o.lines)) if (l.sku === sku) q += l.qty;
  }
  return q;
}

export function available(sku, { excludeQuoteId = null } = {}) {
  const item = readStock().bySku[sku];
  if (!item) return 0;
  return Math.max(0, item.stock - heldQty(sku, excludeQuoteId) - pendingOrderQty(sku));
}

/**
 * Hold stock for a quote. Releases the quote's previous holds (and those of
 * `replacesQuoteId`) first, then checks every line. All or nothing.
 * Returns { ok: true } or { ok: false, short: [{ sku, wanted, available }] }.
 */
export function reserve(quoteId, lines, expiresAt, replacesQuoteId = null) {
  return tx(() => {
    const short = [];
    for (const l of lines) {
      let avail = available(l.sku, { excludeQuoteId: quoteId });
      if (replacesQuoteId) avail += activeHeldFor(replacesQuoteId, l.sku);
      if (avail < l.qty) short.push({ sku: l.sku, wanted: l.qty, available: avail });
    }
    if (short.length) return { ok: false, short };
    if (replacesQuoteId) run(`UPDATE holds SET status = 'released' WHERE quote_id = ? AND status = 'active'`, replacesQuoteId);
    run(`UPDATE holds SET status = 'released' WHERE quote_id = ? AND status = 'active'`, quoteId);
    for (const l of lines) {
      run('INSERT INTO holds (quote_id, sku, qty, expires_at) VALUES (?,?,?,?)', quoteId, l.sku, l.qty, expiresAt);
    }
    audit('system', 'stock_held', { quoteId, lines: lines.map((l) => [l.sku, l.qty]), expiresAt });
    emit({ type: 'inventory' });
    return { ok: true };
  });
}

function activeHeldFor(quoteId, sku) {
  const r = get(`SELECT COALESCE(SUM(qty),0) AS q FROM holds WHERE quote_id = ? AND sku = ? AND status = 'active' AND expires_at > ?`,
    quoteId, sku, now());
  return Number(r.q);
}

export function holdsActive(quoteId) {
  return all(`SELECT * FROM holds WHERE quote_id = ? AND status = 'active' AND expires_at > ?`, quoteId, now());
}

export function extendHolds(quoteId, expiresAt) {
  run(`UPDATE holds SET expires_at = ? WHERE quote_id = ? AND status = 'active'`, expiresAt, quoteId);
}

export function release(quoteId, why = 'released') {
  const r = run(`UPDATE holds SET status = 'released' WHERE quote_id = ? AND status = 'active'`, quoteId);
  if (r.changes) { audit('system', 'stock_released', { quoteId, why }); emit({ type: 'inventory' }); }
}

export function markSold(quoteId) {
  run(`UPDATE holds SET status = 'sold' WHERE quote_id = ? AND status = 'active'`, quoteId);
  emit({ type: 'inventory' });
}

export function inventoryView() {
  const stock = readStock();
  return stock.items.map((i) => {
    const held = heldQty(i.sku);
    const ordered = pendingOrderQty(i.sku);
    return { ...i, held, ordered, available: Math.max(0, i.stock - held - ordered) };
  });
}
