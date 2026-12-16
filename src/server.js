// Auto.Sales web server: WhatsApp-style chat app + API.
import express from 'express';
import path from 'node:path';
import { config, rules } from './config.js';
import { all, get, run, messages, getChat, getBuyer, createBuyerChat, addMessage, resetAll, audit } from './db.js';
import { onChange, emit } from './events.js';
import { ownerLookup } from './flow/ownerLookup.js';
import { listSkills, setSkill } from './skills.js';
import { listConnectors, configure, disconnect, testConnector, startConnectors, PLANNED } from './connectors/index.js';
import { handleBuyerMessage, resumeAgent, busy } from './flow/conversation.js';
import { approve, edit, reject, quoteCardData, getQuote } from './flow/quotes.js';
import { quotePdf } from './quotes/pdf.js';
import { inventoryView, markSold, cancelReservation } from './inventory.js';
import { catalog } from './catalog/files.js';
import { matchProduct } from './catalog/match.js';
import { aiStatus } from './agent/brain.js';
import { startScheduler, sweep } from './scheduler/sweep.js';
import { fmt } from './pricing.js';
import { qNo } from './flow/texts.js';

const app = express();
// keep the raw body: the WhatsApp webhook checks Meta's signature on it
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(config.root, 'public')));

const wrap = (fn) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.json(out); }
  catch (e) { res.status(400).json({ error: e.message }); }
};

function seedIfEmpty() {
  if (get('SELECT COUNT(*) AS n FROM chats').n) return;
  createBuyerChat({ name: 'Ravi Sharma', company: 'Ravi Traders', phone: '+91 98xxxxxx01' });
  createBuyerChat({ name: 'Priya Mehta', company: 'Priya Enterprises', phone: '+91 98xxxxxx02' });
  addMessage({ channel: 'owner', sender: 'agent', body: `👋 Hi! I'm Auto.Sales. Quotes that need your approval, buyer hand-offs, new orders and reminders will appear here.\n\nYou can also ask me about stock, e.g. *stock airdopes* or *price jbl go 3*.` });
}

// ---------- status ----------
app.get('/api/status', wrap(() => {
  let files;
  try { const c = catalog(); files = { ok: true, products: c.items.length, priced: c.items.filter((i) => i.price).length, stale: c.stale, errors: c.errors }; }
  catch (e) { files = { ok: false, error: e.message }; }
  return { ai: { ...aiStatus, configured: !!config.geminiKey }, files, business: rules().business.name };
}));

// ---------- chats ----------
app.get('/api/chats', wrap(() => all(`SELECT c.id, c.status, c.updated_at, c.state, b.name, b.company FROM chats c JOIN buyers b ON b.id = c.buyer_id ORDER BY c.updated_at DESC`)
  .map((c) => {
    const last = get(`SELECT body, sender, kind, created_at FROM messages WHERE channel = 'buyer' AND chat_id = ? ORDER BY id DESC LIMIT 1`, c.id);
    const stage = JSON.parse(c.state).stage || 'new';
    return { id: c.id, name: c.name, company: c.company, status: c.status, stage, typing: busy.has(c.id), last, updated_at: c.updated_at };
  })));

app.post('/api/chats', wrap((req) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) throw new Error('Name is required');
  return { id: createBuyerChat({ name, company: String(req.body.company || '').trim().slice(0, 80) }) };
}));

app.get('/api/chats/:id/messages', wrap((req) => {
  const id = Number(req.params.id);
  const chat = getChat(id);
  if (!chat) throw new Error('Chat not found');
  return { chat: { id, status: chat.status, stage: chat.state.stage || 'new', typing: busy.has(id), buyer: getBuyer(chat.buyer_id) }, messages: messages('buyer', id) };
}));

app.post('/api/chats/:id/messages', wrap((req) => {
  const id = Number(req.params.id);
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Empty message');
  if (!getChat(id)) throw new Error('Chat not found');
  handleBuyerMessage(id, text); // replies arrive over the event stream
  return { ok: true };
}));

app.post('/api/chats/:id/owner-reply', wrap((req) => {
  const id = Number(req.params.id);
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Empty message');
  addMessage({ chatId: id, channel: 'buyer', sender: 'owner', body: text });
  audit('owner', 'replied', { chatId: id });
  return { ok: true };
}));

