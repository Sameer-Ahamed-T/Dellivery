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

test.after(() => {
  fs.rmSync(tmpStorage, { recursive: true, force: true });
});
