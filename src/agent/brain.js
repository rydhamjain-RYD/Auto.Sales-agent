// Auto.Sales "mind": reads a buyer message and returns structured understanding.
// Gemini (free key) when configured; built-in rules otherwise or on any failure.
// Gemini only UNDERSTANDS and words free-form answers. Stock, prices and totals
// always come from the live files and the pricing engine.
import { GoogleGenAI, Type } from '@google/genai';
import { config, rules } from '../config.js';
import { understandRules } from './rulesBrain.js';
import { shortlist } from '../catalog/match.js';

let client = null;
let clientKey = null;
export const aiStatus = { provider: config.geminiKey ? 'gemini' : 'rules', get model() { return config.geminiModel; }, lastError: null, lastErrorAt: null };

function gemini() {
  if (!config.geminiKey) return null;
  if (clientKey !== config.geminiKey) { client = new GoogleGenAI({ apiKey: config.geminiKey }); clientKey = config.geminiKey; }
  return client;
}

const INTENTS = ['greeting', 'enquiry', 'quantity', 'choose', 'price', 'confirm', 'decline', 'bargain',
  'waitlist', 'details', 'handoff', 'status', 'thanks', 'other'];

const S = (type, extra = {}) => ({ type, ...extra });
const schema = S(Type.OBJECT, {
  properties: {
    intents: S(Type.ARRAY, { items: S(Type.STRING, { enum: INTENTS }) }),
    items: S(Type.ARRAY, {
      items: S(Type.OBJECT, {
        properties: {
          query: S(Type.STRING, { description: 'the product as the buyer described it' }),
          sku: S(Type.STRING, { nullable: true, description: 'SKU from the candidate list only if you are sure; else null' }),
          quantity: S(Type.INTEGER, { nullable: true }),
        },
        required: ['query'],
      }),
    }),
    quantity: S(Type.INTEGER, { nullable: true, description: 'a quantity given without naming a product' }),
    choice: S(Type.INTEGER, { nullable: true, description: '1-based option number when answering a "which one" question' }),
    bargain: S(Type.OBJECT, {
      nullable: true,
      properties: {
        targetUnitPrice: S(Type.NUMBER, { nullable: true }),
        targetTotal: S(Type.NUMBER, { nullable: true }),
        discountPct: S(Type.NUMBER, { nullable: true }),
      },
    }),
    details: S(Type.OBJECT, {
      properties: {
        name: S(Type.STRING, { nullable: true }), company: S(Type.STRING, { nullable: true }),
        gstin: S(Type.STRING, { nullable: true }), address: S(Type.STRING, { nullable: true }),
        city: S(Type.STRING, { nullable: true }), sameAsLast: S(Type.BOOLEAN, { nullable: true }),
      },
    }),
    language: S(Type.STRING, { enum: ['en', 'hinglish'] }),
    confidence: S(Type.NUMBER),
    answer: S(Type.STRING, { nullable: true, description: 'only for intent "other": a short helpful reply' }),
  },
  required: ['intents', 'items', 'language', 'confidence'],
});

function systemPrompt() {
  const b = rules().business;
  return `You are the understanding module of "Auto.Sales", the WhatsApp sales agent of ${b.name} (${b.tagline || 'B2B wholesale'}).
Business buyers message to buy products in bulk. Read the buyer's latest message IN CONTEXT of the conversation and return JSON.

Rules:
- Extract EVERYTHING the message contains at once: every product (items[]), each quantity, bargain targets, GSTIN, company, address.
- items[].sku: choose from CANDIDATE PRODUCTS only when the buyer clearly means that exact product; if it could be several (e.g. "airdopes" = 141 or 161), leave sku null.
- Numbers inside product names (Airdopes 141, Rockerz 450, 20000mAh) are NOT quantities.
- If Auto.Sales asked "which one?" and the buyer answers by number or name, set choice (1-based) and intent "choose".
- If Auto.Sales asked for quantity and buyer gives only a number, set quantity and intent "quantity".
- "yes / ok / go ahead / haan / chalega" after a quotation or offer => "confirm". "no / cancel" => "decline".
- Asking for a lower price ("best rate?", "kam karo", "can you do 800", "5% off") => "bargain" with the target if any (prices in rupees).
- "talk to owner / call me / human" => "handoff".
- language: "hinglish" if the buyer writes Hindi or Hinglish, else "en".
- confidence: how sure you are of your reading (0-1). Use < 0.35 only if the message is unclear for a sales chat.
- TONE for answer: always respectful and warm, like a courteous sales person speaking to a valued customer. Use "please" and
  "thank you"; in Hinglish address the buyer as "aap" with "ji", never "tu/tum" or slang like "bhai". Never argue, blame,
  pressure, use sarcasm or make jokes at the customer's expense. If the buyer is rude or upset, stay calm, apologise for the
  trouble and offer help or the owner.
- answer: ONLY for intent "other" (general questions, small talk): 1-2 friendly sentences in the buyer's language.
  You know NOTHING about the business beyond the BUSINESS FACTS below. Never promise or claim delivery areas, delivery times,
  payment terms, warranties, policies, prices, stock or any number unless it is in BUSINESS FACTS. For anything else say the owner
  will confirm it, then steer back to their product requirement.

BUSINESS FACTS (the only things you may state):
${(b.facts || []).map((f) => `- ${f}`).join('\n') || '- (none yet)'}`;
}

