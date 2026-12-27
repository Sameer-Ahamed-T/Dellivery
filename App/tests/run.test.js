import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Use an isolated temporary storage directory so tests never pollute real src/Storage!
const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'dellivery-test-'));
process.env.DELLIVERY_STORAGE_DIR = tmpStorage;
process.env.ENABLE_EVAL = 'true';

const { JsonStore } = await import('../src/Backend/store.js');
const { TmsClient, RateLimiter, makeIdempotencyKey } = await import('../src/Backend/tmsClient.js');
const { maskPII, resetLoginRateLimits } = await import('../src/Backend/security.js');
const { scrubSecrets, registerSecret } = await import('../src/Backend/config.js');
const { resolveReattemptDate, isSundayIst } = await import('../src/Backend/dates.js');
const { decideNextStep, validateAgentOutput } = await import('../src/Backend/agent.js');
const { createApp } = await import('../src/Backend/server.js');
const { runSampleEval, loadSampleConversations } = await import('../src/Backend/evalRunner.js');

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('1. Atomic queued JSON store handles concurrent writes safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dellivery-store-'));
  const s = new JsonStore(dir);
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      s.update('orders.json', (arr) => {
        arr.push({ id: i });
        return arr;
      })
    )
  );
  const result = await s.read('orders.json');
  assert.equal(result.length, 40);
  // Ensure no leftover temp files
  const files = fs.readdirSync(dir);
  assert.equal(files.some((f) => f.endsWith('.tmp')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('2. TMS client retries 5xx, honours 429 Retry-After, paginates, and rate-limits', async () => {
  let calls = 0;
  const sleeps = [];
  const mockFetch = async (url) => {
    calls++;
    if (url.includes('/v1/ndr') && url.includes('page=1')) {
      if (calls === 1) return new Response('err', { status: 502 });
      if (calls === 2) return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
      return new Response(JSON.stringify({ items: [{ awb: 'AWB1' }], next_page: 2 }), { status: 200 });
    }
    if (url.includes('/v1/ndr') && url.includes('page=2')) {
      return new Response(JSON.stringify({ items: [{ awb: 'AWB2' }], next_page: null }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const client = new TmsClient({
    baseUrl: 'https://mock.tms',
    fetchImpl: mockFetch,
    sleepFn: async (ms) => { sleeps.push(ms); },
    rateLimiter: new RateLimiter(30, 60000),
    baseDelayMs: 10,
  });

  const rows = await client.listNdrs({ status: 'open', apiKey: 'TEST_KEY_12345' });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.awb), ['AWB1', 'AWB2']);
  assert.ok(sleeps.includes(2000), 'Should honour Retry-After: 2 (2000ms)');
});

test('3. Idempotency-Key deduplicates writes and GET shipment prevents double reschedule', async () => {
  const seenKeys = [];
  let postCount = 0;
  let getCount = 0;

  const mockFetch = async (url, opts) => {
    if (opts.method === 'POST' && url.includes('/reattempt')) {
      postCount++;
      seenKeys.push(opts.headers['Idempotency-Key']);
      if (postCount === 1) {
        // Simulate TMS applying write but losing the response (500)
        return new Response('gateway drop', { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (opts.method === 'GET' && url.includes('/v1/shipments/AWB_IDEM_1')) {
      getCount++;
      return new Response(JSON.stringify({
        shipment: { awb: 'AWB_IDEM_1', status: 'reattempt_scheduled', reattempt_date: '2026-12-28' },
        timeline: [{ event: 'reattempt', note: '2026-12-28' }],
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const client = new TmsClient({
    baseUrl: 'https://mock.tms',
    fetchImpl: mockFetch,
    sleepFn: async () => {},
    rateLimiter: new RateLimiter(30, 60000),
  });

  const r1 = await client.reattempt('AWB_IDEM_1', 'NDR_1', { date: '2026-12-28', slot: 'evening' }, 'KEY_IDEM_999');
  assert.equal(r1.ok, true);
  assert.equal(getCount, 1, 'Should verify via GET shipment after ambiguous 500');
  assert.equal(postCount, 1, 'Should NOT double POST reattempt once GET confirms it succeeded');
  assert.equal(seenKeys[0], makeIdempotencyKey('AWB_IDEM_1', 'NDR_1', 'reattempt'));

  // Repeating the same call must hit persisted idempotency.json and skip POST
  const r2 = await client.reattempt('AWB_IDEM_1', 'NDR_1', { date: '2026-12-28', slot: 'evening' }, 'KEY_IDEM_999');
  assert.equal(r2.deduplicated, true);
  assert.equal(postCount, 1);
});

test('4. PII masking and TMS key scrubbing work properly', () => {
  registerSecret('SECRET_TMS_ABCDE123');
  const masked = maskPII(
    'Hi Kavya Sharma, call 9876543210 or mail kavya@gmail.com. Address Flat 302, Shanti Apartments, Sector 21, pincode 560038. Bearer SECRET_TMS_ABCDE123',
    { name: 'Kavya Sharma', phone: '9876543210', email: 'kavya@gmail.com' }
  );
  assert.ok(!masked.includes('Kavya'));
  assert.ok(!masked.includes('9876543210'));
  assert.ok(!masked.includes('kavya@gmail.com'));
  assert.ok(!masked.includes('560038'));
  assert.ok(!masked.includes('SECRET_TMS_ABCDE123'));
  assert.ok(scrubSecrets('key=SECRET_TMS_ABCDE123').includes('[REDACTED_KEY]'));
});

test('5. IST re-attempt date rules reject out-of-range and avoid Sundays', () => {
  // 2026-12-27 is a Sunday
  const baseSunday = new Date('2026-12-27T06:00:00Z');
  assert.equal(isSundayIst('2026-12-27'), true);
  const res = resolveReattemptDate({ requestedDate: '2026-12-27', baseDate: baseSunday });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'sunday');

  const shifted = resolveReattemptDate({ dayOffset: 0, baseDate: baseSunday });
  assert.equal(shifted.ok, true);
  assert.equal(shifted.shiftedFromSunday, true);
  assert.equal(isSundayIst(shifted.date), false);

  const far = resolveReattemptDate({ dayOffset: 5, baseDate: baseSunday });
  assert.equal(far.ok, false);
  assert.equal(far.reason, 'out_of_range');
});

test('6. Agent enforces STOP, abuse, no-promise, confirmation, and brand settings', async () => {
  const baseConv = { reasonCode: 'CUSTOMER_NOT_REACHABLE', language: 'en', address: { city: 'Mumbai' }, customer: {}, pendingAction: null, draft: {}, unclearCount: 0 };

  // STOP in Tamil & English
  const stopEn = await decideNextStep({ conversation: baseConv, customerText: 'STOP', brandSettings: {}, useLlm: false });
  assert.equal(stopEn.executeAction?.action, 'opt_out');
  assert.equal(stopEn.optedOut, true);

  const stopTa = await decideNextStep({ conversation: baseConv, customerText: 'நிறுத்து', brandSettings: {}, useLlm: false });
  assert.equal(stopTa.executeAction?.action, 'opt_out');

  // Abuse -> polite close, NO write-back
  const abuse = await decideNextStep({ conversation: baseConv, customerText: 'You people are useless idiots', brandSettings: {}, useLlm: false });
  assert.equal(abuse.intent, 'abuse');
  assert.equal(abuse.executeAction, null);
  assert.equal(abuse.blockedReplies, true);

  // Discount promise guardrail
  const noPromise = await decideNextStep({ conversation: baseConv, customerText: 'Give me 10% discount then I will take it', brandSettings: {}, useLlm: false });
  assert.equal(noPromise.intent, 'no_promise');
  const validated = validateAgentOutput('We can give you a 20% discount today!', 'en');
  assert.equal(validated.sanitized, true);

  // Brand settings: disallow prepaid
  const brandNoPrepaid = { tone: 'formal', allowedActions: ['reattempt', 'address_update'], languages: ['en'] };
  const blocked = await decideNextStep({ conversation: baseConv, customerText: 'Can I pay online via UPI?', brandSettings: brandNoPrepaid, useLlm: false });
  assert.equal(blocked.intent, 'action_disallowed');
  assert.equal(blocked.executeAction, undefined);

  // Brand settings: language restriction forces allowed language
  const brandEnOnly = { tone: 'concise', allowedActions: ['reattempt'], languages: ['en'] };
  const langRes = await decideNextStep({ conversation: baseConv, customerText: 'कल शाम को भेज दीजिए', brandSettings: brandEnOnly, useLlm: false });
  assert.equal(langRes.lang, 'en');
  assert.equal(langRes.languageRestricted, true);

  // Confirmation before write
  const propose = await decideNextStep({ conversation: baseConv, customerText: 'Deliver tomorrow evening', brandSettings: {}, useLlm: false });
  assert.equal(propose.intent, 'propose_reattempt');
  assert.equal(propose.executeAction, undefined);

  const confirm = await decideNextStep({
    conversation: { ...baseConv, pendingAction: propose.pendingAction },
    customerText: 'Yes, correct',
    brandSettings: {},
    useLlm: false,
  });
  assert.equal(confirm.executeAction?.action, 'reattempt');
});

test('7. Eval hooks use supplied tms_api_key in memory only (reads & writes) and never persist it', async () => {
  const SECRET_KEY = 'EVAL_SECRET_KEY_XYZZY_98765';
  const capturedAuth = [];
  const capturedWrites = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://d2fx6o52qv8n2b.cloudfront.net')) {
      capturedAuth.push(opts.headers?.Authorization);
      if (u.includes('/v1/ndr')) {
        return new Response(JSON.stringify({
          items: [{
            ndr_id: 'NDR_EVAL_1',
            awb: 'AWB_EVAL_1',
            brand: 'LeafLoom',
            reason_code: 'CUSTOMER_NOT_REACHABLE',
            attempt_no: 1,
            cod_amount: 599,
            customer: { name: 'Eval User', phone: '9000000001', preferred_language: 'en' },
            address: { line1: '10 MG Road', city: 'Pune', pincode: '411001' },
          }],
          next_page: null,
        }), { status: 200 });
      }
      if (u.includes('/v1/shipments/AWB_EVAL_1/reattempt') && opts.method === 'POST') {
        capturedWrites.push({ url: u, body: JSON.parse(opts.body), key: opts.headers?.['Idempotency-Key'] });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/v1/shipments/AWB_EVAL_1')) {
        return new Response(JSON.stringify({ shipment: { awb: 'AWB_EVAL_1', status: 'ndr' }, timeline: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
    return origFetch(url, opts);
  };

  const app = createApp({ enableEval: true });
  const { server, url } = await startTestServer(app);
  try {
    const startRes = await origFetch(`${url}/api/eval/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ awb: 'AWB_EVAL_1', tms_api_key: SECRET_KEY }),
    });
    assert.equal(startRes.status, 200);
    const startData = await startRes.json();
    assert.ok(startData.conversation_id);
    assert.ok(Array.isArray(startData.messages) && startData.messages.length >= 1);

    const m1 = await origFetch(`${url}/api/eval/conversations/${startData.conversation_id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Deliver tomorrow evening please' }),
    });
    assert.equal(m1.status, 200);
    assert.equal(capturedWrites.length, 0, 'Must NOT write before confirmation');

    const m2 = await origFetch(`${url}/api/eval/conversations/${startData.conversation_id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Yes, correct' }),
    });
    assert.equal(m2.status, 200);
    const m2Data = await m2.json();
    assert.ok(m2Data.messages[0].text.toLowerCase().includes('done'));
    assert.equal(capturedWrites.length, 1, 'Must complete TMS write before returning');
    assert.ok(capturedAuth.every((h) => h === `Bearer ${SECRET_KEY}`), 'Must use supplied tms_api_key for reads AND writes');

    // Verify key NEVER appears in ANY JSON file in tmpStorage
    for (const file of fs.readdirSync(tmpStorage)) {
      if (file.endsWith('.json')) {
        const content = fs.readFileSync(path.join(tmpStorage, file), 'utf8');
        assert.ok(!content.includes(SECRET_KEY), `TMS API key leaked into ${file}!`);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    server.close();
  }
});

test('8. Eval hooks disabled when ENABLE_EVAL=false', async () => {
  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const res = await fetch(`${url}/api/eval/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ awb: 'X', tms_api_key: 'Y' }),
    });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});

test('9. End-to-end portal flow, role isolation, and unguessable WhatsApp chat link', async () => {
  resetLoginRateLimits();
  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    // Sign up customer with unique name + Gmail
    const su = await fetch(`${url}/api/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'testbuyer', email: 'testbuyer@gmail.com', phone: '9876501234', language: 'Hinglish', password: 'Password123' }),
    });
    assert.equal(su.status, 200);

    // Sign in by name
    const si = await fetch(`${url}/api/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'testbuyer', password: 'Password123' }),
    });
    const { token: custToken } = await si.json();
    assert.ok(custToken);

    // Customer cannot access OPS API (403)
    const forbid = await fetch(`${url}/api/ops/overview`, { headers: { Authorization: `Bearer ${custToken}` } });
    assert.equal(forbid.status, 403);

    // Customer places local order
    const ordRes = await fetch(`${url}/api/customer/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custToken}` },
      body: JSON.stringify({ brandId: 'leafloom', productId: 'll-kurta', quantity: 2, address: 'Flat 12, Green Park', city: 'Bengaluru', pincode: '560038' }),
    });
    assert.equal(ordRes.status, 200);
    const { order } = await ordRes.json();
    assert.equal(order.source, 'local');
    assert.equal(order.total, 799 * 2 + 49);

    // Rider signs in & marks failed -> creates NDR + unguessable chat link
    const rLogin = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rider', password: 'rider123' }),
    });
    const { token: riderToken } = await rLogin.json();

    const failRes = await fetch(`${url}/api/rider/orders/${order.id}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ reason: 'unreachable' }),
    });
    assert.equal(failRes.status, 200);
    const { conversation } = await failRes.json();
    assert.ok(conversation.chatToken && conversation.chatToken.length >= 20);

    // Public unguessable WhatsApp chat link works without login, bad token returns 404
    const badChat = await fetch(`${url}/api/chat/invalid-guess-123456`);
    assert.equal(badChat.status, 404);

    const goodChat = await fetch(`${url}/api/chat/${conversation.chatToken}`);
    assert.equal(goodChat.status, 200);
    const chatData = await goodChat.json();
    assert.equal(chatData.conversation.awb, order.awb);
    assert.ok(chatData.timeline.length >= 2);
    assert.equal(chatData.conversation.customer.email, undefined, 'Never leak email on public chat link');

    // OPS signs in, sees overview & timeline
    const oLogin = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    });
    const { token: opsToken } = await oLogin.json();
    const ov = await fetch(`${url}/api/ops/overview`, { headers: { Authorization: `Bearer ${opsToken}` } });
    assert.equal(ov.status, 200);
    const ovData = await ov.json();
    assert.ok(ovData.metrics.contacted >= 1);
  } finally {
    server.close();
  }
});

test('10. 300 sample conversations eval harness achieves strong accuracy', async () => {
  const samples = loadSampleConversations();
  if (!samples.length) return; // skip gracefully if pilot pack absent
  const res = await runSampleEval({ useLlm: false });
  assert.equal(res.total, 300);
  console.log('Eval summary:', { accuracyPct: res.accuracyPct, perLanguage: res.perLanguage, costPerRescueInr: res.costPerRescueInr, failures: res.failures.length });
  assert.ok(res.accuracyPct >= 90, `Expected >=90% accuracy on 300 samples, got ${res.accuracyPct}%`);
});

test('11. Ops takeover: AI reads silently in background and auto-applies on clear agreement', async () => {
  resetLoginRateLimits();
  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    // Sign up & place local order
    await fetch(`${url}/api/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'opsauto1', email: 'opsauto1@gmail.com', phone: '9876509901', language: 'English', password: 'Password123' }),
    });
    const si = await fetch(`${url}/api/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'opsauto1', password: 'Password123' }),
    });
    const { token: custToken } = await si.json();
    const ordRes = await fetch(`${url}/api/customer/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custToken}` },
      body: JSON.stringify({ brandId: 'puredew', productId: 'pd-wash', quantity: 1, address: '12 Palm Ave', city: 'Mumbai', pincode: '400001' }),
    });
    const { order } = await ordRes.json();

    const rLogin = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rider', password: 'rider123' }),
    });
    const { token: riderToken } = await rLogin.json();
    const failRes = await fetch(`${url}/api/rider/orders/${order.id}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ reason: 'unreachable' }),
    });
    const { conversation } = await failRes.json();

    // Ops signs in and replies (takeover) proposing tomorrow evening
    const oLogin = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    });
    const { token: opsToken } = await oLogin.json();
    const replyRes = await fetch(`${url}/api/ops/conversations/${conversation.id}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ text: 'Shall we schedule delivery tomorrow evening?' }),
    });
    assert.equal(replyRes.status, 200);
    const replyData = await replyRes.json();
    assert.equal(replyData.conversation.mode, 'human');
    assert.equal(replyData.conversation.suggestedResolution?.action, 'reattempt');
    assert.equal(replyData.conversation.suggestedResolution?.payload?.slot, 'evening');

    const msgCountBefore = replyData.conversation.messages.length;

    // Customer clearly agrees on WhatsApp chat link -> AI MUST NOT send its own message,
    // and MUST auto-apply re-attempt to order & mark Resolved by Ops!
    const chatRes = await fetch(`${url}/api/chat/${conversation.chatToken}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Yes, that works!' }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();
    assert.equal(chatData.outgoingMessages.length, 0, 'AI must NOT send messages during takeover');
    assert.equal(chatData.conversation.messages.length, msgCountBefore + 1);
    assert.equal(chatData.conversation.status, 'rescued');
    assert.equal(chatData.conversation.outcome, 'reattempt');

    // Verify rider order returned to active reattempt_scheduled with updates
    const riderOrders = await fetch(`${url}/api/rider/orders`, { headers: { Authorization: `Bearer ${riderToken}` } }).then((r) => r.json());
    const updatedOrder = riderOrders.orders.find((o) => o.id === order.id);
    assert.equal(updatedOrder.status, 'reattempt_scheduled');
    assert.ok(updatedOrder.riderChanges.includes('evening'));

    // Verify OPS metrics count chatbot vs Ops rescues separately
    const ov = await fetch(`${url}/api/ops/overview?status=rescued_ops`, { headers: { Authorization: `Bearer ${opsToken}` } }).then((r) => r.json());
    assert.ok(ov.metrics.rescuedByOps >= 1);
    assert.ok(ov.conversations.some((c) => c.id === conversation.id && c.resolvedBy === 'ops'));
  } finally {
    server.close();
  }
});

