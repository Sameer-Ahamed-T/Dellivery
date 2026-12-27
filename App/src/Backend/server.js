import express from 'express';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config, registerSecret, safeLog, scrubSecrets } from './config.js';
import { appendTimelineEvent, getTimeline, store } from './store.js';
import {
  STAFF_ACCOUNTS,
  checkLoginRateLimit,
  clearLoginFailures,
  createSessionToken,
  hashPassword,
  maskCustomerSummary,
  maskPII,
  recordLoginFailure,
  requireRole,
  verifyPassword,
} from './security.js';
import { ensureBrandsSeeded, getAllBrands, updateBrandSettings } from './brands.js';
import { tmsClient } from './tmsClient.js';
import {
  createOrGetNdrConversation,
  getEvalTmsKey,
  processCustomerMessage,
  recordOpsTakeoverReply,
  resolveConversationByOps,
  sendSingleReminderIfDue,
  setEvalTmsKey,
} from './orchestrator.js';
import { getAiRuntimeStatus, normalizeLanguage, stripPhoneNumbers } from './agent.js';
import { loadSampleConversations, runSampleEval } from './evalRunner.js';
import { notifyCustomerEmail } from './notifier.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const SIGNUP_LANGS = ['English', 'Hindi', 'Tamil', 'Hinglish'];
const RIDER_FAIL_REASON_MAP = {
  unreachable: 'CUSTOMER_NOT_REACHABLE',
  'wrong address': 'ADDRESS_ISSUE',
  'not ordered': 'CUSTOMER_REFUSED',
  refused: 'CUSTOMER_REFUSED',
};

function asyncHandler(fn) {
  return async (req, res) => {
    try {
      const result = await fn(req, res);
      if (!res.headersSent) res.json(result);
    } catch (err) {
      const status = err.status || 500;
      const safeMsg = scrubSecrets(err.message || 'Server error.');
      if (status >= 500) safeLog('error', `API error [${req.method} ${req.path}]: ${safeMsg}`);
      if (!res.headersSent) {
        res.status(status).json({ error: status >= 500 && !err.status ? 'Server error. Try again.' : safeMsg });
      }
    }
  };
}

// Sanitize conversation for staff/ops views (never expose customer email, phone number, or internal secrets)
function sanitizeConvForStaff(conv) {
  const safeCustomer = {
    displayName: conv.customer?.name ? `${String(conv.customer.name)[0]}***` : 'Customer',
    language: conv.customer?.preferred_language || conv.language || 'en',
  };
  const syncStatus = conv.tmsSyncStatus
    || (conv.source === 'local' ? 'local_only' : conv.lastWriteError ? 'failed' : conv.pendingResolution ? 'pending' : 'synced');

  return {
    id: conv.id,
    chatToken: conv.chatToken,
    chatUrl: `/chat/${conv.chatToken}`,
    awb: conv.awb,
    ndrId: conv.ndrId,
    orderId: conv.orderId,
    brand: conv.brand,
    source: conv.source,
    reasonCode: conv.reasonCode,
    courierRemark: conv.courierRemark,
    attemptNo: conv.attemptNo,
    attemptedAt: conv.attemptedAt,
    codAmount: conv.codAmount,
    language: conv.language,
    customer: safeCustomer,
    address: {
      line1: conv.address?.line1 || '',
      city: conv.address?.city || '',
      pincode: conv.address?.pincode || '',
      landmark: conv.address?.landmark || '',
    },
    items: conv.items || [],
    status: conv.status,
    outcome: conv.outcome,
    outcomePayload: conv.outcomePayload,
    resolvedBy: conv.resolvedBy,
    resolvedByName: conv.resolvedByName || null,
    resolutionMethod: conv.resolutionMethod || null,
    resolutionNote: conv.resolutionNote || null,
    suggestedResolution: conv.suggestedResolution || null,
    pendingResolution: conv.pendingResolution || null,
    lastWriteError: conv.lastWriteError || null,
    tmsSyncStatus: syncStatus,
    tmsSyncError: conv.tmsSyncError || conv.lastWriteError || null,
    aiUnavailable: Boolean(conv.aiUnavailable),
    aiFallbackReason: conv.aiFallbackReason || null,
    idempotencyKey: conv.idempotencyKey || null,
    resolvedAt: conv.resolvedAt,
    mode: conv.mode,
    needsHuman: conv.needsHuman,
    optedOut: conv.optedOut,
    blockedReplies: conv.blockedReplies,
    reminderSentAt: conv.reminderSentAt,
    tokensUsed: conv.tokensUsed || 0,
    estimatedCostInr: conv.estimatedCostInr || 0,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messages: (conv.messages || []).map((m) => ({ ...m, text: stripPhoneNumbers(m.text) })),
  };
}

