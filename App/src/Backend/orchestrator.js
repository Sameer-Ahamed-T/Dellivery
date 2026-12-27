import crypto from 'node:crypto';
import { config, registerSecret, safeLog, scrubSecrets } from './config.js';
import { appendTimelineEvent, store } from './store.js';
import { generateChatToken, maskPII } from './security.js';
import { getBrandSettings } from './brands.js';
import { tmsClient, withShipmentLock } from './tmsClient.js';
import {
  buildActionSuccessReply,
  buildOpeningMessage,
  buildReminderMessage,
  decideNextStep,
  normalizeLanguage,
  normalizeReasonCode,
  validateAgentOutput,
} from './agent.js';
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
      order.riderChanges = `Re-attempt on ${payload.date} (${payload.slot})`;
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

    // If human has taken over, do not auto-reply with bot
    if (conv.mode === 'human') {
      await appendTimelineEvent(conv.awb, {
        type: 'ai_decision',
        label: 'Awaiting human agent',
        detail: 'Conversation is in human takeover mode.',
      });
      await store.update('conversations.json', (arr) => {
        const idx = arr.findIndex((x) => x.id === conv.id);
        if (idx !== -1) arr[idx] = conv;
        return arr;
      });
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
          text: validated.text,
          at: new Date().toISOString(),
          meta: { intent: decision.intent, action: act, writeOk: true },
        };
        conv.messages.push(botMsg);
        outgoingMessages.push(botMsg);
      } catch (err) {
        const errText = {
          en: 'Sorry, we could not update your delivery right now because the courier system is temporarily unavailable. I have escalated this to our operations team.',
          hinglish: 'Maaf kijiye, courier system abhi available nahi hai isliye update save nahi ho paya. Maine yeh ops team ko escalate kar diya hai.',
          hi: 'क्षमा कीजिए, कूरियर सिस्टम अभी उपलब्ध नहीं होने के कारण अपडेट सेव नहीं हो पाया। मैंने इसे ऑप्स टीम को भेज दिया है।',
          ta: 'மன்னிக்கவும், கூரியர் அமைப்பு தற்காலிகமாக கிடைக்காததால் புதுப்பிக்க முடியவில்லை. இதை எங்கள் ஆப்ஸ் குழுவிற்கு அனுப்பியுள்ளேன்.',
        }[conv.language];
        conv.needsHuman = true;
        conv.status = 'human';
        const botMsg = {
          id: crypto.randomUUID(),
          sender: 'bot',
          text: errText,
          at: new Date().toISOString(),
          meta: { intent: 'write_failed', error: scrubSecrets(err.message) },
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
