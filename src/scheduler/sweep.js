// Background jobs (every 20 s): quote expiry, owner reminders, buyer
// follow-ups and "back in stock" alerts for the waitlist.
import { rules } from '../config.js';
import { now } from '../clock.js';
import { all, run, addMessage, getChat, saveChatState, getBuyer, audit } from '../db.js';
import { available } from '../inventory.js';
import { catalog } from '../catalog/files.js';
import { getQuote, ownerNote } from '../flow/quotes.js';
import { L, qNo, when } from '../flow/texts.js';
import { fmt } from '../pricing.js';
import { skillOn } from '../skills.js';

const MIN = 60_000;

export function sweep() {
  const r = rules();
  const t = now();

  // 1. sent quotes past validity → expire, free the stock
  for (const row of all(`SELECT id FROM quotes WHERE status = 'sent' AND valid_until < ?`, t)) {
    const q = getQuote(row.id);
    run(`UPDATE quotes SET status = 'expired' WHERE id = ?`, q.id);
    const chat = getChat(q.chat_id);
    const st = chat.state;
    if (st.quoteId === q.id && st.stage === 'quote_sent') {
      st.stage = 'expired';
      saveChatState(chat.id, st);
      addMessage({ chatId: chat.id, channel: 'buyer', sender: 'agent', body: L(st.language,
        `⌛ Quotation ${qNo(q.id)} has now expired. Whenever you are ready, just reply *YES* and I will gladly prepare a fresh quote with current stock and prices.`,
        `⌛ Quotation ${qNo(q.id)} ab expire ho gayi hai. Jab bhi aap ready hon, *YES* bhejiye ji, main current stock aur price ke saath nayi quotation bana dunga.`) });
    }
    audit('system', 'quote_expired', { quoteId: q.id });
  }

  // 2. approvals waiting too long → remind the owner once
  if (skillOn('owner_reminders')) for (const a of all(`SELECT * FROM approvals WHERE status = 'pending' AND reminded = 0 AND created_at < ?`, t - r.timers.ownerReminderMinutes * MIN)) {
    const q = getQuote(a.quote_id);
    const buyer = getBuyer(q.buyer_id);
    run('UPDATE approvals SET reminded = 1 WHERE id = ?', a.id);
    ownerNote(`⏰ Reminder: ${buyer.company || buyer.name} is waiting for ${a.kind === 'counter' ? 'your answer on a counter-offer' : 'quotation'} ${qNo(q.id)} (${fmt(q.priced.total)}).`);
  }

  // 3. buyer silent after a quote → one polite follow-up
  if (skillOn('buyer_followups')) for (const q of all(`SELECT q.id, q.chat_id, q.sent_at, q.valid_until FROM quotes q JOIN chats c ON c.id = q.chat_id
                       WHERE q.status = 'sent' AND c.followups_sent = 0 AND c.status = 'active' AND q.sent_at < ?
                       AND (c.last_buyer_at IS NULL OR c.last_buyer_at < q.sent_at)`, t - r.timers.buyerFollowupMinutes * MIN)) {
    const chat = getChat(q.chat_id);
    if (chat.state.quoteId !== q.id) continue;
    run('UPDATE chats SET followups_sent = 1 WHERE id = ?', chat.id);
    addMessage({ chatId: chat.id, channel: 'buyer', sender: 'agent', body: L(chat.state.language,
      `Hi! Just checking if you had a chance to look at quotation ${qNo(q.id)}. The prices are valid till ${when(q.valid_until)}, and stock is confirmed as soon as you place the order. Reply *YES* to confirm, or ask me anything 🙂`,
      `Namaste! Quotation ${qNo(q.id)} dekhne ka mauka mila? Prices ${when(q.valid_until)} tak valid hain, aur order confirm karte hi stock aapke liye reserve ho jayega. Confirm ke liye *YES* bhejiye 🙂`) });
  }

  // 4. waitlist → tell the buyer when stock is back
  const cat = catalog();
  if (skillOn('waitlist_alerts')) for (const w of all(`SELECT * FROM waitlist WHERE status = 'waiting' ORDER BY id`)) {
    const a = available(w.sku);
    if (a <= 0) continue;
    const chat = getChat(w.chat_id);
    if (!chat || chat.status !== 'active') continue;
    const st = chat.state;
    if (['awaiting_owner', 'details', 'quote_sent'].includes(st.stage) || st.counterPending) continue; // don't interrupt a live deal
    const item = cat.bySku[w.sku];
    if (!item) continue;
    const qty = Math.min(w.qty, a);
    run(`UPDATE waitlist SET status = 'notified' WHERE id = ?`, w.id);
    st.pending = { type: 'waitlist_offer', sku: w.sku, qty, name: item.name };
    saveChatState(chat.id, st);
    addMessage({ chatId: chat.id, channel: 'buyer', sender: 'agent', body: L(st.language,
      `📦 Good news! *${item.name}* is back in stock (${a} pcs available). Reply *YES* and I'll prepare a quotation for ${qty} pcs, or tell me a different quantity.`,
      `📦 Achhi khabar! *${item.name}* wapas stock mein hai (${a} pcs). *YES* bhejiye, main ${qty} pcs ki quotation bana dunga, ya alag quantity bataiye.`) });
    const buyer = getBuyer(chat.buyer_id);
    ownerNote(`📦 Waitlist: told ${buyer.company || buyer.name} that ${item.name} is back in stock.`);
  }
}

export function startScheduler() {
  const tick = () => { try { sweep(); } catch (e) { console.error('[sweep]', e.message); } };
  tick();
  return setInterval(tick, 20_000);
}
