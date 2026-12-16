// Records sales in the owner's Stock List — the ONLY file Auto.Sales ever writes.
//
// Safety:
//  - The Price List can never be written (path check below).
//  - Only the "Sales" cell of each sold SKU changes (Closing Stock = Opening +
//    Purchases − Sales recalculates). If the sheet has no Sales column and
//    Closing Stock is a plain number, that number is reduced instead.
//  - A timestamped backup is made first (data/backups/).
//  - The file is written to a temp copy, every other cell is compared with the
//    original, and only then is the original replaced. Any difference → abort.
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { config } from '../config.js';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
const cellText = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : v.result ?? v.text ?? '') : v);
const num = (v) => { const n = Number(cellText(v)); return Number.isFinite(n) ? n : null; };

function assertStockListOnly(file) {
  const target = path.resolve(file);
  if (target === path.resolve(config.priceFile)) throw new Error('Refused: Auto.Sales never writes to the Price List');
  if (target !== path.resolve(config.stockFile)) throw new Error('Refused: only the Stock List can be updated');
}

// Snapshot of every cell value (cached results for formulas) as SheetJS reads it.
function snapshot(file) {
  const wb = XLSX.read(fs.readFileSync(file), { cellFormula: true });
  const out = {};
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    for (const [addr, c] of Object.entries(ws)) if (!addr.startsWith('!')) out[`${name}!${addr}`] = { v: c.v, f: c.f || null };
  }
  return out;
}

export function backupDir() { return path.resolve(config.root, process.env.BACKUP_DIR || 'data/backups'); }

function makeBackup(file) {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const dest = path.join(dir, `${path.basename(file, '.xlsx')}-${stamp}.xlsx`);
  fs.copyFileSync(file, dest);
  // keep the 30 most recent backups
  const old = fs.readdirSync(dir).filter((f) => f.startsWith(path.basename(file, '.xlsx'))).sort().slice(0, -30);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return dest;
}

/**
 * lines: [{ sku, qty }]. Returns { backup, changes: [{ sku, cell, from, to }] }.
 * Throws (and leaves the file untouched) on any problem.
 */
export async function recordSale(lines, file = config.stockFile) {
  assertStockListOnly(file);
  if (!/\.xlsx$/i.test(file)) throw new Error('Automatic updates need the Stock List as .xlsx');
  try { fs.accessSync(file, fs.constants.W_OK); } catch { throw new Error('The Stock List is read-only or missing'); }

  const before = snapshot(file);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];

  // locate header row and columns
  let headerRow = null;
  ws.eachRow((row, r) => { if (!headerRow && row.values.some((v) => norm(cellText(v)) === 'sku')) headerRow = r; });
  if (!headerRow) throw new Error('No "SKU" header in the Stock List');
  const headers = Array.from(ws.getRow(headerRow).values, (v) => norm(cellText(v))); // index = column number
  const colOf = (...names) => { for (const n of names) { const i = headers.findIndex((h) => h === n); if (i > 0) return i; } return -1; };
  const skuCol = colOf('sku');
  const salesCol = colOf('sales', 'sales qty', 'sold', 'qty sold');
  const closingCol = (() => { for (const n of ['closing stock', 'available', 'stock qty', 'quantity', 'stock']) { const i = headers.findIndex((h) => h.includes(n) && !h.includes('value') && !h.includes('status')); if (i > 0) return i; } return -1; })();
  if (closingCol < 0) throw new Error('No Closing Stock column in the Stock List');

  const rowOf = {};
  ws.eachRow((row, r) => { if (r > headerRow) { const s = String(cellText(row.getCell(skuCol).value) ?? '').trim(); if (s) rowOf[s] = r; } });

  const changes = [];
  const expected = new Set();
  for (const { sku, qty } of lines) {
    if (!(qty > 0)) continue;
    const r = rowOf[sku];
    if (!r) throw new Error(`${sku} is not in the Stock List`);
    const closing = ws.getRow(r).getCell(closingCol);
    const closingVal = num(closing.value);
    if (closingVal == null) throw new Error(`Closing Stock for ${sku} is not a number`);
    if (closingVal < qty) throw new Error(`${sku}: only ${closingVal} in the Stock List, cannot record ${qty} sold`);
    const closingFormula = closing.formula || closing.value?.formula || closing.value?.sharedFormula;

    if (closingFormula) {
      if (salesCol < 0) throw new Error(`Closing Stock for ${sku} is a formula but there is no Sales column`);
      const salesCell = ws.getRow(r).getCell(salesCol);
      const salesLetter = salesCell.address.replace(/\d+/g, '');
      if (!new RegExp(`-\\s*\\$?${salesLetter}\\$?${r}\\b`).test(String(closing.formula || closing.value.formula || ''))) {
        throw new Error(`Closing Stock formula for ${sku} does not subtract the Sales cell; update it by hand`);
      }
      const oldSales = num(salesCell.value) ?? 0;
      if (salesCell.formula || salesCell.value?.formula) throw new Error(`Sales for ${sku} is a formula; update it by hand`);
      salesCell.value = oldSales + qty;
      closing.value = { formula: closing.formula || closing.value.formula, result: closingVal - qty };
      changes.push({ sku, cell: salesCell.address, from: oldSales, to: oldSales + qty });
      expected.add(`${ws.name}!${salesCell.address}`).add(`${ws.name}!${closing.address}`);
    } else {
      closing.value = closingVal - qty;
      changes.push({ sku, cell: closing.address, from: closingVal, to: closingVal - qty });
      expected.add(`${ws.name}!${closing.address}`);
    }
  }
  if (!changes.length) return { backup: null, changes };

  // Excel recalculates dependent cells (status, value) when the file is opened
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };

  const backup = makeBackup(file);
  const tmp = `${file}.autosales-tmp`;
  await wb.xlsx.writeFile(tmp);

  // verify: nothing changed except the expected cells (dependent formula results may be stale until Excel recalculates)
  const after = snapshot(tmp);
  const dependents = new Set();
  for (const k of Object.keys(before)) if (before[k].f) dependents.add(k);
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (expected.has(k)) continue;
    const a = before[k], b = after[k];
    const same = a && b && String(a.v) === String(b.v) && (a.f || null) === (b.f || null);
    const sameFormula = a && b && a.f && a.f === b.f; // formula kept; cached value may differ
    if (!same && !(dependents.has(k) && sameFormula)) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`Safety check failed at ${k}; the Stock List was not changed`);
    }
  }
  try { fs.renameSync(tmp, file); }
  catch (e) {
    fs.rmSync(tmp, { force: true });
    throw new Error(e.code === 'EBUSY' || e.code === 'EPERM' ? 'The Stock List is open in Excel. Close it and click Mark sold again.' : e.message);
  }
  return { backup: path.relative(config.root, backup), changes };
}
