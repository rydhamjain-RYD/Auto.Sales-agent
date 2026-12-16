// The conversation: every buyer message goes through handleBuyerMessage().
// Auto.Sales reads the whole message, merges it with what it already knows,
// runs every step it has the inputs for (match → stock → price → owner
// approval) and asks only for what is still missing.
import { rules } from '../config.js';
import { now } from '../clock.js';
import { addMessage, getChat, saveChatState, setChatStatus, getBuyer, messages, get, run, all, audit } from '../db.js';
import { catalog } from '../catalog/files.js';
import { matchProduct, alternatives } from '../catalog/match.js';
import { available } from '../inventory.js';
import { maxSafeExtraPct, priceQuote, fmt } from '../pricing.js';
import { understand } from '../agent/brain.js';
import { draftQuote, getQuote, confirmOrder, ownerNote, supersede } from './quotes.js';
import { L, qNo, oNo, when } from './texts.js';
import { emit } from '../events.js';
import { skillOn } from '../skills.js';

// ---------- per-chat queue so one chat's messages are handled in order ----------
const queues = new Map();
export const busy = new Set();
export function handleBuyerMessage(chatId, text) {
  const prev = queues.get(chatId) || Promise.resolve();
  const next = prev.then(() => process(chatId, text)).catch((e) => {
    console.error('[flow]', e);
    addMessage({ chatId, channel: 'buyer', sender: 'agent', body: 'Sorry, something went wrong on my side. The owner has been informed and will help you shortly 🙏' });
    ownerNote(`❗ Auto.Sales hit an error in a chat: ${e.message}`);
  });
  queues.set(chatId, next);
  return next;
}

const say = (chatId, body) => body && addMessage({ chatId, channel: 'buyer', sender: 'agent', body });
let itemSeq = 0;
const newItem = (query, sku = null, qty = null) => ({ id: `${Date.now().toString(36)}${(itemSeq++).toString(36)}`, query, sku, qty, status: 'new' });