// Sanitize conversation for public unguessable WhatsApp chat link (NO phone number, email, or keys!)
function sanitizeConvForChatLink(conv) {
  return {
    id: conv.id,
    awb: conv.awb,
    brand: conv.brand,
    source: conv.source,
    reasonCode: conv.reasonCode,
    codAmount: conv.codAmount,
    language: conv.language,
    customer: { displayName: conv.customer?.name ? String(conv.customer.name).split(/\s+/)[0] : 'Customer' },
    address: {
      city: conv.address?.city || '',
      pincode: conv.address?.pincode || '',
    },
    items: conv.items || [],
    status: conv.status,
    outcome: conv.outcome,
    mode: conv.mode,
    optedOut: conv.optedOut,
    blockedReplies: conv.blockedReplies,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messages: (conv.messages || []).map((m) => ({ ...m, text: stripPhoneNumbers(m.text) })),
  };
}

function computeOpsMetrics(conversations) {
  const nonEval = conversations.filter((c) => !c.isEval);
  const contacted = nonEval.length;
  const rescuedAll = nonEval.filter((c) => c.status === 'rescued');
  const rescuedByChatbot = rescuedAll.filter((c) => c.resolvedBy !== 'ops').length;
  const rescuedByOps = rescuedAll.filter((c) => c.resolvedBy === 'ops').length;
  const rescued = rescuedAll.length;
  const failed = nonEval.filter((c) => c.status === 'failed').length;
  const rtoCount = nonEval.filter((c) => c.outcome === 'rto').length;
  const reattempts = nonEval.filter((c) => ['reattempt', 'address_update', 'prepaid'].includes(c.outcome) && c.status === 'rescued');
  const resolved = nonEval.filter((c) => c.resolvedAt);

  const rescuedPct = contacted ? Number(((rescued / contacted) * 100).toFixed(1)) : 0;
  const rtoRate = contacted ? Number(((rtoCount / contacted) * 100).toFixed(1)) : 0;
  const reattemptSuccessPct = contacted ? Number(((reattempts.length / contacted) * 100).toFixed(1)) : 0;

  let avgResolveMinutes = 0;
  if (resolved.length) {
    const sumMin = resolved.reduce((acc, c) => {
      const diff = Math.max(0, Date.parse(c.resolvedAt) - Date.parse(c.createdAt)) / 60000;
      return acc + diff;
    }, 0);
    avgResolveMinutes = Number((sumMin / resolved.length).toFixed(1));
  }

  // Cost estimate: LLM tokens cost + ₹0.35 platform/messaging overhead per contacted shipment
  const totalInr = nonEval.reduce((acc, c) => acc + Number(c.estimatedCostInr || 0) + 0.35, 0);
  const costPerRescuedInr = rescued ? Number((totalInr / rescued).toFixed(2)) : 0;

  return {
    contacted,
    resolved: resolved.length,
    open: nonEval.filter((c) => c.status === 'open' || c.status === 'human').length,
    rescued,
    rescuedByChatbot,
    rescuedByOps,
    failed,
    rescuedPct,
    rtoRate,
    reattemptSuccessPct,
    avgResolveMinutes,
    costPerRescuedInr,
  };
}

async function ingestTmsNdrObject(ndr, apiKey = null) {
  const awb = ndr.awb || ndr.shipment_awb || ndr.shipment?.awb;
  if (!awb) return null;
  const ndrId = ndr.ndr_id || ndr.id || `NDR_${awb}`;
  const { conversation, created } = await createOrGetNdrConversation({
    awb,
    ndrId,
    brand: ndr.brand || 'Dellivery',
    reasonCode: ndr.reason_code || ndr.reason || 'CUSTOMER_NOT_REACHABLE',
    courierRemark: ndr.courier_remark || '',
    attemptNo: ndr.attempt_no || 1,
    attemptedAt: ndr.attempted_at || new Date().toISOString(),
    codAmount: ndr.cod_amount || 0,
    customer: ndr.customer || {},
    address: ndr.address || {},
    items: ndr.items || [],
    source: 'tms',
    isEval: false,
    tmsApiKey: apiKey,
  });
  return { conversation, created };
}

