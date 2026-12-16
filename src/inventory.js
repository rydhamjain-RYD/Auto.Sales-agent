// Stock rules:
//  - Quotes do NOT hold stock. Stock is reserved only when the deal closes
//    (the buyer confirms and gives their details).
//  - Available = Closing Stock in the live Stock List − units reserved for
//    closed deals that are not yet marked sold.
//  - "Mark sold" (owner) writes the sale into the Stock List (Sales column) and
//    ends the reservation, so units are never subtracted twice.
//  - Reserving checks and writes in one synchronous transaction, so the same
//    units can never be reserved for two buyers.
import { all, get, run, tx, audit } from './db.js';
import { readStock } from './catalog/files.js';
import { recordSale } from './catalog/stockWriter.js';
import { now } from './clock.js';
import { emit } from './events.js';

export const RESERVED = `status IN ('reserved', 'confirmed')`; // 'confirmed' = older orders

export function reservedQty(sku, excludeOrderId = null) {
  let q = 0;
  for (const o of all(`SELECT id, lines FROM orders WHERE ${RESERVED}`)) {
    if (o.id === excludeOrderId) continue;
    for (const l of JSON.parse(o.lines)) if (l.sku === sku) q += l.qty;
  }
  return q;
}

export function available(sku) {
  const item = readStock().bySku[sku];
  if (!item) return 0;
  return Math.max(0, item.stock - reservedQty(sku));
}

/**
 * Close the deal: reserve every line for this buyer, all or nothing.
 * `createOrder()` runs inside the same transaction and returns the order id.
 * Returns { ok: true, orderId } or { ok: false, short: [{ sku, wanted, available }] }.
 */
export function reserveForOrder(lines, createOrder) {
  return tx(() => {
    const short = [];
    for (const l of lines) {
      const a = available(l.sku);
      if (a < l.qty) short.push({ sku: l.sku, wanted: l.qty, available: a });
    }
    if (short.length) return { ok: false, short };
    const orderId = createOrder();
    audit('agent', 'stock_reserved', { orderId, lines: lines.map((l) => [l.sku, l.qty]) });
    emit({ type: 'inventory' });
    return { ok: true, orderId };
  });
}

/** Owner: record a reserved order as sold → writes the Stock List. */
export async function markSold(orderId) {
  const o = get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o) throw new Error('Order not found');
  if (!['reserved', 'confirmed'].includes(o.status)) throw new Error('This order is not reserved');
  const lines = JSON.parse(o.lines).map((l) => ({ sku: l.sku, qty: l.qty }));
  const res = await recordSale(lines); // throws → order stays reserved, file untouched
  run(`UPDATE orders SET status = 'sold', sold_at = ? WHERE id = ?`, now(), orderId);
  audit('owner', 'marked_sold', { orderId, backup: res.backup, changes: res.changes });
  emit({ type: 'order_sold', orderId });
  emit({ type: 'inventory' });
  return res;
}

/** Owner: cancel a reservation (stock becomes available again; Stock List untouched). */
export function cancelReservation(orderId, reason = '') {
  const o = get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o || !['reserved', 'confirmed'].includes(o.status)) throw new Error('This order is not reserved');
  run(`UPDATE orders SET status = 'cancelled' WHERE id = ?`, orderId);
  audit('owner', 'reservation_cancelled', { orderId, reason });
  emit({ type: 'inventory' });
}

export function inventoryView() {
  const stock = readStock();
  return stock.items.map((i) => {
    const reserved = reservedQty(i.sku);
    return { ...i, reserved, available: Math.max(0, i.stock - reserved) };
  });
}
