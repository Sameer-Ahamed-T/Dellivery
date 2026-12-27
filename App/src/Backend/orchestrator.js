import crypto from 'node:crypto';
import { config, registerSecret, safeLog, scrubSecrets } from './config.js';
import { appendTimelineEvent, store } from './store.js';
import { generateChatToken, maskPII } from './security.js';
import { getBrandSettings } from './brands.js';
import { tmsClient, withShipmentLock, makeIdempotencyKey } from './tmsClient.js';
import {
  buildActionSuccessReply,
  buildOpeningMessage,
  buildReminderMessage,
  containsForbiddenPromise,
  decideNextStep,
  extractTakeoverOutcome,
  normalizeLanguage,
  normalizeReasonCode,
  stripPhoneNumbers,
  validateAgentOutput,
} from './agent.js';
import { resolveReattemptDate, isSundayIst } from './dates.js';
import { notifyCustomerEmail, triggerTwilioVoiceReminder } from './notifier.js';

// IN-MEMORY ONLY store for eval-supplied tms_api_key (NEVER logged, NEVER written to JSON!)
const evalKeysByConvId = new Map();

export function setEvalTmsKey(conversationId, apiKey) {
  if (conversationId && apiKey) {
    registerSecret(apiKey);
    evalKeysByConvId.set(conversationId, apiKey);
  }
}

export function getEvalTmsKey(conversationId) {
  return evalKeysByConvId.get(conversationId) || null;
}

export function clearEvalTmsKey(conversationId) {
  evalKeysByConvId.delete(conversationId);
}

export function estimateCostInr(tokensUsed) {
  const tokens = Number(tokensUsed || 0);
  if (tokens <= 0) return 0;
  return Number(((tokens / 1000) * config.aiCostPer1kTokensInr).toFixed(4));
}

function getEffectiveApiKey(conversation, explicitKey) {
  if (explicitKey) return explicitKey;
  if (conversation.isEval) return getEvalTmsKey(conversation.id);
  if (conversation.source === 'tms') return config.tmsApiKey || null;
  return null;
}

export async function createOrGetNdrConversation({
  awb,
  ndrId,
  brand = 'Dellivery',
  reasonCode,
  courierRemark = '',
  attemptNo = 1,
  attemptedAt = new Date().toISOString(),
  codAmount = 0,
  customer = {},
  address = {},
  items = [],
  source = 'local', // 'local' | 'tms' | 'eval'
  orderId = null,
  isEval = false,
  tmsApiKey = null,
}) {
  return withShipmentLock(awb, async () => {
    const existingAll = await store.read('conversations.json');
    const existing = existingAll.find((c) => c.awb === awb && c.ndrId === ndrId && Boolean(c.isEval) === Boolean(isEval));
    if (existing) {
      if (isEval && tmsApiKey) setEvalTmsKey(existing.id, tmsApiKey);
      return { conversation: existing, created: false };
    }

    const brandSettings = await getBrandSettings(brand);
    const preferredLang = normalizeLanguage(customer.preferred_language || customer.language) || 'en';
    const allowedLangs = brandSettings.languages?.length ? brandSettings.languages : ['en', 'hi', 'ta', 'hinglish'];
    const effectiveLang = allowedLangs.includes(preferredLang) ? preferredLang : allowedLangs[0];
    const rc = normalizeReasonCode(reasonCode);

    const openingText = buildOpeningMessage({
      reasonCode: rc,
      language: effectiveLang,
      brand,
      awb,
      tone: brandSettings.tone,
      courierRemark,
    });

    const convId = `CONV_${crypto.randomBytes(6).toString('hex')}`;
    const chatToken = generateChatToken();
    const now = new Date().toISOString();

    const conversation = {
      id: convId,
      chatToken,
      awb,
      ndrId: ndrId || `NDR_${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      orderId,
      brand,
      source, // 'local' | 'tms' | 'eval'
      isEval: Boolean(isEval),
      reasonCode: rc,
      courierRemark,
      attemptNo: Number(attemptNo || 1),
      attemptedAt,
      codAmount: Number(codAmount || 0),
      language: effectiveLang,
      customer: {
        id: customer.id || null,
        name: customer.name || 'Customer',
        phone: customer.phone || '',
        email: customer.email || '',
        preferred_language: customer.preferred_language || customer.language || effectiveLang,
      },
      address: {
        line1: address.line1 || '',
        city: address.city || '',
        pincode: address.pincode || '',
        landmark: address.landmark || '',
      },
      items: Array.isArray(items) ? items : [],
      status: 'open', // open | rescued | failed | human
      outcome: null, // reattempt | address_update | prepaid | rto | opt_out | abuse_closed | no_reply
      outcomePayload: null,
      resolvedBy: null, // chatbot | human
      mode: 'bot', // bot | human
      needsHuman: false,
      optedOut: false,
      blockedReplies: false,
      reminderSentAt: null,
      unclearCount: 0,
      pendingAction: null,
      suggestedResolution: null,
      pendingResolution: null,
      lastWriteError: null,
      resolutionNote: null,
      resolvedByName: null,
      resolutionMethod: null,
      idempotencyKey: null,
      tmsSyncStatus: source === 'local' ? 'local_only' : 'synced',
      tmsSyncError: null,
      aiUnavailable: false,
      aiFallbackReason: null,
      draft: {},
      tokensUsed: 0,
      estimatedCostInr: 0,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      messages: [
        {
          id: crypto.randomUUID(),
          sender: 'bot',
          text: openingText,
          at: now,
          meta: { kind: 'opening', reasonCode: rc, language: effectiveLang },
        },
      ],
    };

    // Never store tmsApiKey in JSON — only in memory map for eval!
    if (isEval && tmsApiKey) {
      setEvalTmsKey(convId, tmsApiKey);
    }

    await store.update('conversations.json', (list) => {
      list.push(conversation);
      return list;
    });

    await appendTimelineEvent(awb, {
      type: 'ndr',
      label: `NDR created (${rc})`,
      detail: `Brand: ${brand} | Source: ${source === 'local' ? 'Local shop (not in TMS sandbox)' : source.toUpperCase()} | Attempt #${conversation.attemptNo}`,
    });
    await appendTimelineEvent(awb, {
      type: 'message',
      label: 'Bot sent opening message',
      detail: maskPII(openingText, conversation.customer),
    });

    if (source !== 'eval' && conversation.customer.email) {
      notifyCustomerEmail({
        to: conversation.customer.email,
        subject: `Action needed for your ${brand} delivery (${awb})`,
        text: `Hi ${conversation.customer.name},\n\n${openingText}\n\nOpen your chat: ${config.appBaseUrl}/chat/${chatToken}`,
      }).catch(() => {});
    }

    return { conversation, created: true };
  });
}