async function process(chatId, text) {
  text = String(text || '').trim().slice(0, 2000);
  if (!text) return;
  const chat = getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  addMessage({ chatId, channel: 'buyer', sender: 'buyer', body: text });
  run('UPDATE chats SET last_buyer_at = ? WHERE id = ?', now(), chatId);
  const buyer = getBuyer(chat.buyer_id);

  if (chat.status === 'handoff') {
    ownerNote(`💬 ${buyer.company || buyer.name} (with you): "${text}"`, { kind: 'handoff', chatId });
    return;
  }

  const st = { stage: 'new', items: [], pending: null, language: 'en', details: {}, ...chat.state };
  const cat = catalog();
  busy.add(chatId); emit({ type: 'typing', chatId });
  let u;
  try {
    u = await understand(text, {
      stage: st.stage, pending: st.pending, items: st.items.map(({ query, sku, name, qty, status }) => ({ query, sku, name, qty, status })),
      history: messages('buyer', chatId, 12).slice(0, -1), catalog: cat.items,
    });
  } finally { busy.delete(chatId); emit({ type: 'typing', chatId }); }
  if (!skillOn('faq_answers')) u.answer = null;
  st.language = u.language || st.language;
  const lang = st.language;
  const out = [];
  audit('agent', 'understood', { chatId, source: u.source, intents: u.intents, items: u.items, confidence: u.confidence });

  // Greeting (once per conversation)
  if (!st.greeted) {
    st.greeted = true;
    const past = skillOn('remember_buyer') ? get('SELECT COUNT(*) AS n FROM orders WHERE buyer_id = ?', buyer.id).n : 0;
    const nm = buyer.name?.split(' ')[0] || '';
    out.push(past
      ? L(lang, `Welcome back, ${nm}! 👋 Good to hear from you again.`, `Welcome back, ${nm} ji! 👋`)
      : L(lang, `Hello ${nm}! 👋 I'm Auto.Sales, the sales assistant of ${rules().business.name}.`, `Namaste ${nm} ji! 👋 Main Auto.Sales hoon, ${rules().business.name} ka sales assistant.`));
  }

  const r = rules();
  const wantsHuman = u.intents.includes('handoff');
  if (wantsHuman || u.confidence < (r.handoffBelowConfidence ?? 0.35)) {
    return handoff(chatId, st, out, wantsHuman ? 'Buyer asked to talk to the owner' : `Auto.Sales was unsure what the buyer meant: "${text}"`);
  }

  // ---------------- stage-specific handling ----------------
  // new products, or just a new quantity for the order already being quoted
  const hasNewItems = u.items.length > 0 || (u.quantity != null && !u.intents.includes('bargain')
    && ['awaiting_owner', 'quote_sent', 'details'].includes(st.stage) && st.items.filter((i) => i.status === 'ok').length === 1);

  if (st.stage === 'awaiting_owner' && !hasNewItems) {
    out.push(u.answer || L(lang, '⏳ Your quotation is with the owner for a final check. You will get it here shortly.',
      '⏳ Aapki quotation owner ke paas final check ke liye hai. Thodi der mein yahin mil jayegi.'));
    return finish(chatId, st, out);
  }

  if (st.stage === 'quote_sent' && !hasNewItems) {
    const q = getQuote(st.quoteId);
    if (st.counterPending) {
      out.push(L(lang, '⏳ I am still checking the best price with the owner. One moment please 🙏', '⏳ Owner se best price check kar raha hoon. Thoda intezaar kijiye 🙏'));
      return finish(chatId, st, out);
    }
    if (u.intents.includes('bargain')) {
      if (!skillOn('negotiation')) return handoff(chatId, st, out, `${buyer.company || buyer.name} is asking for a better price on ${qNo(q.id)}.`);
      return negotiate(chatId, st, out, u, q);
    }
    if (u.intents.includes('confirm')) { st.stage = 'details'; return askDetails(chatId, st, out, u); }
    if (u.intents.includes('decline')) {
      supersede(q.id);
      st.stage = 'closed'; st.items = []; st.pending = null;
      out.push(L(lang, 'No problem at all 👍 I have closed this quotation. Message me anytime you need something.',
        'Koi baat nahi 👍 Maine yeh quotation close kar di hai. Kabhi bhi zarurat ho toh message kijiye.'));
      ownerNote(`ℹ️ ${buyer.company || buyer.name} declined ${qNo(q.id)}.`);
      return finish(chatId, st, out);
    }
    out.push(u.answer || L(lang, `Your quotation ${qNo(q.id)} (total ${fmt(q.priced.total)}) is valid till ${when(q.valid_until)}. Reply *YES* to confirm, or tell me what you would like to change.`,
      `Aapki quotation ${qNo(q.id)} (total ${fmt(q.priced.total)}) ${when(q.valid_until)} tak valid hai. Confirm ke liye *YES* bhejiye, ya bataiye kya change karna hai.`));
    return finish(chatId, st, out);
  }

  if (st.stage === 'details' && !hasNewItems) return askDetails(chatId, st, out, u);

  if (st.stage === 'ordered' && !hasNewItems && u.intents.includes('status')) {
    const o = get('SELECT * FROM orders WHERE id = ?', st.orderId);
    out.push(L(lang, `Your order ${oNo(o.id)} is confirmed. The team will share dispatch details soon; I have also alerted the owner.`,
      `Aapka order ${oNo(o.id)} confirm hai. Team jaldi dispatch details share karegi; maine owner ko bhi bata diya hai.`));
    ownerNote(`📦 ${buyer.company || buyer.name} asked for the status of order ${oNo(o.id)}.`, { kind: 'handoff', chatId });
    return finish(chatId, st, out);
  }

  if (st.pending?.type === 'waitlist_offer' && u.intents.includes('confirm') && !hasNewItems) {
    st.items = [newItem(st.pending.name, st.pending.sku, st.pending.qty)];
    st.pending = null;
  }

  // Buyer changed or added items after a quote → old quote is replaced.
  if (hasNewItems && ['awaiting_owner', 'quote_sent', 'details', 'expired'].includes(st.stage)) {
    st.replaces = st.stage === 'expired' ? null : st.quoteId;
    if (st.counterPending) { supersede(st.counterPending); st.counterPending = null; }
    st.stage = 'collecting';
  }
  if (hasNewItems && ['ordered', 'closed', 'new'].includes(st.stage)) { st.items = []; st.stage = 'collecting'; }
  if (st.stage === 'expired' && (u.intents.includes('confirm') || u.intents.includes('price'))) { st.replaces = null; st.stage = 'collecting'; }

  if (['ordered', 'closed', 'new', 'expired'].includes(st.stage) && !hasNewItems && !st.items.length) {
    if (u.intents.includes('thanks')) out.push(L(lang, 'You are welcome! 😊', 'Aapka swagat hai! 😊'));
    else if (u.answer) out.push(u.answer);
    out.push(L(lang, 'Which products would you like? Please send the product name and quantity, for example: *50 boAt Airdopes 141*. You can list several items in one message.',
      'Aapko kaunse products chahiye ji? Product ka naam aur quantity bhej dijiye, jaise: *50 boAt Airdopes 141*. Ek hi message mein kai items bhej sakte hain.'));
    st.stage = 'collecting'; st.pending = { type: 'product' };
    return finish(chatId, st, out);
  }

  st.stage = 'collecting';
  applyUnderstanding(st, u, cat);
  return advance(chatId, st, out, u, cat);
}