export function createApp(options = {}) {
  const evalEnabled = options.enableEval !== undefined ? Boolean(options.enableEval) : config.enableEval;
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Basic security headers & block direct probing of sensitive paths
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (/\/(src\/Storage|src\/Backend|\.env)/i.test(req.path)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  });

  // Health
  app.get('/api/health', asyncHandler(async () => ({
    ok: true,
    tmsConfigured: Boolean(config.tmsApiKey),
    aiConfigured: Boolean(config.aiApiKey && config.aiBaseUrl && config.aiModel),
    evalHooksEnabled: evalEnabled,
  })));

  // Public shop brands (our 5 original brands with products — no real brand logos, no PII)
  app.get('/api/brands/shop', asyncHandler(async () => {
    const all = await getAllBrands();
    return {
      brands: all.filter((b) => b.isShopBrand),
    };
  }));

  // ---------- AUTH ----------
  app.post('/api/signup', asyncHandler(async (req) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || '').trim();
    const language = String(req.body?.language || '').trim();
    const password = String(req.body?.password || '');

    if (!name || name.length < 2) {
      throw new HttpError(400, 'Enter your unique name (at least 2 characters).');
    }
    if (!/^[a-z0-9._%+-]+@gmail\.com$/i.test(email)) {
      throw new HttpError(400, 'Enter a valid Gmail address (@gmail.com).');
    }
    if (!/^\d{10}$/.test(phone)) {
      throw new HttpError(400, 'Enter a 10-digit phone number.');
    }
    if (!SIGNUP_LANGS.includes(language)) {
      throw new HttpError(400, `Choose a language: ${SIGNUP_LANGS.join(', ')}.`);
    }
    if (password.length < 8) {
      throw new HttpError(400, 'Password must be at least 8 characters.');
    }

    let created = null;
    await store.update('users.json', (users) => {
      if (users.some((u) => String(u.name).toLowerCase() === name.toLowerCase())) {
        throw new HttpError(409, 'This name is already taken. Choose a unique name.');
      }
      if (users.some((u) => u.email === email || u.phone === phone)) {
        throw new HttpError(409, 'This Gmail or phone number is already registered.');
      }
      const { salt, passwordHash } = hashPassword(password);
      created = {
        id: crypto.randomUUID(),
        name,
        email,
        phone,
        language,
        role: 'customer',
        salt,
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      users.push(created);
      return users;
    });

    return { ok: true, name: created.name };
  }));

  app.post('/api/signin', asyncHandler(async (req) => {
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    const limitKey = `cust:${name.toLowerCase()}`;
    const check = checkLoginRateLimit(limitKey);
    if (!check.allowed) {
      throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
    }
    const users = await store.read('users.json');
    const user = users.find((u) => String(u.name).toLowerCase() === name.toLowerCase());
    if (!user || !verifyPassword(password, user.salt, user.passwordHash)) {
      recordLoginFailure(limitKey);
      throw new HttpError(401, 'Wrong name or password.');
    }
    clearLoginFailures(limitKey);
    const token = createSessionToken({ sub: user.id, name: user.name, role: 'customer', language: user.language });
    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        language: user.language,
        role: 'customer',
      },
    };
  }));

  app.post('/api/staff/signin', asyncHandler(async (req) => {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const limitKey = `staff:${username}`;
    const check = checkLoginRateLimit(limitKey);
    if (!check.allowed) {
      throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
    }
    const acct = STAFF_ACCOUNTS[username];
    if (!acct || acct.pass !== password) {
      recordLoginFailure(limitKey);
      throw new HttpError(401, 'Invalid staff username or password.');
    }
    clearLoginFailures(limitKey);
    const token = createSessionToken({ sub: `staff:${acct.username}`, name: acct.displayName, username: acct.username, role: acct.role });
    return {
      token,
      user: { role: acct.role, name: acct.displayName, username: acct.username },
    };
  }));

  app.get('/api/me', requireRole(), asyncHandler(async (req) => ({
    user: {
      id: req.session.sub,
      name: req.session.name,
      role: req.session.role,
      language: req.session.language || 'English',
    },
  })));

  // ---------- CUSTOMER PORTAL ----------
  app.get('/api/customer/orders', requireRole('customer'), asyncHandler(async (req) => {
    const orders = await store.read('orders.json');
    const mine = orders
      .filter((o) => o.customerId === req.session.sub)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { orders: mine };
  }));

  app.post('/api/customer/orders', requireRole('customer'), asyncHandler(async (req) => {
    const { brandId, productId, quantity, address, city, pincode } = req.body || {};
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new HttpError(400, 'Quantity must be between 1 and 20.');
    }
    const cleanAddr = String(address || '').trim();
    const cleanCity = String(city || '').trim();
    const cleanPin = String(pincode || '').trim();
    if (cleanAddr.length < 6) {
      throw new HttpError(400, 'Enter a complete delivery address.');
    }
    if (!/^[1-9]\d{5}$/.test(cleanPin)) {
      throw new HttpError(400, 'Enter a valid 6-digit pincode.');
    }

    const brands = await getAllBrands();
    const brand = brands.find((b) => b.id === brandId && b.isShopBrand);
    if (!brand) throw new HttpError(400, 'Selected brand not found.');
    const product = (brand.products || []).find((p) => p.id === productId);
    if (!product) throw new HttpError(400, 'Selected product not found.');

    const users = await store.read('users.json');
    const customer = users.find((u) => u.id === req.session.sub);
    if (!customer) throw new HttpError(401, 'Customer account not found.');

    // Compute totals strictly server-side
    const unitPrice = Number(product.price);
    const subtotal = unitPrice * qty;
    const shipping = Number(product.shipping || 0);
    const total = subtotal + shipping;
    const now = new Date().toISOString();
    const orderId = `ORD_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const awb = `DLVLOC${Math.floor(100000 + crypto.randomInt(900000))}`;

    const order = {
      id: orderId,
      awb,
      source: 'local', // Clearly labelled: not in TMS sandbox
      customerId: customer.id,
      customerName: customer.name,
      customerPhone: customer.phone,
      customerEmail: customer.email,
      customerLanguage: customer.language,
      brandId: brand.id,
      brand: brand.name,
      productId: product.id,
      productName: product.name,
      sku: product.sku,
      quantity: qty,
      unitPrice,
      subtotal,
      shipping,
      total,
      paymentMode: 'COD',
      address: { line1: cleanAddr, city: cleanCity || 'Bengaluru', pincode: cleanPin, landmark: '' },
      status: 'pending_delivery', // pending_delivery | delivered | failed_ndr | reattempt_scheduled | rto
      ndrStatus: null,
      failReason: null,
      reattempt: null,
      riderChanges: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
    };

    await store.update('orders.json', (orders) => {
      orders.push(order);
      return orders;
    });

    await appendTimelineEvent(awb, {
      type: 'order',
      label: 'Local shop order placed',
      detail: `${brand.name} — ${product.name} × ${qty} | COD ₹${total} (Local order, not in TMS sandbox)`,
    });

    return { order };
  }));

  app.get('/api/customer/conversations', requireRole('customer'), asyncHandler(async (req) => {
    const convs = await store.read('conversations.json');
    const mine = [];
    for (const c of convs) {
      if (c.customer?.id === req.session.sub && !c.isEval) {
        mine.push({
          ...c,
          chatUrl: `/chat/${c.chatToken}`,
          timeline: await getTimeline(c.awb),
        });
      }
    }
    mine.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return { conversations: mine };
  }));

  app.post('/api/customer/conversations/:id/messages', requireRole('customer'), asyncHandler(async (req) => {
    const convs = await store.read('conversations.json');
    const conv = convs.find((c) => c.id === req.params.id && !c.isEval);
    if (!conv || conv.customer?.id !== req.session.sub) {
      throw new HttpError(404, 'Conversation not found.');
    }
    const text = String(req.body?.text || '').trim();
    if (!text) throw new HttpError(400, 'Message cannot be empty.');
    const result = await processCustomerMessage({ conversationId: conv.id, text, useLlm: true });
    return {
      conversation: { ...result.conversation, timeline: await getTimeline(conv.awb) },
      outgoingMessages: result.outgoingMessages,
    };
  }));

  // ---------- DELIVERY PERSON (/deliveryperson) ----------
  function sanitizeOrderForRider(o) {
    return {
      id: o.id,
      awb: o.awb,
      source: o.source,
      brand: o.brand,
      productName: o.productName,
      quantity: o.quantity,
      total: o.total,
      paymentMode: o.paymentMode,
      customerName: o.customerName,
      maskedPhone: o.customerPhone ? `******${String(o.customerPhone).slice(-4)}` : '',
      address: o.address,
      status: o.status,
      ndrStatus: o.ndrStatus,
      failReason: o.failReason,
      reattempt: o.reattempt,
      riderChanges: o.riderChanges,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      deliveredAt: o.deliveredAt,
    };
  }

  app.get('/api/rider/orders', requireRole('rider'), asyncHandler(async () => {
    const orders = await store.read('orders.json');
    return {
      orders: orders
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .map(sanitizeOrderForRider),
    };
  }));

  app.post('/api/rider/orders/:id/deliver', requireRole('rider'), asyncHandler(async (req) => {
    let updated = null;
    await store.update('orders.json', (orders) => {
      const idx = orders.findIndex((o) => o.id === req.params.id);
      if (idx === -1) throw new HttpError(404, 'Order not found.');
      const now = new Date().toISOString();
      orders[idx].status = 'delivered';
      orders[idx].deliveredAt = now;
      orders[idx].updatedAt = now;
      orders[idx].notification = 'Customer and rider notified of delivery.';
      updated = orders[idx];
      return orders;
    });

    await appendTimelineEvent(updated.awb, {
      type: 'result',
      label: 'Delivered by rider',
      detail: `Delivered at ${updated.deliveredAt}. Customer and rider notified.`,
    });

    if (updated.customerEmail) {
      notifyCustomerEmail({
        to: updated.customerEmail,
        subject: `Delivered: Your ${updated.brand} order (${updated.awb})`,
        text: `Hi ${updated.customerName}, your order ${updated.productName} has been delivered at ${new Date(updated.deliveredAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}.`,
      }).catch(() => { });
    }

    return { ok: true, order: sanitizeOrderForRider(updated), message: 'Order delivered. Customer and rider notified.' };
  }));

  app.post('/api/rider/orders/:id/fail', requireRole('rider'), asyncHandler(async (req) => {
    const rawReason = String(req.body?.reason || '').trim().toLowerCase();
    const reasonCode = RIDER_FAIL_REASON_MAP[rawReason];
    if (!reasonCode) {
      throw new HttpError(400, 'Reason must be one of: unreachable, wrong address, not ordered, refused.');
    }

    let updated = null;
    await store.update('orders.json', (orders) => {
      const idx = orders.findIndex((o) => o.id === req.params.id);
      if (idx === -1) throw new HttpError(404, 'Order not found.');
      const now = new Date().toISOString();
      orders[idx].status = 'failed_ndr';
      orders[idx].ndrStatus = 'open';
      orders[idx].failReason = rawReason;
      orders[idx].attemptCount = (orders[idx].attemptCount || 0) + 1;
      orders[idx].updatedAt = now;
      updated = orders[idx];
      return orders;
    });

    const { conversation } = await createOrGetNdrConversation({
      awb: updated.awb,
      ndrId: `NDR_LOC_${updated.id}_${updated.attemptCount}`,
      orderId: updated.id,
      brand: updated.brand,
      reasonCode,
      courierRemark: `Rider marked failed: ${rawReason}`,
      attemptNo: updated.attemptCount,
      codAmount: updated.total,
      customer: {
        id: updated.customerId,
        name: updated.customerName,
        phone: updated.customerPhone,
        email: updated.customerEmail,
        preferred_language: normalizeLanguage(updated.customerLanguage) || 'en',
      },
      address: updated.address,
      items: [{ sku: updated.sku, name: updated.productName, qty: updated.quantity }],
      source: 'local',
    });

    return {
      ok: true,
      order: sanitizeOrderForRider(updated),
      conversation: sanitizeConvForStaff(conversation),
    };
  }));

  // ---------- TMS PORTAL (/TMS) ----------
  app.get('/api/tms/status', requireRole('tms'), asyncHandler(async () => ({
    tmsConfigured: Boolean(config.tmsApiKey),
    tmsBaseUrl: config.tmsBaseUrl,
    pollIntervalSeconds: config.tmsPollIntervalSeconds,
  })));

  app.get('/api/tms/ndrs', requireRole('tms'), asyncHandler(async () => {
    const convs = await store.read('conversations.json');
    const items = convs
      .filter((c) => !c.isEval)
      .sort((a, b) => Date.parse(a.attemptedAt || a.createdAt) - Date.parse(b.attemptedAt || b.createdAt)) // oldest first by age
      .map(sanitizeConvForStaff);
    return { ndrs: items };
  }));

  app.post('/api/tms/sync', requireRole('tms'), asyncHandler(async (req) => {
    if (!config.tmsApiKey) {
      throw new HttpError(400, 'TMS_API_KEY is not configured in App/.env.');
    }
    const maxPages = Math.min(100, Math.max(1, Number(req.body?.maxPages || 50)));
    const rows = await tmsClient.listNdrs({ status: 'open', apiKey: config.tmsApiKey, maxPages });
    let createdCount = 0;
    let errors = 0;
    for (const row of rows) {
      try {
        const res = await ingestTmsNdrObject(row);
        if (res?.created) createdCount++;
      } catch (err) {
        errors++;
        safeLog('warn', `Failed ingesting NDR row: ${err.message}`);
      }
    }
    return { ok: true, fetched: rows.length, created: createdCount, errors };
  }));

  app.post('/api/tms/retry-sync', requireRole('tms', 'ops'), asyncHandler(async () => {
    if (!config.tmsApiKey) {
      throw new HttpError(400, 'TMS_API_KEY is not configured in App/.env.');
    }
    const retryRes = await tmsClient.retryQueuedWrites({ apiKey: config.tmsApiKey, force: true });
    // Reflect updated sync status on matching conversations
    if (retryRes.results?.length) {
      await store.update('conversations.json', (list) => {
        for (const r of retryRes.results) {
          const idx = list.findIndex((c) => c.awb === r.awb && !c.isEval);
          if (idx === -1) continue;
          if (r.ok) {
            list[idx].tmsSyncStatus = 'synced';
            list[idx].tmsSyncError = null;
            list[idx].lastWriteError = null;
            if (list[idx].pendingResolution?.action === r.action) {
              const p = list[idx].pendingResolution;
              list[idx].outcome = p.action;
              list[idx].outcomePayload = p.payload;
              list[idx].status = p.action === 'rto' ? 'failed' : 'rescued';
              list[idx].resolvedAt = new Date().toISOString();
              list[idx].pendingResolution = null;
            }
          } else {
            list[idx].tmsSyncStatus = 'failed';
            list[idx].tmsSyncError = r.error || 'Retry failed';
            list[idx].lastWriteError = r.error || 'Retry failed';
          }
          list[idx].updatedAt = new Date().toISOString();
        }
        return list;
      });
    }
    return { ok: true, ...retryRes };
  }));

  app.post('/api/tms/sandbox-ndr', requireRole('tms'), asyncHandler(async (req) => {
    if (!config.tmsApiKey) {
      throw new HttpError(400, 'TMS_API_KEY is not configured in App/.env.');
    }
    const reason_code = String(req.body?.reason_code || 'CUSTOMER_NOT_REACHABLE');
    const language = String(req.body?.language || 'en');
    const customer_name = String(req.body?.customer_name || 'Test Customer');
    const createdNdr = await tmsClient.createSandboxNdr({ reason_code, language, customer_name }, config.tmsApiKey);
    const awb = createdNdr.awb || createdNdr.ndr?.awb;
    const ndrPayload = createdNdr.ndr || (awb ? createdNdr : null);
    let ingested = null;
    if (ndrPayload) {
      ingested = await ingestTmsNdrObject(ndrPayload);
    }
    return {
      ok: true,
      ndr: ndrPayload,
      conversation: ingested ? sanitizeConvForStaff(ingested.conversation) : null,
    };
  }));

  app.post('/api/tms/webhook/register', requireRole('tms'), asyncHandler(async (req) => {
    if (!config.tmsApiKey) throw new HttpError(400, 'TMS_API_KEY is not configured in App/.env.');
    const url = String(req.body?.url || `${config.appBaseUrl}/api/webhooks/tms`).trim();
    const res = await tmsClient.registerWebhook(url, config.tmsApiKey);
    return { ok: true, result: res };
  }));

  app.get('/api/tms/shipments/:awb/timeline', requireRole('tms', 'ops'), asyncHandler(async (req) => {
    const timeline = await getTimeline(req.params.awb);
    return { awb: req.params.awb, timeline };
  }));

  // ---------- OPS PORTAL (/OPS) ----------
  app.get('/api/ops/overview', requireRole('ops'), asyncHandler(async (req) => {
    const { status, reason, brand, language, date, source } = req.query;
    const all = await store.read('conversations.json');
    const nonEval = all.filter((c) => !c.isEval);
    const metrics = computeOpsMetrics(nonEval);

    let filtered = nonEval;
    if (status) {
      if (status === 'open') filtered = filtered.filter((c) => c.status === 'open' || c.status === 'human');
      else if (status === 'rescued_chatbot') filtered = filtered.filter((c) => c.status === 'rescued' && c.resolvedBy !== 'ops');
      else if (status === 'rescued_ops') filtered = filtered.filter((c) => c.status === 'rescued' && c.resolvedBy === 'ops');
      else filtered = filtered.filter((c) => c.status === status);
    }
    if (reason) filtered = filtered.filter((c) => c.reasonCode === reason);
    if (brand) filtered = filtered.filter((c) => String(c.brand).toLowerCase() === String(brand).toLowerCase());
    if (language) filtered = filtered.filter((c) => c.language === language);
    if (source) filtered = filtered.filter((c) => c.source === source);
    if (date) filtered = filtered.filter((c) => String(c.createdAt || '').startsWith(String(date)));

    filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    return {
      metrics,
      aiStatus: getAiRuntimeStatus(),
      conversations: filtered.map(sanitizeConvForStaff),
      facets: {
        brands: [...new Set(nonEval.map((c) => c.brand))].sort(),
        reasons: [...new Set(nonEval.map((c) => c.reasonCode))].sort(),
        languages: [...new Set(nonEval.map((c) => c.language))].sort(),
      },
    };
  }));

  app.get('/api/ops/conversations/:id', requireRole('ops'), asyncHandler(async (req) => {
    const convs = await store.read('conversations.json');
    const conv = convs.find((c) => c.id === req.params.id && !c.isEval);
    if (!conv) throw new HttpError(404, 'Conversation not found.');
    const timeline = await getTimeline(conv.awb);
    return {
      conversation: sanitizeConvForStaff(conv),
      timeline,
    };
  }));

  app.post('/api/ops/conversations/:id/takeover', requireRole('ops'), asyncHandler(async (req) => {
    let updated = null;
    await store.update('conversations.json', (list) => {
      const idx = list.findIndex((c) => c.id === req.params.id && !c.isEval);
      if (idx === -1) throw new HttpError(404, 'Conversation not found.');
      list[idx].mode = 'human';
      list[idx].needsHuman = true;
      list[idx].updatedAt = new Date().toISOString();
      updated = list[idx];
      return list;
    });
    await appendTimelineEvent(updated.awb, {
      type: 'takeover',
      label: 'Human takeover activated',
      detail: `Taken over by ${req.session.name}`,
    });
    return { ok: true, conversation: sanitizeConvForStaff(updated), timeline: await getTimeline(updated.awb) };
  }));

  app.post('/api/ops/conversations/:id/handback', requireRole('ops'), asyncHandler(async (req) => {
    let updated = null;
    await store.update('conversations.json', (list) => {
      const idx = list.findIndex((c) => c.id === req.params.id && !c.isEval);
      if (idx === -1) throw new HttpError(404, 'Conversation not found.');
      list[idx].mode = 'bot';
      list[idx].needsHuman = false;
      if (list[idx].status === 'human') list[idx].status = 'open';
      list[idx].updatedAt = new Date().toISOString();
      updated = list[idx];
      return list;
    });
    await appendTimelineEvent(updated.awb, {
      type: 'takeover',
      label: 'Handed back to chatbot',
      detail: `Handed back by ${req.session.name}`,
    });
    return { ok: true, conversation: sanitizeConvForStaff(updated), timeline: await getTimeline(updated.awb) };
  }));

  app.post('/api/ops/conversations/:id/reply', requireRole('ops'), asyncHandler(async (req) => {
    const updated = await recordOpsTakeoverReply({
      conversationId: req.params.id,
      text: req.body?.text,
      agentName: req.session.name,
    });
    return { ok: true, conversation: sanitizeConvForStaff(updated), timeline: await getTimeline(updated.awb) };
  }));

  app.post('/api/ops/conversations/:id/resolve', requireRole('ops'), asyncHandler(async (req, res) => {
    const { action, payload = {}, note = '' } = req.body || {};
    try {
      const result = await resolveConversationByOps({
        conversationId: req.params.id,
        action: String(action || '').trim(),
        payload,
        note,
        resolvedByName: req.session.name || 'OPS Lead',
        requireNote: true,
        trigger: 'manual',
        allowRto: false,
      });
      return {
        ok: true,
        deduplicated: Boolean(result.deduplicated),
        alreadyResolved: Boolean(result.alreadyResolved),
        conversation: sanitizeConvForStaff(result.conversation),
        timeline: await getTimeline(result.conversation.awb),
      };
    } catch (err) {
      const convs = await store.read('conversations.json');
      const latest = convs.find((c) => c.id === req.params.id && !c.isEval);
      const status = err.status || 502;
      return res.status(status).json({
        error: scrubSecrets(err.message || 'Resolution failed.'),
        idempotencyKey: err.idempotencyKey || latest?.pendingResolution?.idempotencyKey || null,
        conversation: latest ? sanitizeConvForStaff(latest) : null,
        timeline: latest ? await getTimeline(latest.awb) : [],
      });
    }
  }));

  app.post('/api/ops/conversations/:id/reminder', requireRole('ops'), asyncHandler(async (req) => {
    const res = await sendSingleReminderIfDue({ conversationId: req.params.id, force: true });
    if (!res.sent) throw new HttpError(409, `Reminder not sent: ${res.reason}`);
    return {
      ok: true,
      conversation: sanitizeConvForStaff(res.conversation),
      timeline: await getTimeline(res.conversation.awb),
    };
  }));

  // Brand settings (Change #4)
  app.get('/api/ops/brands', requireRole('ops'), asyncHandler(async () => ({
    brands: await getAllBrands(),
  })));

  app.put('/api/ops/brands/:id', requireRole('ops'), asyncHandler(async (req) => {
    const updated = await updateBrandSettings(req.params.id, req.body || {});
    if (!updated) throw new HttpError(404, 'Brand not found.');
    return { ok: true, brand: updated };
  }));

  // Eval Harness (300 sample conversations)
  app.get('/api/ops/eval/info', requireRole('ops'), asyncHandler(async () => {
    const records = loadSampleConversations();
    return {
      availableSamples: records.length,
      aiConfigured: Boolean(config.aiApiKey && config.aiBaseUrl && config.aiModel),
      aiModel: config.aiModel || null,
    };
  }));

  app.post('/api/ops/eval/run', requireRole('ops'), asyncHandler(async (req) => {
    const records = Array.isArray(req.body?.records) && req.body.records.length ? req.body.records : null;
    const useLlm = Boolean(req.body?.useLlm);
    return runSampleEval({ records, useLlm });
  }));

  // ---------- UNGUESSABLE WHATSAPP-STYLE CHAT LINK (Change #2) ----------
  app.get('/api/chat/:token', asyncHandler(async (req) => {
    const token = String(req.params.token || '').trim();
    if (token.length < 16) throw new HttpError(404, 'Chat link not found.');
    const convs = await store.read('conversations.json');
    const conv = convs.find((c) => c.chatToken === token && !c.isEval);
    if (!conv) throw new HttpError(404, 'Chat link not found.');
    return {
      conversation: sanitizeConvForChatLink(conv),
      timeline: await getTimeline(conv.awb),
    };
  }));

  app.post('/api/chat/:token/messages', asyncHandler(async (req) => {
    const token = String(req.params.token || '').trim();
    if (token.length < 16) throw new HttpError(404, 'Chat link not found.');
    const convs = await store.read('conversations.json');
    const conv = convs.find((c) => c.chatToken === token && !c.isEval);
    if (!conv) throw new HttpError(404, 'Chat link not found.');
    const text = String(req.body?.text || '').trim();
    if (!text) throw new HttpError(400, 'Message cannot be empty.');
    const result = await processCustomerMessage({ conversationId: conv.id, text, useLlm: true });
    return {
      conversation: sanitizeConvForChatLink(result.conversation),
      outgoingMessages: result.outgoingMessages,
      timeline: await getTimeline(conv.awb),
    };
  }));

  // ---------- TMS WEBHOOK ----------
  app.post('/api/webhooks/tms', asyncHandler(async (req) => {
    const body = req.body || {};
    const eventType = body.event || body.type || 'ndr.created';
    const ndr = body.data || body.ndr || body;
    if (eventType === 'ndr.created' || ndr.awb) {
      const res = await ingestTmsNdrObject(ndr);
      return { ok: true, created: Boolean(res?.created), conversationId: res?.conversation?.id || null };
    }
    return { ok: true, ignored: true };
  }));

  // ---------- EVAL HOOKS (Change #1: active ONLY when ENABLE_EVAL=true) ----------
  // Supplied tms_api_key is used for reads AND writes, kept in MEMORY ONLY, never in logs or JSON!
  if (evalEnabled) {
    app.post('/api/eval/conversations', asyncHandler(async (req) => {
      const awb = String(req.body?.awb || '').trim();
      const tmsApiKey = String(req.body?.tms_api_key || '').trim();
      if (!awb || !tmsApiKey) {
        throw new HttpError(400, 'Both awb and tms_api_key are required.');
      }
      registerSecret(tmsApiKey);

      // Read shipment's NDR from TMS using the supplied key
      let ndr = null;
      let shipment = null;
      try {
        ndr = await tmsClient.getNdrByAwb(awb, tmsApiKey);
      } catch (err) {
        throw new HttpError(502, scrubSecrets(`Failed to read NDR for ${awb}: ${err.message}`));
      }
      try {
        shipment = await tmsClient.getShipment(awb, tmsApiKey, { timeline: false });
      } catch {
        // Optional enrichment if shipment endpoint is flaky
      }
      const shipObj = shipment?.shipment || shipment || {};

      if (!ndr && !shipObj.awb) {
        throw new HttpError(404, `No NDR or shipment found for AWB ${awb}.`);
      }

      const { conversation } = await createOrGetNdrConversation({
        awb,
        ndrId: ndr?.ndr_id || ndr?.id || `EVAL_NDR_${awb}`,
        brand: ndr?.brand || shipObj.brand || 'Dellivery',
        reasonCode: ndr?.reason_code || ndr?.reason || shipObj.reason_code || 'CUSTOMER_NOT_REACHABLE',
        courierRemark: ndr?.courier_remark || '',
        attemptNo: ndr?.attempt_no || 1,
        attemptedAt: ndr?.attempted_at || new Date().toISOString(),
        codAmount: ndr?.cod_amount || shipObj.cod_amount || 0,
        customer: ndr?.customer || shipObj.customer || {},
        address: ndr?.address || shipObj.address || {},
        items: ndr?.items || shipObj.items || [],
        source: 'eval',
        isEval: true,
        tmsApiKey,
      });

      // Guarantee key is registered in memory only for this conversation
      setEvalTmsKey(conversation.id, tmsApiKey);

      return {
        conversation_id: conversation.id,
        messages: conversation.messages.filter((m) => m.sender === 'bot').map((m) => ({ text: m.text })),
      };
    }));

    app.post('/api/eval/conversations/:id/messages', asyncHandler(async (req) => {
      const convId = req.params.id;
      const text = String(req.body?.text || '').trim();
      if (!text) throw new HttpError(400, 'text is required.');

      const apiKey = getEvalTmsKey(convId);
      if (!apiKey) {
        throw new HttpError(404, 'Eval conversation not found or in-memory TMS key missing.');
      }

      const result = await processCustomerMessage({
        conversationId: convId,
        text,
        explicitTmsApiKey: apiKey,
        useLlm: Boolean(config.aiApiKey && config.aiBaseUrl && config.aiModel),
      });

      return {
        messages: result.outgoingMessages.map((m) => ({ text: m.text })),
      };
    }));
  }
  const distDir = fileURLToPath(new URL('../../dist/', import.meta.url));
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    res.sendFile('index.html', { root: distDir });
  });
  return app;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await ensureBrandsSeeded();
  const app = createApp();
  app.listen(config.port, () => {
    safeLog('log', `Dellivery API running on http://localhost:${config.port} (evalHooks=${config.enableEval})`);
  });

  // Periodic reminder sweep (sends at most 1 reminder per unanswered open conversation)
  const reminderTimer = setInterval(async () => {
    try {
      const convs = await store.read('conversations.json');
      for (const c of convs) {
        if (!c.isEval && c.status === 'open' && !c.reminderSentAt && !c.optedOut && !c.blockedReplies) {
          await sendSingleReminderIfDue({ conversationId: c.id });
        }
      }
    } catch (err) {
      safeLog('warn', `Reminder sweep error: ${err.message}`);
    }
  }, 60 * 1000);
  reminderTimer.unref();

  // Background TMS write retry queue sweep (retries failed/pending writes with SAME Idempotency-Key)
  if (config.tmsApiKey) {
    const retryTimer = setInterval(async () => {
      try {
        const res = await tmsClient.retryQueuedWrites({ apiKey: config.tmsApiKey, force: false });
        if (res.results?.length) {
          await store.update('conversations.json', (list) => {
            for (const r of res.results) {
              const idx = list.findIndex((c) => c.awb === r.awb && !c.isEval);
              if (idx === -1) continue;
              if (r.ok) {
                list[idx].tmsSyncStatus = 'synced';
                list[idx].tmsSyncError = null;
                list[idx].lastWriteError = null;
              } else {
                list[idx].tmsSyncStatus = 'failed';
                list[idx].tmsSyncError = r.error || 'Retry failed';
              }
            }
            return list;
          });
        }
      } catch (err) {
        safeLog('warn', `TMS retry sweep error: ${err.message}`);
      }
    }, 60 * 1000);
    retryTimer.unref();
  }

  // Optional background TMS polling (webhook drops events sometimes per kick-off call)
  if (config.tmsApiKey && config.tmsPollIntervalSeconds > 0) {
    const pollTimer = setInterval(async () => {
      try {
        const rows = await tmsClient.listNdrs({ status: 'open', apiKey: config.tmsApiKey, maxPages: 2 });
        for (const r of rows) {
          await ingestTmsNdrObject(r);
        }
      } catch (err) {
        safeLog('warn', `TMS poll error: ${err.message}`);
      }
    }, Math.max(30, config.tmsPollIntervalSeconds) * 1000);
    pollTimer.unref();
  }
}
