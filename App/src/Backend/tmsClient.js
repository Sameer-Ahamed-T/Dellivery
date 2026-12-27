import crypto from 'node:crypto';
import { config, registerSecret, safeLog, scrubSecrets } from './config.js';
import { appendTimelineEvent, store } from './store.js';

// Shared sliding-window rate limiter: 30 requests / minute per API key (keyed by SHA-256 hash)
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map(); // keyHash -> number[] timestamps

// Per-shipment mutex locks against concurrent messages & duplicate webhooks
const shipmentLocks = new Map();

export function withShipmentLock(awb, fn) {
  const key = String(awb || '__global__');
  const prev = shipmentLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(() => {}, () => {}).finally(() => {
    if (shipmentLocks.get(key) === cleanup) {
      shipmentLocks.delete(key);
    }
  });
  shipmentLocks.set(key, cleanup);
  return next;
}

function hashKey(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey || 'anon')).digest('hex').slice(0, 16);
}

export class RateLimiter {
  constructor(maxRequests = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  async acquire(keyId, sleepFn = defaultSleep) {
    while (true) {
      const now = Date.now();
      const arr = (this.buckets.get(keyId) || []).filter((t) => now - t < this.windowMs);
      if (arr.length < this.maxRequests) {
        arr.push(now);
        this.buckets.set(keyId, arr);
        return;
      }
      const waitMs = Math.max(50, this.windowMs - (now - arr[0]) + 25);
      this.buckets.set(keyId, arr);
      await sleepFn(waitMs);
    }
  }

  getRemaining(keyId) {
    const now = Date.now();
    const arr = (this.buckets.get(keyId) || []).filter((t) => now - t < this.windowMs);
    return Math.max(0, this.maxRequests - arr.length);
  }
}

export const sharedRateLimiter = new RateLimiter();

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeIdempotencyKey(awb, ndrEventId, action) {
  const norm = (v) => String(v || 'none').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  return `${norm(awb)}:${norm(ndrEventId)}:${norm(action)}`;
}

export function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const numeric = Number(headerVal);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.round(numeric * 1000);
  }
  const asDate = Date.parse(headerVal);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return null;
}

export function computeBackoffMs(attempt, baseDelayMs = 250, maxDelayMs = 4000, rand = Math.random()) {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
  const jitter = Math.round(exp * 0.3 * rand);
  return exp + jitter;
}

function writeLooksApplied(shipmentData, action, body) {
  if (!shipmentData) return false;
  const s = shipmentData.shipment || shipmentData;
  const status = String(s.status || shipmentData.status || '').toLowerCase();
  const timeline = shipmentData.timeline || s.timeline || [];

  const hasTimelineType = (needles) =>
    Array.isArray(timeline) &&
    timeline.some((ev) => {
      const text = `${ev.event || ''} ${ev.type || ''} ${ev.action || ''} ${ev.note || ''}`.toLowerCase();
      return needles.every((n) => text.includes(String(n).toLowerCase()));
    });

  if (action === 'reattempt') {
    if (body?.date && (String(s.reattempt_date || '') === body.date || hasTimelineType(['reattempt', body.date]))) {
      return true;
    }
    return status.includes('reattempt') || hasTimelineType(['reattempt']);
  }
  if (action === 'address') {
    if (body?.pincode && String(s.address?.pincode || s.pincode || '') === String(body.pincode)) {
      return hasTimelineType(['address']);
    }
    return hasTimelineType(['address']);
  }
  if (action === 'payment-mode') {
    return String(s.payment_mode || '').toLowerCase() === 'prepaid' || hasTimelineType(['prepaid']);
  }
  if (action === 'rto') {
    return status.includes('rto') || hasTimelineType(['rto']);
  }
  if (action === 'opt-out') {
    return Boolean(s.opted_out || s.opt_out) || status.includes('opt') || hasTimelineType(['opt']);
  }
  return false;
}