// ---------- merge what the buyer said into the order items ----------
function applyUnderstanding(st, u, cat) {
  const p = st.pending;
  const itemById = (id) => st.items.find((i) => i.id === id);

  // answer to "which one?"
  if (u.choice && p?.type === 'choose') {
    const it = itemById(p.itemId);
    const opt = p.options?.[u.choice - 1];
    if (it && opt) { it.sku = opt.sku; it.status = 'new'; if (p.replaceOut) it.qty = it.qty ?? null; }
  }
  // answer to partial-stock / out-of-stock / MOQ questions
  if (p && ['partial', 'out', 'moq'].includes(p.type)) {
    const it = itemById(p.itemId);
    if (it) {
      if (p.type === 'partial' && (u.intents.includes('confirm') || u.intents.includes('waitlist'))) {
        st.waitlistAdd = [...(st.waitlistAdd || []), { sku: it.sku, qty: it.qty - p.available }];
        it.qty = p.available; it.status = 'new';
      } else if (p.type === 'out' && (u.intents.includes('confirm') || u.intents.includes('waitlist'))) {
        st.waitlistAdd = [...(st.waitlistAdd || []), { sku: it.sku, qty: it.qty }];
        it.status = 'waitlisted';
      } else if (p.type === 'moq' && u.intents.includes('confirm')) {
        it.qty = p.moq; it.status = 'new';
      } else if (u.intents.includes('decline')) {
        it.status = 'dropped';
      }
    }
  }

  for (const ui of u.items) {
    let sku = ui.sku;
    if (!sku) { const m = matchProduct(ui.query, cat.items); if (m.best) sku = m.best.sku; }
    // the buyer answered a "which one?" by naming the product
    if (p?.type === 'choose' && sku && p.options?.some((o) => o.sku === sku)) {
      const it = itemById(p.itemId);
      if (it) { it.sku = sku; it.status = 'new'; if (ui.quantity) it.qty = ui.quantity; continue; }
    }
    const existing = st.items.find((i) => (sku && i.sku === sku) || (!i.sku && i.query.toLowerCase() === ui.query.toLowerCase()));
    if (existing) {
      if (ui.quantity) existing.qty = ui.quantity;
      if (sku) existing.sku = sku;
      if (existing.status !== 'waitlisted') existing.status = 'new';
    } else {
      st.items.push(newItem(ui.query, sku, ui.quantity));
    }
  }

  if (u.quantity) {
    const target = (p?.type === 'qty' && itemById(p.itemId)) || st.items.filter((i) => i.qty == null && !['dropped', 'waitlisted'].includes(i.status)).at(0)
      || (st.items.filter((i) => !['dropped', 'waitlisted'].includes(i.status)).length === 1 ? st.items.find((i) => !['dropped', 'waitlisted'].includes(i.status)) : null);
    if (target) { target.qty = u.quantity; target.status = 'new'; }
  }
  st.pending = null;
}