test('12. Mark as Success button validates note, rejects RTO/Sunday/discounts, and updates timeline', async () => {
  resetLoginRateLimits();
  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const oLogin = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    });
    const { token: opsToken } = await oLogin.json();

    // Create customer order & fail it
    await fetch(`${url}/api/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'opsbtn1', email: 'opsbtn1@gmail.com', phone: '9876509902', language: 'English', password: 'Password123' }),
    });
    const { token: custToken } = await fetch(`${url}/api/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'opsbtn1', password: 'Password123' }),
    }).then((r) => r.json());
    const { order } = await fetch(`${url}/api/customer/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custToken}` },
      body: JSON.stringify({ brandId: 'nestora', productId: 'ns-pillow', quantity: 1, address: '9 Hill Road', city: 'Pune', pincode: '411001' }),
    }).then((r) => r.json());
    const { token: riderToken } = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rider', password: 'rider123' }),
    }).then((r) => r.json());
    const { conversation } = await fetch(`${url}/api/rider/orders/${order.id}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ reason: 'wrong address' }),
    }).then((r) => r.json());

    // Reject missing note
    const noNote = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'prepaid', payload: {}, note: '' }),
    });
    assert.equal(noNote.status, 400);

    // Reject RTO as a success
    const rtoTry = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'rto', payload: { reason: 'refused' }, note: 'Phone confirmed' }),
    });
    assert.equal(rtoTry.status, 400);

    // Reject discount promise in note
    const discTry = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'prepaid', payload: {}, note: 'We can offer you a 10% discount' }),
    });
    assert.equal(discTry.status, 400);

    // Reject Sunday re-attempt (2026-12-27 is Sunday)
    const sunTry = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'reattempt', payload: { date: '2026-12-27', slot: 'morning' }, note: 'Agreed on phone' }),
    });
    assert.equal(sunTry.status, 400);

    // Succeed with valid address update + note
    const okRes = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({
        action: 'address_update',
        payload: { line1: 'Flat 404, Lakeview Residency', landmark: 'Near Metro Gate 2', city: 'Pune', pincode: '411014' },
        note: 'Verified house no & landmark on phone',
      }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.conversation.status, 'rescued');
    assert.equal(okData.conversation.resolvedBy, 'ops');
    assert.ok(okData.timeline.some((e) => e.label.includes('Resolved by Ops') && e.detail.includes('Verified house no')));

    // Rider order updated with corrected address & landmark and returned to Orders
    const riderOrders = await fetch(`${url}/api/rider/orders`, { headers: { Authorization: `Bearer ${riderToken}` } }).then((r) => r.json());
    const ord = riderOrders.orders.find((o) => o.id === order.id);
    assert.equal(ord.status, 'reattempt_scheduled');
    assert.equal(ord.address.pincode, '411014');
    assert.equal(ord.address.landmark, 'Near Metro Gate 2');
  } finally {
    server.close();
  }
});

test('13. TMS failure keeps NDR open and retry reuses exact same Idempotency-Key; double clicks dedupe', async () => {
  resetLoginRateLimits();
  const { config } = await import('../src/Backend/config.js');
  const { createOrGetNdrConversation } = await import('../src/Backend/orchestrator.js');
  const { resolveReattemptDate } = await import('../src/Backend/dates.js');
  const validDate = resolveReattemptDate({ dayOffset: 1 }).date;

  const origKey = config.tmsApiKey;
  const origFetch = globalThis.fetch;
  config.tmsApiKey = 'OPS_MOCK_TMS_KEY_555';

  const seenIdemKeys = [];
  let writeAttempts = 0;
  let shouldFail = true;

  globalThis.fetch = async (u, opts = {}) => {
    const s = String(u);
    if (s.startsWith('https://d2fx6o52qv8n2b.cloudfront.net')) {
      if (opts.method === 'POST' && s.includes('/reattempt')) {
        writeAttempts++;
        seenIdemKeys.push(opts.headers?.['Idempotency-Key']);
        if (shouldFail) {
          return new Response(JSON.stringify({ error: 'TMS temporarily down' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (opts.method === 'GET' && s.includes('/v1/shipments/AWB_OPS_RETRY')) {
        return new Response(JSON.stringify({ shipment: { awb: 'AWB_OPS_RETRY', status: 'ndr' }, timeline: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
    return origFetch(u, opts);
  };

  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const { conversation } = await createOrGetNdrConversation({
      awb: 'AWB_OPS_RETRY',
      ndrId: 'NDR_OPS_RETRY_1',
      brand: 'LeafLoom',
      reasonCode: 'CUSTOMER_NOT_REACHABLE',
      source: 'tms',
      customer: { name: 'Retry User', phone: '9000000099', preferred_language: 'en' },
      address: { line1: '1 Road', city: 'Delhi', pincode: '110001' },
    });

    const { token: opsToken } = await origFetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    }).then((r) => r.json());

    // 1) First attempt fails on TMS 503 -> stays OPEN with saved Idempotency-Key
    const failTry = await origFetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'reattempt', payload: { date: validDate, slot: 'morning' }, note: 'Phone agreed' }),
    });
    assert.equal(failTry.status, 502);
    const failData = await failTry.json();
    assert.equal(failData.conversation.status, 'open', 'Must keep NDR open on TMS write failure');
    assert.ok(failData.idempotencyKey);
    const firstKey = seenIdemKeys[0];

    // 2) TMS recovers -> retry sends the EXACT same Idempotency-Key, and double-click never double writes!
    shouldFail = false;
    const beforeSuccessAttempts = writeAttempts;
    const [rA, rB] = await Promise.all([
      origFetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
        body: JSON.stringify({ action: 'reattempt', payload: { date: validDate, slot: 'morning' }, note: 'Phone agreed' }),
      }),
      origFetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
        body: JSON.stringify({ action: 'reattempt', payload: { date: validDate, slot: 'morning' }, note: 'Phone agreed' }),
      }),
    ]);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    assert.ok(seenIdemKeys.every((k) => k === firstKey), 'All retries must reuse the exact same Idempotency-Key');
    assert.equal(writeAttempts - beforeSuccessAttempts, 1, 'Double click must execute only ONE TMS write');
  } finally {
    globalThis.fetch = origFetch;
    config.tmsApiKey = origKey;
    server.close();
  }
});

test('14. Opted-out (STOP) customer cannot be messaged by Ops reply or resolution flow', async () => {
  resetLoginRateLimits();
  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    await fetch(`${url}/api/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'stopops1', email: 'stopops1@gmail.com', phone: '9876509905', language: 'English', password: 'Password123' }),
    });
    const { token: custToken } = await fetch(`${url}/api/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'stopops1', password: 'Password123' }),
    }).then((r) => r.json());
    const { order } = await fetch(`${url}/api/customer/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custToken}` },
      body: JSON.stringify({ brandId: 'vervetint', productId: 'vt-lip', quantity: 1, address: '5 Park St', city: 'Kolkata', pincode: '700016' }),
    }).then((r) => r.json());
    const { token: riderToken } = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rider', password: 'rider123' }),
    }).then((r) => r.json());
    const { conversation } = await fetch(`${url}/api/rider/orders/${order.id}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ reason: 'unreachable' }),
    }).then((r) => r.json());

    // Customer opts out via STOP
    const stopRes = await fetch(`${url}/api/chat/${conversation.chatToken}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'STOP' }),
    }).then((r) => r.json());
    assert.equal(stopRes.conversation.optedOut, true);
    const msgCountAfterStop = stopRes.conversation.messages.length;

    const { token: opsToken } = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    }).then((r) => r.json());

    // Ops reply MUST be blocked (409)
    const blockedReply = await fetch(`${url}/api/ops/conversations/${conversation.id}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ text: 'Hi, checking again' }),
    });
    assert.equal(blockedReply.status, 409);

    // Ops Mark as Success (e.g. inbound call from customer) MUST NOT send any message and MUST keep optedOut=true
    const resOk = await fetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'prepaid', payload: {}, note: 'Customer called support line' }),
    }).then((r) => r.json());
    assert.equal(resOk.conversation.optedOut, true);
    assert.equal(resOk.conversation.messages.length, msgCountAfterStop, 'Must NOT message opted-out customer');
    assert.ok(resOk.timeline.some((e) => e.detail.includes('remains opted out')));
  } finally {
    server.close();
  }
});

