// Skills switches and connectors, with Telegram / Razorpay / WhatsApp servers
// simulated (no real accounts or network needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autosales-conn-'));
const root = path.resolve(import.meta.dirname, '..');
fs.copyFileSync(path.join(root, 'data/stock-list.xlsx'), path.join(dir, 'stock.xlsx'));
fs.copyFileSync(path.join(root, 'data/price-list.xlsx'), path.join(dir, 'price.xlsx'));
fs.copyFileSync(path.join(root, 'data/rules.json'), path.join(dir, 'rules.json'));
fs.writeFileSync(path.join(dir, '.env'), '');
Object.assign(process.env, {
  AI_PROVIDER: 'rules', DB_FILE: ':memory:', ENV_FILE: path.join(dir, '.env'), EXPORT_DIR: path.relative(root, path.join(dir, 'exports')),
  STOCK_FILE: path.join(dir, 'stock.xlsx'), PRICE_FILE: path.join(dir, 'price.xlsx'), RULES_FILE: path.join(dir, 'rules.json'),
  TELEGRAM_BOT_TOKEN: '', RAZORPAY_KEY_ID: '', WHATSAPP_TOKEN: '', SMTP_HOST: '',
});

// fake internet: record every request, answer like the real APIs
const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const body = opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
  calls.push({ url: String(url), body });
  const ok = (j) => ({ ok: true, status: 200, json: async () => j });
  if (url.includes('getUpdates')) { await new Promise((r) => setTimeout(r, 100)); return ok({ ok: true, result: [] }); }
  if (url.includes('api.telegram.org')) return ok({ ok: true, result: url.endsWith('getMe') ? { username: 'rj_sales_bot' } : url.endsWith('getUpdates') ? [] : { message_id: 1 } });
  if (url.includes('api.razorpay.com')) return ok({ id: 'plink_1', short_url: 'https://rzp.io/i/test123' });
  if (url.includes('graph.facebook.com')) return ok(url.endsWith('/media') ? { id: 'media1' } : { messages: [{ id: 'wamid.1' }] });
  throw new Error('unexpected network call ' + url);
};

let D, F, Q, SK, C, TG, WA;
before(async () => {
  D = await import('../src/db.js');
  F = await import('../src/flow/conversation.js');
  Q = await import('../src/flow/quotes.js');
  SK = await import('../src/skills.js');
  C = await import('../src/connectors/index.js');
  TG = (await import('../src/connectors/telegram.js')).telegram;
  WA = await import('../src/connectors/whatsapp.js');
  C.startConnectors({ get() {}, post() {} });
});

after(() => TG.stop());

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const lastAgent = (id) => D.messages('buyer', id).filter((m) => m.sender !== 'buyer').at(-1);
const pending = (id) => D.get(`SELECT a.* FROM approvals a JOIN quotes q ON q.id = a.quote_id WHERE q.chat_id = ? AND a.status = 'pending' ORDER BY a.id DESC`, id);

async function sell(id, item = 'need 2 Titan Smart 3') {
  await F.handleBuyerMessage(id, item);
  Q.approve(pending(id).id);
  await F.handleBuyerMessage(id, 'yes');
  await F.handleBuyerMessage(id, 'GSTIN 27ABCDE1234F1Z5, Shop 1, FC Road, Pune 411004');
}

test('lists all connectors with status', () => {
  const list = C.listConnectors();
  const ids = list.map((c) => c.id);
  for (const id of ['gemini', 'stock_list', 'price_list', 'sales_register', 'telegram', 'email', 'razorpay', 'whatsapp', 'desktop_alerts']) assert.ok(ids.includes(id), id);
  assert.equal(list.find((c) => c.id === 'stock_list').status.state, 'connected');
  assert.equal(list.find((c) => c.id === 'telegram').status.state, 'setup');
  // secrets are never sent back to the browser
  assert.ok(list.every((c) => c.fields.every((f) => !f.secret || f.value === '')));
});

test('skill switch: negotiation off sends bargaining to the owner', async () => {
  SK.setSkill('negotiation', false);
  const id = D.createBuyerChat({ name: 'Neg' });
  await F.handleBuyerMessage(id, 'need 3 JBL Flip 6');
  Q.approve(pending(id).id);
  await F.handleBuyerMessage(id, 'best price?');
  assert.equal(D.getChat(id).status, 'handoff');
  SK.setSkill('negotiation', true);
  assert.throws(() => SK.setSkill('check_stock', false), /cannot be switched off/);
});