// ---------- run every step we have inputs for; ask for the rest ----------
function advance(chatId, st, out, u, cat) {
  const lang = st.language;
  const r = rules();
  const questions = [];
  const notes = [];
  let firstPending = null;
  const ask = (pending, text) => { questions.push(text); firstPending ??= pending; };
  // stock held by the quote being replaced counts as available for its replacement
  const avail = (sku) => available(sku);

  for (const it of st.items) {
    if (['dropped', 'waitlisted'].includes(it.status)) continue;
    // 1. which product?
    if (!it.sku) {
      const m = matchProduct(it.query, cat.items);
      if (m.best) it.sku = m.best.sku;
      else if (m.candidates.length) {
        const opts = m.candidates.map((c) => ({ sku: c.sku, name: c.name }));
        it.status = 'choose';
        ask({ type: 'choose', itemId: it.id, options: opts },
          L(lang, `Which *${it.query}* would you like?`, `Aapko kaunsa *${it.query}* chahiye ji?`) + '\n' + opts.map((o, i) => `${i + 1}) ${o.name}`).join('\n'));
        continue;
      } else {
        const sameCat = m.category ? cat.items.filter((c) => c.category.toLowerCase() === m.category && avail(c.sku) > 0).slice(0, 4) : [];
        if (sameCat.length) {
          const opts = sameCat.map((c) => ({ sku: c.sku, name: c.name }));
          it.status = 'choose';
          ask({ type: 'choose', itemId: it.id, options: opts },
            L(lang, `We don't have "${it.query}" exactly, but these are available:`, `"${it.query}" exactly nahi hai, par yeh available hain:`) + '\n' + opts.map((o, i) => `${i + 1}) ${o.name}`).join('\n') + '\n' + L(lang, 'Which one would you like?', 'Kaunsa chahiye?'));
        } else {
          it.status = 'dropped';
          notes.push(L(lang, `I am sorry, "${it.query}" is not in our product list at the moment.`, `Maaf kijiye ji, "${it.query}" abhi hamari list mein nahi hai.`));
          ownerNote(`🔎 A buyer asked for "${it.query}", which is not in the stock list.`);
        }
        continue;
      }
    }
    const item = cat.bySku[it.sku];
    if (!item) { it.status = 'dropped'; continue; }
    it.name = item.name;
    // 2. how many?
    if (!it.qty) {
      it.status = 'need_qty';
      ask({ type: 'qty', itemId: it.id }, L(lang, `How many pieces of *${item.name}* would you like?`, `Aapko *${item.name}* ke kitne pieces chahiye ji?`));
      continue;
    }
    // 3. minimum order
    const moq = r.moq?.bySku?.[it.sku] ?? r.moq?.default ?? 1;
    if (it.qty < moq) {
      it.status = 'moq';
      ask({ type: 'moq', itemId: it.id, moq }, L(lang, `The minimum order for *${item.name}* is ${moq} pcs. Shall I make it ${moq}?`, `*${item.name}* ka minimum order ${moq} pcs hai. Kya main ${moq} kar doon ji?`));
      continue;
    }
    // 4. live stock
    const a = avail(it.sku);
    if (a >= it.qty) { it.status = 'ok'; it.available = a; }
    else if (a > 0) {
      it.status = 'partial';
      ask({ type: 'partial', itemId: it.id, available: a },
        L(lang, `*${item.name}*: we have *${a} pcs* ready right now (you asked for ${it.qty}). Shall I quote ${a} pcs now and put the remaining ${it.qty - a} on the waitlist?`,
          `*${item.name}*: abhi *${a} pcs* ready hain (aapne ${it.qty} maange). ${a} pcs ki quotation bana doon aur baaki ${it.qty - a} waitlist mein daal doon?`));
    } else {
      it.status = 'out';
      const alts = skillOn('alternatives') ? alternatives(item, cat.items, avail) : [];
      const opts = alts.map((c) => ({ sku: c.sku, name: c.name }));
      const altText = opts.length ? '\n' + L(lang, 'Similar items in stock:', 'Milte-julte items stock mein:') + '\n' + opts.map((o, i) => `${i + 1}) ${o.name}`).join('\n') : '';
      ask(opts.length ? { type: 'choose', itemId: it.id, options: opts, replaceOut: true, outSku: it.sku } : { type: 'out', itemId: it.id },
        L(lang, `*${item.name}* is out of stock right now.`, `*${item.name}* abhi stock mein nahi hai.`) + altText + '\n' +
        L(lang, opts.length ? 'Please pick a number if you would like to switch, or reply *waitlist* and I will let you know as soon as it is back.' : 'Reply *YES* and I will add you to the waitlist and message you when it is back.',
          opts.length ? 'Badalne ke liye number bhejiye, ya *waitlist* likhiye — wapas aate hi bata dunga.' : '*YES* bhejiye, main aapko waitlist mein daal dunga aur stock aate hi bataunga.'));
      if (opts.length) st.outWaitlist = { itemId: it.id, sku: it.sku, qty: it.qty };
      continue;
    }
    // 5. price must exist in the live price list
    if (!item.price) {
      it.status = 'dropped';
      notes.push(L(lang, `I'll get the price of *${item.name}* from the owner and come back to you.`, `*${item.name}* ka price owner se confirm karke batata hoon.`));
      ownerNote(`⚠️ ${item.name} (${item.sku}) is in stock but missing from the price list. A buyer asked for ${it.qty} pcs.`, { kind: 'handoff', chatId });
    }
  }

  // "waitlist" reply to an out-of-stock item that had alternatives
  if (u.intents.includes('waitlist') && st.outWaitlistPrev) {
    const it = st.items.find((i) => i.id === st.outWaitlistPrev.itemId);
    if (it && it.status === 'out') {
      it.status = 'waitlisted';
      st.waitlistAdd = [...(st.waitlistAdd || []), { sku: st.outWaitlistPrev.sku, qty: st.outWaitlistPrev.qty }];
      const qi = questions.findIndex((q) => q.includes(it.name));
      if (qi >= 0) { questions.splice(qi, 1); if (firstPending?.itemId === it.id) firstPending = null; }
    }
  }
  st.outWaitlistPrev = st.outWaitlist || null; st.outWaitlist = null;

  // waitlist entries collected this turn
  for (const w of st.waitlistAdd || []) {
    if (w.qty > 0) run('INSERT INTO waitlist (chat_id, sku, qty, created_at) VALUES (?,?,?,?)', chatId, w.sku, w.qty, now());
    notes.push(L(lang, `📝 Added ${w.qty} pcs of *${cat.bySku[w.sku]?.name}* to the waitlist. I'll message you when it is back in stock.`,
      `📝 *${cat.bySku[w.sku]?.name}* ke ${w.qty} pcs waitlist mein daal diye. Stock aate hi message karunga.`));
  }
  st.waitlistAdd = [];

  out.push(...notes);
  const ready = st.items.filter((i) => i.status === 'ok');
  const open = st.items.filter((i) => !['ok', 'dropped', 'waitlisted'].includes(i.status));

  if (!st.items.length || (!ready.length && !open.length)) {
    if (!questions.length && st.items.length) {
      out.push(u.answer || L(lang, 'Is there anything else I can help you with? Just send the product name and quantity.', 'Kya aapko aur kuch chahiye ji? Product ka naam aur quantity bhej dijiye.'));
      st.items = []; st.pending = { type: 'product' };
      return finish(chatId, st, out);
    }
    if (!questions.length) {
      out.push(u.answer || L(lang, 'Which products would you like? Please send the product name and quantity, for example: *50 boAt Airdopes 141*.',
        'Aapko kaunse products chahiye ji? Product ka naam aur quantity bhej dijiye, jaise: *50 boAt Airdopes 141*.'));
      st.pending = { type: 'product' };
      return finish(chatId, st, out);
    }
  }

  if (questions.length) {
    if (ready.length) out.push(L(lang, `✅ Available: ${ready.map((i) => `${i.name} × ${i.qty}`).join(', ')}.`, `✅ Available: ${ready.map((i) => `${i.name} × ${i.qty}`).join(', ')}.`));
    out.push(questions.length > 1 ? questions.map((q, i) => `${i + 1}. ${q}`).join('\n\n') : questions[0]);
    st.pending = firstPending;
    if (st.pending?.type === 'choose') st.pending.options = st.pending.options.map((o) => ({ ...o, category: cat.bySku[o.sku]?.category }));
    return finish(chatId, st, out);
  }

  // Everything known → quote now, no more questions.
  const res = draftQuote(chatId, ready.map((i) => ({ sku: i.sku, qty: i.qty })), { replaces: st.replaces || null });
  if (!res.ok) {
    // someone else just took the stock; re-check and ask again
    out.push(L(lang, 'Apologies, the stock changed while I was preparing your quote. Let me re-check it for you…', 'Maaf kijiye, quote banate waqt stock badal gaya. Main aapke liye dobara check karta hoon…'));
    for (const s of res.short) { const it = st.items.find((i) => i.sku === s.sku); if (it) it.status = 'new'; }
    return advance(chatId, st, out, { ...u, intents: [] }, catalog());
  }
  st.quoteId = res.quote.id; st.replaces = null; st.stage = 'awaiting_owner'; st.pending = null;
  st.negotiationRound = 0; st.finalSaid = false;
  out.push(L(lang,
    `✅ Good news, everything is in stock:\n${ready.map((i) => `• ${i.name} × ${i.qty}`).join('\n')}\n\nI'm preparing your quotation now. The owner gives it a quick final check, and you'll receive it here in a few minutes ⏳`,
    `✅ Sab kuch stock mein hai:\n${ready.map((i) => `• ${i.name} × ${i.qty}`).join('\n')}\n\nQuotation bana raha hoon. Owner ek baar final check karenge, phir kuch hi minute mein yahin mil jayegi ⏳`));
  return finish(chatId, st, out);
}

