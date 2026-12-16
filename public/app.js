// Auto.Sales chat app (WhatsApp-style). Buyer chats in the middle, owner on the right.
const $ = (s) => document.querySelector(s);
const api = async (url, opts = {}) => {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtText = (s) => esc(s).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
const time = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
const day = (ms) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
const rs = (paise) => (paise < 0 ? '−' : '') + 'Rs. ' + (Math.abs(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
const initials = (n) => String(n || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
const colors = ['#25d366', '#34b7f1', '#ff9f43', '#a55eea', '#ee5253', '#10ac84', '#5f27cd', '#ff6b81'];
const colorFor = (id) => colors[id % colors.length];
const toast = (m) => alert(m);

let current = null;       // selected buyer chat id
let chats = [];
const cards = new Map();  // approvalId -> data

// ---------- status ----------
async function loadStatus() {
  const s = await api('/api/status');
  $('#biz').textContent = s.business;
  const ai = $('#ai-badge');
  if (s.ai.configured && !s.ai.lastError) { ai.textContent = `AI: Gemini (${s.ai.model})`; ai.className = 'badge ok'; }
  else if (s.ai.configured) { ai.textContent = 'AI: built-in rules (Gemini unavailable)'; ai.title = s.ai.lastError; ai.className = 'badge warn'; }
  else { ai.textContent = 'AI: built-in rules · add GEMINI_API_KEY'; ai.className = 'badge warn'; }
  const f = $('#file-badge');
  if (s.files.ok) { f.textContent = `Lists: ${s.files.products} products, ${s.files.priced} priced${s.files.stale ? ' (stale)' : ''}`; f.className = s.files.stale ? 'badge warn' : 'badge ok'; f.title = (s.files.errors || []).join('\n'); }
  else { f.textContent = 'Lists: cannot read'; f.className = 'badge warn'; f.title = s.files.error; }
}

// ---------- chat list ----------
async function loadChats() {
  chats = await api('/api/chats');
  const q = $('#search').value.trim().toLowerCase();
  $('#chat-list').innerHTML = chats.filter((c) => !q || `${c.name} ${c.company}`.toLowerCase().includes(q)).map((c) => {
    const last = c.typing ? '<span class="li-last typing">typing…</span>'
      : `<span class="li-last">${c.last ? esc((c.last.sender === 'buyer' ? '' : c.last.sender === 'owner' ? 'Owner: ' : '✓✓ ') + (c.last.kind === 'quote' ? '📄 Quotation' : c.last.body.split('\n')[0].replace(/\*/g, ''))) : 'No messages yet'}</span>`;
    const tag = c.status === 'handoff' ? '<span class="tag handoff">with owner</span>' : stageTag(c.stage);
    return `<li data-id="${c.id}" class="${c.id === current ? 'active' : ''}">
      <div class="avatar" style="background:${colorFor(c.id)}">${esc(initials(c.company || c.name))}</div>
      <div class="li-main"><div class="li-top"><b>${esc(c.company || c.name)}${tag}</b><time>${c.last ? time(c.last.created_at) : ''}</time></div>${last}</div></li>`;
  }).join('');
}
const stageTag = (s) => ({ awaiting_owner: '<span class="tag">quote pending</span>', quote_sent: '<span class="tag">quoted</span>', details: '<span class="tag">confirming</span>', ordered: '<span class="tag">ordered</span>' }[s] || '');

$('#chat-list').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) openChat(Number(li.dataset.id));
});
$('#search').addEventListener('input', loadChats);

// ---------- buyer chat ----------
async function openChat(id) {
  current = id;
  localStorage.setItem('chat', id);
  show('buyer');
  await Promise.all([loadChats(), loadBuyer(true)]);
  $('#buyer-input').focus();
}

function bubbles(list, perspective) {
  let html = '', lastDay = '';
  for (const m of list) {
    const d = day(m.created_at);
    if (d !== lastDay) { html += `<div class="day">${d}</div>`; lastDay = d; }
    if (m.kind === 'approval') { html += `<div class="msg in card" data-approval="${m.meta.approvalId}"><div class="from">Auto.Sales</div>${esc(m.body)}<div class="card-body">Loading…</div><span class="meta">${time(m.created_at)}</span></div>`; continue; }
    const mine = perspective === 'buyer' ? m.sender === 'buyer' : m.sender === 'owner';
    const cls = mine ? 'out' : 'in';
    let from = '';
    if (!mine && perspective === 'buyer') from = m.sender === 'owner' ? '<div class="from owner">Owner (RJ Enterprises)</div>' : '<div class="from">Auto.Sales</div>';
    const doc = m.kind === 'quote' ? `<a class="doc" href="/quotes/${m.meta.quoteId}.pdf" target="_blank"><span class="pdf">PDF</span><span>${esc(m.meta.file)}<small>Quotation · tap to open</small></span></a>` : '';
    const extra = m.meta?.kind === 'handoff' && m.meta.chatId ? handoffTools(m.meta.chatId) : m.meta?.kind === 'order' ? '<div class="actions"><button data-inv>Open inventory</button></div>' : '';
    html += `<div class="msg ${cls} ${m.sender === 'owner' && perspective === 'buyer' ? 'owner-msg' : ''} ${extra ? 'card' : ''}">${from}${doc}${fmtText(m.body)}${extra}<span class="meta">${time(m.created_at)}${mine ? '<span class="ticks">✓✓</span>' : ''}</span></div>`;
  }
  return html;
}

function handoffTools(chatId) {
  const c = chats.find((x) => x.id === chatId);
  const active = c && c.status !== 'handoff';
  return `<div class="actions"><button data-open="${chatId}">Open chat</button>${active ? '<span class="hintline">Auto.Sales is active again</span>' : `<button data-resume="${chatId}">▶ Resume Auto.Sales</button>`}</div>
    ${active ? '' : `<form class="reply" data-reply="${chatId}"><input placeholder="Reply to buyer as owner…"><button class="primary">Send</button></form>`}`;
}

function scrollEnd(el, force) {
  const near = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
  if (force || near) el.scrollTop = el.scrollHeight;
}

async function loadBuyer(force = false) {
  if (!current) return;
  const { chat, messages } = await api(`/api/chats/${current}/messages`);
  const b = chat.buyer;
  $('#buyer-name').textContent = b.company || b.name;
  $('#buyer-sub').textContent = chat.typing ? 'typing…' : chat.status === 'handoff' ? `${b.name} · chat is with the owner` : `${b.name} · Auto.Sales is replying`;
  $('#buyer-avatar').textContent = initials(b.company || b.name);
  $('#buyer-avatar').style.background = colorFor(b.id);
  $('#btn-resume').classList.toggle('hidden', chat.status !== 'handoff');
  const el = $('#buyer-messages');
  el.innerHTML = (messages.length ? bubbles(messages, 'buyer') : '<div class="empty">Say hi as the buyer 👋</div>') + (chat.typing ? '<div class="typing-bubble"><span></span><span></span><span></span></div>' : '');
  scrollEnd(el, force);
  renderChips(chat.stage);
}

const CHIPS = {
  new: ['Hi', 'Need 20 boAt Airdopes 141 and 5 JBL Go 3, send price', 'airdopes', 'bhai 10 boat rockerz 450 chahiye, rate kya hai'],
  collecting: ['1', '2', '25', 'yes', 'waitlist'],
  awaiting_owner: ['ok thanks', 'make it 30'],
  quote_sent: ['yes go ahead', 'too costly, best price?', 'can you do 2% discount', 'talk to owner'],
  details: ['Sharma Electronics, GSTIN 27ABCDE1234F1Z5, Shop 4, MG Road, Pune 411001', 'no GST', 'yes'],
  ordered: ['order status?', 'thanks', 'need 10 Philips BT1232 trimmer'],
  expired: ['yes'], closed: ['Hi'],
};
function renderChips(stage) {
  $('#chips').innerHTML = (CHIPS[stage] || CHIPS.new).map((c) => `<button type="button">${esc(c)}</button>`).join('');
}
$('#chips').addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') { $('#buyer-input').value = e.target.textContent; $('#buyer-input').focus(); } });

$('#buyer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!current) return toast('Pick or create a buyer chat first');
  const input = $('#buyer-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const asOwner = $('#buyer-as').value === 'owner';
  try { await api(`/api/chats/${current}/${asOwner ? 'owner-reply' : 'messages'}`, { method: 'POST', body: { text } }); }
  catch (err) { toast(err.message); input.value = text; }
  loadBuyer(true);
});

$('#btn-resume').addEventListener('click', async () => { await api(`/api/chats/${current}/resume`, { method: 'POST' }); refresh(); });

// ---------- owner chat ----------
async function loadOwner(force = false) {
  const list = await api('/api/owner/messages');
  const el = $('#owner-messages');
  el.innerHTML = bubbles(list, 'owner');
  for (const node of el.querySelectorAll('[data-approval]')) renderCard(node, Number(node.dataset.approval));
  scrollEnd(el, force);
}

async function renderCard(node, id, refetch = false) {
  let d = cards.get(id);
  if (!d || refetch) { d = await api(`/api/approvals/${id}`); cards.set(id, d); }
  const { approval: a, quote: q, buyer } = d;
  const p = q.priced;
  const pending = a.status === 'pending';
  const status = `<span class="status ${a.status}">${a.status === 'approved' ? 'approved & sent' : a.status}</span>`;
  const rows = p.lines.map((l) => {
    const last = d.lastPrices[l.sku];
    return `<tr><td>${esc(l.name)}<div class="hintline">list ${rs(l.listUnit)}${l.slabPct ? ` · bulk −${l.slabPct}%` : ''}${last ? ` · last approved for this buyer ${rs(last.unit)} (${esc(last.at)})` : ''}</div>${l.belowFloor ? '<div class="warnline">⚠ below cost + minimum margin</div>' : ''}</td>
      <td class="num">${l.qty}</td>
      <td class="num">${pending ? `<input class="price" data-sku="${l.sku}" value="${(l.unit / 100).toFixed(2).replace(/\.00$/, '')}">` : rs(l.unit)}</td>
      <td class="num">${rs(l.amount)}</td></tr>`;
  }).join('');
  node.querySelector('.card-body').innerHTML = `
    <h4>${esc(q.number)} · ${esc(buyer.company || buyer.name)} ${status}${a.kind === 'counter' ? ' <span class="status">counter-offer</span>' : ''}</h4>
    ${d.ask ? `<div class="hintline">Buyer asked for: ${esc(d.ask)}${d.previousTotal ? ` · previous total ${rs(d.previousTotal)}` : ''}</div>` : ''}
    ${q.changed_note && pending ? `<div class="note">⚠️ ${esc(q.changed_note)}</div>` : ''}
    <table><tr><th>Item</th><th class="num">Qty</th><th class="num">Rate (excl. GST)</th><th class="num">Amount</th></tr>${rows}</table>
    <div class="totals">
      <span>Subtotal</span><span>${rs(p.subtotal)}</span>
      ${pending ? `<span>Extra discount % <input class="price" data-extra value="${p.extraDiscountPct}"></span><span>${p.discount ? '−' + rs(p.discount) : '—'}</span>` : p.discount ? `<span>Extra discount ${p.extraDiscountPct}%</span><span>−${rs(p.discount)}</span>` : ''}
      <span>${esc(p.gstLabel)}</span><span>${rs(p.gst)}</span>
      ${p.roundOff ? `<span>Round off</span><span>${rs(p.roundOff)}</span>` : ''}
      <span class="grand">Total</span><span class="grand">${rs(p.total)}</span>
    </div>
    <a href="/quotes/${q.id}.pdf" target="_blank" class="hintline">Preview PDF</a>
    ${pending ? `<div class="actions"><button class="approve" data-act="approve">✔ Approve & send</button><button data-act="edit">Apply edits</button><button class="reject" data-act="reject">✕ Reject</button><button data-open="${d.chatId}">Open chat</button></div>
      <div class="hintline">Change a rate or the discount, then <b>Apply edits</b> to re-price before approving.</div>` : ''}`;
  node.querySelector('.card-body').dataset.dirty = '';
}

$('#owner-messages').addEventListener('input', (e) => {
  const body = e.target.closest('.card-body');
  if (body && e.target.matches('input.price')) body.dataset.dirty = '1';
});

$('#owner-messages').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.open) return openChat(Number(btn.dataset.open));
  if (btn.dataset.resume) { await api(`/api/chats/${btn.dataset.resume}/resume`, { method: 'POST' }); return refresh(); }
  if (btn.hasAttribute('data-inv')) return openInventory();
  const card = btn.closest('[data-approval]');
  if (!card) return;
  const id = Number(card.dataset.approval);
  const body = card.querySelector('.card-body');
  try {
    if (btn.dataset.act === 'approve') {
      if (body.dataset.dirty) return toast('You changed a price. Click "Apply edits" first so you can see the new total before approving.');
      btn.disabled = true;
      const r = await api(`/api/approvals/${id}/approve`, { method: 'POST' });
      if (!r.sent) toast(r.changed);
    } else if (btn.dataset.act === 'edit') {
      const lines = [...card.querySelectorAll('input.price[data-sku]')].map((i) => ({ sku: i.dataset.sku, unitPrice: i.value.trim() }));
      const extra = card.querySelector('input[data-extra]')?.value.trim();
      await api(`/api/approvals/${id}/edit`, { method: 'POST', body: { lines, extraDiscountPct: extra === '' ? 0 : extra } });
    } else if (btn.dataset.act === 'reject') {
      const reason = prompt('Reason (optional, saved to your notes):', '');
      if (reason === null) return;
      await api(`/api/approvals/${id}/reject`, { method: 'POST', body: { reason } });
    }
  } catch (err) { toast(err.message); btn.disabled = false; }
  await renderCard(card, id, true);
  refresh();
});

