// Quotes, owner approvals and orders.
// THE GATE: sendQuoteToBuyer() refuses to send anything binding unless the
// owner approved exactly this version of the quote.
import { rules } from '../config.js';
import { now } from '../clock.js';
import { all, get, run, tx, audit, addMessage, getChat, saveChatState, setChatStatus, getBuyer } from '../db.js';
import { catalog } from '../catalog/files.js';
import { priceQuote, priceFingerprint, fmt } from '../pricing.js';
import { reserve, release, extendHolds, markSold, holdsActive } from '../inventory.js';
import { emit } from '../events.js';
import { L, qNo, oNo, quoteText, when } from './texts.js';

const MIN = 60_000;

export function getQuote(id) {
  const q = get('SELECT * FROM quotes WHERE id = ?', id);
  return q ? { ...q, params: JSON.parse(q.params), priced: JSON.parse(q.priced) } : null;
}

function saveQuote(q) {
  run('UPDATE quotes SET status=?, version=?, params=?, priced=?, changed_note=?, sent_at=?, valid_until=? WHERE id=?',
    q.status, q.version, JSON.stringify(q.params), JSON.stringify(q.priced), q.changed_note ?? null, q.sent_at ?? null, q.valid_until ?? null, q.id);
  emit({ type: 'quote', quoteId: q.id });
}

export const pendingApprovalFor = (quoteId) => get(`SELECT * FROM approvals WHERE quote_id = ? AND status = 'pending' ORDER BY id DESC`, quoteId);

function ownerCard(approvalId, quoteId, chatId, text) {
  addMessage({ channel: 'owner', sender: 'agent', kind: 'approval', body: text, meta: { approvalId, quoteId, chatId } });
}

export function ownerNote(text, meta = null) {
  addMessage({ channel: 'owner', sender: 'agent', kind: meta?.kind || 'text', body: text, meta });
}

/**
 * Draft a quote from resolved lines, hold the stock and ask the owner.
 * Returns { ok: true, quote } or { ok: false, short }.
 */
export function draftQuote(chatId, lines, { extraDiscountPct = 0, counterOf = null, replaces = null } = {}) {
  const r = rules();
  const chat = getChat(chatId);
  const cat = catalog();
  const params = { lines: lines.map((l) => ({ sku: l.sku, qty: l.qty, overrideUnitPaise: l.overrideUnitPaise ?? null })), extraDiscountPct, counterOf };
  const priced = priceQuote(params, cat.bySku, r);
  return tx(() => {
    const ins = run('INSERT INTO quotes (chat_id, buyer_id, status, params, priced, created_at) VALUES (?,?,?,?,?,?)',
      chatId, chat.buyer_id, 'pending_approval', JSON.stringify(params), JSON.stringify(priced), now());
    const quoteId = Number(ins.lastInsertRowid);
    if (!counterOf) {
      // counters keep the stock held by the quote they improve on
      const held = reserve(quoteId, params.lines, now() + r.timers.holdWhileAwaitingOwnerMinutes * MIN, replaces);
      if (!held.ok) { run('DELETE FROM quotes WHERE id = ?', quoteId); return { ok: false, short: held.short }; }
    }
    if (replaces) supersede(replaces);
    const a = run('INSERT INTO approvals (quote_id, kind, quote_version, created_at) VALUES (?,?,?,?)',
      quoteId, counterOf ? 'counter' : 'quote', 1, now());
    const approvalId = Number(a.lastInsertRowid);
    const buyer = getBuyer(chat.buyer_id);
    const title = counterOf
      ? `💬 ${buyer.company || buyer.name} is negotiating. Proposed counter-offer: ${extraDiscountPct}% extra discount.`
      : `🧾 New quotation for ${buyer.company || buyer.name}`;
    ownerCard(approvalId, quoteId, chatId, title);
    audit('agent', counterOf ? 'counter_drafted' : 'quote_drafted', { quoteId, chatId, total: priced.total });
    return { ok: true, quote: getQuote(quoteId), approvalId };
  });
}