// ---------- negotiation: counter within owner limits, each counter approved by owner ----------
function negotiate(chatId, st, out, u, q) {
  const lang = st.language;
  const r = rules();
  const steps = r.negotiation?.steps || [];
  const round = st.negotiationRound || 0;
  const current = q.params.extraDiscountPct || 0;
  const cat = catalog();
  const maxSafe = maxSafeExtraPct(q.params, cat.bySku, r);
  const b = u.bargain || {};

  // what extra % is the buyer asking for, relative to the quote?
  let asked = null;
  const base = priceQuote({ ...q.params, extraDiscountPct: 0 }, cat.bySku, r);
  if (b.discountPct) asked = b.discountPct;
  else if (b.targetTotal) asked = (1 - b.targetTotal / base.total) * 100;
  else if (b.targetUnitPrice && base.lines.length === 1) asked = (1 - (b.targetUnitPrice * 100) / base.lines[0].unit) * 100;
  if (asked != null) asked = Math.max(0, Math.ceil(asked * 2) / 2);

  const buyer = getBuyer(getChat(chatId).buyer_id);
  if (round >= steps.length || current >= maxSafe || st.finalSaid) {
    if (st.finalSaid) {
      st.lastBargain = text(b);
      return handoff(chatId, st, out, `${buyer.company || buyer.name} wants a lower price than the final offer on ${qNo(q.id)}${asked ? ` (asking about ${asked}% off)` : ''}.`);
    }
    st.finalSaid = true;
    out.push(L(lang, `🙏 This is already our final price for this quantity. Quotation ${qNo(q.id)} is valid till ${when(q.valid_until)}. Reply *YES* to confirm.`,
      `🙏 Is quantity ke liye yeh hamara final price hai. Quotation ${qNo(q.id)} ${when(q.valid_until)} tak valid hai. Confirm ke liye *YES* bhejiye.`));
    return finish(chatId, st, out);
  }
  const step = steps[round];
  let offer = asked != null && asked > current && asked <= step ? asked : step;
  offer = Math.min(offer, maxSafe);
  if (offer <= current) {
    st.finalSaid = true;
    out.push(L(lang, '🙏 Thank you for asking. This is already our best price for this quantity. Reply *YES* whenever you would like to confirm.', '🙏 Is quantity ke liye yeh already best price hai. Confirm ke liye *YES* bhejiye.'));
    return finish(chatId, st, out);
  }
  const res = draftQuote(chatId, q.params.lines, { extraDiscountPct: offer, counterOf: q.id });
  st.negotiationRound = round + 1;
  st.counterPending = res.quote.id;
  st.lastBargain = text(b);
  out.push(L(lang, 'Let me speak to the owner and get you the best possible price 🙏 One moment.', 'Main owner se baat karke aapke liye best price nikalta hoon 🙏 Ek minute.'));
  return finish(chatId, st, out);
}
const text = (b) => (b.targetUnitPrice ? `Rs. ${b.targetUnitPrice}/pc` : b.targetTotal ? `total Rs. ${b.targetTotal}` : b.discountPct ? `${b.discountPct}% off` : 'a better price');