test('sales register is written after an order', async () => {
  const id = D.createBuyerChat({ name: 'Reg', company: 'Reg Traders' });
  await sell(id);
  await wait();
  const file = path.join(root, process.env.EXPORT_DIR, 'sales-register.xlsx');
  assert.ok(fs.existsSync(file));
  assert.equal(C.listConnectors().find((c) => c.id === 'sales_register').status.state, 'connected');
});

test('Razorpay: buyer gets a payment link after the order', async () => {
  await C.configure('razorpay', { RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'secret' });
  assert.match(fs.readFileSync(process.env.ENV_FILE, 'utf8'), /RAZORPAY_KEY_ID=rzp_test_abc/);
  const id = D.createBuyerChat({ name: 'Pay', company: 'Pay Traders' });
  await sell(id);
  await wait();
  assert.match(lastAgent(id).body, /https:\/\/rzp\.io\/i\/test123/);
  const call = calls.find((c) => c.url.endsWith('/payment_links'));
  assert.equal(call.body.currency, 'INR');
  assert.ok(call.body.amount > 0);
});

test('Telegram: pairing, quote card with buttons, approve from phone', async () => {
  await C.configure('telegram', { TELEGRAM_BOT_TOKEN: '123:abc' });
  const code = TG.extra().pairCode;
  await TG._handleUpdate({ message: { chat: { id: 999 }, text: `/start ${code}` } });
  assert.equal(TG.status().state, 'connected');
  // a stranger cannot use it
  await TG._handleUpdate({ message: { chat: { id: 111 }, text: 'stock airdopes' } });
  assert.match(calls.at(-1).body.text, /private/);

  calls.length = 0;
  const id = D.createBuyerChat({ name: 'Tg' });
  await F.handleBuyerMessage(id, 'need 4 Havells BT6152C trimmer');
  await wait();
  const card = calls.find((c) => c.url.endsWith('sendMessage') && c.body.reply_markup?.inline_keyboard?.length);
  assert.ok(card, 'quote card sent to Telegram');
  assert.match(card.body.text, /Havells/);
  const approveData = card.body.reply_markup.inline_keyboard[0][0].callback_data;
  // stranger's button press is refused
  await TG._handleUpdate({ callback_query: { id: 'x', data: approveData, message: { chat: { id: 111 }, message_id: 5 } } });
  assert.ok(pending(id));
  await TG._handleUpdate({ callback_query: { id: 'y', data: approveData, message: { chat: { id: 999 }, message_id: 5 } } });
  assert.equal(lastAgent(id).kind, 'quote');
});

test('WhatsApp: signed webhook creates the chat, replies go back to WhatsApp', async () => {
  await C.configure('whatsapp', { WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '555', WHATSAPP_APP_SECRET: 'appsecret', WHATSAPP_VERIFY_TOKEN: 'v' });
  const body = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '919800000001', profile: { name: 'Amit' } }], messages: [{ from: '919800000001', type: 'text', text: { body: 'need 5 boAt Airdopes 141' } }] } }] }] });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'appsecret').update(body).digest('hex');
  assert.equal(WA.verifySignature(Buffer.from(body), sig), true);
  assert.equal(WA.verifySignature(Buffer.from(body), 'sha256=bad'), false);
  calls.length = 0;
  WA.handleWebhook(JSON.parse(body));
  await wait(80);
  const chat = D.get(`SELECT c.* FROM chats c JOIN buyers b ON b.id = c.buyer_id WHERE b.wa_id = '919800000001'`);
  assert.equal(chat.source, 'whatsapp');
  const sent = calls.find((c) => c.url.endsWith('/555/messages'));
  assert.equal(sent.body.to, '919800000001');
  assert.match(sent.body.text.body, /in stock/);
  // approved quote → text + PDF document
  calls.length = 0;
  Q.approve(pending(chat.id).id);
  await wait(150);
  assert.ok(calls.some((c) => c.url.endsWith('/555/media')));
  assert.ok(calls.some((c) => c.body?.type === 'document'));
});