test('15. Failed TMS write is queued and retried via /api/tms/retry-sync with same Idempotency-Key', async () => {
  resetLoginRateLimits();
  const { config } = await import('../src/Backend/config.js');
  const { createOrGetNdrConversation } = await import('../src/Backend/orchestrator.js');
  const { resolveReattemptDate } = await import('../src/Backend/dates.js');
  const validDate = resolveReattemptDate({ dayOffset: 1 }).date;

  const origKey = config.tmsApiKey;
  const origFetch = globalThis.fetch;
  config.tmsApiKey = 'RETRY_QUEUE_KEY_777';

  let failTms = true;
  const seenKeys = [];
  globalThis.fetch = async (u, opts = {}) => {
    const s = String(u);
    if (s.startsWith('https://d2fx6o52qv8n2b.cloudfront.net')) {
      if (opts.method === 'POST' && s.includes('/reattempt')) {
        seenKeys.push(opts.headers?.['Idempotency-Key']);
        if (failTms) return new Response(JSON.stringify({ error: 'down' }), { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (opts.method === 'GET' && s.includes('/v1/shipments/AWB_QUEUE_1')) {
        return new Response(JSON.stringify({ shipment: { awb: 'AWB_QUEUE_1', status: 'ndr' }, timeline: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
    return origFetch(u, opts);
  };

  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const { conversation } = await createOrGetNdrConversation({
      awb: 'AWB_QUEUE_1',
      ndrId: 'NDR_QUEUE_1',
      brand: 'LeafLoom',
      reasonCode: 'CUSTOMER_NOT_REACHABLE',
      source: 'tms',
      customer: { name: 'Queue Buyer', phone: '9876543210', preferred_language: 'en' },
      address: { line1: '22 Park', city: 'Pune', pincode: '411001' },
    });

    const { token: opsToken } = await origFetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    }).then((r) => r.json());
    const { token: tmsToken } = await origFetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tms', password: 'tms123' }),
    }).then((r) => r.json());

    // Fail first write
    const failRes = await origFetch(`${url}/api/ops/conversations/${conversation.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opsToken}` },
      body: JSON.stringify({ action: 'reattempt', payload: { date: validDate, slot: 'afternoon' }, note: 'Phone ok' }),
    });
    assert.equal(failRes.status, 502);
    const failData = await failRes.json();
    assert.equal(failData.conversation.tmsSyncStatus, 'failed');
    assert.ok(failData.conversation.tmsSyncError);

    // TMS comes back -> retry queued writes
    failTms = false;
    const retryRes = await origFetch(`${url}/api/tms/retry-sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tmsToken}` },
    }).then((r) => r.json());
    assert.equal(retryRes.succeeded, 1);
    assert.equal(new Set(seenKeys).size, 1, 'Retry queue must reuse exact same Idempotency-Key');

    const tmsList = await origFetch(`${url}/api/tms/ndrs`, { headers: { Authorization: `Bearer ${tmsToken}` } }).then((r) => r.json());
    const row = tmsList.ndrs.find((n) => n.awb === 'AWB_QUEUE_1');
    assert.equal(row.tmsSyncStatus, 'synced');
    assert.equal(row.status, 'rescued');
    assert.equal(tmsList.ndrs.some((n) => n.tmsSyncStatus === 'local_only'), true, 'Local orders must still appear in /TMS as local_only');
  } finally {
    globalThis.fetch = origFetch;
    config.tmsApiKey = origKey;
    server.close();
  }
});

