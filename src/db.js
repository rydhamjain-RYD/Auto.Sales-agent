// SQLite storage (built into Node, nothing to install).
// Node runs JavaScript on one thread and these calls are synchronous, so a
// check-then-write inside one function can never interleave with another chat.
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { now } from './clock.js';
import { emit } from './events.js';

export const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS buyers (
  id INTEGER PRIMARY KEY, name TEXT, company TEXT, phone TEXT, gstin TEXT,
  billing_address TEXT, delivery_address TEXT, city TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY, buyer_id INTEGER REFERENCES buyers(id),
  state TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
  updated_at INTEGER, last_buyer_at INTEGER, followups_sent INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, chat_id INTEGER, channel TEXT NOT NULL,
  sender TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', body TEXT, meta TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY, chat_id INTEGER, buyer_id INTEGER, status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, params TEXT NOT NULL, priced TEXT NOT NULL,
  changed_note TEXT, created_at INTEGER, sent_at INTEGER, valid_until INTEGER
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, quote_id INTEGER REFERENCES quotes(id), kind TEXT NOT NULL,
  quote_version INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER, decided_at INTEGER, reminded INTEGER DEFAULT 0, note TEXT
);
CREATE TABLE IF NOT EXISTS holds (
  id INTEGER PRIMARY KEY, quote_id INTEGER, sku TEXT NOT NULL, qty INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, quote_id INTEGER, buyer_id INTEGER, chat_id INTEGER,
  lines TEXT NOT NULL, totals TEXT NOT NULL, details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed', created_at INTEGER
);
CREATE TABLE IF NOT EXISTS waitlist (
  id INTEGER PRIMARY KEY, chat_id INTEGER, sku TEXT NOT NULL, qty INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting', created_at INTEGER
);
CREATE TABLE IF NOT EXISTS owner_notes (
  id INTEGER PRIMARY KEY, buyer_id INTEGER, sku TEXT, kind TEXT, unit_price_paise INTEGER,
  note TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, at INTEGER, actor TEXT, action TEXT, detail TEXT
);
`);

let depth = 0;
// columns added after v1
for (const sql of ["ALTER TABLE chats ADD COLUMN source TEXT DEFAULT 'app'", 'ALTER TABLE buyers ADD COLUMN wa_id TEXT', 'ALTER TABLE orders ADD COLUMN sold_at INTEGER']) {
  try { db.exec(sql); } catch {}
}

export const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
export const setSetting = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value == null ? null : String(value));

export function tx(fn) {
  if (depth > 0) return fn(); // already inside a transaction
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try { const out = fn(); depth--; db.exec('COMMIT'); return out; }
  catch (e) { depth--; db.exec('ROLLBACK'); throw e; }
}

export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);

export function audit(actor, action, detail = {}) {
  run('INSERT INTO audit (at, actor, action, detail) VALUES (?,?,?,?)', now(), actor, action, JSON.stringify(detail));
}

// ---- messages ----
export function addMessage({ chatId = null, channel, sender, kind = 'text', body = '', meta = null }) {
  const r = run('INSERT INTO messages (chat_id, channel, sender, kind, body, meta, created_at) VALUES (?,?,?,?,?,?,?)',
    chatId, channel, sender, kind, body, meta ? JSON.stringify(meta) : null, now());
  if (chatId) run('UPDATE chats SET updated_at = ? WHERE id = ?', now(), chatId);
  const id = Number(r.lastInsertRowid);
  emit({ type: 'message', channel, chatId, id, sender, kind });
  return id;
}

export function messages(channel, chatId = null, limit = 500) {
  const rows = chatId
    ? all('SELECT * FROM messages WHERE channel = ? AND chat_id = ? ORDER BY id DESC LIMIT ?', channel, chatId, limit)
    : all('SELECT * FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?', channel, limit);
  return rows.reverse().map((m) => ({ ...m, meta: m.meta ? JSON.parse(m.meta) : null }));
}

// ---- chats ----
export function getChat(id) {
  const c = get('SELECT * FROM chats WHERE id = ?', id);
  return c ? { ...c, state: JSON.parse(c.state) } : null;
}
export function saveChatState(id, state) {
  run('UPDATE chats SET state = ?, updated_at = ? WHERE id = ?', JSON.stringify(state), now(), id);
  emit({ type: 'chat', chatId: id });
}
export function setChatStatus(id, status) {
  run('UPDATE chats SET status = ?, updated_at = ? WHERE id = ?', status, now(), id);
  emit({ type: 'chat', chatId: id });
}
export const getBuyer = (id) => get('SELECT * FROM buyers WHERE id = ?', id);

export function createBuyerChat({ name, company = '', phone = '', waId = null, source = 'app' }) {
  const b = run('INSERT INTO buyers (name, company, phone, wa_id, created_at) VALUES (?,?,?,?,?)', name, company, phone, waId, now());
  const c = run('INSERT INTO chats (buyer_id, state, updated_at, source) VALUES (?,?,?,?)', Number(b.lastInsertRowid), '{}', now(), source);
  emit({ type: 'chats' });
  return Number(c.lastInsertRowid);
}

export const getMessage = (id) => { const m = get('SELECT * FROM messages WHERE id = ?', id); return m ? { ...m, meta: m.meta ? JSON.parse(m.meta) : null } : null; };

export function resetAll() {
  db.exec(`DELETE FROM messages; DELETE FROM approvals; DELETE FROM holds; DELETE FROM orders;
           DELETE FROM waitlist; DELETE FROM owner_notes; DELETE FROM quotes; DELETE FROM chats;
           DELETE FROM buyers; DELETE FROM audit;`);
  emit({ type: 'reset' });
}
