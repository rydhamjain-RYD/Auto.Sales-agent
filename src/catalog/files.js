// Live readers for the owner's Stock List and Price List (Excel or CSV).
// Files are re-read whenever they change on disk (checked on every call), so an
// edit in Excel is seen by the very next buyer message. If a file can't be read
// (for example mid-save), the last good copy is used and flagged as stale.
import fs from 'node:fs';
import * as XLSX from 'xlsx';
import { config } from '../config.js';

const cache = new Map(); // file -> { stamp, data }

function readSheetRows(file) {
  const buf = fs.readFileSync(file);
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();

function findHeader(rows) {
  const i = rows.findIndex((r) => r.some((c) => norm(c) === 'sku'));
  if (i < 0) throw new Error('No "SKU" header row found');
  return i;
}

// Find a column whose header contains any of the given phrases.
function col(header, ...phrases) {
  const h = header.map(norm);
  for (const p of phrases) {
    const i = h.findIndex((x) => x.includes(p));
    if (i >= 0) return i;
  }
  return -1;
}

const num = (v) => {
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

function load(file, parse) {
  let stamp;
  try { const st = fs.statSync(file); stamp = `${st.mtimeMs}:${st.size}`; }
  catch (e) {
    const c = cache.get(file);
    if (c) return { ...c.data, stale: true, error: e.message };
    throw new Error(`Cannot open ${file}: ${e.message}`);
  }
  const c = cache.get(file);
  if (c && c.stamp === stamp) return c.data;
  try {
    const data = { ...parse(readSheetRows(file)), stale: false, loadedAt: Date.now() };
    cache.set(file, { stamp, data });
    return data;
  } catch (e) {
    if (c) return { ...c.data, stale: true, error: e.message };
    throw e;
  }
}

export function parseStock(rows) {
  const hi = findHeader(rows);
  const h = rows[hi];
  const c = {
    sku: col(h, 'sku'), name: col(h, 'product', 'item', 'name'), category: col(h, 'category'),
    brand: col(h, 'brand'), cost: col(h, 'unit cost', 'cost'),
    stock: col(h, 'closing stock', 'available', 'stock qty', 'quantity', 'stock'),
    reorder: col(h, 'reorder'), status: col(h, 'stock status', 'status'),
  };
  if (c.stock === c.status) c.status = -1;
  const items = [];
  for (const r of rows.slice(hi + 1)) {
    const sku = String(r[c.sku] ?? '').trim();
    if (!sku) continue;
    items.push({
      sku,
      name: String(r[c.name] ?? '').trim(),
      category: c.category >= 0 ? String(r[c.category]).trim() : '',
      brand: c.brand >= 0 ? String(r[c.brand]).trim() : '',
      unitCost: c.cost >= 0 ? num(r[c.cost]) : null,
      stock: Math.max(0, Math.floor(num(r[c.stock]) ?? 0)),
      reorderLevel: c.reorder >= 0 ? num(r[c.reorder]) : null,
      status: c.status >= 0 ? String(r[c.status]).trim() : '',
    });
  }
  return { items, bySku: Object.fromEntries(items.map((i) => [i.sku, i])) };
}

export function parsePrices(rows) {
  const hi = findHeader(rows);
  // Settings rows above the header: "GST rate | 0.18", "Markup – Healthy | 0.18" ...
  const settings = {};
  for (const r of rows.slice(0, hi)) {
    const k = norm(r[0]);
    const v = num(r[1]);
    if (k && v !== null) settings[k] = v;
  }
  const h = rows[hi];
  const c = {
    sku: col(h, 'sku'), name: col(h, 'product', 'item', 'name'),
    exGst: col(h, 'price excl', 'excl gst', 'rate', 'basic price'),
    gst: col(h, 'gst %', 'gst rate'),
    selling: col(h, 'selling price'), mrp: col(h, 'mrp'), cost: col(h, 'unit cost', 'cost'),
  };
  const gstRate = settings['gst rate'] ?? null;
  const items = [];
  for (const r of rows.slice(hi + 1)) {
    const sku = String(r[c.sku] ?? '').trim();
    if (!sku) continue;
    let exGst = c.exGst >= 0 ? num(r[c.exGst]) : null;
    let rowGst = c.gst >= 0 ? num(r[c.gst]) : null;
    if (rowGst !== null && rowGst > 1) rowGst /= 100;
    const rate = rowGst ?? gstRate ?? 0.18;
    const selling = c.selling >= 0 ? num(r[c.selling]) : null;
    if (exGst === null && selling !== null) exGst = selling / (1 + rate);
    if (exGst === null) continue;
    items.push({
      sku, name: String(r[c.name] ?? '').trim(), priceExGst: exGst, gstRate: rate,
      sellingPrice: selling, mrp: c.mrp >= 0 ? num(r[c.mrp]) : null,
      unitCost: c.cost >= 0 ? num(r[c.cost]) : null,
    });
  }
  return { items, bySku: Object.fromEntries(items.map((i) => [i.sku, i])), settings, gstRate };
}

export const readStock = () => load(config.stockFile, parseStock);
export const readPrices = () => load(config.priceFile, parsePrices);

// One merged view used everywhere: stock row + price row per SKU.
export function catalog() {
  const s = readStock();
  const p = readPrices();
  const items = s.items.map((i) => ({ ...i, price: p.bySku[i.sku] || null }));
  return {
    items, bySku: Object.fromEntries(items.map((i) => [i.sku, i])),
    stale: s.stale || p.stale, errors: [s.error, p.error].filter(Boolean),
  };
}
