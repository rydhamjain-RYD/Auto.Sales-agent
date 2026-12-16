// Reply wording in English and Hinglish. Numbers are filled in by code.
import { fmt } from '../pricing.js';

export const L = (lang, en, hi) => (lang === 'hinglish' && hi ? hi : en);

export const qNo = (id) => `Q-${String(id).padStart(4, '0')}`;
export const oNo = (id) => `SO-${String(id).padStart(4, '0')}`;

export const when = (ms) => new Date(ms).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

export function quoteText(quote, lang, { counter = false } = {}) {
  const p = quote.priced;
  const lines = p.lines.map((l, i) => {
    const note = l.overridden ? ' (special price)' : l.slabPct ? ` (${l.slabPct}% bulk discount)` : '';
    return `${i + 1}. ${l.name}\n    ${l.qty} pcs × ${fmt(l.unit)} = ${fmt(l.amount)}${note}`;
  }).join('\n');
  const head = counter
    ? L(lang, '🎉 Good news! The owner approved a better price for you.', '🎉 Achhi khabar! Owner ne aapke liye better price approve kiya hai.')
    : L(lang, 'Here is your quotation 👇', 'Yeh rahi aapki quotation 👇');
  const rows = [
    head, '',
    `📄 *Quotation ${qNo(quote.id)}*`,
    lines, '',
    `Subtotal: ${fmt(p.subtotal)}`,
    p.discount ? `Extra discount (${p.extraDiscountPct}%): −${fmt(p.discount)}` : null,
    `${p.gstLabel}: ${fmt(p.gst)}`,
    p.roundOff ? `Round off: ${p.roundOff > 0 ? '+' : '−'}${fmt(Math.abs(p.roundOff))}` : null,
    `*Total: ${fmt(p.total)}*`,
    p.listTotal > p.subtotal - p.discount ? L(lang, `You save ${fmt(p.listTotal - (p.subtotal - p.discount))} (before GST)`, `Aapki bachat: ${fmt(p.listTotal - (p.subtotal - p.discount))} (GST se pehle)`) : null,
    '',
    L(lang, `Rates are per piece, excl. GST. Prices valid till ${when(quote.valid_until)}; stock is reserved for you once you confirm.`, `Rates per piece, GST alag. Prices ${when(quote.valid_until)} tak valid; confirm karte hi stock aapke liye reserve ho jayega.`),
    L(lang, 'Reply *YES* to confirm the order 👍', 'Order confirm karne ke liye *YES* bhejiye 👍'),
  ];
  return rows.filter((r) => r !== null).join('\n');
}
