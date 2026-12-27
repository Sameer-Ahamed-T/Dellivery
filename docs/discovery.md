# Dellivery NDR Rescue — Discovery Brief

## 1. Users & Stakeholders
- **Head of Last-Mile Ops (Ritu Malhotra):** Needs RTO rate down from 31% → <24%, re-attempt success >70%, median resolve time <2 hours, and cost per rescued shipment well under ₹10.
- **NDR Desk Lead & Agents (Fatima's 40-person Gurugram team):** Currently call customers manually from spreadsheets (~35% reach). Need a live `/OPS` console to monitor every chat, filter by status/reason/brand/language/date, take over delicate/angry threads, inspect full shipment timelines, and configure per-brand guardrails.
- **Field Delivery Riders:** Need accurate re-attempt instructions (new date/slot, corrected address/landmark, prepaid flag) on their next run without duplicate stops or courier penalties.
- **COD Customers (pan-India):** Speak English, Hinglish (Roman script, north India), Hindi (Devanagari, UP/Bihar), and Tamil (Tamil script, TN). Need fast, respectful chat within 30 minutes of a failed attempt without spam.
- **Brand Partners & Legal:** Prohibit unauthorized discount/refund promises, mandate PII masking in third-party AI logs, and require immediate permanent opt-out on `STOP`.

## 2. Today's Process vs Pilot Flow
- **Today:** Failed attempt → manual spreadsheet export → cold phone calls (slow, ~35% reach, often after shipment is already marked RTO) → ₹150–200 two-way freight loss per RTO.
- **Pilot Flow:** TMS NDR event (webhook + paginated polling) → server-side orchestrator creates an unguessable WhatsApp-style chat link (`/chat/:token`) → multilingual AI agent (with rule-based fallback) collects structured outcome respecting brand settings → summarises & confirms → idempotent TMS write-back (re-attempt, address, prepaid, RTO, opt-out) → `/OPS` live view with full shipment timeline & human takeover.

## 3. Success Metrics (4-Week Pilot)
| Metric | Baseline | Target |
|---|---|---|
| RTO rate on pilot brands | 31% | < 24% |
| Re-attempt success rate | ~35% reach | > 70% |
| Median time to resolve | Hours/days | < 2 hours |
| Cost per rescued shipment | Manual call desk | < ₹10 (est. ₹0.35–₹1.50 in chat/LLM mode) |
| Duplicate re-attempts | Occasional vendor incident | 0 (enforced via `Idempotency-Key` + GET verify) |

## 4. Scope (In)
- Full-stack React + Vite + Express app using atomic queued JSON files in `src/Storage` (no Supabase/DB).
- Role-protected portals: Customer Shop (5 original brands with original SVG logos), `/deliveryperson`, `/TMS`, `/OPS`, and standalone unguessable `/chat/:token` WhatsApp-style pages.
- Flaky-safe TMS client: 30 req/min/key limiter, exponential backoff + jitter on 5xx/timeouts, `Retry-After` on 429, full pagination, deterministic persisted `Idempotency-Key`, GET-before-retry verification, per-shipment locks.
- Multilingual agent (English, Hindi, Tamil, Hinglish) obeying per-brand tone, allowed actions, and languages; optional hosted OpenAI-compatible open-source LLM with rule-based fallback.
- PII masking in prompts/logs, in-memory-only eval `tms_api_key` hooks, 300-sample eval harness, and automated tests.

## 5. Non-Scope (Out)
- Production payment gateway processing (TMS emits prepaid link; local shop records status only).
- Real WhatsApp Business API / Meta BSP approval (simulated via standalone unguessable WhatsApp-style web link).
- Live SMS/telephony carrier billing (Twilio voice hook is included strictly as optional test-mode behind env keys).
- Refunds, discounts, coupons, or free delivery offers.
- Real brand trademarks/logos (shop uses 5 original fictional brands; pilot brands use generic geometric monogram badges).

## 6. Key Risks & Mitigations
1. **TMS double-booking / lost responses:** Mitigated by deterministic `Idempotency-Key` (`awb:ndr:action`), persisted `idempotency.json`, `GET /v1/shipments/{awb}` check before retrying ambiguous writes, and per-shipment mutex locks.
2. **Rate limit bursts & dropped webhooks:** Mitigated by shared 30 req/min/key sliding-window limiter, `Retry-After` honouring, and optional background polling alongside webhooks.
3. **PII / secret leakage to AI or Git:** Mitigated by server-side `maskPII()`, `scrubSecrets()`, in-memory-only eval `tms_api_key` storage, Vite `fs.deny`, and `.gitignore` covering `.env`, pilot pack, and `src/Storage/*.json`.
4. **Prompt injection / unauthorized promises:** Customer text is treated strictly as untrusted data; output validator strips discount/refund promises; writes require explicit confirmation and obey brand `allowedActions`.
5. **Customer annoyance / legal risk:** Exactly one reminder max, immediate polite closure on abuse (no write-back), and immediate irreversible opt-out on `STOP` in any supported language.