async function applyActionWriteback({ conversation, actionObj, apiKey }) {
  const { action, payload } = actionObj;
  const awb = conversation.awb;
  const ndrEventId = conversation.ndrId;

  // Local shop orders stay local and never call the TMS sandbox
  if (conversation.source === 'local') {
    await appendTimelineEvent(awb, {
      type: 'result',
      label: `Local action recorded: ${action}`,
      detail: 'Order is local to the shop app (not in TMS sandbox)',
    });
    await syncLocalOrderOutcome(conversation, action, payload);
    return { ok: true, local: true };
  }

  // TMS sandbox & eval write-backs use real TMS endpoints with Idempotency-Key
  if (!apiKey) {
    throw new Error('TMS API key missing for TMS write-back.');
  }

  if (action === 'reattempt') {
    return tmsClient.reattempt(
      awb,
      ndrEventId,
      { date: payload.date, slot: payload.slot, note: payload.note || 'Customer confirmed via chat' },
      apiKey
    );
  }
  if (action === 'address_update') {
    return tmsClient.updateAddress(
      awb,
      ndrEventId,
      {
        line1: payload.line1,
        landmark: payload.landmark || '',
        city: payload.city || conversation.address?.city || '',
        pincode: payload.pincode,
      },
      apiKey
    );
  }
  if (action === 'prepaid') {
    return tmsClient.switchToPrepaid(awb, ndrEventId, apiKey);
  }
  if (action === 'rto') {
    return tmsClient.markRto(awb, ndrEventId, payload.reason || 'Customer refused delivery', apiKey);
  }
  if (action === 'opt_out') {
    return tmsClient.optOut(awb, ndrEventId, apiKey);
  }
  throw new Error(`Unsupported action: ${action}`);
}

async function syncLocalOrderOutcome(conversation, action, payload) {
  if (!conversation.orderId) return;
  await store.update('orders.json', (orders) => {
    const idx = orders.findIndex((o) => o.id === conversation.orderId);
    if (idx === -1) return orders;
    const order = orders[idx];
    const now = new Date().toISOString();
    order.updatedAt = now;
    if (action === 'reattempt') {
      order.status = 'reattempt_scheduled';
      order.ndrStatus = 'success';
      order.reattempt = { date: payload.date, slot: payload.slot, note: payload.note || '' };
      order.riderChanges = `Re-attempt on ${payload.date} (${payload.slot})${payload.note ? ` — ${payload.note}` : ''}`;
    } else if (action === 'address_update') {
      order.status = 'reattempt_scheduled';
      order.ndrStatus = 'success';
      order.address = {
        line1: payload.line1,
        landmark: payload.landmark || '',
        city: payload.city || order.address?.city || '',
        pincode: payload.pincode,
      };
      order.riderChanges = `Updated address: ${payload.line1}${payload.landmark ? `, near ${payload.landmark}` : ''}, ${payload.pincode}`;
    } else if (action === 'prepaid') {
      order.status = 'reattempt_scheduled';
      order.ndrStatus = 'success';
      order.paymentMode = 'prepaid';
      order.riderChanges = 'Switched COD to Prepaid online payment';
    } else if (action === 'rto') {
      order.status = 'rto';
      order.ndrStatus = 'failed';
      order.rtoReason = payload.reason || 'Customer refused';
    } else if (action === 'opt_out') {
      order.status = 'failed_ndr';
      order.ndrStatus = 'failed';
      order.optedOut = true;
    }
    return orders;
  });
}

