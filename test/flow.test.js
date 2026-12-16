// End-to-end tests with the built-in rules brain, an in-memory database and
// temporary copies of the real stock and price lists (your files are never touched).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autosales-'));
const root = path.resolve(import.meta.dirname, '..');
fs.copyFileSync(path.join(root, 'data/stock-list.xlsx'), path.join(dir, 'stock.xlsx'));
fs.copyFileSync(path.join(root, 'data/price-list.xlsx'), path.join(dir, 'price.xlsx'));
const rulesJson = JSON.parse(fs.readFileSync(path.join(root, 'data/rules.json'), 'utf8'));
fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(rulesJson));
Object.assign(process.env, {
  AI_PROVIDER: 'rules', DB_FILE: ':memory:', BACKUP_DIR: path.join(dir, 'backups'),
  STOCK_FILE: path.join(dir, 'stock.xlsx'), PRICE_FILE: path.join(dir, 'price.xlsx'), RULES_FILE: path.join(dir, 'rules.json'),
});

let F, Q, D, I, P, C, S, clock;
before(async () => {
  D = await import('../src/db.js');
  F = await import('../src/flow/conversation.js');
  Q = await import('../src/flow/quotes.js');
  I = await import('../src/inventory.js');
  P = await import('../src/pricing.js');
  C = await import('../src/catalog/files.js');
  S = await import('../src/scheduler/sweep.js');
  clock = await import('../src/clock.js');
});

const newChat = (name = 'Test Buyer', company = 'Test Co') => D.createBuyerChat({ name, company });
const send = (chatId, text) => F.handleBuyerMessage(chatId, text);
const lastAgent = (chatId) => D.messages('buyer', chatId).filter((m) => m.sender !== 'buyer').at(-1);
const stage = (chatId) => D.getChat(chatId).state.stage;
const pendingApproval = (chatId) => D.get(`SELECT a.* FROM approvals a JOIN quotes q ON q.id = a.quote_id WHERE q.chat_id = ? AND a.status = 'pending' ORDER BY a.id DESC`, chatId);

function setCell(file, sku, header, value) {
  const wb = XLSX.read(fs.readFileSync(file));
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const hi = rows.findIndex((r) => r.includes('SKU'));
  const c = rows[hi].indexOf(header);
  const r = rows.findIndex((row) => row[rows[hi].indexOf('SKU')] === sku);
  ws[XLSX.utils.encode_cell({ r, c })] = { t: 'n', v: value };
  fs.writeFileSync(file, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const t = new Date(Date.now() + Math.random() * 1e6);
  fs.utimesSync(file, t, t); // make sure the change is noticed
}

test('reads the real stock and price lists', () => {
  const c = C.catalog();
  assert.equal(c.items.length, 50);
  const a = c.bySku['RJ-EB-007'];
  assert.equal(a.name, 'boAt Airdopes 141');
  assert.equal(a.stock, 55);
  assert.equal(a.price.priceExGst, 825);
  assert.equal(a.price.gstRate, 0.18);
});

test('pricing: slab, extra discount, GST, round off in paise', () => {
  const c = C.catalog();
  const p = P.priceQuote({ lines: [{ sku: 'RJ-EB-007', qty: 30 }], extraDiscountPct: 2 }, c.bySku);
  assert.equal(p.lines[0].slabPct, 4);            // 25+ slab
  assert.equal(p.lines[0].unit, 79200);           // 825 × 0.96 = 792.00
  assert.equal(p.subtotal, 2376000);              // × 30
  assert.equal(p.discount, 47520);                // 2%
  assert.equal(p.taxable, 2328480);
  assert.equal(p.gst, 419126);                    // 18%
  assert.equal(p.total % 100, 0);
  assert.equal(p.total, 2747600);
});

test('one message with product + qty + price ask goes straight to owner approval (no questions)', async () => {
  const id = newChat();
  await send(id, 'Hi, need 10 boAt Airdopes 141, send price. Delivery Pune');
  assert.equal(stage(id), 'awaiting_owner');
  assert.match(lastAgent(id).body, /everything is in stock/i);
  assert.doesNotMatch(lastAgent(id).body, /how many|which/i);
  assert.ok(pendingApproval(id));
  // a quote does not reserve stock; only a closed deal does
  assert.equal(I.reservedQty('RJ-EB-007'), 0);
  assert.equal(I.available('RJ-EB-007'), 55);
});

test('several items in one message', async () => {
  const id = newChat();
  await send(id, 'Need 5 JBL Go 3, 12 pcs Noise Buds VS104 and 3 Sony XM5');
  assert.equal(stage(id), 'awaiting_owner');
  const q = Q.getQuote(D.getChat(id).state.quoteId);
  assert.deepEqual(q.params.lines.map((l) => [l.sku, l.qty]).sort(), [['RJ-EB-009', 12], ['RJ-HP-005', 3], ['RJ-SP-041', 5]]);
});

test('step by step: asks only what is missing', async () => {
  const id = newChat();
  await send(id, 'Hello');
  assert.match(lastAgent(id).body, /Which products would you like/);
  await send(id, 'airdopes');
  assert.match(lastAgent(id).body, /Which \*airdopes\* would you like/);
  assert.match(lastAgent(id).body, /1\) boAt Airdopes 141/);
  await send(id, '2');
  assert.match(lastAgent(id).body, /How many pieces of \*boAt Airdopes 161\* would you like/);
  await send(id, '20');
  assert.equal(stage(id), 'awaiting_owner');
});

