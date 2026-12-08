import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const r = (p) => path.resolve(root, p);

export const config = {
  root,
  port: Number(process.env.PORT || 3000),
  // getters: changing these in the Connectors panel applies without a restart
  get stockFile() { return r(process.env.STOCK_FILE || 'data/stock-list.xlsx'); },
  get priceFile() { return r(process.env.PRICE_FILE || 'data/price-list.xlsx'); },
  rulesFile: r(process.env.RULES_FILE || 'data/rules.json'),
  dbFile: process.env.DB_FILE === ':memory:' ? ':memory:' : r(process.env.DB_FILE || 'data/auto-sales.db'),
  get geminiKey() { return process.env.AI_PROVIDER === 'rules' ? '' : (process.env.GEMINI_API_KEY || '').trim(); },
  get geminiModel() { return (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(); },
};

// Rules are re-read on every use, so edits to rules.json apply immediately.
export function rules() {
  return JSON.parse(fs.readFileSync(config.rulesFile, 'utf8'));
}