function supersede(quoteId) {
  const q = getQuote(quoteId);
  if (!q || ['accepted', 'rejected', 'expired', 'superseded'].includes(q.status)) return;
  run(`UPDATE quotes SET status = 'superseded' WHERE id = ?`, quoteId);
  run(`UPDATE approvals SET status = 'superseded', decided_at = ? WHERE quote_id = ? AND status = 'pending'`, now(), quoteId);
  release(quoteId, 'superseded');
  emit({ type: 'quote', quoteId });
}
export { supersede };

// Re-read the live files; returns a note if price or stock moved since the draft.
function recheck(q) {
  const r = rules();
  const cat = catalog();
  const priced = priceQuote(q.params, cat.bySku, r);
  if (priceFingerprint(priced) !== priceFingerprint(q.priced)) {
    const note = `Price list changed since this draft: total ${fmt(q.priced.total)} → ${fmt(priced.total)}. Please review again.`;
    q.priced = priced;
    return note;
  }
  return null;
}

export function approve(approvalId) {
  const a = get('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a || a.status !== 'pending') throw new Error('This approval is no longer pending');
  const q = getQuote(a.quote_id);
  const r = rules();
  const validUntil = now() + r.timers.quoteValidityHours * 60 * MIN;

  // (b)/(c): read the price list and stock again right before sending.
  const note = recheck(q);
  if (note) {
    q.version += 1; q.changed_note = note; saveQuote(q);
    run('UPDATE approvals SET quote_version = ? WHERE id = ?', q.version, a.id);
    ownerNote(`⚠️ ${qNo(q.id)}: ${note}`);
    return { sent: false, changed: note };
  }
  const holdFor = q.params.counterOf ?? null;
  const stock = reserve(q.id, q.params.lines, validUntil, holdFor);
  if (!stock.ok) {
    const cat = catalog();
    const s = stock.short.map((x) => `${cat.bySku[x.sku]?.name || x.sku}: only ${x.available} available now (quote has ${x.wanted})`).join('; ');
    q.changed_note = `Stock changed since this draft: ${s}. Use Edit or Reject.`;
    saveQuote(q);
    ownerNote(`⚠️ ${qNo(q.id)}: ${q.changed_note}`);
    return { sent: false, changed: q.changed_note };
  }
  run(`UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?`, now(), a.id);
  q.status = 'approved'; q.changed_note = null; q.valid_until = validUntil;
  saveQuote(q);
  if (holdFor) supersede(holdFor);
  audit('owner', 'approved', { quoteId: q.id, version: q.version, total: q.priced.total });
  sendQuoteToBuyer(q.id);
  return { sent: true };
}

export function sendQuoteToBuyer(quoteId) {
  const q = getQuote(quoteId);
  const ok = get(`SELECT id FROM approvals WHERE quote_id = ? AND status = 'approved' AND quote_version = ?`, quoteId, q?.version ?? -1);
  if (!q || !ok) throw new Error('Blocked: this quotation has not been approved by the owner');
  const chat = getChat(q.chat_id);
  const lang = chat.state.language || 'en';
  q.status = 'sent'; q.sent_at = now();
  saveQuote(q);
  extendHolds(q.id, q.valid_until);
  run('UPDATE chats SET followups_sent = 0 WHERE id = ?', q.chat_id);
  addMessage({ chatId: q.chat_id, channel: 'buyer', sender: 'agent', kind: 'quote', body: quoteText(q, lang, { counter: !!q.params.counterOf }), meta: { quoteId: q.id, file: `${qNo(q.id)}.pdf` } });
  const st = chat.state;
  st.stage = 'quote_sent'; st.quoteId = q.id; st.pending = null; st.counterPending = null;
  saveChatState(q.chat_id, st);
  audit('agent', 'quote_sent', { quoteId: q.id });
}

/** Owner edits unit prices (rupees, excl. GST) and/or the extra discount. Needs approval again. */
export function edit(approvalId, { lines = [], extraDiscountPct = null }) {
  const a = get('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a || a.status !== 'pending') throw new Error('This approval is no longer pending');
  const q = getQuote(a.quote_id);
  const chat = getChat(q.chat_id);
  for (const e of lines) {
    const l = q.params.lines.find((x) => x.sku === e.sku);
    if (!l) continue;
    const v = e.unitPrice === '' || e.unitPrice == null ? null : Math.round(Number(e.unitPrice) * 100);
    if (v != null && !(v > 0)) throw new Error('Price must be a positive number');
    if (v !== l.overrideUnitPaise) {
      l.overrideUnitPaise = v;
      if (v != null) run('INSERT INTO owner_notes (buyer_id, sku, kind, unit_price_paise, created_at) VALUES (?,?,?,?,?)', chat.buyer_id, e.sku, 'price_edit', v, now());
    }
  }
  if (extraDiscountPct != null && extraDiscountPct !== '') {
    const pct = Number(extraDiscountPct);
    if (!(pct >= 0 && pct < 100)) throw new Error('Discount must be between 0 and 99');
    q.params.extraDiscountPct = pct;
  }
  q.priced = priceQuote(q.params, catalog().bySku);
  q.version += 1; q.changed_note = null;
  saveQuote(q);
  run('UPDATE approvals SET quote_version = ? WHERE id = ?', q.version, a.id);
  audit('owner', 'edited', { quoteId: q.id, version: q.version, total: q.priced.total });
  return getQuote(q.id);
}

export function reject(approvalId, reason = '') {
  const a = get('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a || a.status !== 'pending') throw new Error('This approval is no longer pending');
  const q = getQuote(a.quote_id);
  const chat = getChat(q.chat_id);
  const lang = chat.state.language || 'en';
  run(`UPDATE approvals SET status = 'rejected', decided_at = ?, note = ? WHERE id = ?`, now(), reason, a.id);
  run(`UPDATE quotes SET status = 'rejected' WHERE id = ?`, q.id);
  if (reason) run('INSERT INTO owner_notes (buyer_id, kind, note, created_at) VALUES (?,?,?,?)', chat.buyer_id, 'reject', reason, now());
  audit('owner', 'rejected', { quoteId: q.id, reason });
  const st = chat.state;
  if (q.params.counterOf) {
    // the earlier quotation stays valid
    st.counterPending = null; st.finalSaid = true;
    saveChatState(chat.id, st);
    addMessage({ chatId: chat.id, channel: 'buyer', sender: 'agent', body: L(lang,
      `I checked with the owner 🙏 The quoted price is already our best for this quantity. Quotation ${qNo(q.params.counterOf)} is still valid — reply *YES* to confirm.`,
      `Owner se baat ki 🙏 Is quantity ke liye yeh already best price hai. Quotation ${qNo(q.params.counterOf)} abhi bhi valid hai — confirm ke liye *YES* bhejiye.`) });
  } else {
    release(q.id, 'rejected');
    st.stage = 'handoff'; st.pending = null;
    saveChatState(chat.id, st);
    setChatStatus(chat.id, 'handoff');
    addMessage({ chatId: chat.id, channel: 'buyer', sender: 'agent', body: L(lang,
      'Thank you for your patience 🙏 The owner will get in touch with you personally about this requirement.',
      'Aapke patience ke liye dhanyavaad 🙏 Owner is requirement ke baare mein aapse personally baat karenge.') });
  }
  emit({ type: 'quote', quoteId: q.id });
}

export function confirmOrder(chatId) {
  const chat = getChat(chatId);
  const st = chat.state;
  const q = getQuote(st.quoteId);
  const buyer = getBuyer(chat.buyer_id);
  const r = rules();
  // make sure the stock is still held (holds can lapse if the chat paused)
  if (!holdsActive(q.id).length) {
    const re = reserve(q.id, q.params.lines, now() + 60 * MIN);
    if (!re.ok) return { ok: false, short: re.short };
  }
  const details = { ...st.details };
  const ins = tx(() => {
    const o = run('INSERT INTO orders (quote_id, buyer_id, chat_id, lines, totals, details, created_at) VALUES (?,?,?,?,?,?,?)',
      q.id, chat.buyer_id, chatId, JSON.stringify(q.priced.lines.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty, unit: l.unit }))),
      JSON.stringify({ total: q.priced.total, gst: q.priced.gst, taxable: q.priced.taxable }), JSON.stringify(details), now());
    markSold(q.id);
    run(`UPDATE quotes SET status = 'accepted' WHERE id = ?`, q.id);
    // remember the buyer for next time
    run('UPDATE buyers SET company = COALESCE(?, company), gstin = COALESCE(?, gstin), delivery_address = COALESCE(?, delivery_address), name = COALESCE(?, name) WHERE id = ?',
      details.company || null, details.gstin || null, details.address || null, details.name || null, chat.buyer_id);
    return Number(o.lastInsertRowid);
  });
  audit('agent', 'order_confirmed', { orderId: ins, quoteId: q.id });
  const lang = st.language || 'en';
  const items = q.priced.lines.map((l) => `• ${l.name} × ${l.qty}`).join('\n');
  addMessage({ chatId, channel: 'buyer', sender: 'agent', body: [
    L(lang, `✅ *Order confirmed!* Order no. *${oNo(ins)}*`, `✅ *Order confirm ho gaya!* Order no. *${oNo(ins)}*`),
    items,
    `Total: *${fmt(q.priced.total)}* (incl. GST)`,
    `${L(lang, 'Deliver to', 'Delivery')}: ${details.address}`,
    details.gstin ? `GSTIN: ${details.gstin}` : null,
    '',
    L(lang, `${r.business.name} will share the invoice, payment and dispatch details shortly. Thank you for your business! 🙏`,
      `${r.business.name} jaldi hi invoice, payment aur dispatch details share karega. Dhanyavaad! 🙏`),
  ].filter((x) => x !== null).join('\n') });
  ownerNote(`🎉 New order ${oNo(ins)} from ${details.company || buyer.name}: ${fmt(q.priced.total)} (${qNo(q.id)}). Deliver to: ${details.address}. Stock list: remember to enter this sale, then tick it in Inventory.`, { kind: 'order', orderId: ins });
  st.stage = 'ordered'; st.pending = null; st.orderId = ins; st.items = []; st.negotiationRound = 0; st.finalSaid = false;
  st.details = {}; st.detailsAsked = false; st.askedLastAddress = false; st.quoteId = null;
  saveChatState(chatId, st);
  emit({ type: 'order', orderId: ins, chatId, quoteId: q.id }); // connectors: payment link, sales register, email
  return { ok: true, orderId: ins };
}

export function quoteCardData(approvalId) {
  const a = get('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a) return null;
  const q = getQuote(a.quote_id);
  const chat = getChat(q.chat_id);
  const buyer = getBuyer(chat.buyer_id);
  const lastPrices = {};
  for (const l of q.params.lines) {
    const n = get(`SELECT unit_price_paise, created_at FROM owner_notes WHERE buyer_id = ? AND sku = ? AND kind = 'price_edit' AND created_at < ? ORDER BY id DESC LIMIT 1`, chat.buyer_id, l.sku, q.created_at);
    if (n) lastPrices[l.sku] = { unit: n.unit_price_paise, at: when(n.created_at) };
  }
  const prev = q.params.counterOf ? getQuote(q.params.counterOf) : null;
  return {
    approval: a, quote: { ...q, number: qNo(q.id) }, buyer, chatId: chat.id,
    lastPrices, previousTotal: prev?.priced.total ?? null, ask: chat.state.lastBargain || null,
  };
}

export const listPendingApprovals = () => all(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY id`);
