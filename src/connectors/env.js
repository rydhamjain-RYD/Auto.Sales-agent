// Read and update keys in the .env file (used by the Connectors panel).
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const envFile = process.env.ENV_FILE || path.join(config.root, '.env');

export const env = (key) => (process.env[key] || '').trim();

export function saveEnv(values) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  for (const [key, raw] of Object.entries(values)) {
    if (!/^[A-Z0-9_]+$/.test(key)) throw new Error(`Bad setting name ${key}`);
    const value = String(raw ?? '').replace(/[\r\n]/g, '').trim();
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
    process.env[key] = value;
  }
  fs.writeFileSync(envFile, text);
}