function describeResolutionChange(action, payload) {
  if (action === 'reattempt') return `Re-attempt scheduled for ${payload.date} (${payload.slot})`;
  if (action === 'address_update') {
    return `Address updated: ${payload.line1}${payload.landmark ? `, landmark ${payload.landmark}` : ''}, pincode ${payload.pincode}`;
  }
  if (action === 'prepaid') return 'Switched payment mode to Prepaid';
  if (action === 'rto') return `Marked RTO (${payload.reason || 'Customer refused'})`;
  if (action === 'opt_out') return 'Customer opted out (STOP)';
  return action;
}

function mapActionToIdempotencySuffix(action) {
  if (action === 'address_update') return 'address';
  if (action === 'prepaid') return 'payment-mode';
  if (action === 'opt_out') return 'opt-out';
  return action;
}

export async function validateResolutionPayload({ action, payload = {}, conv, apiKey, allowRto = false }) {
  if (!['reattempt', 'address_update', 'prepaid', 'rto'].includes(action)) {
    const err = new Error('Action must be reattempt, address_update, or prepaid.');
    err.status = 400;
    throw err;
  }
  if (action === 'rto' && !allowRto) {
    const err = new Error('RTO is not a success outcome. Only re-attempt, address update, or prepaid switch can be marked as Success.');
    err.status = 400;
    throw err;
  }

  if (action === 'reattempt') {
    const date = String(payload.date || '').trim();
    const slot = String(payload.slot || '').trim().toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const err = new Error('Re-attempt date must be in YYYY-MM-DD format.');
      err.status = 400;
      throw err;
    }
    if (!['morning', 'afternoon', 'evening'].includes(slot)) {
      const err = new Error('Slot must be morning, afternoon, or evening.');
      err.status = 400;
      throw err;
    }
    const check = resolveReattemptDate({ requestedDate: date });
    if (!check.ok) {
      const err = new Error(
        check.reason === 'sunday' || isSundayIst(date)
          ? `Cannot schedule re-attempt on a Sunday (${date}). Pick a valid working day${check.suggested ? ` (e.g. ${check.suggested})` : ''}.`
          : `Re-attempt date must be from today up to 3 days ahead in IST.`
      );
      err.status = 400;
      throw err;
    }
    return { date, slot, note: String(payload.note || '').trim() };
  }

  if (action === 'address_update') {
    const line1 = String(payload.line1 || '').trim();
    const landmark = String(payload.landmark || '').trim();
    const city = String(payload.city || conv?.address?.city || '').trim();
    const pincode = String(payload.pincode || '').trim();
    if (line1.length < 4) {
      const err = new Error('Enter a valid delivery address line (at least 4 characters).');
      err.status = 400;
      throw err;
    }
    if (!/^[1-9]\d{5}$/.test(pincode)) {
      const err = new Error('Pincode must be a valid 6-digit Indian pincode.');
      err.status = 400;
      throw err;
    }
    if (conv && conv.source !== 'local' && apiKey) {
      await appendTimelineEvent(conv.awb, {
        type: 'api_call',
        label: `TMS GET /v1/pincodes/${pincode}`,
        detail: 'Validating pincode serviceability before Ops resolution',
      });
      const svc = await tmsClient.checkPincode(pincode, apiKey);
      await appendTimelineEvent(conv.awb, {
        type: 'result',
        label: `Pincode ${pincode} ${svc.serviceable ? 'serviceable' : 'not serviceable'}`,
        detail: svc.city ? `City: ${svc.city}` : (svc.reason || ''),
      });
      if (!svc.serviceable) {
        const err = new Error(`Pincode ${pincode} is not serviceable by our courier network.`);
        err.status = 400;
        throw err;
      }
      return { line1, landmark, city: city || svc.city || '', pincode };
    }
    return { line1, landmark, city, pincode };
  }

  if (action === 'prepaid') {
    return { mode: 'prepaid' };
  }

  return { reason: String(payload.reason || 'Customer refused delivery').trim() };
}

