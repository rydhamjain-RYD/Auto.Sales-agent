// Email (SMTP): copy of every new order (with the quotation PDF), hand-offs and
// reminders to the owner's inbox. Works with Gmail (app password), Zoho, Outlook…
import nodemailer from 'nodemailer';
import { env } from './env.js';
import { getMessage, get } from '../db.js';
import { rules } from '../config.js';
import { quotePdfBuffer } from '../quotes/pdf.js';
import { qNo, oNo } from '../flow/texts.js';

let transport = null, lastError = null, lastOk = null;
const ready = () => ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'OWNER_EMAIL'].every((k) => env(k));

function tp() {
  transport ??= nodemailer.createTransport({
    host: env('SMTP_HOST'), port: Number(env('SMTP_PORT') || 587), secure: Number(env('SMTP_PORT')) === 465,
    auth: { user: env('SMTP_USER'), pass: env('SMTP_PASS') },
  });
  return transport;
}

async function mail(subject, text, attachments = []) {
  if (!ready()) return;
  try {
    await tp().sendMail({ from: `"Auto.Sales" <${env('SMTP_USER')}>`, to: env('OWNER_EMAIL'), subject, text: text.replace(/\*/g, ''), attachments });
    lastError = null; lastOk = Date.now();
  } catch (e) { lastError = e.message; throw e; }
}

export const email = {
  id: 'email', name: 'Email to owner (SMTP)', category: 'Owner alerts',
  desc: 'Emails you each new order with the quotation PDF attached, plus hand-offs and reminders.',
  fields: [
    { key: 'SMTP_HOST', label: 'SMTP server', placeholder: 'smtp.gmail.com' },
    { key: 'SMTP_PORT', label: 'Port', placeholder: '587' },
    { key: 'SMTP_USER', label: 'Email login', placeholder: 'you@gmail.com' },
    { key: 'SMTP_PASS', label: 'Password / app password', secret: true },
    { key: 'OWNER_EMAIL', label: 'Send alerts to', placeholder: 'owner@yourfirm.com' },
  ],
  help: [
    'Gmail: turn on 2-Step Verification, then create an App Password at myaccount.google.com/apppasswords.',
    'Server smtp.gmail.com, port 587, your Gmail address, and the 16-letter app password.',
  ],
  status() {
    if (!ready()) return { state: 'setup', detail: 'Needs SMTP server, login, password and the address to send to' };
    if (lastError) return { state: 'error', detail: lastError };
    return { state: 'connected', detail: `Alerts go to ${env('OWNER_EMAIL')}` };
  },
  start() { transport = null; lastError = null; },
  async onEvent(ev) {
    if (!ready()) return;
    if (ev.type === 'order') {
      const o = get('SELECT * FROM orders WHERE id = ?', ev.orderId);
      const m = get(`SELECT body FROM messages WHERE channel = 'owner' AND body LIKE ? ORDER BY id DESC LIMIT 1`, `%${oNo(o.id)}%`);
      const pdf = await quotePdfBuffer(o.quote_id);
      await mail(`🎉 New order ${oNo(o.id)} — ${rules().business.name}`, m?.body || `New order ${oNo(o.id)}`, [{ filename: `${qNo(o.quote_id)}.pdf`, content: pdf }]);
    }
    if (ev.type === 'message' && ev.channel === 'owner' && ev.sender === 'agent') {
      const m = getMessage(ev.id);
      if (m.meta?.kind === 'handoff' || /^⏰/.test(m.body)) await mail(m.meta?.kind === 'handoff' ? 'Auto.Sales: a buyer needs you' : 'Auto.Sales: reminder', m.body);
    }
  },
  async test() {
    if (!ready()) throw new Error('Fill in all the email fields first');
    transport = null;
    await mail('Auto.Sales test email', 'Email alerts are connected. New orders, hand-offs and reminders will arrive here.');
    return `Test email sent to ${env('OWNER_EMAIL')}`;
  },
};