$('#owner-messages').addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-reply]');
  if (!f) return;
  e.preventDefault();
  const input = f.querySelector('input');
  if (!input.value.trim()) return;
  await api(`/api/chats/${f.dataset.reply}/owner-reply`, { method: 'POST', body: { text: input.value.trim() } });
  input.value = '';
  refresh();
});

$('#owner-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#owner-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await api('/api/owner/messages', { method: 'POST', body: { text } });
  loadOwner(true);
});

// ---------- inventory ----------
async function openInventory() {
  const d = await api('/api/inventory');
  const rows = d.items.map((i) => `<tr class="${i.available === 0 ? 'zero' : i.available <= (i.reorderLevel ?? -1) ? 'low' : ''}">
    <td>${esc(i.sku)}</td><td>${esc(i.name)}</td><td>${esc(i.category)}</td>
    <td class="num">${i.stock}</td><td class="num reserved">${i.reserved || ''}</td><td class="num avail">${i.available}</td>
    <td class="num">${i.price ? rs(Math.round(i.price.priceExGst * 100)) : '<i>no price</i>'}</td><td>${esc(i.status)}</td></tr>`).join('');
  const so = (id) => `SO-${String(id).padStart(4, '0')}`;
  const items = (o) => o.lines.map((l) => `${esc(l.name)} × ${l.qty}`).join('<br>');
  const orders = d.reservedOrders.length ? d.reservedOrders.map((o) => `<tr><td>${so(o.id)}</td><td>${esc(o.company || o.name)}</td><td>${items(o)}</td>
      <td><span class="pill setup">Reserved</span></td>
      <td class="inv-actions"><button class="primary" data-sold="${o.id}">Mark sold</button> <button class="ghost-btn" data-cancel="${o.id}">Cancel</button></td></tr>`).join('')
    : '<tr><td colspan="5">No reserved orders.</td></tr>';
  const sold = d.recentSold.length ? d.recentSold.map((o) => `<tr><td>${so(o.id)}</td><td>${esc(o.company || o.name)}</td><td>${items(o)}</td><td><span class="pill connected">Sold · in Stock List</span></td><td></td></tr>`).join('') : '';
  const wl = d.waitlist.length ? d.waitlist.map((w) => `<tr><td>${esc(w.company || w.name)}</td><td>${esc(w.sku)}</td><td class="num">${w.qty}</td></tr>`).join('') : '<tr><td colspan="3">Empty</td></tr>';
  $('#inv-body').innerHTML = `
    ${d.stale ? `<div class="note">⚠️ Could not re-read a file just now (${esc(d.errors.join('; '))}). Showing the last good copy.</div>` : ''}
    <div class="inv-section"><h4>Reserved for buyers (deal closed)</h4>
      <p class="hintline">Stock is reserved only when a deal closes. <b>Mark sold</b> adds the quantity to the <b>Sales</b> column of your Stock List (a backup is saved first; nothing else in the file changes). Your Price List is never touched. <b>Cancel</b> frees the stock without changing any file.</p>
      <table class="inv"><tr><th>Order</th><th>Buyer</th><th>Items</th><th>Status</th><th></th></tr>${orders}${sold}</table></div>
    <div class="inv-section"><h4>Waitlist</h4><table class="inv"><tr><th>Buyer</th><th>SKU</th><th class="num">Qty</th></tr>${wl}</table></div>
    <div class="inv-section"><h4>Products</h4>
      <table class="inv"><tr><th>SKU</th><th>Product</th><th>Category</th><th class="num">In Stock List</th><th class="num">Reserved</th><th class="num">Available</th><th class="num">Rate excl. GST</th><th>Status</th></tr>${rows}</table></div>`;
  if (!$('#dlg-inv').open) $('#dlg-inv').showModal();
}
$('#btn-inventory').addEventListener('click', openInventory);
$('#inv-close').addEventListener('click', () => $('#dlg-inv').close());
$('#inv-body').addEventListener('click', async (e) => {
  const sold = e.target.closest('[data-sold]');
  const cancel = e.target.closest('[data-cancel]');
  if (!sold && !cancel) return;
  const btn = sold || cancel;
  btn.disabled = true;
  try {
    if (sold) {
      if (!confirm('Record this order as sold? Auto.Sales will add the quantities to the Sales column of your Stock List (a backup is saved first).')) { btn.disabled = false; return; }
      const r = await api(`/api/orders/${sold.dataset.sold}/sold`, { method: 'POST' });
      toast(`Stock List updated:\n${r.changes.map((c) => `${c.sku}: Sales ${c.from} → ${c.to} (cell ${c.cell})`).join('\n')}\n\nBackup: ${r.backup}`);
    } else {
      const reason = prompt('Cancel this reservation? The stock becomes available again. No file is changed.\nReason (optional):', '');
      if (reason === null) { btn.disabled = false; return; }
      await api(`/api/orders/${cancel.dataset.cancel}/cancel`, { method: 'POST', body: { reason } });
    }
  } catch (err) { toast(err.message); }
  openInventory();
});