test('partial stock: offers what is there and waitlists the rest', async () => {
  const id = newChat();
  await send(id, 'need 10 Apple Watch SE');            // only 2 in stock
  assert.match(lastAgent(id).body, /we have \*2 pcs\*/);
  await send(id, 'yes');
  assert.equal(stage(id), 'awaiting_owner');
  const q = Q.getQuote(D.getChat(id).state.quoteId);
  assert.equal(q.params.lines[0].qty, 2);
  assert.equal(D.get(`SELECT qty FROM waitlist WHERE chat_id = ?`, id).qty, 8);
});

test('stock is reserved only when the deal closes; first to confirm gets the last units', async () => {
  const a = newChat('A', 'A Traders'), b = newChat('B', 'B Traders');
  await Promise.all([send(a, 'need 4 Samsung Galaxy Watch6'), send(b, 'need 4 Samsung Galaxy Watch6')]); // stock 4
  assert.deepEqual([stage(a), stage(b)], ['awaiting_owner', 'awaiting_owner']); // both quoted, nothing reserved
  assert.equal(I.available('RJ-SW-024'), 4);
  Q.approve(pendingApproval(a).id);
  Q.approve(pendingApproval(b).id);
  await send(a, 'yes');
  await send(a, 'GSTIN 27AAAAA1111A1Z5, Shop 1, MG Road, Pune 411001');
  assert.equal(stage(a), 'ordered');
  assert.equal(I.reservedQty('RJ-SW-024'), 4);
  assert.equal(I.available('RJ-SW-024'), 0);
  await send(b, 'yes');
  await send(b, 'GSTIN 27BBBBB2222B1Z5, Shop 2, FC Road, Pune 411004');
  assert.notEqual(stage(b), 'ordered');
  const msgs = D.messages('buyer', b).filter((m) => m.sender === 'agent').slice(-2).map((m) => m.body).join('\n');
  assert.match(msgs, /very sorry/i);
  assert.match(msgs, /booked by another customer/);
  assert.equal(I.reservedQty('RJ-SW-024'), 4); // still only A's reservation
});

test('approval gate: nothing is sent without the owner', async () => {
  const id = newChat();
  await send(id, 'need 5 Philips BT1232 trimmer');
  const a = pendingApproval(id);
  assert.throws(() => Q.sendQuoteToBuyer(a.quote_id), /not been approved/);
  assert.notEqual(lastAgent(id).kind, 'quote');
});