// Shared idempotent resolution used by BOTH automatic takeover agreement AND manual "Mark as Success".
export async function resolveConversationByOps({
  conversationId,
  action,
  payload = {},
  note = '',
  resolvedByName = 'OPS Lead',
  explicitTmsApiKey = null,
  requireNote = false,
  trigger = 'manual', // 'manual' | 'auto_takeover'
  allowRto = false,
}) {
  const initialList = await store.read('conversations.json');
  const initial = initialList.find((c) => c.id === conversationId);
  if (!initial) {
    const err = new Error('Conversation not found.');
    err.status = 404;
    throw err;
  }

  return withShipmentLock(initial.awb, async () => {
    const list = await store.read('conversations.json');
    const conv = list.find((c) => c.id === conversationId);
    if (!conv) {
      const err = new Error('Conversation not found.');
      err.status = 404;
      throw err;
    }

    const cleanNote = String(note || '').trim();
    if (requireNote && cleanNote.length < 3) {
      const err = new Error('A short note (at least 3 characters) is required to mark as Success.');
      err.status = 400;
      throw err;
    }
    if (cleanNote && containsForbiddenPromise(cleanNote)) {
      const err = new Error('Do not offer refunds, discounts, cashback, or free delivery in the resolution note.');
      err.status = 400;
      throw err;
    }

    // Double-click / already resolved safety
    if (conv.status === 'rescued' && conv.outcome === action) {
      return {
        ok: true,
        deduplicated: true,
        alreadyResolved: true,
        conversation: conv,
      };
    }

    const apiKey = getEffectiveApiKey(conv, explicitTmsApiKey);
    const validatedPayload = await validateResolutionPayload({
      action,
      payload,
      conv,
      apiKey,
      allowRto,
    });

    const idempotencyKey =
      conv.pendingResolution?.action === action && conv.pendingResolution?.idempotencyKey
        ? conv.pendingResolution.idempotencyKey
        : makeIdempotencyKey(conv.awb, conv.ndrId, mapActionToIdempotencySuffix(action));

    try {
      const writeRes = await applyActionWriteback({
        conversation: conv,
        actionObj: { action, payload: validatedPayload },
        apiKey,
      });

      // Keep local order in sync too if orderId exists on a TMS-linked order
      if (conv.source !== 'local' && conv.orderId) {
        await syncLocalOrderOutcome(conv, action, validatedPayload);
      }

      const now = new Date().toISOString();
      conv.outcome = action;
      conv.outcomePayload = validatedPayload;
      conv.resolvedAt = now;
      conv.resolvedBy = 'ops';
      conv.resolvedByName = resolvedByName;
      conv.resolutionMethod = trigger === 'auto_takeover' ? 'ops_auto_ai' : 'ops_manual';
      conv.resolutionNote = cleanNote || (trigger === 'auto_takeover' ? 'Customer agreed during human takeover (auto-applied by AI)' : '');
      conv.idempotencyKey = writeRes.idempotencyKey || idempotencyKey;
      conv.tmsSyncStatus = conv.source === 'local' ? 'local_only' : 'synced';
      conv.tmsSyncError = null;
      conv.lastWriteError = null;
      conv.pendingResolution = null;
      conv.pendingAction = null;
      conv.suggestedResolution = null;
      conv.updatedAt = now;

      if (action === 'rto') {
        conv.status = 'failed';
      } else {
        conv.status = 'rescued';
        if (action === 'address_update') {
          conv.address = { ...conv.address, ...validatedPayload };
        }
      }

      await store.update('conversations.json', (arr) => {
        const idx = arr.findIndex((x) => x.id === conv.id);
        if (idx !== -1) arr[idx] = conv;
        return arr;
      });

      const changeDesc = describeResolutionChange(action, validatedPayload);
      await appendTimelineEvent(conv.awb, {
        type: 'takeover',
        label: action === 'rto'
          ? `RTO confirmed by ${resolvedByName}`
          : trigger === 'auto_takeover'
            ? `Resolved by Ops (auto-applied after agreement)`
            : `Resolved by Ops (${resolvedByName})`,
        detail: `${changeDesc}${conv.resolutionNote ? ` | Note: ${conv.resolutionNote}` : ''}${conv.optedOut ? ' | Customer remains opted out (no message sent)' : ''} | Idempotency-Key: ${conv.idempotencyKey}`,
      });

      return { ok: true, deduplicated: Boolean(writeRes.deduplicated), conversation: conv };
    } catch (err) {
      const safeErr = scrubSecrets(err.message || String(err));
      const now = new Date().toISOString();
      // Keep NDR OPEN on TMS write failure and save pendingResolution so retry uses the SAME Idempotency-Key
      conv.status = conv.status === 'rescued' ? 'open' : 'open';
      conv.tmsSyncStatus = conv.source === 'local' ? 'local_only' : 'failed';
      conv.tmsSyncError = safeErr;
      conv.lastWriteError = safeErr;
      conv.pendingResolution = {
        action,
        payload: validatedPayload,
        note: cleanNote,
        idempotencyKey,
        failedAt: now,
        error: safeErr,
      };
      conv.updatedAt = now;

      await store.update('conversations.json', (arr) => {
        const idx = arr.findIndex((x) => x.id === conv.id);
        if (idx !== -1) arr[idx] = conv;
        return arr;
      });

      await appendTimelineEvent(conv.awb, {
        type: 'result',
        label: `Ops resolution failed (${action}) — kept open for retry`,
        detail: `${safeErr} | Retry uses same Idempotency-Key: ${idempotencyKey}`,
      });

      const outErr = new Error(safeErr);
      outErr.status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
      outErr.idempotencyKey = idempotencyKey;
      throw outErr;
    }
  });
}