// ---------- new buyer / reset ----------
$('#btn-new').addEventListener('click', () => { $('#new-form').reset(); $('#dlg-new').showModal(); });
$('#dlg-new').addEventListener('close', async () => {
  if ($('#dlg-new').returnValue !== 'ok') return;
  const f = new FormData($('#new-form'));
  const { id } = await api('/api/chats', { method: 'POST', body: { name: f.get('name'), company: f.get('company') } });
  openChat(id);
});
$('#btn-reset').addEventListener('click', async () => {
  if (!confirm('Delete all chats, quotes, orders and waitlist entries and start the demo fresh? Your Excel files are not touched.')) return;
  await api('/api/reset', { method: 'POST' });
  current = null; cards.clear();
  $('#buyer-messages').innerHTML = '<div class="empty">Pick a buyer on the left, or create one with ＋</div>';
  refresh();
});

// ---------- mobile tabs ----------
function show(pane) {
  $('.app').dataset.show = pane;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.pane === pane));
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.pane)));

// ---------- live updates ----------
let timer = null;
function refresh() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try {
      await loadChats();
      await Promise.all([loadBuyer(), loadOwner(), loadStatus()]);
      if ($('#dlg-inv').open) openInventory();
    } catch (e) { console.warn(e); }
  }, 120);
}
const es = new EventSource('/api/events');
es.onmessage = (e) => {
  const ev = JSON.parse(e.data);
  if (ev.type === 'quote') { for (const [id, d] of cards) if (d.quote.id === ev.quoteId) cards.delete(id); }
  if (ev.type === 'reset') cards.clear();
  refresh();
};

(async () => {
  await loadStatus();
  await loadChats();
  await loadOwner(true);
  const saved = Number(localStorage.getItem('chat'));
  if (saved && chats.some((c) => c.id === saved)) openChat(saved);
  else if (chats[0]) openChat(chats.at(-1).id);
  show('list');
})();