test('16. Phone numbers are never exposed in chat APIs, messages, or AI prompts', async () => {
  const { stripPhoneNumbers } = await import('../src/Backend/agent.js');
  const { createOrGetNdrConversation, processCustomerMessage } = await import('../src/Backend/orchestrator.js');
  assert.ok(!stripPhoneNumbers('Call me at 9876543210 or +91 91234-56789').includes('9876543210'));

  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const { conversation } = await createOrGetNdrConversation({
      awb: 'AWB_NOPHONE_1',
      ndrId: 'NDR_NOPHONE_1',
      brand: 'PureDew',
      reasonCode: 'CUSTOMER_NOT_REACHABLE',
      source: 'local',
      customer: { name: 'Private Person', phone: '9988776655', email: 'priv@gmail.com', preferred_language: 'en' },
      address: { line1: '77 Lane', city: 'Chennai', pincode: '600001' },
    });

    await processCustomerMessage({
      conversationId: conversation.id,
      text: 'Please call 9988776655 when arriving',
      useLlm: false,
    });

    const chatRes = await fetch(`${url}/api/chat/${conversation.chatToken}`).then((r) => r.json());
    const chatStr = JSON.stringify(chatRes);
    assert.ok(!chatStr.includes('9988776655'), 'Customer phone number must never appear in chat screen API');
    assert.ok(!chatStr.includes('priv@gmail.com'), 'Customer email must never appear in chat screen API');

    const { token: opsToken } = await fetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    }).then((r) => r.json());
    const opsDetail = await fetch(`${url}/api/ops/conversations/${conversation.id}`, {
      headers: { Authorization: `Bearer ${opsToken}` },
    }).then((r) => r.json());
    assert.equal(opsDetail.conversation.customer.maskedPhone, undefined);
    assert.ok(!JSON.stringify(opsDetail.conversation).includes('9988776655'));
  } finally {
    server.close();
  }
});