test('owner edit then approve sends the edited quote; buyer confirms; order created', async () => {
  const id = newChat('Ravi', 'Ravi Traders');
  await send(id, 'need 10 boAt Rockerz 450');
  let a = pendingApproval(id);
  Q.edit(a.id, { lines: [{ sku: 'RJ-HP-001', unitPrice: 1000 }] });
  // the old version can no longer be sent
  assert.throws(() => Q.sendQuoteToBuyer(a.quote_id));
  assert.equal(Q.approve(a.id).sent, true);
  const quoteMsg = lastAgent(id);
  assert.equal(quoteMsg.kind, 'quote');
  assert.match(quoteMsg.body, /10 pcs × Rs\. 1,000 = Rs\. 10,000 \(special price\)/);
  assert.match(quoteMsg.body, /Total: Rs\. 11,800/);
  await send(id, 'yes go ahead');
  assert.match(lastAgent(id).body, /GSTIN/);
  await send(id, 'GSTIN 27ABCDE1234F1Z5, deliver to Shop 4, MG Road, Pune 411001');
  assert.equal(stage(id), 'ordered');
  assert.match(lastAgent(id).body, /Order confirmed/);
  assert.equal(I.available('RJ-HP-001'), 28 - 10);        // reserved for this buyer
  assert.equal(I.reservedQty('RJ-HP-001'), 10);
  const order = D.get(`SELECT * FROM orders WHERE chat_id = ?`, id);
  assert.equal(order.status, 'reserved');

  // owner clicks "Mark sold" → the sale is written into the Stock List; Price List untouched
  const priceBefore = fs.readFileSync(process.env.PRICE_FILE);
  const res = await I.markSold(order.id);
  assert.deepEqual(res.changes, [{ sku: 'RJ-HP-001', cell: 'H2', from: 72, to: 82 }]);
  assert.ok(res.backup);
  const ws = XLSX.read(fs.readFileSync(process.env.STOCK_FILE), { cellFormula: true }).Sheets['Stock List'];
  assert.equal(ws.H2.v, 82);                 // Sales 72 → 82
  assert.equal(ws.I2.v, 18);                 // Closing Stock 28 → 18 (formula kept)
  assert.equal(ws.I2.f, 'F2+G2-H2');
  assert.equal(I.reservedQty('RJ-HP-001'), 0);
  assert.equal(I.available('RJ-HP-001'), 18); // not subtracted twice
  assert.ok(fs.readFileSync(process.env.PRICE_FILE).equals(priceBefore), 'price list must never change');
  await assert.rejects(() => I.markSold(order.id), /not reserved/);
  // returning buyer: remembered
  const buyer = D.getBuyer(D.getChat(id).buyer_id);
  assert.equal(buyer.gstin, '27ABCDE1234F1Z5');
  assert.match(buyer.delivery_address, /MG Road/);
});

test('price list changed after draft: owner is asked to review again', async () => {
  const id = newChat();
  await send(id, 'need 5 Titan Smart 3');
  const a = pendingApproval(id);
  setCell(process.env.PRICE_FILE, 'RJ-SW-026', 'Price excl. GST (₹)', 5500);
  const res = Q.approve(a.id);
  assert.equal(res.sent, false);
  assert.match(res.changed, /Price list changed/);
  assert.equal(Q.approve(a.id).sent, true); // second approval, at the new price
  assert.match(lastAgent(id).body, /Rs\. 5,500/);
});

test('stock list edits are seen immediately', async () => {
  setCell(process.env.STOCK_FILE, 'RJ-CH-048', 'Closing Stock', 0);
  const id = newChat();
  await send(id, 'need 2 Apple 20W adapter');
  assert.match(lastAgent(id).body, /out of stock/);
  await send(id, 'waitlist');
  assert.ok(D.get(`SELECT * FROM waitlist WHERE chat_id = ? AND sku = 'RJ-CH-048'`, id));
  setCell(process.env.STOCK_FILE, 'RJ-CH-048', 'Closing Stock', 9);
  S.sweep();
  assert.match(lastAgent(id).body, /back in stock/);
  await send(id, 'yes');
  assert.equal(stage(id), 'awaiting_owner');
});

