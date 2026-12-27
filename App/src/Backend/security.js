import crypto from 'node:crypto';
import { config, scrubSecrets } from './config.js';

const runtimeSecret = config.sessionSecret || crypto.randomBytes(32).toString('hex');

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const passwordHash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, passwordHash };
}

export function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function createSessionToken(payload) {
  const data = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + 24 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', runtimeSecret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot === -1) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', runtimeSecret).update(encoded).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseAuthHeader(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return verifySessionToken(header.slice(7).trim());
}

export function requireRole(...roles) {
  return (req, res, next) => {
    const session = parseAuthHeader(req);
    if (!session) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (roles.length && !roles.includes(session.role)) {
      return res.status(403).json({ error: 'Forbidden for your role.' });
    }
    req.session = session;
    next();
  };
}

// Prototype staff accounts (never have access to raw customer PII lists like emails/passwords)
export const STAFF_ACCOUNTS = {
  rider: { role: 'rider', username: 'rider', pass: 'rider123', displayName: 'Field Rider' },
  tms: { role: 'tms', username: 'tms', pass: 'tms123', displayName: 'TMS Desk' },
  ops: { role: 'ops', username: 'ops', pass: 'ops123', displayName: 'OPS Lead' },
};

const loginFailures = new Map(); // key -> { count, until }
export function checkLoginRateLimit(key) {
  const f = loginFailures.get(key);
  if (f && f.count >= 5 && Date.now() < f.until) {
    return { allowed: false, retryAfterMs: f.until - Date.now() };
  }
  return { allowed: true };
}

export function recordLoginFailure(key) {
  const f = loginFailures.get(key);
  const count = f && Date.now() < f.until ? f.count + 1 : 1;
  loginFailures.set(key, { count, until: Date.now() + 15 * 60 * 1000 });
}

export function clearLoginFailures(key) {
  loginFailures.delete(key);
}

export function resetLoginRateLimits() {
  loginFailures.clear();
}

export function generateChatToken() {
  return crypto.randomBytes(18).toString('base64url');
}

// Mask customer PII (names, phones, emails, addresses, pincodes) for AI prompts & logs
export function maskPII(text, known = {}) {
  let out = scrubSecrets(String(text ?? ''));

  if (known.name && String(known.name).trim().length >= 2) {
    const escaped = String(known.name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '[CUSTOMER_NAME]');
    const firstPart = String(known.name).trim().split(/\s+/)[0];
    if (firstPart && firstPart.length >= 3) {
      const escFirst = firstPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${escFirst}\\b`, 'gi'), '[CUSTOMER_NAME]');
    }
  }

  if (known.phone) {
    const digits = String(known.phone).replace(/\D/g, '');
    if (digits.length >= 7) {
      out = out.split(digits).join('[PHONE]');
      if (digits.length === 10) {
        const spaced = new RegExp(`(?:\\+?91[\\s-]?)?${digits.slice(0, 5)}[\\s-]?${digits.slice(5)}`, 'g');
        out = out.replace(spaced, '[PHONE]');
      }
    }
  }

  if (known.email && String(known.email).includes('@')) {
    out = out.split(String(known.email)).join('[EMAIL]');
  }

  if (known.address && String(known.address).trim().length >= 6) {
    const escAddr = String(known.address).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escAddr, 'gi'), '[ADDRESS]');
  }

  // Generic email mask
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]');
  // Generic Indian phone number mask (10 digits starting 6-9, optional +91)
  out = out.replace(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g, '[PHONE]');
  // Generic house/flat/plot address snippet mask when clearly an address phrase
  out = out.replace(
    /\b(?:Flat|House|Plot|H\.?\s*No\.?|Door|B-\d+|A-\d+|C-\d+|D-\d+)[^.!?\n]{4,70}(?=(?:,\s*(?:near|landmark|pin|pincode)|[.!?\n]|$))/gi,
    '[ADDRESS]'
  );
  // Generic 6-digit Indian pincode mask
  out = out.replace(/\b[1-9]\d{5}\b/g, '[PINCODE]');

  return out;
}

export function maskCustomerSummary(customer = {}) {
  const name = customer.name || '';
  const phone = customer.phone || '';
  return {
    displayName: name ? `${name[0]}***` : 'Customer',
    maskedPhone: phone ? `******${String(phone).slice(-4)}` : '',
    language: customer.preferred_language || customer.language || 'en',
  };
}
