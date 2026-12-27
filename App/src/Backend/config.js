import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..', '..');
export const STORAGE_DIR = process.env.DELLIVERY_STORAGE_DIR
  ? path.resolve(process.env.DELLIVERY_STORAGE_DIR)
  : path.join(APP_ROOT, 'src', 'Storage');

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(APP_ROOT, '.env'));

export const config = {
  port: Number(process.env.PORT || 4000),
  appBaseUrl: (process.env.APP_BASE_URL || 'http://localhost:5173').replace(/\/+$/, ''),
  sessionSecret: process.env.SESSION_SECRET || '',
  enableEval: String(process.env.ENABLE_EVAL || '').toLowerCase() === 'true',
  tmsBaseUrl: (process.env.TMS_BASE_URL || 'https://d2fx6o52qv8n2b.cloudfront.net').replace(/\/+$/, ''),
  tmsApiKey: process.env.TMS_API_KEY || '',
  tmsPollIntervalSeconds: Number(process.env.TMS_POLL_INTERVAL_SECONDS || 0),
  aiBaseUrl: (process.env.AI_BASE_URL || '').replace(/\/+$/, ''),
  aiApiKey: process.env.AI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  aiCostPer1kTokensInr: Number(process.env.AI_COST_PER_1K_TOKENS_INR || 0.15),
  reminderDelayMinutes: Math.max(0.01, Number(process.env.REMINDER_DELAY_MINUTES || 15)),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  twilioSid: process.env.TWILIO_ACCOUNT_SID || '',
  twilioToken: process.env.TWILIO_AUTH_TOKEN || '',
  twilioFrom: process.env.TWILIO_FROM_NUMBER || '',
  sampleDatasetPath: path.resolve(
    APP_ROOT,
    '..',
    'docs',
    'briefs',
    '1797841775583-dellivery_pack_v1.1',
    'sample_conversations.jsonl'
  ),
};

export function safeLog(level, message, meta) {
  const clean = scrubSecrets(String(message));
  if (meta !== undefined) {
    let serialized = '';
    try {
      serialized = scrubSecrets(typeof meta === 'string' ? meta : JSON.stringify(meta));
    } catch {
      serialized = '[unserializable]';
    }
    console[level](clean, serialized);
  } else {
    console[level](clean);
  }
}

const dynamicSecrets = new Set();
export function registerSecret(secret) {
  if (secret && typeof secret === 'string' && secret.length >= 6) {
    dynamicSecrets.add(secret);
  }
}

export function scrubSecrets(text) {
  let out = String(text ?? '');
  const staticSecrets = [config.tmsApiKey, config.aiApiKey, config.twilioToken, config.smtpPass, config.sessionSecret];
  for (const s of [...staticSecrets, ...dynamicSecrets]) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED_KEY]');
    }
  }
  // Redact bearer tokens if accidentally formatted
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/gi, 'Bearer [REDACTED_KEY]');
  return out;
}