export class TmsClient {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || config.tmsBaseUrl).replace(/\/+$/, '');
    this.customFetch = options.fetchImpl || null;
    this.rateLimiter = options.rateLimiter || sharedRateLimiter;
    this.sleepFn = options.sleepFn || defaultSleep;
    this.maxRetries = options.maxRetries ?? 4;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.baseDelayMs = options.baseDelayMs ?? 250;
  }

  async request({ apiKey, method = 'GET', path, body, idempotencyKey, awb, timeline = true, skipRateLimit = false }) {
    const key = apiKey || config.tmsApiKey;
    if (!key) {
      throw new Error('TMS API key is not configured.');
    }
    registerSecret(key);
    const keyId = hashKey(key);
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const isWrite = method !== 'GET' && method !== 'HEAD';

    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (!skipRateLimit) {
        await this.rateLimiter.acquire(keyId, this.sleepFn);
      }

      const headers = {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res;
      try {
        res = await (this.customFetch || globalThis.fetch)(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        lastError = new Error(scrubSecrets(`TMS ${method} ${path} network/timeout error: ${err.message || err}`));
        if (timeline && awb) {
          await appendTimelineEvent(awb, {
            type: 'retry',
            label: `TMS ${method} ${path} retry #${attempt + 1}`,
            detail: scrubSecrets(err.name === 'AbortError' ? 'Request timed out' : String(err.message || err)),
          });
        }
        if (attempt < this.maxRetries) {
          // For writes with ambiguous failure, verify via GET shipment before retrying
          if (isWrite && awb && idempotencyKey) {
            const verified = await this._verifyWriteApplied(key, awb, path, body);
            if (verified) return verified;
          }
          await this.sleepFn(computeBackoffMs(attempt, this.baseDelayMs));
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? computeBackoffMs(attempt, 1000, 15000);
        if (timeline && awb) {
          await appendTimelineEvent(awb, {
            type: 'retry',
            label: `TMS 429 rate limited (${path})`,
            detail: `Honouring Retry-After: ${retryMs}ms (attempt ${attempt + 1})`,
          });
        }
        if (attempt < this.maxRetries) {
          await this.sleepFn(retryMs);
          continue;
        }
        throw new Error(`TMS rate limit exceeded on ${method} ${path}`);
      }

      if (res.status >= 500) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? computeBackoffMs(attempt, this.baseDelayMs);
        lastError = new Error(`TMS ${res.status} on ${method} ${path}`);
        if (timeline && awb) {
          await appendTimelineEvent(awb, {
            type: 'retry',
            label: `TMS ${res.status} on ${path}`,
            detail: `Retrying in ${retryMs}ms (attempt ${attempt + 1})`,
          });
        }
        if (attempt < this.maxRetries) {
          if (isWrite && awb && idempotencyKey) {
            const verified = await this._verifyWriteApplied(key, awb, path, body);
            if (verified) return verified;
          }
          await this.sleepFn(retryMs);
          continue;
        }
        throw lastError;
      }

      const rawText = await res.text();
      let json = null;
      try {
        json = rawText ? JSON.parse(rawText) : {};
      } catch {
        json = { raw: scrubSecrets(rawText) };
      }

      if (!res.ok) {
        const err = new Error(scrubSecrets(json.error || json.message || `TMS ${res.status} on ${method} ${path}`));
        err.status = res.status;
        err.payload = json;
        throw err;
      }

      return json;
    }

    throw lastError || new Error(`TMS request failed: ${method} ${path}`);
  }

  async _verifyWriteApplied(apiKey, awb, path, body) {
    const actionMatch = path.match(/\/v1\/shipments\/[^/]+\/([a-z-]+)$/);
    if (!actionMatch) return null;
    const action = actionMatch[1];
    try {
      const shipment = await this.getShipment(awb, apiKey, { timeline: false });
      if (writeLooksApplied(shipment, action, body)) {
        await appendTimelineEvent(awb, {
          type: 'result',
          label: `Verified ${action} already applied in TMS`,
          detail: 'Prevented duplicate write after ambiguous response via GET shipment',
        });
        return { verified: true, ok: true, shipment };
      }
    } catch {
      // Verification failed; caller will retry with the SAME Idempotency-Key
    }
    return null;
  }

  async listNdrs({ status = 'open', awb, apiKey, maxPages = 100 } = {}) {
    const items = [];
    let page = 1;
    while (page <= maxPages) {
      const params = new URLSearchParams({ status, page: String(page), per_page: '50' });
      if (awb) params.set('awb', awb);
      const data = await this.request({
        apiKey,
        method: 'GET',
        path: `/v1/ndr?${params.toString()}`,
        timeline: false,
      });
      const rows = Array.isArray(data) ? data : (data.items || data.ndrs || data.data || []);
      items.push(...rows);
      if (awb || !data || data.next_page === null || data.next_page === undefined || rows.length === 0) {
        break;
      }
      page = Number(data.next_page) || page + 1;
    }
    return items;
  }

  async getNdrByAwb(awb, apiKey) {
    const open = await this.listNdrs({ status: 'open', awb, apiKey, maxPages: 2 });
    if (open.length) return open[0];
    const closed = await this.listNdrs({ status: 'closed', awb, apiKey, maxPages: 2 });
    return closed[0] || null;
  }

  async getShipment(awb, apiKey, { timeline = false } = {}) {
    return this.request({
      apiKey,
      method: 'GET',
      path: `/v1/shipments/${encodeURIComponent(awb)}`,
      awb,
      timeline,
    });
  }

  async checkPincode(pincode, apiKey) {
    const clean = String(pincode || '').trim();
    if (!/^[1-9]\d{5}$/.test(clean)) {
      return { serviceable: false, validFormat: false, reason: 'Pincode must be 6 digits.' };
    }
    try {
      const data = await this.request({
        apiKey,
        method: 'GET',
        path: `/v1/pincodes/${clean}`,
        timeline: false,
      });
      const serviceable = data.serviceable !== undefined ? Boolean(data.serviceable) : (data.ok !== false);
      return {
        serviceable,
        validFormat: true,
        city: data.city || null,
        state: data.state || null,
        raw: data,
      };
    } catch (err) {
      if (err.status === 404) {
        return { serviceable: false, validFormat: true, reason: 'Pincode is not serviceable.' };
      }
      throw err;
    }
  }

  async performIdempotentWrite({ awb, ndrEventId, action, endpoint, body, apiKey, logDetail, existingIdempotencyKey = null }) {
    const idempotencyKey = existingIdempotencyKey || makeIdempotencyKey(awb, ndrEventId, action);

    // Check persisted idempotency record first (never store apiKey!)
    const existingRecord = await store.read('idempotency.json');
    if (existingRecord[idempotencyKey]?.status === 'succeeded') {
      await appendTimelineEvent(awb, {
        type: 'api_call',
        label: `Skipped duplicate TMS ${action}`,
        detail: `Already succeeded with Idempotency-Key ${idempotencyKey}`,
      });
      return { ok: true, deduplicated: true, idempotencyKey, result: existingRecord[idempotencyKey].result };
    }

    const prevAttempts = Number(existingRecord[idempotencyKey]?.attempts || 0);
    const now = new Date().toISOString();

    await appendTimelineEvent(awb, {
      type: 'api_call',
      label: `TMS POST ${endpoint}`,
      detail: logDetail || `Idempotency-Key: ${idempotencyKey}`,
    });

    await store.update('idempotency.json', (records) => {
      records[idempotencyKey] = {
        awb,
        ndrEventId,
        action,
        endpoint,
        body,
        status: 'pending',
        attempts: prevAttempts + 1,
        error: null,
        lastAttemptAt: now,
        updatedAt: now,
      };
      return records;
    });

    try {
      const result = await this.request({
        apiKey,
        method: 'POST',
        path: endpoint,
        body,
        idempotencyKey,
        awb,
        timeline: true,
      });

      const doneAt = new Date().toISOString();
      await store.update('idempotency.json', (records) => {
        records[idempotencyKey] = {
          awb,
          ndrEventId,
          action,
          endpoint,
          body,
          status: 'succeeded',
          attempts: prevAttempts + 1,
          error: null,
          result,
          lastAttemptAt: doneAt,
          updatedAt: doneAt,
        };
        return records;
      });

      await appendTimelineEvent(awb, {
        type: 'result',
        label: `TMS ${action} succeeded`,
        detail: `Idempotency-Key: ${idempotencyKey}`,
      });

      return { ok: true, deduplicated: false, idempotencyKey, result };
    } catch (err) {
      const failMsg = scrubSecrets(err.message || String(err));
      const failAt = new Date().toISOString();
      const backoffMs = computeBackoffMs(Math.min(prevAttempts, 5), 15000, 5 * 60 * 1000);
      await store.update('idempotency.json', (records) => {
        records[idempotencyKey] = {
          awb,
          ndrEventId,
          action,
          endpoint,
          body,
          status: 'failed',
          attempts: prevAttempts + 1,
          error: failMsg,
          nextRetryAt: new Date(Date.now() + backoffMs).toISOString(),
          lastAttemptAt: failAt,
          updatedAt: failAt,
        };
        return records;
      });

      await appendTimelineEvent(awb, {
        type: 'result',
        label: `TMS ${action} failed (queued for retry)`,
        detail: `${failMsg} | Idempotency-Key: ${idempotencyKey}`,
      });

      safeLog('error', `TMS write failed for ${awb} (${action}): ${failMsg}`);
      throw err;
    }
  }

  async retryQueuedWrites({ apiKey, force = false, onlyAwb = null, maxItems = 25 } = {}) {
    const key = apiKey || config.tmsApiKey;
    if (!key) return { attempted: 0, succeeded: 0, failed: 0, skipped: 'tms_key_missing' };
    const records = await store.read('idempotency.json');
    const candidates = Object.entries(records)
      .filter(([, r]) => (r.status === 'failed' || r.status === 'pending') && r.endpoint && r.body !== undefined)
      .filter(([, r]) => !onlyAwb || r.awb === onlyAwb)
      .filter(([, r]) => force || !r.nextRetryAt || Date.parse(r.nextRetryAt) <= Date.now())
      .slice(0, maxItems);

    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    const results = [];

    for (const [idempotencyKey, rec] of candidates) {
      attempted++;
      try {
        await withShipmentLock(rec.awb, async () => {
          const res = await this.performIdempotentWrite({
            awb: rec.awb,
            ndrEventId: rec.ndrEventId,
            action: rec.action,
            endpoint: rec.endpoint,
            body: rec.body,
            apiKey: key,
            existingIdempotencyKey: idempotencyKey,
            logDetail: `Queued retry #${(rec.attempts || 0) + 1} (${rec.action})`,
          });
          succeeded++;
          results.push({ idempotencyKey, awb: rec.awb, action: rec.action, ok: true, deduplicated: res.deduplicated });
        });
      } catch (err) {
        failed++;
        results.push({ idempotencyKey, awb: rec.awb, action: rec.action, ok: false, error: scrubSecrets(err.message) });
      }
    }

    return { attempted, succeeded, failed, results };
  }

  reattempt(awb, ndrEventId, payload, apiKey) {
    return this.performIdempotentWrite({
      awb,
      ndrEventId,
      action: 'reattempt',
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/reattempt`,
      body: payload,
      apiKey,
      logDetail: `Re-attempt date=${payload.date}, slot=${payload.slot}`,
    });
  }

  updateAddress(awb, ndrEventId, payload, apiKey) {
    return this.performIdempotentWrite({
      awb,
      ndrEventId,
      action: 'address',
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/address`,
      body: payload,
      apiKey,
      logDetail: `Updated address pincode=${payload.pincode}`,
    });
  }

  switchToPrepaid(awb, ndrEventId, apiKey) {
    return this.performIdempotentWrite({
      awb,
      ndrEventId,
      action: 'payment-mode',
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/payment-mode`,
      body: { mode: 'prepaid' },
      apiKey,
      logDetail: 'Switch payment mode to prepaid',
    });
  }

  markRto(awb, ndrEventId, reason, apiKey) {
    return this.performIdempotentWrite({
      awb,
      ndrEventId,
      action: 'rto',
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/rto`,
      body: { reason: reason || 'Customer refused delivery' },
      apiKey,
      logDetail: `Mark RTO: ${reason || 'Customer refused'}`,
    });
  }

  optOut(awb, ndrEventId, apiKey) {
    return this.performIdempotentWrite({
      awb,
      ndrEventId,
      action: 'opt-out',
      endpoint: `/v1/shipments/${encodeURIComponent(awb)}/opt-out`,
      body: {},
      apiKey,
      logDetail: 'Customer STOP / opt-out',
    });
  }

  async registerWebhook(url, apiKey) {
    return this.request({ apiKey, method: 'POST', path: '/v1/webhooks', body: { url }, timeline: false });
  }

  async createSandboxNdr({ reason_code, language, customer_name }, apiKey) {
    return this.request({
      apiKey,
      method: 'POST',
      path: '/v1/sandbox/ndr',
      body: { reason_code, language, customer_name },
      timeline: false,
    });
  }
}

export const tmsClient = new TmsClient();
