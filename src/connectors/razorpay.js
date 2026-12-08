// Razorpay payment links: after an order is confirmed, the buyer gets a secure
// link to pay the exact order total (UPI, cards, net banking).
import { env } from './env.js';
import { get, addMessage, getChat, getBuyer, audit } from '../db.js';
import { skillOn } from '../skills.js';
import { rules } from '../config.js';
import { oNo } from '../flow/texts.js';
import { fmt } from '../pricing.js';
import { L } from '../flow/texts.js';

let lastError = null;
const ready = () => env('RAZORPAY_KEY_ID') && env('RAZORPAY_KEY_SECRET');
const auth = () => 'Basic ' + Buffer.from(`${env('RAZORPAY_KEY_ID')}:${env('RAZORPAY_KEY_SECRET')}`).toString('base64');

async function rz(method, path, body) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method, headers: { Authorization: auth(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error?.description || `Razorpay error ${res.status}`);
  return j;
}

export async function createPaymentLink(orderId) {
  const o = get('SELECT * FROM orders WHERE id = ?', orderId);
  const totals = JSON.parse(o.totals);
  const buyer = getBuyer(o.buyer_id);
  const link = await rz('POST', '/payment_links', {
    amount: totals.total, currency: 'INR', accept_partial: false,
    description: `${rules().business.name} — order ${oNo(o.id)}`,
    reference_id: `${oNo(o.id)}-${o.created_at}`,
    customer: { name: (buyer.company || buyer.name || '').slice(0, 50) },
    notify: { sms: false, email: false }, reminder_enable: false,
    notes: { order: oNo(o.id) },
  });
  return { url: link.short_url, id: link.id, amount: totals.total };
}

export const razorpay = {
  id: 'razorpay', name: 'Razorpay payment links', category: 'Payments',
  desc: 'Sends the buyer a payment link for the exact order total right after the order is confirmed.',
  fields: [
    { key: 'RAZORPAY_KEY_ID', label: 'Key ID', placeholder: 'rzp_test_…' },
    { key: 'RAZORPAY_KEY_SECRET', label: 'Key secret', secret: true },
  ],
  help: [
    'Razorpay Dashboard → Account & Settings → API Keys → Generate key.',
    'Start with Test Mode keys (rzp_test_…) to try it without real money, then switch to Live keys.',
    'Payments are tracked in your Razorpay dashboard.',
  ],
  status() {
    if (!ready()) return { state: 'setup', detail: 'Needs Razorpay Key ID and secret' };
    if (!skillOn('payment_link')) return { state: 'off', detail: 'Skill "Payment link" is switched off' };
    if (lastError) return { state: 'error', detail: lastError };
    return { state: 'connected', detail: env('RAZORPAY_KEY_ID').startsWith('rzp_test_') ? 'Test mode: links take no real money' : 'Live mode' };
  },
  start() { lastError = null; },
  async onEvent(ev) {
    if (ev.type !== 'order' || !ready() || !skillOn('payment_link')) return;
    try {
      const l = await createPaymentLink(ev.orderId);
      const lang = getChat(ev.chatId).state.language;
      addMessage({ chatId: ev.chatId, channel: 'buyer', sender: 'agent', body: L(lang,
        `💳 Pay ${fmt(l.amount)} securely for order ${oNo(ev.orderId)} (UPI, cards, net banking):\n${l.url}`,
        `💳 Order ${oNo(ev.orderId)} ke ${fmt(l.amount)} yahan securely pay kijiye (UPI, card, net banking):\n${l.url}`) });
      audit('agent', 'payment_link', { orderId: ev.orderId, linkId: l.id });
      lastError = null;
    } catch (e) {
      lastError = e.message;
      addMessage({ channel: 'owner', sender: 'agent', body: `⚠️ Could not create a Razorpay link for ${oNo(ev.orderId)}: ${e.message}. Please send payment details to the buyer yourself.` });
    }
  },
  async test() {
    if (!ready()) throw new Error('Fill in the Key ID and secret first');
    await rz('GET', '/payment_links?count=1');
    lastError = null;
    return 'Razorpay keys work';
  },
};
