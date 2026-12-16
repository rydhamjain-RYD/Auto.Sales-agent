// Auto.Sales skills: what the agent can do. "core" skills are the sales flow
// itself and are always on; the others can be switched on/off by the owner
// (saved in data/rules.json → skills).
import fs from 'node:fs';
import { config, rules } from './config.js';

export const SKILLS = [
  { id: 'understand_message', core: true, name: 'Understand messages', desc: 'Reads every buyer message (English, Hindi, Hinglish) and pulls out products, quantities, GSTIN, address and intent in one go.' },
  { id: 'decide_next_step', core: true, name: 'Decide next step', desc: 'Skips steps it already has answers for and asks only for what is missing.' },
  { id: 'search_products', core: true, name: 'Search products', desc: 'Fuzzy-matches buyer wording ("boat 141 earbuds") to your Stock List; asks "which one?" when unclear.' },
  { id: 'check_stock', core: true, name: 'Check live stock', desc: 'Closing Stock from your Stock List, minus units reserved for closed deals not yet marked sold.' },
  { id: 'calculate_quote', core: true, name: 'Calculate quote', desc: 'Price excl. GST → bulk slab → your edits → discount → GST → round off. Never done by the AI.' },
  { id: 'reserve_stock', core: true, name: 'Reserve on deal close', desc: 'Stock is reserved for a buyer only when the deal closes. Mark sold in Inventory writes the sale into the Stock List (Sales column). The Price List is never touched.' },
  { id: 'create_quote_pdf', core: true, name: 'Quotation PDF', desc: 'Builds the PDF quotation sent with every approved quote.' },
  { id: 'request_owner_approval', core: true, name: 'Owner approval', desc: 'Nothing binding reaches a buyer until you approve it (app, or Telegram when connected).' },
  { id: 'collect_buyer_details', core: true, name: 'Collect order details', desc: 'Asks for firm name, GSTIN and delivery address, then confirms the order.' },
  { id: 'handoff_to_owner', core: true, name: 'Hand off to owner', desc: '"Talk to owner" or an unclear message pauses Auto.Sales and alerts you.' },
  { id: 'negotiation', name: 'Negotiate', desc: 'Counter-offers within your steps and minimum margin, each approved by you. Off = every bargain goes straight to you.' },
  { id: 'alternatives', name: 'Suggest alternatives', desc: 'When an item is out of stock, offers similar in-stock items.' },
  { id: 'waitlist_alerts', name: 'Back-in-stock alerts', desc: 'Messages waitlisted buyers when stock comes back.' },
  { id: 'buyer_followups', name: 'Buyer follow-ups', desc: 'One polite reminder if a buyer goes quiet after a quote.' },
  { id: 'owner_reminders', name: 'Owner reminders', desc: 'Reminds you when a quote has waited too long for approval.' },
  { id: 'remember_buyer', name: 'Remember buyers', desc: 'Greets returning buyers and pre-fills their GSTIN and last delivery address.' },
  { id: 'faq_answers', name: 'Answer general questions', desc: 'Answers small talk and general questions using only the business facts you list; anything else → "owner will confirm".' },
  { id: 'payment_link', name: 'Payment link', desc: 'Sends a Razorpay payment link with the order confirmation (needs the Razorpay connector).' },
  { id: 'sales_register', name: 'Sales register', desc: 'Keeps data/exports/sales-register.xlsx updated with every confirmed order.' },
];

export function skillOn(id) {
  const s = SKILLS.find((x) => x.id === id);
  if (!s) return false;
  if (s.core) return true;
  return rules().skills?.[id] !== false; // on unless switched off
}

export function listSkills() {
  return SKILLS.map((s) => ({ ...s, on: skillOn(s.id) }));
}

export function setSkill(id, on) {
  const s = SKILLS.find((x) => x.id === id);
  if (!s || s.core) throw new Error('This skill cannot be switched off');
  const r = JSON.parse(fs.readFileSync(config.rulesFile, 'utf8'));
  r.skills = { ...(r.skills || {}), [id]: !!on };
  fs.writeFileSync(config.rulesFile, JSON.stringify(r, null, 2) + '\n');
}
