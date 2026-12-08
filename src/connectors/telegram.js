// Telegram owner bot: quote cards with Approve / Reject buttons and all owner
// alerts on your phone. Free. Works from your PC with no public URL (long polling).
// Only the Telegram chat that sent the pairing code can approve anything.
import crypto from 'node:crypto';
import { env } from './env.js';
import { getSetting, setSetting, getMessage, audit } from '../db.js';
import { approve, reject, quoteCardData } from '../flow/quotes.js';
import { ownerLookup } from '../flow/ownerLookup.js';
import { fmt } from '../pricing.js';

const API = (method) => `https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`;
let running = false, abort = null, offset = 0, bot = null, lastError = null;

async function call(method, body = {}, signal) {
  const res = await fetch(API(method), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || `Telegram ${method} failed (${res.status})`);
  return j.result;
}

export function pairCode() {
  let c = getSetting('telegram_pair_code');
  if (!c) { c = String(crypto.randomInt(100000, 999999)); setSetting('telegram_pair_code', c); }
  return c;
}
const ownerChat = () => getSetting('telegram_chat_id');
const plain = (s) => String(s).replace(/\*/g, '');

async function send(text, extra = {}) {
  const chat = ownerChat();
  if (!chat || !env('TELEGRAM_BOT_TOKEN')) return;
  return call('sendMessage', { chat_id: chat, text: plain(text).slice(0, 4000), ...extra });
}

function cardText(d) {
  const { quote: q, buyer, approval: a } = d;
  const lines = q.priced.lines.map((l) => `• ${l.name} × ${l.qty} @ ${fmt(l.unit)} = ${fmt(l.amount)}`).join('\n');
  return [
    a.kind === 'counter' ? `💬 Counter-offer for ${buyer.company || buyer.name} (${q.priced.extraDiscountPct}% extra discount)` : `🧾 New quotation for ${buyer.company || buyer.name}`,
    `${q.number}`, lines,
    q.priced.discount ? `Discount ${q.priced.extraDiscountPct}%: −${fmt(q.priced.discount)}` : null,
    `${q.priced.gstLabel}: ${fmt(q.priced.gst)}`, `Total: ${fmt(q.priced.total)}`,
    d.ask ? `Buyer asked for: ${d.ask}` : null,
    q.changed_note ? `⚠️ ${q.changed_note}` : null,
    'To change a rate, use Edit in the Auto.Sales app.',
  ].filter(Boolean).join('\n');
}

async function handleUpdate(u) {
  if (u.message?.text) {
    const chatId = String(u.message.chat.id);
    const text = u.message.text.trim();
    const code = text.replace(/^\/start\s*/, '');
    if (code === pairCode()) {
      setSetting('telegram_chat_id', chatId);
      setSetting('telegram_pair_code', null); // one-time code
      audit('owner', 'telegram_paired', {});
      await call('sendMessage', { chat_id: chatId, text: '✅ Connected to Auto.Sales. Quote approvals and alerts will arrive here. Send a product name (e.g. "stock airdopes") for live stock.' });
      return;
    }
    if (chatId !== ownerChat()) {
      await call('sendMessage', { chat_id: chatId, text: 'This bot is private. Send the pairing code shown in the Auto.Sales app → Skills & Connectors → Telegram.' });
      return;
    }
    await send(ownerLookup(text));
  }
  if (u.callback_query) {
    const cq = u.callback_query;
    if (String(cq.message?.chat?.id) !== ownerChat()) { await call('answerCallbackQuery', { callback_query_id: cq.id, text: 'Not allowed' }); return; }
    const [act, id] = String(cq.data).split(':');
    let result;
    try {
      if (act === 'a') { const r = approve(Number(id)); result = r.sent ? '✅ Approved and sent to the buyer' : `⚠️ Not sent: ${r.changed}`; }
      else if (act === 'r') { reject(Number(id), 'Rejected from Telegram'); result = '✕ Rejected. The buyer was told you will contact them.'; }
    } catch (e) { result = `⚠️ ${e.message}`; }
    audit('owner', 'telegram_action', { act, approvalId: Number(id) });
    await call('answerCallbackQuery', { callback_query_id: cq.id, text: result.slice(0, 190) });
    await call('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await send(result);
    // price/stock changed since the draft: send the updated card to approve again
    const d = act === 'a' ? quoteCardData(Number(id)) : null;
    if (d?.approval.status === 'pending') await sendCard(Number(id));
  }
}

async function sendCard(approvalId) {
  const d = quoteCardData(approvalId);
  await send(cardText(d), { reply_markup: { inline_keyboard: [[{ text: '✔ Approve & send', callback_data: `a:${approvalId}` }, { text: '✕ Reject', callback_data: `r:${approvalId}` }]] } });
}

async function loop() {
  while (running) {
    abort = new AbortController();
    try {
      const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, abort.signal);
      lastError = null;
      for (const u of updates) { offset = u.update_id + 1; await handleUpdate(u).catch((e) => console.warn('[telegram]', e.message)); }
    } catch (e) {
      if (!running) break;
      lastError = e.message;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

export const telegram = {
  id: 'telegram', name: 'Telegram (owner approvals on phone)', category: 'Owner alerts',
  desc: 'Get every quote on your phone with Approve / Reject buttons, plus hand-offs, new orders and reminders. Free.',
  fields: [{ key: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', secret: true }],
  help: [
    'In Telegram, open @BotFather → send /newbot → pick a name. It gives you a bot token.',
    'Paste the token below and click Save & connect.',
    'Open your new bot in Telegram and send the pairing code shown here.',
  ],
  status() {
    if (!env('TELEGRAM_BOT_TOKEN')) return { state: 'setup', detail: 'Needs a bot token' };
    if (lastError) return { state: 'error', detail: lastError };
    if (!ownerChat()) return { state: 'setup', detail: `Bot${bot ? ' @' + bot : ''} is ready. Send pairing code ${pairCode()} to it in Telegram.` };
    return { state: 'connected', detail: `Paired with your Telegram${bot ? ' via @' + bot : ''}` };
  },
  extra: () => ({ pairCode: ownerChat() || !env('TELEGRAM_BOT_TOKEN') ? null : pairCode(), paired: !!ownerChat() }),
  async start() {
    this.stop();
    if (!env('TELEGRAM_BOT_TOKEN')) return;
    try { bot = (await call('getMe')).username; lastError = null; } catch (e) { lastError = e.message; return; }
    running = true;
    loop();
  },
  stop() { running = false; abort?.abort(); },
  async onEvent(ev) {
    if (ev.type !== 'message' || ev.channel !== 'owner' || ev.sender !== 'agent' || !ownerChat()) return;
    const m = getMessage(ev.id);
    if (m.kind === 'approval') await sendCard(m.meta.approvalId);
    else if (m.meta?.kind !== 'lookup' && !/^👋 Hi! I'm Auto.Sales/.test(m.body)) {
      await send(m.body);
    }
  },
  async test() {
    if (!ownerChat()) throw new Error(`Not paired yet. Send ${pairCode()} to your bot in Telegram first.`);
    await send('🔔 Test message from Auto.Sales. Telegram is connected.');
    return 'Test message sent to your Telegram';
  },
  unpair() { setSetting('telegram_chat_id', null); setSetting('telegram_pair_code', null); },
  _handleUpdate: handleUpdate, // for tests
};