// Called when Ops replies to a customer: keeps AI listening in the background to prefill outcomes.
// NEVER sends any bot messages!
export async function recordOpsTakeoverReply({ conversationId, text, agentName = 'OPS Lead' }) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    const err = new Error('Reply text is required.');
    err.status = 400;
    throw err;
  }
  if (containsForbiddenPromise(cleanText)) {
    const err = new Error('Do not promise refunds, discounts, cashback, or free delivery.');
    err.status = 400;
    throw err;
  }

  const initialList = await store.read('conversations.json');
  const initial = initialList.find((c) => c.id === conversationId && !c.isEval);
  if (!initial) {
    const err = new Error('Conversation not found.');
    err.status = 404;
    throw err;
  }

  return withShipmentLock(initial.awb, async () => {
    let updated = null;
    await store.update('conversations.json', (list) => {
      const idx = list.findIndex((c) => c.id === conversationId && !c.isEval);
      if (idx === -1) {
        const err = new Error('Conversation not found.');
        err.status = 404;
        throw err;
      }
      if (list[idx].optedOut) {
        const err = new Error('Customer opted out (STOP). Cannot send further messages.');
        err.status = 409;
        throw err;
      }
      const now = new Date().toISOString();
      list[idx].mode = 'human';
      list[idx].needsHuman = true;
      list[idx].messages.push({
        id: crypto.randomUUID(),
        sender: 'ops',
        text: cleanText,
        at: now,
        meta: { agent: agentName },
      });

      const extraction = extractTakeoverOutcome({
        text: cleanText,
        sender: 'ops',
        existingSuggested: list[idx].suggestedResolution || list[idx].pendingAction || null,
        addressContext: list[idx].address || {},
      });
      if (extraction.suggested) {
        list[idx].suggestedResolution = extraction.suggested;
      }
      list[idx].updatedAt = now;
      updated = list[idx];
      return list;
    });

    await appendTimelineEvent(updated.awb, {
      type: 'message',
      label: `Human ops replied (${agentName})`,
      detail: maskPII(cleanText, updated.customer),
    });

    if (updated.suggestedResolution) {
      await appendTimelineEvent(updated.awb, {
        type: 'ai_decision',
        label: `AI background extracted draft: ${updated.suggestedResolution.action}`,
        detail: describeResolutionChange(updated.suggestedResolution.action, updated.suggestedResolution.payload),
      });
    }

    return updated;
  });
}

