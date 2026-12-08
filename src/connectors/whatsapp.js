// WhatsApp Business Cloud API: real buyers on WhatsApp talk to the same agent.
// Incoming messages arrive at /webhooks/whatsapp; Auto.Sales replies (and owner
// replies typed in the app) are sent back to the buyer's WhatsApp, quotations as PDF.
import crypto from 'node:crypto';
import { env } from './env.js';
import { get, getChat, getMessage, getBuyer, createBuyerChat, audit } from '../db.js';
import { handleBuyerMessage } from '../flow/conversation.js';
import { quotePdfBuffer } from '../quotes/pdf.js';
import { qNo } from '../flow/texts.js';

let lastError = null, lastInbound = null;
const ver = () => env('WHATSAPP_API_VERSION') || 'v23.0';
const ready = () => env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_NUMBER_ID') && env('WHATSAPP_VERIFY_TOKEN') && env('WHATSAPP_APP_SECRET');
const graph = (path) => `https://graph.facebook.com/${ver()}/${path}`;

async function g(path, body, isForm = false) {
  const res = await fetch(graph(path), {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}`, ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error?.message || `WhatsApp error ${res.status}`);
  return j;
}

const sendText = (to, text) => g(`${env('WHATSAPP_PHONE_NUMBER_ID')}/messages`, { messaging_product: 'whatsapp', to, type: 'text', text: { body: text.slice(0, 4096), preview_url: true } });

async function sendPdf(to, quoteId) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append('file', new Blob([await quotePdfBuffer(quoteId)], { type: 'application/pdf' }), `${qNo(quoteId)}.pdf`);
  const media = await g(`${env('WHATSAPP_PHONE_NUMBER_ID')}/media`, form, true);
  return g(`${env('WHATSAPP_PHONE_NUMBER_ID')}/messages`, { messaging_product: 'whatsapp', to, type: 'document', document: { id: media.id, filename: `${qNo(quoteId)}.pdf` } });
}

export function verifySignature(rawBody, header) {
  if (!rawBody || !header) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', env('WHATSAPP_APP_SECRET')).update(rawBody).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function chatFor(waId, profileName) {
  const b = get('SELECT * FROM buyers WHERE wa_id = ?', waId);
  if (b) return get('SELECT id FROM chats WHERE buyer_id = ? ORDER BY id DESC', b.id).id;
  return createBuyerChat({ name: profileName || `+${waId}`, phone: `+${waId}`, waId, source: 'whatsapp' });
}

export function handleWebhook(body) {
  for (const entry of body?.entry || []) for (const ch of entry.changes || []) {
    const v = ch.value || {};
    const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
    for (const m of v.messages || []) {
      const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title
        || (m.type !== 'text' ? `[${m.type} message]` : '');
      if (!text) continue;
      lastInbound = Date.now();
      handleBuyerMessage(chatFor(m.from, names[m.from]), text);
    }
  }
}

export const whatsapp = {
  id: 'whatsapp', name: 'WhatsApp Business (real buyers)', category: 'Buyer channels',
  desc: 'Buyers message your WhatsApp Business number and Auto.Sales replies there, with quotation PDFs. Chats also appear in this app.',
  fields: [
    { key: 'WHATSAPP_TOKEN', label: 'Access token', secret: true },
    { key: 'WHATSAPP_PHONE_NUMBER_ID', label: 'Phone number ID' },
    { key: 'WHATSAPP_APP_SECRET', label: 'App secret', secret: true },
    { key: 'WHATSAPP_VERIFY_TOKEN', label: 'Webhook verify token (make one up)', placeholder: 'any-long-random-text' },
  ],
  help: [
    'developers.facebook.com → Create app (Business) → add the WhatsApp product. Note the Phone number ID and create a permanent access token (System User).',
    'App settings → Basic → App secret.',
    'This PC must be reachable from the internet for incoming messages: run a tunnel such as "cloudflared tunnel --url http://localhost:3000" and copy the https address.',
    'WhatsApp → Configuration → Webhook: Callback URL = <your https address>/webhooks/whatsapp, Verify token = the one you typed here. Subscribe to "messages".',
    'Free-form replies work within 24 hours of the buyer\'s last message; later follow-ups need approved templates (not sent automatically).',
  ],
  status() {
    if (!ready()) return { state: 'setup', detail: 'Needs access token, phone number ID, app secret and a verify token' };
    if (lastError) return { state: 'error', detail: lastError };
    return { state: 'connected', detail: lastInbound ? 'Receiving buyer messages' : 'Keys OK. Waiting for the first message (check the webhook URL)' };
  },
  start() { lastError = null; },
  mount(app) {
    app.get('/webhooks/whatsapp', (req, res) => {
      if (req.query['hub.mode'] === 'subscribe' && env('WHATSAPP_VERIFY_TOKEN') && req.query['hub.verify_token'] === env('WHATSAPP_VERIFY_TOKEN')) return res.send(req.query['hub.challenge']);
      res.sendStatus(403);
    });
    app.post('/webhooks/whatsapp', (req, res) => {
      if (!ready()) return res.sendStatus(404);
      if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
      res.sendStatus(200); // answer Meta fast, then process
      try { handleWebhook(req.body); } catch (e) { lastError = e.message; }
    });
  },
  async onEvent(ev) {
    if (ev.type !== 'message' || ev.channel !== 'buyer' || !['agent', 'owner'].includes(ev.sender) || !ready()) return;
    const chat = getChat(ev.chatId);
    if (chat?.source !== 'whatsapp') return;
    const to = getBuyer(chat.buyer_id).wa_id;
    const m = getMessage(ev.id);
    try {
      await sendText(to, m.sender === 'owner' ? `Owner: ${m.body}` : m.body);
      if (m.kind === 'quote') await sendPdf(to, m.meta.quoteId);
      lastError = null;
    } catch (e) {
      lastError = e.message;
      audit('system', 'whatsapp_send_failed', { chatId: chat.id, error: e.message });
    }
  },
  async test() {
    if (!ready()) throw new Error('Fill in all WhatsApp fields first');
    const j = await g(env('WHATSAPP_PHONE_NUMBER_ID'));
    lastError = null;
    return `Connected to ${j.display_phone_number || 'your number'}${j.verified_name ? ` (${j.verified_name})` : ''}`;
  },
};
