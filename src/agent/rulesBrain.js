// Built-in rule-based reader. Used when no Gemini key is set, when Gemini's
// free quota runs out, or when Gemini fails. Handles clear B2B messages in
// English and Hinglish.
import { matchProduct, normText } from '../catalog/match.js';

const has = (re, t) => re.test(t);
const UNIT = '(?:pcs|pc|pieces|piece|units|unit|nos|no|qty|quantity|sets|set|boxes|box|x)';
const HINGLISH = /\b(hai|hain|chahiye|chaiye|kya|bhai|kitne|kitna|karo|kar|nahi|nahin|haan|kam|mujhe|hume|humein|hamein|bhejo|dedo|de do|wala|wali|kaise|aap|ji)\b/;

// Numbers that appear in product names (141, 450, 3 …) — these are not quantities.
let modelCache = { key: null, set: null };
function modelNumbers(items) {
  const key = items.length + ':' + (items[0]?.name || '');
  if (modelCache.key === key) return modelCache.set;
  const set = new Set();
  for (const i of items) for (const t of normText(i.name).split(' ')) if (/^\d+$/.test(t)) set.add(t);
  modelCache = { key, set };
  return set;
}

export function understandRules(text, ctx) {
  const raw = String(text || '');
  const t = normText(raw);
  const pending = ctx.pending || null;
  const out = {
    intents: [], items: [], quantity: null, choice: null, bargain: null,
    details: {}, language: HINGLISH.test(t) ? 'hinglish' : 'en', confidence: 0.85, answer: null, source: 'rules',
  };
  const add = (i) => { if (!out.intents.includes(i)) out.intents.push(i); };

  if (has(/^(hi+|hello+|hey+|namaste|namaskar|good (morning|afternoon|evening)|hlo)\b/, t)) add('greeting');
  if (has(/\b(owner|human|real person|call me|manager|talk to (someone|a person|you)|baat kar|baat karni|phone kar)\b/, t)) add('handoff');
  if (has(/\b(order status|where is my order|dispatch(ed)?|delivery status|kab tak|when will .* deliver)\b/, t)) add('status');
  if (has(/\b(discount|best price|last price|best rate|final price|lowest|reduce|less|kam karo|kam kar|thoda kam|too (costly|high|expensive)|mehenga|mehnga|negotiat|better price|better rate|can you do|kar do)\b/, t)) add('bargain');
  if (has(/\b(waitlist|wait list|notify me|inform me|rest later|baaki baad)\b/, t)) add('waitlist');
  if (has(/^(yes|yeah|yep|yup|ok|okay|okk|haan|han|ha|ji|ji haan|done|confirm|confirmed|go ahead|proceed|book|book it|deal|chalega|theek hai|thik hai|sure|accept|accepted|fine|perfect)\b/, t)
      || has(/\b(go ahead|confirm (the )?order|place (the )?order|i accept|we accept|book (the )?order|order confirm)\b/, t)) add('confirm');
  if (has(/^(no|nope|nah|nahi|nahin|cancel|not now|later|leave it|rehne do|not interested)\b/, t)) add('decline');
  if (has(/\b(price|prices|rate|rates|quote|quotation|cost|kitne ka|kya rate|pricing)\b/, t)) add('price');
  if (has(/^(thanks|thank you|thx|dhanyavad|shukriya)\b/, t)) add('thanks');

  // GSTIN
  const gst = raw.toUpperCase().match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/);
  if (gst) { out.details.gstin = gst[0]; add('details'); }

  // Bargain numbers
  if (out.intents.includes('bargain')) {
    const pct = t.match(/(\d+(?:\.\d+)?)\s*%/);
    const total = t.match(/\btotal\s*(?:rs\s*)?(\d[\d,]*)/);
    const unit = t.match(/(?:rs|@|at|do|for|in)\s*(\d[\d,]*)\b(?!\s*%)/) || t.match(/\b(\d[\d,]*)\s*(?:per|each|\/|rs|rupees|ka|me|mein)\b/);
    out.bargain = {
      discountPct: pct ? Number(pct[1]) : null,
      targetTotal: total ? Number(total[1].replace(/,/g, '')) : null,
      targetUnitPrice: !pct && !total && unit ? Number(unit[1].replace(/,/g, '')) : null,
    };
    return out; // numbers in a bargain message are prices, not quantities
  }

  // Answering a "which one?" question
  if (pending?.type === 'choose') {
    const m = t.match(/^(?:option\s*)?(\d)(?:st|nd|rd|th)?$/) || t.match(/^(first|second|third|fourth)\b/);
    if (m) {
      const words = { first: 1, second: 2, third: 3, fourth: 4 };
      out.choice = Number(m[1]) || words[m[1]];
      add('choose');
      return out;
    }
    const opts = pending.options || [];
    const pick = matchProduct(raw, opts);
    if (pick.best) { out.choice = opts.findIndex((o) => o.sku === pick.best.sku) + 1; add('choose'); }
  }

  // Delivery / billing details
  if (pending?.type === 'details') {
    const company = raw.match(/(?:m\/s\.?|company|firm|business name|company name|firm name)\s*[:\-]?\s*([^\n,]+)/i);
    if (company) out.details.company = company[1].trim();
    const name = raw.match(/(?:my name is|name\s*[:\-]|i am|this is)\s*([A-Za-z][A-Za-z .]{1,40})/i);
    if (name) out.details.name = name[1].trim();
    if (/\b(address|road|rd|street|st|nagar|colony|sector|floor|plot|near|lane|marg|chowk|market|pin|pincode|\d{6})\b/i.test(raw)) {
      out.details.address = raw.replace(gst ? gst[0] : '', '').replace(/gstin?\s*(no\.?)?\s*[:\-]?/i, '')
        .replace(/(\s*,\s*)+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '').trim();
    }
    if ((out.intents.includes('confirm')) && pending.lastAddress) out.details.sameAsLast = true;
    if (Object.keys(out.details).length) { add('details'); return out; }
  }

  // Products and quantities, possibly several in one message
  const segments = raw.split(/\n|,|;|\+|&|\band\b|\baur\b/i).map((s) => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const s = normText(seg);
    let qty = null;
    let rest = s;
    const withUnit = s.match(new RegExp(`\\b(\\d[\\d,]*)\\s*${UNIT}\\b`)) || s.match(new RegExp(`\\b${UNIT}\\s*(\\d[\\d,]*)\\b`));
    if (withUnit) { qty = Number(withUnit[1].replace(/,/g, '')); rest = s.replace(withUnit[0], ' '); }
    else {
      // Tell quantities from model numbers: "10 boat airdopes 161", "5 jbl go 3"
      const nums = s.split(' ').filter((w) => /^\d[\d,]*$/.test(w));
      const models = modelNumbers(ctx.catalog);
      const nonModel = nums.filter((n) => !models.has(n));
      let pick = null;
      if (nonModel.length) pick = nonModel[0];
      else if (nums.length >= 2) pick = nums[0];
      else if (nums.length === 1) {
        const without = s.replace(new RegExp(`\\b${nums[0]}\\b`), ' ');
        const m1 = matchProduct(without, ctx.catalog);
        if (m1.best && !normText(m1.best.name).split(' ').includes(nums[0])) pick = nums[0];
      }
      if (pick) { qty = Number(pick.replace(/,/g, '')); rest = s.replace(new RegExp(`\\b${pick}\\b`), ' '); }
    }
    const m = matchProduct(rest, ctx.catalog);
    const strong = m.candidates.length && m.candidates[0].score >= 0.5;
    if (strong || (m.category && !out.intents.includes('confirm'))) {
      out.items.push({ query: rest.trim(), sku: m.best?.sku || null, quantity: qty });
    } else if (qty != null) {
      out.quantity = qty;
    }
  }
  // A bare number answers the quantity question
  if (!out.items.length && out.quantity == null) {
    const bare = t.match(/^(?:qty\s*)?(\d[\d,]*)\s*(?:pcs|pieces|units|nos)?$/);
    if (bare) out.quantity = Number(bare[1].replace(/,/g, ''));
  }
  if (out.items.length) add('enquiry');
  if (out.quantity != null) add('quantity');
  if (!out.intents.length) { out.intents.push('other'); out.confidence = 0.5; }
  return out;
}