// ---------- order details ----------
function askDetails(chatId, st, out, u) {
  const lang = st.language;
  const chat = getChat(chatId);
  const buyer = getBuyer(chat.buyer_id);
  const q = getQuote(st.quoteId);
  if (q.status === 'expired' || (q.valid_until && q.valid_until < now())) {
    out.push(L(lang, 'Apologies, this quotation has expired. Let me prepare a fresh one for you with current stock and prices.', 'Maaf kijiye, yeh quotation expire ho gayi hai. Main aapke liye current stock aur price se nayi bana deta hoon.'));
    st.stage = 'collecting'; st.replaces = null;
    st.items = q.params.lines.map((l) => newItem(l.sku, l.sku, l.qty));
    return advance(chatId, st, out, { intents: [], items: [] }, catalog());
  }
  const d = st.details = { ...st.details };
  // prefill from buyer memory
  const mem = skillOn('remember_buyer');
  d.company ??= mem ? buyer.company || null : null;
  d.gstin ??= mem ? buyer.gstin || null : null;
  const det = u.details || {};
  if (det.name) d.name = det.name;
  if (det.company) d.company = det.company;
  if (det.gstin) d.gstin = String(det.gstin).toUpperCase();
  if (det.address) d.address = [det.address, det.city && !det.address.includes(det.city) ? det.city : null].filter(Boolean).join(', ');
  const lastText = (messages('buyer', chatId, 1)[0]?.body || '').toLowerCase();
  if (/\b(no gst|unregistered|without gst|gst nahi|not registered)\b/.test(lastText)) d.gstin = 'Unregistered';
  if (st.pending?.type === 'details' && st.pending.lastAddress && (det.sameAsLast || u.intents.includes('confirm')) && !d.address) d.address = st.pending.lastAddress;

  const missing = [];
  if (!d.company && !d.name) missing.push(L(lang, 'your *firm / company name*', 'aapki *firm / company ka naam*'));
  if (!d.gstin) missing.push(L(lang, 'your *GSTIN* (or reply "no GST")', 'aapka *GSTIN* (ya "no GST" likhiye)'));
  if (!d.address) {
    if (mem && buyer.delivery_address && !st.askedLastAddress) {
      st.askedLastAddress = true;
      st.pending = { type: 'details', lastAddress: buyer.delivery_address };
      out.push(L(lang, `Great! 🎉 Shall we deliver to your last address?\n📍 ${buyer.delivery_address}\n\nReply *YES*, or send the new delivery address.`,
        `Badhiya! 🎉 Kya pichhle address par delivery karein?\n📍 ${buyer.delivery_address}\n\n*YES* bhejiye, ya naya address bhejiye.`)
        + (missing.length ? '\n' + L(lang, 'Also please share ', 'Saath mein bhejiye ') + missing.join(L(lang, ' and ', ' aur ')) + '.' : ''));
      return finish(chatId, st, out);
    }
    missing.push(L(lang, 'the *delivery address* (with city and PIN code)', '*delivery address* (city aur PIN code ke saath)'));
  }
  if (missing.length) {
    st.pending = { type: 'details', lastAddress: st.pending?.lastAddress || null };
    out.push((st.stage === 'details' && !st.detailsAsked ? L(lang, 'Great, let\'s confirm your order! 🎉 ', 'Badhiya, order confirm karte hain! 🎉 ') : '')
      + L(lang, 'Please share ', 'Kripya bhejiye ') + joinList(missing, L(lang, 'and', 'aur')) + '.');
    st.detailsAsked = true;
    return finish(chatId, st, out);
  }
  saveChatState(chatId, st);
  if (out.length) say(chatId, out.join('\n\n'));
  const res = confirmOrder(chatId);
  if (!res.ok) {
    const s = getChat(chatId).state;
    s.stage = 'collecting';
    s.items = q.params.lines.map((l) => newItem(l.sku, l.sku, l.qty));
    return advance(chatId, s, [L(lang, 'We are very sorry 🙏 While I was confirming your order, some of this stock was just booked by another customer. Let me check what we can still offer you…', 'Hum maafi chahte hain 🙏 Aapka order confirm karte waqt is stock ka kuch hissa abhi kisi aur customer ne book kar liya. Main dekhta hoon ki hum aapko abhi kya de sakte hain…')], { intents: [], items: [] }, catalog());
  }
}

const joinList = (xs, and) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${and} ${xs.at(-1)}`);

// ---------- hand the chat to the owner ----------
function handoff(chatId, st, out, reason) {
  const lang = st.language;
  const buyer = getBuyer(getChat(chatId).buyer_id);
  st.stageBeforeHandoff = st.stage;
  out.push(L(lang, '🙋 I have informed the owner. They will reply to you here personally very soon.', '🙋 Maine owner ko bata diya hai. Woh jaldi hi yahin aapko personally reply karenge.'));
  finish(chatId, st, out);
  setChatStatus(chatId, 'handoff');
  ownerNote(`🙋 ${buyer.company || buyer.name} needs you: ${reason}`, { kind: 'handoff', chatId });
}

export function resumeAgent(chatId) {
  const chat = getChat(chatId);
  const st = chat.state;
  if (st.stage === 'handoff') st.stage = 'collecting';
  saveChatState(chatId, st);
  setChatStatus(chatId, 'active');
}

function finish(chatId, st, out) {
  saveChatState(chatId, st);
  const body = out.filter(Boolean).join('\n\n');
  if (body) say(chatId, body);
}
