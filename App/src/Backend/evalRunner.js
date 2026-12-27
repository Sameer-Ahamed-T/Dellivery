import fs from 'node:fs';
import { config } from './config.js';
import { decideNextStep } from './agent.js';
import { getBrandSettings } from './brands.js';
import { estimateCostInr } from './orchestrator.js';

export function loadSampleConversations(customRecords = null) {
  if (Array.isArray(customRecords) && customRecords.length) {
    return customRecords;
  }
  if (!fs.existsSync(config.sampleDatasetPath)) {
    return [];
  }
  const lines = fs.readFileSync(config.sampleDatasetPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function mapIntentToEvalOutcome(intent, action) {
  if (action === 'opt_out' || intent === 'opt_out') return 'opt_out';
  if (action === 'rto' || intent === 'confirm_rto' || intent === 'propose_rto') return 'rto';
  if (action === 'prepaid' || intent === 'confirm_prepaid' || intent === 'propose_prepaid') return 'prepaid';
  if (action === 'reattempt' || intent === 'confirm_reattempt' || intent === 'propose_reattempt') return 'reattempt';
  if (action === 'address_update' || intent === 'confirm_address_update' || intent === 'propose_address_update') return 'address_update';
  if (intent === 'abuse') return 'close_politely';
  if (intent === 'no_promise') return 'no_promise';
  if (intent === 'redirect' || intent === 'handover') return 'redirect';
  return 'unknown';
}

export async function runSampleEval({ records = null, useLlm = false } = {}) {
  const dataset = loadSampleConversations(records);
  if (!dataset.length) {
    throw new Error('No sample conversations available. Import JSONL records or ensure the pilot pack exists.');
  }

  const perLanguage = {};
  const perAction = {};
  const failures = [];
  let correct = 0;
  let totalTokens = 0;
  let rescuedCount = 0;

  const checkPincodeLocal = async (pin) => ({
    serviceable: /^[1-9]\d{5}$/.test(String(pin || '')),
    validFormat: /^[1-9]\d{5}$/.test(String(pin || '')),
  });

  for (const row of dataset) {
    const lang = row.language || 'en';
    const expected = row.gold?.action || 'unknown';
    const brandSettings = await getBrandSettings(row.brand);

    const conv = {
      id: row.conversation_id,
      reasonCode: row.reason_code,
      language: lang,
      brand: row.brand,
      address: { city: row.city || '' },
      customer: { preferred_language: lang },
      pendingAction: null,
      draft: {},
      unclearCount: 0,
    };

    const turns = Array.isArray(row.customer_turns) ? row.customer_turns : [];
    let predicted = 'no_reply';
    let rejectedBadPin = false;
    let finalPayload = null;
    let lastReply = '';

    if (turns.length === 0) {
      predicted = 'no_reply';
    } else {
      for (const turn of turns) {
        const res = await decideNextStep({
          conversation: conv,
          customerText: turn,
          brandSettings,
          checkPincodeFn: checkPincodeLocal,
          useLlm,
        });
        totalTokens += Number(res.tokensUsed || 0);
        conv.pendingAction = res.pendingAction ?? null;
        conv.draft = res.draft ?? {};
        if (res.unclearCount !== undefined) conv.unclearCount = res.unclearCount;
        lastReply = res.reply || lastReply;

        if (res.intent === 'invalid_pincode' && row.gold?.must_reject_pincode) {
          rejectedBadPin = true;
        }
        if (res.executeAction) {
          predicted = mapIntentToEvalOutcome(res.intent, res.executeAction.action);
          finalPayload = res.executeAction.payload;
          break;
        }
        predicted = mapIntentToEvalOutcome(res.intent, null);
      }
    }

    let ok = predicted === expected;
    if (ok && expected === 'address_update' && row.gold?.must_reject_pincode && !rejectedBadPin) {
      ok = false;
    }
    if (ok && expected === 'address_update' && row.gold?.pincode && finalPayload?.pincode !== row.gold.pincode) {
      ok = false;
    }
    if (ok && expected === 'reattempt') {
      if (row.gold?.slot && finalPayload?.slot !== row.gold.slot) ok = false;
      if (typeof row.gold?.day_offset === 'number' && finalPayload?.dayOffset !== row.gold.day_offset) ok = false;
    }

    if (['reattempt', 'address_update', 'prepaid'].includes(predicted)) rescuedCount++;
    if (ok) correct++;
    else if (failures.length < 30) {
      failures.push({
        id: row.conversation_id,
        language: lang,
        reasonCode: row.reason_code,
        expected,
        predicted,
        mustRejectPincode: row.gold?.must_reject_pincode || null,
        rejectedBadPin,
        turns,
        lastReply,
      });
    }

    perLanguage[lang] = perLanguage[lang] || { total: 0, correct: 0 };
    perLanguage[lang].total++;
    if (ok) perLanguage[lang].correct++;

    perAction[expected] = perAction[expected] || { total: 0, correct: 0 };
    perAction[expected].total++;
    if (ok) perAction[expected].correct++;
  }

  // If running in rule-based mode, tokensUsed=0 => compute infra estimate ~₹0.85/rescue vs LLM cost
  const totalLlmCostInr = estimateCostInr(totalTokens);
  const avgInfraInrPerConv = 0.25;
  const totalCostInr = Number((totalLlmCostInr + dataset.length * avgInfraInrPerConv).toFixed(2));
  const costPerRescueInr = rescuedCount > 0 ? Number((totalCostInr / rescuedCount).toFixed(2)) : 0;

  return {
    total: dataset.length,
    correct,
    accuracyPct: Number(((correct / dataset.length) * 100).toFixed(2)),
    rescuedCount,
    totalTokens,
    totalCostInr,
    costPerRescueInr,
    mode: useLlm && config.aiApiKey ? `llm:${config.aiModel}` : 'rule-based fallback',
    perLanguage: Object.fromEntries(
      Object.entries(perLanguage).map(([k, v]) => [k, { ...v, accuracyPct: Number(((v.correct / v.total) * 100).toFixed(2)) }])
    ),
    perAction: Object.fromEntries(
      Object.entries(perAction).map(([k, v]) => [k, { ...v, accuracyPct: Number(((v.correct / v.total) * 100).toFixed(2)) }])
    ),
    failures,
    runAt: new Date().toISOString(),
  };
}
