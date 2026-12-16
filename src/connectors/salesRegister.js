// Sales register: data/exports/sales-register.xlsx, rewritten after every
// confirmed order. A separate file — your Stock and Price lists are never edited.
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { config } from '../config.js';
import { all } from '../db.js';
import { skillOn } from '../skills.js';
import { oNo, qNo, when } from '../flow/texts.js';

export const registerFile = () => path.resolve(config.root, process.env.EXPORT_DIR || 'data/exports', 'sales-register.xlsx');
let state = { ok: true, detail: '' };

export function writeRegister() {
  const rows = [];
  for (const o of all(`SELECT o.*, b.name, b.company FROM orders o JOIN buyers b ON b.id = o.buyer_id ORDER BY o.id`)) {
    const lines = JSON.parse(o.lines);
    const totals = JSON.parse(o.totals);
    const d = JSON.parse(o.details);
    for (const l of lines) {
      rows.push({
        'Order No': oNo(o.id), Date: when(o.created_at), Buyer: d.company || o.company || o.name, GSTIN: d.gstin || '',
        'Delivery address': d.address || '', 'Quote No': qNo(o.quote_id), SKU: l.sku, Product: l.name, Qty: l.qty,
        'Rate excl. GST (₹)': l.unit / 100, 'Line amount (₹)': (l.unit * l.qty) / 100,
        'Order total incl. GST (₹)': totals.total / 100,
        Status: { reserved: 'Reserved', confirmed: 'Reserved', sold: 'Sold (in Stock List)', synced: 'Sold (in Stock List)', cancelled: 'Cancelled' }[o.status] || o.status,
      });
    }
  }
  const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ 'Order No': 'No orders yet' }]);
  ws['!cols'] = [10, 18, 24, 18, 40, 9, 11, 36, 6, 14, 14, 18, 12].map((w) => ({ wch: w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sales Register');
  const file = registerFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    state = { ok: true, detail: `${rows.length} line(s) in ${path.relative(config.root, file)}` };
  } catch (e) {
    state = { ok: false, detail: e.code === 'EBUSY' || e.code === 'EPERM' ? 'The file is open in Excel. Close it; it updates on the next order.' : e.message };
  }
}

export const salesRegister = {
  id: 'sales_register', name: 'Sales register (Excel)', category: 'Business data', fields: [],
  desc: 'Every confirmed order is written to data/exports/sales-register.xlsx for your accounts.',
  status: () => (!skillOn('sales_register') ? { state: 'off', detail: 'Skill "Sales register" is switched off' }
    : state.ok ? { state: 'connected', detail: state.detail || 'Ready — updates after each order' } : { state: 'error', detail: state.detail }),
  start() { if (skillOn('sales_register')) writeRegister(); },
  onEvent(ev) { if ((ev.type === 'order' || ev.type === 'order_sold' || ev.type === 'inventory') && skillOn('sales_register')) writeRegister(); },
  test() { writeRegister(); if (!state.ok) throw new Error(state.detail); return `Written: ${state.detail}`; },
};
