// Connector hub: every connector Auto.Sales uses, its status, its settings,
// and delivery of app events (new messages, orders) to the connectors.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { onChange } from '../events.js';
import { env, saveEnv } from './env.js';
import { catalog } from '../catalog/files.js';
import { aiStatus } from '../agent/brain.js';
import { salesRegister } from './salesRegister.js';
import { telegram } from './telegram.js';
import { email } from './email.js';
import { razorpay } from './razorpay.js';
import { whatsapp } from './whatsapp.js';

const gemini = {
  id: 'gemini', name: 'Google Gemini AI', category: 'AI brain',
  desc: 'Understands buyer messages in any wording (English, Hindi, Hinglish). Falls back to the built-in reader if unavailable.',
  fields: [{ key: 'GEMINI_API_KEY', label: 'API key', secret: true }, { key: 'GEMINI_MODEL', label: 'Model', placeholder: 'gemini-3.5-flash-lite' }],
  help: ['Free key: aistudio.google.com/apikey'],
  status: () => (!config.geminiKey ? { state: 'setup', detail: 'No key. Using the built-in rule-based reader' }
    : aiStatus.lastError ? { state: 'error', detail: aiStatus.lastError } : { state: 'connected', detail: `Model ${config.geminiModel}` }),
  async test() {
    const { understand } = await import('../agent/brain.js');
    const u = await understand('need 10 boat airdopes 141', { stage: 'new', items: [], history: [], catalog: catalog().items });
    if (u.source !== 'gemini') throw new Error(aiStatus.lastError || 'Gemini did not answer');
    return `Gemini understood: ${u.items.map((i) => `${i.quantity ?? '?'} × ${i.sku || i.query}`).join(', ')}`;
  },
};

const fileConnector = (id, name, key, getFile, what) => ({
  id, name, category: 'Business data', desc: `${what} Read fresh on every check; never edited by Auto.Sales.`,
  fields: [{ key, label: 'File path (Excel or CSV)', placeholder: path.relative(config.root, getFile()) }],
  status() {
    try {
      const c = catalog();
      if (!fs.existsSync(getFile())) return { state: 'error', detail: `File not found: ${getFile()}` };
      return c.stale ? { state: 'error', detail: `Using last good copy: ${c.errors.join('; ')}` } : { state: 'connected', detail: `${path.basename(getFile())} · ${id === 'stock_list' ? c.items.length + ' products' : c.items.filter((i) => i.price).length + ' prices'}` };
    } catch (e) { return { state: 'error', detail: e.message }; }
  },
});

const builtIn = (id, name, category, desc, detail) => ({ id, name, category, desc, fields: [], status: () => ({ state: 'connected', detail }) });

export const CONNECTORS = [
  gemini,
  fileConnector('stock_list', 'Stock List', 'STOCK_FILE', () => config.stockFile, 'Your RJ Enterprises stock list: Closing Stock per SKU.'),
  fileConnector('price_list', 'Price List', 'PRICE_FILE', () => config.priceFile, 'Your RJ Enterprises price list: price excl. GST and GST rate.'),
  builtIn('database', 'Database (SQLite)', 'Business data', 'Chats, buyer memory, quotes, reserved orders and the audit log.', 'data/auto-sales.db on this PC'),
  builtIn('pdf', 'Quotation PDF', 'Documents', 'Generates the PDF quotation for every approved quote.', 'Built in'),
  salesRegister,
  builtIn('chat_app', 'Auto.Sales chat app', 'Buyer channels', 'The WhatsApp-style app for testing as buyer and owner.', 'Running on this PC'),
  { id: 'desktop_alerts', name: 'Desktop alerts', category: 'Owner alerts', desc: 'Pop-up notification on this PC when a quote needs approval or a buyer needs you.', fields: [], browser: true,
    status: () => ({ state: 'browser', detail: 'Turned on per browser' }) },
  telegram, email, razorpay, whatsapp,
];

export const PLANNED = [
  { name: 'Tally Prime', desc: 'Read live stock and push confirmed orders as sales vouchers (needs a small agent on the Tally PC).' },
  { name: 'Zoho Books / Zoho Inventory', desc: 'Sync items, stock and create sales orders/invoices.' },
  { name: 'Google Sheets', desc: 'Use an online sheet instead of the Excel files.' },
  { name: 'Instagram DMs', desc: 'Same agent on Instagram Business messages.' },
];

const byId = (id) => CONNECTORS.find((c) => c.id === id);

export function listConnectors() {
  return CONNECTORS.map((c) => ({
    id: c.id, name: c.name, category: c.category, desc: c.desc, help: c.help || [], browser: !!c.browser,
    canTest: !!c.test, status: safe(() => c.status()),
    fields: c.fields.map((f) => ({ ...f, set: !!env(f.key), value: f.secret ? '' : env(f.key) })),
    extra: c.extra ? c.extra() : null,
  }));
}
const safe = (fn) => { try { return fn(); } catch (e) { return { state: 'error', detail: e.message }; } };

export async function configure(id, values) {
  const c = byId(id);
  if (!c) throw new Error('Unknown connector');
  const allowed = new Set(c.fields.map((f) => f.key));
  const clean = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (!allowed.has(k)) continue;
    const f = c.fields.find((x) => x.key === k);
    if (f.secret && !String(v ?? '').trim()) continue; // blank secret = keep the saved one
    clean[k] = v;
  }
  saveEnv(clean);
  await c.start?.();
  return safe(() => c.status());
}

export async function disconnect(id) {
  const c = byId(id);
  if (!c) throw new Error('Unknown connector');
  c.stop?.();
  c.unpair?.();
  saveEnv(Object.fromEntries(c.fields.map((f) => [f.key, ''])));
  await c.start?.();
}

export async function testConnector(id) {
  const c = byId(id);
  if (!c?.test) throw new Error('Nothing to test');
  return c.test();
}

export function startConnectors(app) {
  for (const c of CONNECTORS) {
    c.mount?.(app);
    Promise.resolve(c.start?.()).catch((e) => console.warn(`[${c.id}]`, e.message));
  }
  onChange((ev) => {
    for (const c of CONNECTORS) {
      if (!c.onEvent) continue;
      Promise.resolve().then(() => c.onEvent(ev)).catch((e) => console.warn(`[${c.id}]`, e.message));
    }
  });
}