function contextBlock(text, ctx, candidates) {
  const hist = (ctx.history || []).slice(-10).map((m) => `${m.sender === 'buyer' ? 'Buyer' : 'Auto.Sales'}: ${m.body}`).join('\n');
  const pend = ctx.pending ? JSON.stringify(ctx.pending) : 'none';
  const cands = candidates.map((c) => `${c.sku} | ${c.name} | ${c.category}`).join('\n');
  return `CONVERSATION SO FAR:\n${hist || '(new chat)'}\n\nWHAT AUTO.SALES IS WAITING FOR: ${pend}\nCURRENT ORDER ITEMS: ${JSON.stringify(ctx.items || [])}\nSTAGE: ${ctx.stage}\n\nCANDIDATE PRODUCTS (sku | name | category):\n${cands}\n\nBUYER'S LATEST MESSAGE:\n${text}`;
}

async function understandGemini(text, ctx) {
  const ai = gemini();
  const candidates = [...new Map([...(ctx.pending?.options || []), ...shortlist(text, ctx.catalog, 25)].map((c) => [c.sku, c])).values()];
  const res = await Promise.race([
    ai.models.generateContent({
      model: config.geminiModel,
      contents: contextBlock(text, ctx, candidates),
      config: { systemInstruction: systemPrompt(), responseMimeType: 'application/json', responseSchema: schema, temperature: 0.1 },
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Gemini timed out')), 20000)),
  ]);
  const j = JSON.parse(res.text);
  const valid = new Set(ctx.catalog.map((c) => c.sku));
  return {
    intents: (j.intents || []).filter((i) => INTENTS.includes(i)),
    items: (j.items || []).map((i) => ({ query: i.query || '', sku: valid.has(i.sku) ? i.sku : null, quantity: i.quantity > 0 ? i.quantity : null })),
    quantity: j.quantity > 0 ? j.quantity : null,
    choice: j.choice > 0 ? j.choice : null,
    bargain: j.bargain || null,
    details: Object.fromEntries(Object.entries(j.details || {}).filter(([, v]) => v != null && v !== '')),
    language: j.language === 'hinglish' ? 'hinglish' : 'en',
    confidence: typeof j.confidence === 'number' ? j.confidence : 0.8,
    answer: j.answer && !/\d/.test(j.answer) ? j.answer : null,
    source: 'gemini',
  };
}

export async function understand(text, ctx) {
  if (gemini()) {
    try {
      let u;
      try { u = await understandGemini(text, ctx); }
      catch (e) {
        if (!/503|UNAVAILABLE|high demand|timed out/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 1500)); // one retry for temporary overload
        u = await understandGemini(text, ctx);
      }
      aiStatus.provider = 'gemini';
      aiStatus.lastError = null;
      if (!u.intents.length) u.intents.push(u.items.length ? 'enquiry' : 'other');
      return u;
    } catch (e) {
      aiStatus.lastError = /429|quota|RESOURCE_EXHAUSTED/i.test(e.message) ? 'Gemini free limit reached, using built-in rules' : `Gemini error: ${e.message.slice(0, 160)}`;
      aiStatus.lastErrorAt = Date.now();
      console.warn('[ai]', aiStatus.lastError);
    }
  }
  return understandRules(text, ctx);
}