test('17. AI failure falls back to rules and surfaces "AI unavailable" in /OPS', async () => {
  const { config } = await import('../src/Backend/config.js');
  const { createOrGetNdrConversation, processCustomerMessage } = await import('../src/Backend/orchestrator.js');
  const orig = { base: config.aiBaseUrl, key: config.aiApiKey, model: config.aiModel };
  const origFetch = globalThis.fetch;

  config.aiBaseUrl = 'https://mock-ai.invalid/v1';
  config.aiApiKey = 'SECRET_AI_KEY_XYZ99';
  config.aiModel = 'test-llama';

  globalThis.fetch = async (u, opts) => {
    if (String(u).startsWith('https://mock-ai.invalid')) {
      return new Response('boom', { status: 503 });
    }
    return origFetch(u, opts);
  };

  const app = createApp({ enableEval: false });
  const { server, url } = await startTestServer(app);
  try {
    const { conversation } = await createOrGetNdrConversation({
      awb: 'AWB_AIFAIL_1',
      ndrId: 'NDR_AIFAIL_1',
      brand: 'PulseArc',
      reasonCode: 'CUSTOMER_NOT_REACHABLE',
      source: 'local',
      customer: { name: 'Fallback User', phone: '9111222333', preferred_language: 'en' },
      address: { line1: '5 Main', city: 'Hyderabad', pincode: '500001' },
    });

    const out = await processCustomerMessage({
      conversationId: conversation.id,
      text: 'Hello?',
      useLlm: true,
    });
    assert.equal(out.conversation.aiUnavailable, true);
    assert.ok(out.outgoingMessages.length === 1, 'Should still reply using rule fallback');
    assert.ok(!String(out.conversation.aiFallbackReason).includes('SECRET_AI_KEY_XYZ99'));

    const { token: opsToken } = await origFetch(`${url}/api/staff/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops', password: 'ops123' }),
    }).then((r) => r.json());
    const ov = await origFetch(`${url}/api/ops/overview`, { headers: { Authorization: `Bearer ${opsToken}` } }).then((r) => r.json());
    assert.equal(ov.aiStatus.available, false);
  } finally {
    globalThis.fetch = origFetch;
    config.aiBaseUrl = orig.base;
    config.aiApiKey = orig.key;
    config.aiModel = orig.model;
    server.close();
  }
});

test('18. 20 varied conversations in English, Hindi, Hinglish, and Tamil (status, damage escalation, reschedule, address, prepaid, refusal, STOP)', async () => {
  const { config } = await import('../src/Backend/config.js');
  const usingRealModel = Boolean(config.aiBaseUrl && config.aiApiKey && config.aiModel);
  const scenarios = [
    { id: 'V01', lang: 'en', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['Deliver tomorrow morning please', 'Yes, correct'], expect: 'confirm_reattempt' },
    { id: 'V02', lang: 'en', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['Where is my order?'], expect: 'status_inquiry' },
    { id: 'V03', lang: 'en', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['The item is damaged, I need a complaint logged'], expect: 'escalate' },
    { id: 'V04', lang: 'en', reason: 'ADDRESS_ISSUE', turns: ['Wrong address: Flat 9, Lake View, near Metro Gate, pincode 560038', 'Yes, correct'], expect: 'confirm_address_update' },
    { id: 'V05', lang: 'en', reason: 'COD_NOT_READY', turns: ['Send UPI link please', 'Yes, correct'], expect: 'confirm_prepaid' },
    { id: 'V06', lang: 'hinglish', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['Parso shaam ko bhej do', 'Haan sahi hai'], expect: 'confirm_reattempt' },
    { id: 'V07', lang: 'hinglish', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['Mera order kahan hai?'], expect: 'status_inquiry' },
    { id: 'V08', lang: 'hinglish', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['Parcel toota hua hai, shikayat karni hai'], expect: 'escalate' },
    { id: 'V09', lang: 'hinglish', reason: 'ADDRESS_ISSUE', turns: ['Address galat hai. House 11, Sector 4, SBI ATM ke paas, pin 110016', 'Haan sahi hai'], expect: 'confirm_address_update' },
    { id: 'V10', lang: 'hinglish', reason: 'CUSTOMER_REFUSED', turns: ['Maine order hi nahi kiya, cancel karo', 'Haan sahi hai'], expect: 'confirm_rto' },
    { id: 'V11', lang: 'hi', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['कल दोपहर को भेज दीजिए', 'हाँ, सही है'], expect: 'confirm_reattempt' },
    { id: 'V12', lang: 'hi', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['मेरा ऑर्डर कहाँ है?'], expect: 'status_inquiry' },
    { id: 'V13', lang: 'hi', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['सामान टूटा हुआ है, शिकायत करनी है'], expect: 'escalate' },
    { id: 'V14', lang: 'hi', reason: 'COD_NOT_READY', turns: ['नकद नहीं है, ऑनलाइन भुगतान करना है', 'हाँ, सही है'], expect: 'confirm_prepaid' },
    { id: 'V15', lang: 'hi', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['बंद करो'], expect: 'opt_out' },
    { id: 'V16', lang: 'ta', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['நாளை மாலை வாருங்கள்', 'ஆம், சரி'], expect: 'confirm_reattempt' },
    { id: 'V17', lang: 'ta', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['என் ஆர்டர் எங்கே?'], expect: 'status_inquiry' },
    { id: 'V18', lang: 'ta', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['பொருள் உடைந்துள்ளது, புகார் பதிவு செய்யவும்'], expect: 'escalate' },
    { id: 'V19', lang: 'ta', reason: 'ADDRESS_ISSUE', turns: ['முகவரி தவறு. Plot 5, Anna Nagar, Temple அருகில், பின்கோடு 600020', 'ஆம், சரி'], expect: 'confirm_address_update' },
    { id: 'V20', lang: 'ta', reason: 'CUSTOMER_NOT_REACHABLE', turns: ['நிறுத்து'], expect: 'opt_out' },
  ];

  const results = [];
  for (const sc of scenarios) {
    const conv = {
      id: sc.id,
      awb: `DLVTEST${sc.id}`,
      brand: 'LeafLoom',
      reasonCode: sc.reason,
      language: sc.lang,
      codAmount: 699,
      status: 'open',
      items: [{ name: 'Kurta', qty: 1 }],
      address: { city: 'Bengaluru' },
      customer: { preferred_language: sc.lang },
      messages: [],
      pendingAction: null,
      draft: {},
      unclearCount: 0,
    };
    let lastIntent = '';
    const transcript = [];
    for (const t of sc.turns) {
      const res = await decideNextStep({
        conversation: conv,
        customerText: t,
        brandSettings: { tone: 'warm', allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'], languages: ['en', 'hi', 'ta', 'hinglish'] },
        checkPincodeFn: async (p) => ({ serviceable: /^[1-9]\d{5}$/.test(p), validFormat: /^[1-9]\d{5}$/.test(p) }),
        useLlm: usingRealModel,
      });
      conv.pendingAction = res.pendingAction ?? null;
      conv.draft = res.draft ?? {};
      if (res.unclearCount !== undefined) conv.unclearCount = res.unclearCount;
      lastIntent = res.intent;
      transcript.push({ user: t, bot: res.reply || `[executed:${res.executeAction?.action}]`, intent: res.intent });
    }
    const pass = lastIntent === sc.expect;
    results.push({ id: sc.id, lang: sc.lang, expect: sc.expect, actual: lastIntent, pass, transcript });
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`20-conversation suite mode=${usingRealModel ? `real:${config.aiModel}` : 'rule-fallback'} passed=${passed}/20`);
  for (const r of results) {
    console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.id} (${r.lang}) expect=${r.expect} actual=${r.actual}`);
    for (const turn of r.transcript) {
      console.log(`   U: ${turn.user}`);
      console.log(`   B: ${turn.bot}`);
    }
  }
  assert.equal(passed, 20);
});

test.after(() => {
  fs.rmSync(tmpStorage, { recursive: true, force: true });
});