app.post('/api/chats/:id/resume', wrap((req) => { resumeAgent(Number(req.params.id)); return { ok: true }; }));

// ---------- owner ----------
app.get('/api/owner/messages', wrap(() => messages('owner')));

app.post('/api/owner/messages', wrap((req) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Empty message');
  addMessage({ channel: 'owner', sender: 'owner', body: text });
  addMessage({ channel: 'owner', sender: 'agent', body: ownerLookup(text), meta: { kind: 'lookup' } });
  return { ok: true };
}));

app.get('/api/approvals/:id', wrap((req) => {
  const d = quoteCardData(Number(req.params.id));
  if (!d) throw new Error('Not found');
  return d;
}));
app.post('/api/approvals/:id/approve', wrap((req) => approve(Number(req.params.id))));
app.post('/api/approvals/:id/edit', wrap((req) => { edit(Number(req.params.id), req.body || {}); return { ok: true }; }));
app.post('/api/approvals/:id/reject', wrap((req) => { reject(Number(req.params.id), String(req.body?.reason || '').slice(0, 300)); return { ok: true }; }));

app.get('/quotes/:id.pdf', (req, res) => {
  const q = getQuote(Number(req.params.id));
  if (!q) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${qNo(q.id)}.pdf"`);
  try { quotePdf(q.id, res); } catch (e) { res.status(500).end(e.message); }
});

// ---------- inventory ----------
app.get('/api/inventory', wrap(() => {
  const cat = catalog();
  return {
    items: inventoryView().map((i) => ({ ...i, price: cat.bySku[i.sku]?.price || null })),
    reservedOrders: all(`SELECT o.id, o.lines, o.created_at, b.company, b.name FROM orders o JOIN buyers b ON b.id = o.buyer_id WHERE o.status IN ('reserved', 'confirmed') ORDER BY o.id`)
      .map((o) => ({ ...o, lines: JSON.parse(o.lines) })),
    recentSold: all(`SELECT o.id, o.lines, o.sold_at, b.company, b.name FROM orders o JOIN buyers b ON b.id = o.buyer_id WHERE o.status = 'sold' ORDER BY o.sold_at DESC LIMIT 10`)
      .map((o) => ({ ...o, lines: JSON.parse(o.lines) })),
    waitlist: all(`SELECT w.*, b.company, b.name FROM waitlist w JOIN chats c ON c.id = w.chat_id JOIN buyers b ON b.id = c.buyer_id WHERE w.status = 'waiting'`),
    stale: cat.stale, errors: cat.errors,
  };
}));

// Owner: record a reserved order as sold → Auto.Sales adds it to the Sales column of the Stock List.
app.post('/api/orders/:id/sold', wrap(async (req) => {
  const res = await markSold(Number(req.params.id));
  sweep();
  return { ok: true, backup: res.backup, changes: res.changes };
}));

app.post('/api/orders/:id/cancel', wrap((req) => {
  cancelReservation(Number(req.params.id), String(req.body?.reason || '').slice(0, 300));
  sweep();
  return { ok: true };
}));

// ---------- skills & connectors ----------
app.get('/api/skills', wrap(() => listSkills()));
app.post('/api/skills/:id', wrap((req) => { setSkill(req.params.id, !!req.body.on); return listSkills(); }));
app.get('/api/connectors', wrap(() => ({ connectors: listConnectors(), planned: PLANNED })));
app.post('/api/connectors/:id/config', wrap(async (req) => ({ status: await configure(req.params.id, req.body || {}) })));
app.post('/api/connectors/:id/disconnect', wrap(async (req) => { await disconnect(req.params.id); return { ok: true }; }));
app.post('/api/connectors/:id/test', wrap(async (req) => ({ message: await testConnector(req.params.id) })));

app.post('/api/reset', wrap(() => { resetAll(); seedIfEmpty(); return { ok: true }; }));

// ---------- live updates ----------
app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 2000\n\n');
  const off = onChange((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { off(); clearInterval(ping); });
});

seedIfEmpty();
startConnectors(app);
startScheduler();
app.listen(config.port, '127.0.0.1', () => {
  console.log(`Auto.Sales running at http://localhost:${config.port}`);
  console.log(config.geminiKey ? `AI: Google Gemini (${config.geminiModel})` : 'AI: built-in rules (add GEMINI_API_KEY to .env for Gemini)');
});
