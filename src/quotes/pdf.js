// Quotation PDF, generated on demand from the stored quote.
import PDFDocument from 'pdfkit';
import { PassThrough } from 'node:stream';
import { rules } from '../config.js';
import { getQuote } from '../flow/quotes.js';
import { getBuyer } from '../db.js';
import { fmt } from '../pricing.js';
import { qNo, when } from '../flow/texts.js';

export function quotePdf(quoteId, res) {
  const q = getQuote(quoteId);
  if (!q) throw new Error('Quote not found');
  const b = rules().business;
  const buyer = getBuyer(q.buyer_id);
  const p = q.priced;
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  doc.pipe(res);
  doc.fontSize(20).fillColor('#075E54').text(b.name);
  doc.fontSize(9).fillColor('#555').text([b.tagline, b.address, b.phone, b.gstin && `GSTIN: ${b.gstin}`].filter(Boolean).join('  |  '));
  doc.moveDown(1);
  doc.fontSize(14).fillColor('#000').text(`QUOTATION ${qNo(q.id)}`);
  doc.fontSize(9).fillColor('#333')
    .text(`Date: ${when(q.sent_at || q.created_at)}`)
    .text(`Valid till: ${q.valid_until ? when(q.valid_until) : 'on approval'}`)
    .text(`To: ${buyer.company || buyer.name}${buyer.gstin ? `  (GSTIN ${buyer.gstin})` : ''}`);
  if (!['sent', 'accepted', 'approved'].includes(q.status)) {
    doc.fillColor('#c00').text(`Status: ${q.status.replace('_', ' ').toUpperCase()} (not valid as an offer)`);
  }
  doc.moveDown(1);

  const x = [48, 72, 300, 350, 430, 500];
  const head = ['#', 'Item', 'Qty', 'Rate', 'Disc.', 'Amount'];
  const w = (i) => (x[i + 1] || 547) - x[i] - 4;
  let y = doc.y;
  doc.rect(48, y - 4, 499, 18).fill('#DCF8C6');
  doc.fillColor('#000').fontSize(9);
  head.forEach((h, i) => doc.text(h, x[i], y, { width: w(i), align: i >= 2 ? 'right' : 'left' }));
  y += 20;
  p.lines.forEach((l, n) => {
    const cells = [String(n + 1), l.name, String(l.qty), fmt(l.unit), l.overridden ? 'special' : l.slabPct ? `${l.slabPct}%` : '-', fmt(l.amount)];
    const h = doc.heightOfString(l.name, { width: w(1) });
    cells.forEach((c, i) => doc.text(c, x[i], y, { width: w(i), align: i >= 2 ? 'right' : 'left' }));
    y += Math.max(h, 12) + 6;
    doc.moveTo(48, y - 3).lineTo(547, y - 3).strokeColor('#eeeeee').stroke();
  });
  y += 6;
  const row = (label, val, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9)
      .text(label, 300, y, { width: 150, align: 'right' }).text(val, 450, y, { width: 97, align: 'right' });
    y += bold ? 18 : 14;
  };
  row('Subtotal', fmt(p.subtotal));
  if (p.discount) row(`Extra discount (${p.extraDiscountPct}%)`, `-${fmt(p.discount)}`);
  row(p.gstLabel, fmt(p.gst));
  if (p.roundOff) row('Round off', `${p.roundOff > 0 ? '+' : '-'}${fmt(Math.abs(p.roundOff))}`);
  row('Total', fmt(p.total), true);
  doc.font('Helvetica').fontSize(8).fillColor('#666')
    .text('Rates are per piece, excluding GST. Prices are valid until the date above. Stock is subject to availability and is reserved when the order is confirmed. Prepared by Auto.Sales and approved by the owner.', 48, y + 20, { width: 499 });
  doc.end();
}

// Same PDF as a Buffer (for email attachments and WhatsApp uploads).
export function quotePdfBuffer(quoteId) {
  return new Promise((resolve, reject) => {
    const out = new PassThrough();
    const chunks = [];
    out.on('data', (c) => chunks.push(c));
    out.on('end', () => resolve(Buffer.concat(chunks)));
    out.on('error', reject);
    try { quotePdf(quoteId, out); } catch (e) { reject(e); }
  });
}