export async function processCustomerMessage({ conversationId, text, explicitTmsApiKey = null, useLlm = true }) {
  const initialList = await store.read('conversations.json');
  const initial = initialList.find((c) => c.id === conversationId);
  if (!initial) throw new Error('Conversation not found.');

  return withShipmentLock(initial.awb, async () => {
    const list = await store.read('conversations.json');
    const conv = list.find((c) => c.id === conversationId);
    if (!conv) throw new Error('Conversation not found.');

    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Message text is required.');

    const now = new Date().toISOString();
    const customerMsg = {
      id: crypto.randomUUID(),
      sender: 'customer',
      text: cleanText,
      at: now,
    };
    conv.messages.push(customerMsg);
    conv.updatedAt = now;

    await appendTimelineEvent(conv.awb, {
      type: 'message',
      label: 'Customer replied',
      detail: maskPII(cleanText, { ...conv.customer, address: conv.address?.line1 }),
    });

    // If customer already opted out or abuse-closed, NEVER send another message!
    if (conv.optedOut || conv.blockedReplies) {
      await appendTimelineEvent(conv.awb, {
        type: 'ai_decision',
        label: conv.optedOut ? 'Suppressed reply (opted out)' : 'Suppressed reply (abuse closed)',
        detail: 'No outbound message sent per safety rule.',
      });
      await store.update('conversations.json', (arr) => {
        const idx = arr.findIndex((x) => x.id === conv.id);
        if (idx !== -1) arr[idx] = conv;
        return arr;
      });
      return { conversation: conv, outgoingMessages: [] };
    }

    // If human has taken over, AI keeps reading in the background and NEVER sends its own messages.
    // If the customer clearly agrees to an extracted outcome, auto-apply it to TMS & rider order.
    if (conv.mode === 'human') {
      const extraction = extractTakeoverOutcome({
        text: cleanText,
        sender: 'customer',
        existingSuggested: conv.suggestedResolution || conv.pendingAction || null,
        addressContext: conv.address || {},
      });

      const apiKey = getEffectiveApiKey(conv, explicitTmsApiKey);

      // Handle STOP opt-out silently during takeover without sending any message!
      if (extraction.optOut) {
        try {
          await applyActionWriteback({ conversation: conv, actionObj: { action: 'opt_out', payload: {} }, apiKey });
        } catch (err) {
          safeLog('warn', `Opt-out TMS write error during takeover for ${conv.awb}: ${err.message}`);
        }
        conv.optedOut = true;
        conv.status = 'failed';
        conv.outcome = 'opt_out';
        conv.resolvedAt = new Date().toISOString();
        conv.resolvedBy = 'ops';
        conv.updatedAt = new Date().toISOString();
        await store.update('conversations.json', (arr) => {
          const idx = arr.findIndex((x) => x.id === conv.id);
          if (idx !== -1) arr[idx] = conv;
          return arr;
        });
        await appendTimelineEvent(conv.awb, {
          type: 'ai_decision',
          label: 'STOP detected during takeover — opted out silently',
          detail: 'No outbound message sent.',
        });
        return { conversation: conv, outgoingMessages: [] };
      }

      if (extraction.suggested) {
        conv.suggestedResolution = extraction.suggested;
      }
      conv.updatedAt = new Date().toISOString();
      await store.update('conversations.json', (arr) => {
        const idx = arr.findIndex((x) => x.id === conv.id);
        if (idx !== -1) arr[idx] = conv;
        return arr;
      });

      await appendTimelineEvent(conv.awb, {
        type: 'ai_decision',
        label: extraction.agreed
          ? `AI background detected customer agreement: ${extraction.suggested.action}`
          : `AI background reading (takeover): ${extraction.intent}`,
        detail: extraction.suggested
          ? `Draft: ${describeResolutionChange(extraction.suggested.action, extraction.suggested.payload)} (no bot message sent)`
          : 'Listening silently in human takeover mode.',
      });

      if (extraction.agreed && extraction.suggested && conv.status !== 'rescued') {
        try {
          const validatedPayload = await validateResolutionPayload({
            action: extraction.suggested.action,
            payload: extraction.suggested.payload,
            conv,
            apiKey,
            allowRto: true,
          });
          const writeRes = await applyActionWriteback({
            conversation: conv,
            actionObj: { action: extraction.suggested.action, payload: validatedPayload },
            apiKey,
          });
          if (conv.source !== 'local' && conv.orderId) {
            await syncLocalOrderOutcome(conv, extraction.suggested.action, validatedPayload);
          }

          const act = extraction.suggested.action;
          const resNow = new Date().toISOString();
          conv.outcome = act;
          conv.outcomePayload = validatedPayload;
          conv.resolvedAt = resNow;
          conv.resolvedBy = 'ops';
          conv.resolvedByName = 'OPS Takeover (Auto AI)';
          conv.resolutionMethod = 'ops_auto_ai';
          conv.resolutionNote = 'Customer clearly agreed during takeover; automatically applied by background AI.';
          conv.idempotencyKey = writeRes.idempotencyKey || makeIdempotencyKey(conv.awb, conv.ndrId, mapActionToIdempotencySuffix(act));
          conv.lastWriteError = null;
          conv.pendingResolution = null;
          conv.pendingAction = null;
          conv.suggestedResolution = null;
          conv.updatedAt = resNow;

          if (act === 'rto') {
            conv.status = 'failed';
          } else {
            conv.status = 'rescued';
            if (act === 'address_update') {
              conv.address = { ...conv.address, ...validatedPayload };
            }
          }

          await store.update('conversations.json', (arr) => {
            const idx = arr.findIndex((x) => x.id === conv.id);
            if (idx !== -1) arr[idx] = conv;
            return arr;
          });

          await appendTimelineEvent(conv.awb, {
            type: 'takeover',
            label: act === 'rto'
              ? 'RTO auto-applied after customer agreement'
              : 'Resolved by Ops (auto-applied after agreement)',
            detail: `${describeResolutionChange(act, validatedPayload)} | No bot message sent | Idempotency-Key: ${conv.idempotencyKey}`,
          });
        } catch (err) {
          const safeErr = scrubSecrets(err.message || String(err));
          const failNow = new Date().toISOString();
          const act = extraction.suggested.action;
          const idempotencyKey = makeIdempotencyKey(conv.awb, conv.ndrId, mapActionToIdempotencySuffix(act));
          conv.status = 'open';
          conv.lastWriteError = safeErr;
          conv.pendingResolution = {
            action: act,
            payload: extraction.suggested.payload,
            note: 'Auto-apply after customer agreement failed; retry from Ops.',
            idempotencyKey,
            failedAt: failNow,
            error: safeErr,
          };
          conv.updatedAt = failNow;
          await store.update('conversations.json', (arr) => {
            const idx = arr.findIndex((x) => x.id === conv.id);
            if (idx !== -1) arr[idx] = conv;
            return arr;
          });
          await appendTimelineEvent(conv.awb, {
            type: 'result',
            label: `Auto-apply failed (${act}) — kept open for Ops retry`,
            detail: `${safeErr} | Idempotency-Key: ${idempotencyKey}`,
          });
        }
      }

      // NEVER send bot messages during human takeover
      return { conversation: conv, outgoingMessages: [] };
    }

    const brandSettings = await getBrandSettings(conv.brand);
    const apiKey = getEffectiveApiKey(conv, explicitTmsApiKey);

    const checkPincodeFn = async (pin) => {
      if (conv.source === 'local' || !apiKey) {
        return { serviceable: /^[1-9]\d{5}$/.test(pin), validFormat: /^[1-9]\d{5}$/.test(pin), local: true };
      }
      await appendTimelineEvent(conv.awb, {
        type: 'api_call',
        label: `TMS GET /v1/pincodes/${pin}`,
        detail: 'Checking pincode serviceability',
      });
      try {
        const result = await tmsClient.checkPincode(pin, apiKey);
        await appendTimelineEvent(conv.awb, {
          type: 'result',
          label: `Pincode ${pin} ${result.serviceable ? 'serviceable' : 'not serviceable'}`,
          detail: result.city ? `City: ${result.city}` : '',
        });
        return result;
      } catch (err) {
        safeLog('warn', `Pincode check error for ${pin}: ${err.message}`);
        return { serviceable: false, validFormat: true, error: scrubSecrets(err.message) };
      }
    };

    const decision = await decideNextStep({
      conversation: conv,
      customerText: cleanText,
      brandSettings,
      checkPincodeFn,
      useLlm,
    });

    conv.language = decision.lang || conv.language;
    conv.pendingAction = decision.pendingAction !== undefined ? decision.pendingAction : null;
    conv.draft = decision.draft !== undefined ? decision.draft : {};
    if (decision.unclearCount !== undefined) conv.unclearCount = decision.unclearCount;
    conv.tokensUsed = (conv.tokensUsed || 0) + Number(decision.tokensUsed || 0);
    conv.estimatedCostInr = estimateCostInr(conv.tokensUsed);
    if (decision.aiUnavailable) {
      conv.aiUnavailable = true;
      conv.aiFallbackReason = decision.aiFallbackReason || 'AI unavailable';
    } else if (decision.aiSource && decision.aiSource.startsWith('llm:')) {
      conv.aiUnavailable = false;
      conv.aiFallbackReason = null;
    }

    await appendTimelineEvent(conv.awb, {
      type: 'ai_decision',
      label: `Agent decision: ${decision.intent}`,
      detail: `Lang=${conv.language} | Source=${decision.aiSource} | Tone=${brandSettings.tone}${decision.languageRestricted ? ' (restricted by brand)' : ''}`,
    });

    const outgoingMessages = [];

    if (decision.executeAction) {
      try {
        const writeRes = await applyActionWriteback({
          conversation: conv,
          actionObj: decision.executeAction,
          apiKey,
        });

        const act = decision.executeAction.action;
        conv.outcome = act;
        conv.outcomePayload = decision.executeAction.payload;
        conv.resolvedAt = new Date().toISOString();
        conv.resolvedBy = 'chatbot';

        if (act === 'opt_out') {
          conv.status = 'failed';
          conv.optedOut = true;
        } else if (act === 'rto') {
          conv.status = 'failed';
        } else {
          conv.status = 'rescued';
          if (act === 'address_update') {
            conv.address = { ...conv.address, ...decision.executeAction.payload };
          }
        }
        conv.tmsSyncStatus = conv.source === 'local' ? 'local_only' : 'synced';
        conv.tmsSyncError = null;
        conv.lastWriteError = null;
        conv.idempotencyKey = writeRes.idempotencyKey || conv.idempotencyKey;

        const successText = decision.reply || buildActionSuccessReply(
          act,
          decision.executeAction.payload,
          conv.language,
          brandSettings.tone,
          Boolean(writeRes.local)
        );
        const validated = validateAgentOutput(successText, conv.language);
        const botMsg = {
          id: crypto.randomUUID(),
          sender: 'bot',
          text: stripPhoneNumbers(validated.text),
          at: new Date().toISOString(),
          meta: { intent: decision.intent, action: act, writeOk: true },
        };
        conv.messages.push(botMsg);
        outgoingMessages.push(botMsg);
      } catch (err) {
        const safeErr = scrubSecrets(err.message || String(err));
        const errText = {
          en: 'Sorry, we could not update your delivery right now because the courier system is temporarily unavailable. I have queued this and escalated it to our operations team.',
          hinglish: 'Maaf kijiye, courier system abhi available nahi hai isliye update save nahi ho paya. Maine yeh retry queue mein daal diya hai aur ops team ko bhej diya hai.',
          hi: 'क्षमा कीजिए, कूरियर सिस्टम अभी उपलब्ध नहीं होने के कारण अपडेट सेव नहीं हो पाया। मैंने इसे पुनः प्रयास के लिए कतार में रखकर ऑप्स टीम को भेज दिया है।',
          ta: 'மன்னிக்கவும், கூரியர் அமைப்பு தற்காலிகமாக கிடைக்காததால் புதுப்பிக்க முடியவில்லை. இதை மீண்டும் முயற்சிக்க வைத்து ஆப்ஸ் குழுவிற்கு அனுப்பியுள்ளேன்.',
        }[conv.language];
        const act = decision.executeAction.action;
        const suffix = act === 'address_update' ? 'address' : act === 'prepaid' ? 'payment-mode' : act === 'opt_out' ? 'opt-out' : act;
        const idemKey = makeIdempotencyKey(conv.awb, conv.ndrId, suffix);
        conv.needsHuman = true;
        conv.status = 'open';
        conv.tmsSyncStatus = conv.source === 'local' ? 'local_only' : 'failed';
        conv.tmsSyncError = safeErr;
        conv.lastWriteError = safeErr;
        conv.pendingResolution = {
          action: act,
          payload: decision.executeAction.payload,
          note: 'Queued after failed chatbot TMS write',
          idempotencyKey: idemKey,
          failedAt: new Date().toISOString(),
          error: safeErr,
        };
        const botMsg = {
          id: crypto.randomUUID(),
          sender: 'bot',
          text: stripPhoneNumbers(errText),
          at: new Date().toISOString(),
          meta: { intent: 'write_failed', error: safeErr },
        };
        conv.messages.push(botMsg);
        outgoingMessages.push(botMsg);
      }
    } else {
      if (decision.blockedReplies) {
        conv.blockedReplies = true;
        conv.status = 'failed';
        conv.outcome = decision.closeOutcome || 'abuse_closed';
        conv.resolvedAt = new Date().toISOString();
        conv.resolvedBy = 'chatbot';
      } else if (decision.handoverHuman || decision.needsHuman) {
        conv.needsHuman = true;
        conv.status = 'human';
        conv.mode = 'human';
      }

      if (decision.reply) {
        const validated = validateAgentOutput(decision.reply, conv.language);
        const botMsg = {
          id: crypto.randomUUID(),
          sender: 'bot',
          text: validated.text,
          at: new Date().toISOString(),
          meta: { intent: decision.intent, sanitized: validated.sanitized },
        };
        conv.messages.push(botMsg);
        outgoingMessages.push(botMsg);
      }
    }

    conv.updatedAt = new Date().toISOString();
    await store.update('conversations.json', (arr) => {
      const idx = arr.findIndex((x) => x.id === conv.id);
      if (idx !== -1) arr[idx] = conv;
      else arr.push(conv);
      return arr;
    });

    if (outgoingMessages.length) {
      await appendTimelineEvent(conv.awb, {
        type: 'message',
        label: 'Bot replied',
        detail: maskPII(outgoingMessages[0].text, conv.customer),
      });
    }

    return { conversation: conv, outgoingMessages };
  });
}