test('negotiation: counter within limits needs owner approval', async () => {
  const id = newChat();
  await send(id, 'need 20 Noise ColorFit Pro 5');
  // stock is 14 → partial; accept
  await send(id, 'ok');
  Q.approve(pendingApproval(id).id);
  await send(id, 'too costly, can you do 1% discount');
  const a = pendingApproval(id);
  assert.equal(a.kind, 'counter');
  assert.equal(Q.getQuote(a.quote_id).params.extraDiscountPct, 1);
  Q.approve(a.id);
  assert.match(lastAgent(id).body, /owner approved a better price/);
  await send(id, 'best price?');             // next step 4%
  assert.equal(Q.getQuote(pendingApproval(id).quote_id).params.extraDiscountPct, 4);
  Q.reject(pendingApproval(id).id);
  assert.match(lastAgent(id).body, /already our best/);
  await send(id, 'kam karo bhai');           // after final → owner
  assert.equal(D.getChat(id).status, 'handoff');
});

test('quote expiry: quote closes, stock was never reserved', async () => {
  const id = newChat();
  await send(id, 'need 3 JBL Flip 6');
  Q.approve(pendingApproval(id).id);
  assert.equal(I.reservedQty('RJ-SP-042'), 0);
  clock.advance(25 * 3600_000);
  S.sweep();
  assert.equal(stage(id), 'expired');
  assert.equal(I.available('RJ-SP-042'), 7);
  clock.resetClock();
});

test('owner can cancel a reservation; no file changes', async () => {
  const id = newChat('C', 'C Traders');
  await send(id, 'need 2 Braun Series 3 shaver');
  Q.approve(pendingApproval(id).id);
  await send(id, 'yes');
  await send(id, 'no GST, Shop 9, Camp, Pune 411001');
  const order = D.get(`SELECT * FROM orders WHERE chat_id = ?`, id);
  assert.equal(I.reservedQty('RJ-SH-034'), 2);
  const stockBefore = fs.readFileSync(process.env.STOCK_FILE);
  I.cancelReservation(order.id, 'buyer changed mind');
  assert.equal(I.reservedQty('RJ-SH-034'), 0);
  assert.ok(fs.readFileSync(process.env.STOCK_FILE).equals(stockBefore));
});

test('the price list can never be written', async () => {
  const W = await import('../src/catalog/stockWriter.js');
  await assert.rejects(() => W.recordSale([{ sku: 'RJ-EB-007', qty: 1 }], process.env.PRICE_FILE), /never writes to the Price List/);
});

test('respectful tone: no slang or disrespect in any reply', async () => {
  const id = newChat('Rude', 'Rude Traders');
  for (const m of ['oye price bhej', 'airdopes', '1', '10', 'too costly yaar', 'no', 'kya bakwas hai']) await send(id, m);
  const replies = D.messages('buyer').filter((m) => m.sender === 'agent').map((m) => m.body).join('\n');
  assert.doesNotMatch(replies, /\b(bhai|tu|tum|abe|oye|yaar|stupid|idiot|bakwas)\b/i);
});

test('talk to owner hands the chat over', async () => {
  const id = newChat();
  await send(id, 'I want to talk to the owner');
  assert.equal(D.getChat(id).status, 'handoff');
  assert.match(D.messages('owner').at(-1).body, /needs you/);
});

test('Hinglish replies', async () => {
  const id = newChat();
  await send(id, 'bhai 10 boat airdopes 161 chahiye, rate kya hai');
  assert.equal(stage(id), 'awaiting_owner');
  assert.match(lastAgent(id).body, /Sab kuch stock mein hai/);
});