export async function sendSingleReminderIfDue({ conversationId, force = false }) {
  const list = await store.read('conversations.json');
  const conv = list.find((c) => c.id === conversationId);
  if (!conv) return { sent: false, reason: 'not_found' };
  if (conv.optedOut || conv.blockedReplies) return { sent: false, reason: 'opted_out_or_closed' };
  if (conv.status !== 'open' || conv.mode !== 'bot') return { sent: false, reason: 'not_open' };
  if (conv.reminderSentAt) return { sent: false, reason: 'already_sent' };

  const hasCustomerReply = conv.messages.some((m) => m.sender === 'customer');
  if (hasCustomerReply) return { sent: false, reason: 'already_replied' };

  const brandSettings = await getBrandSettings(conv.brand);
  const delayMs = (brandSettings.reminderDelayMinutes || config.reminderDelayMinutes) * 60 * 1000;
  const ageMs = Date.now() - Date.parse(conv.createdAt);
  if (!force && ageMs < delayMs) return { sent: false, reason: 'not_due' };

  const reminderText = buildReminderMessage({
    language: conv.language,
    brand: conv.brand,
    awb: conv.awb,
  });

  const now = new Date().toISOString();
  const msg = {
    id: crypto.randomUUID(),
    sender: 'bot',
    text: reminderText,
    at: now,
    meta: { kind: 'reminder' },
  };

  let updated = null;
  await store.update('conversations.json', (arr) => {
    const idx = arr.findIndex((c) => c.id === conv.id);
    if (idx === -1) return arr;
    if (arr[idx].reminderSentAt || arr[idx].optedOut || arr[idx].blockedReplies) return arr;
    arr[idx].reminderSentAt = now;
    arr[idx].messages.push(msg);
    arr[idx].updatedAt = now;
    updated = arr[idx];
    return arr;
  });

  if (!updated) return { sent: false, reason: 'skipped' };

  await appendTimelineEvent(conv.awb, {
    type: 'reminder',
    label: 'Sent single reminder',
    detail: maskPII(reminderText, conv.customer),
  });

  // Bonus: optional Twilio test-mode voice call hook if env keys are set
  if (conv.customer?.phone && conv.source !== 'eval') {
    const voiceRes = await triggerTwilioVoiceReminder({
      to: conv.customer.phone,
      awb: conv.awb,
      brand: conv.brand,
    });
    if (voiceRes.called) {
      await appendTimelineEvent(conv.awb, {
        type: 'api_call',
        label: 'Twilio voice reminder initiated',
        detail: `Call SID: ${voiceRes.sid || 'test-mode'}`,
      });
    }
  }

  return { sent: true, message: msg, conversation: updated };
}
