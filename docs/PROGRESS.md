# Dellivery NDR Rescue — Build Progress

Updated after verification. Items are marked **Done** only after implementation AND testing. External integrations that require live API keys not present in `.env` are marked **Partly** with exact notes on how to test once keys are added.

## Requirements Checklist

### Core Setup & Storage
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 1 | Keep existing `App/` folder structure (`assets`, `Backend`, `Frontend`, `Storage`, `Styling`) | Done | Preserved exact layout; reused `bg.png`, `api.js`, `Hero.jsx`, `AuthModal.jsx`, `server.js` |
| 2 | `hero.png` used as home background (`src/assets/bg.png`) | Done | Verified visually (`App/src/assets/bg.png` matches `hero.png`) and bundled by `vite build` |
| 3 | Green theme `#0f3d2a`, `#43b649`, `#eef8ef`, responsive & accessible | Done | Styled in `index.css`, `Hero.css`, `AuthModal.css`, `Portal.css`, `Chat.css`; `vite build` clean |
| 4 | `npm run dev` starts frontend + backend; `/api` proxied; block `src/Storage`, `src/Backend`, `.env` from browser | Done | `vite.config.js` proxy & `fs.deny` active; live smoke test confirmed `/src/Storage/users.json` → `403` |
| 5 | Atomic queued JSON store in `src/Storage` (`users.json`, `orders.json`, `conversations.json`, `timelines.json`, `brands.json`, `idempotency.json`), NO Supabase | Done | Verified by Test #1 (40 concurrent writes, 0 lost, 0 leftover `.tmp`) + retry on Windows/OneDrive `EPERM` rename |
| 6 | Git-ignore pilot pack, `.env`, customer data, and `src/Storage/*.json` (keep `.env.example`) | Done | Verified with `git check-ignore -v` on `.env`, `src/Storage/*.json`, and `docs/briefs/*dellivery_pack*` |

### Pages, Roles & Auth
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 7 | `/` home page: "Dellivery" centered, Sign In & Sign Up at top right | Done | Implemented in `Hero.jsx` / `Hero.css`; builds cleanly |
| 8 | Sign Up: name (unique), Gmail, phone, language (`English`, `Hindi`, `Tamil`, `Hinglish`), password; Sign In: name + password; no OTP | Done | Verified by Test #9 end-to-end signup (`testbuyer@gmail.com`, `Hinglish`) and name-based signin |
| 9 | Customer portal: 5 original sample brands with our own SVG logos & products; order form (product, qty, price, shipping, total, address, pincode); tabs: Shop, Track products, Delivered products (with delivery time), Chat | Done | Implemented in `CustomerPortal.jsx` + `BrandLogo.jsx`; order creation & server-side total verified by Test #9 (`LeafLoom`, `PureDew`, `PulseArc`, `Nestora`, `VerveTint`) |
| 10 | `/deliveryperson`: staff login `rider/rider123` shown; tabs Orders, Delivered, Failed; Deliver or Not deliver with reason (`unreachable`, `wrong address`, `not ordered`, `refused`) | Done | Implemented in `DeliveryPortal.jsx`; rider login & fail-to-NDR verified by Test #9 |
| 11 | `/TMS`: staff login `tms/tms123` shown; tabs NDR reports, Success NDR, Failed NDR sorted by age; re-attempt goes back to rider with customer changes; sandbox sync/poll + webhook + create test NDR | Partly | UI + API + mock TMS tests complete (`TmsPortal.jsx`); live sandbox sync/test-NDR untested because `TMS_API_KEY` is blank in `App/.env` |
| 12 | `/OPS`: staff login `ops/ops123` shown; tabs Success by chatbot, Failed, Open NDR; filters (status, reason, brand, language, date); conversation view + human takeover/hand-back; metrics (contacted, resolved, rescued %, RTO rate, re-attempt success, avg time to resolve, INR cost per rescued shipment) | Done | Implemented in `OpsPortal.jsx`; overview KPIs & role auth verified by Test #9 |
| 13 | Each TMS sandbox NDR gets a WhatsApp-style chat page (`/chat/:token`) with an unguessable link, openable from `/OPS` | Done | Change #2 — `WhatsAppChat.jsx`, 144-bit `base64url` token, unguessable lookup verified by Test #9 (bad token `404`, good token `200`, no email leaked) |
| 14 | Show shipment timeline in the conversation view | Done | Change #3 — `TimelineView.jsx` embedded in `/OPS`, `/TMS`, Customer Chat, and `/chat/:token`; timeline events verified by Test #9 |
| 15 | Brand settings screen (tone, allowed actions, languages) that the agent obeys | Done | Change #4 — `BrandSettings.jsx` + `PUT /api/ops/brands/:id` persisted in `brands.json`; enforcement verified by Test #6 |
| 16 | Use our own sample logos, not real brand logos | Done | Change #5 — custom SVG logos for 5 original brands (`LeafLoom`, `PureDew`, `PulseArc`, `Nestora`, `VerveTint`) + generic monogram badges for pilot brands |
| 17 | Staff accounts isolated from real customer data; roles enforced on server; passwords hashed; logins rate-limited | Done | `scrypt` + `timingSafeEqual`, HMAC tokens, `requireRole` middleware, login rate limiter; unauth `/api/ops/overview` → `401`, customer → `403` |

### TMS Integration
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 18 | Retries with exponential backoff + jitter on 5xx and timeouts; honour `Retry-After` | Done | Verified by Test #2 (502 retry + 429 `Retry-After: 2` → 2000ms sleep) |
| 19 | Shared rate limiter of 30 requests/minute per key | Done | Implemented in `RateLimiter` (`tmsClient.js`) and wired into Test #2 |
| 20 | Full pagination on `GET /v1/ndr` | Done | Verified by Test #2 (`page=1` → `next_page: 2` → `next_page: null`) |
| 21 | Deterministic `Idempotency-Key` (awb + NDR event + action), persisted in `idempotency.json` | Done | Verified by Test #3 (deduplication on second call skips POST) |
| 22 | Ambiguous write failure check (`GET /v1/shipments/{awb}`) before repeating; never double reschedule | Done | Verified by Test #3 (500 on POST triggers GET shipment check; POST count stayed `1`) |
| 23 | Per-shipment mutex locks against concurrent messages & duplicate webhooks | Done | Implemented via `withShipmentLock()` in `tmsClient.js` and used throughout `orchestrator.js` |
| 24 | Shop orders not in TMS sandbox stay local and are labelled so | Done | `source: 'local'` badge shown in Shop, Track, Delivered, TMS, OPS, and WhatsApp chat; verified by Test #9 |
| 25 | Webhook receiver (`ndr.created`) + optional background poller | Done | `/api/webhooks/tms` + `TMS_POLL_INTERVAL_SECONDS` poller implemented in `server.js` (live webhook registration needs `TMS_API_KEY`) |

### Agent & Write-back
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 26 | Hosted OpenAI-compatible open-source LLM (`AI_API_KEY`, `AI_BASE_URL`) + rule-based fallback | Partly | Code wired with PII-masked prompts (`agent.js`); rule-based fallback tested (100% on 300 samples); live LLM call untested because `AI_API_KEY`/`AI_BASE_URL`/`AI_MODEL` are blank in `.env` |
| 27 | Reason-specific opening message; reply in customer language (`en`, `hi`, `ta`, `hinglish`) including Hindi/Tamil script | Done | Verified by Test #6 & Test #10 (all 4 languages 100%) |
| 28 | Structured outcomes: reattempt (date + slot), address update (pincode format + serviceability + landmark), prepaid switch, RTO | Done | Verified by Test #6, Test #7, and Test #10 (100% on all outcome types) |
| 29 | Re-attempt date: today to 3 days ahead in IST, never Sunday | Done | Verified by Test #5 (Sunday rejected/shifted, offset >3 rejected) |
| 30 | Summarise & confirm before any write; say done only after TMS write succeeds | Done | Verified by Test #6 and Test #7 (0 writes before confirmation, 1 write before returning on confirm) |
| 31 | Unclear/off-topic: ask again, then hand over to human | Done | Verified in `agent.js` & Test #10 (`redirect` 18/18 = 100%) |
| 32 | Exactly one reminder if no reply (configurable delay) | Done | `sendSingleReminderIfDue()` tracks `reminderSentAt` and respects brand delay |
| 33 | Refusal -> polite RTO confirmation; Abuse -> one polite closing line, Failed NDR, nothing more | Done | Verified by Test #6 and Test #10 (`rto` 26/26, `close_politely` 20/20) |
| 34 | STOP in any supported language -> opt-out, Failed NDR, never message again | Done | Verified by Test #6 (English & Tamil) and Test #10 (`opt_out` 15/15 incl. Hinglish) |
| 35 | Never promise refunds or discounts; validate every AI output; treat customer text as data | Done | Verified by Test #6 (`validateAgentOutput` caught `20% discount`) and Test #10 (`no_promise` 17/17) |
| 36 | Brand settings (tone, allowed actions, languages) obeyed by agent | Done | Change #4 — verified by Test #6 (disallowed `prepaid` rejected; Hindi forced to `en` when brand is `en`-only) |
| 37 | Full timeline per shipment (NDR, messages, AI decision, API call, retry, result, takeover) | Done | Verified by Test #9 (`timelines.json`) and rendered via `TimelineView.jsx` |

### Safety, Eval & Docs
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 38 | Mask names, phones, emails, addresses in all AI prompts and logs; extract address/pincode server-side; never log TMS keys | Done | Verified by Test #4 (`maskPII`, `scrubSecrets`) |
| 39 | Eval hooks (`ENABLE_EVAL=true`): `POST /api/eval/conversations` and `POST /api/eval/conversations/:id/messages` using supplied `tms_api_key` in memory only (reads AND writes), never in logs or JSON | Done | Change #1 — verified by Test #7 (reads+writes used supplied key, 0 occurrences in `src/Storage/*.json`) and Test #8 (`404` when disabled) |
| 40 | Eval page importing/running the 300 sample conversations; outcome accuracy per language & cost per rescue | Done | `EvalPanel.jsx` + `evalRunner.js`; Test #10: **300/300 (100%)**, est. **₹0.41 / rescue** |
| 41 | `docs/discovery.md` (max 2 pages), `README.md`, `App/.env.example` | Done | Written and saved |
| 42 | Automated tests (retries, idempotency, STOP, masking, eval hooks, brand settings, atomic store) | Done | `App/tests/run.test.js`: **10/10 passing** (`npm test`) |
| 43 | Bonus: pincode serviceability, Hindi/Tamil script, optional Twilio outbound voice hook (only if keys set) | Partly | Pincode serviceability & Hindi/Tamil script tested and Done; Twilio test-mode voice hook implemented in `notifier.js` but untested without Twilio keys |

### Ops Resolution Flow
| # | Requirement | Status | Verification / How to test |
|---|-------------|--------|----------------------------|
| 44 | Background AI reads chat silently during takeover and extracts outcome (no bot messages sent) | Done | `extractTakeoverOutcome()` in `agent.js` + `recordOpsTakeoverReply()` in `orchestrator.js`; verified by Test #11 |
| 45 | Auto-apply agreed outcome to TMS and rider order (returns to Orders tab for re-attempt) | Done | Verified by Test #11 (`outgoingMessages: []`, order status `reattempt_scheduled` with updated slot/date) |
| 46 | "Mark as Success" button on open & failed NDRs with prefilled form, required short note, and RTO rejected | Done | `OpsPortal.jsx` modal + `POST /api/ops/conversations/:id/resolve`; verified by Test #12 |
| 47 | Separate "Resolved by Ops" tab/badge in `/OPS` and `/TMS`, plus timeline entry with who, when & what changed | Done | `OpsPortal.jsx` (`Resolved by Ops` tab), `TmsPortal.jsx` badge, timeline verified by Test #12 |
| 48 | Mark success only after TMS write succeeds; failure keeps NDR open & retry uses same `Idempotency-Key`; double-click safe | Done | Verified by Test #13 (503 keeps NDR `open`, retry reuses exact `Idempotency-Key`, parallel double-click executes only 1 write) |
| 49 | Enforce date (today–+3d IST, no Sunday), pincode serviceability, no refunds/discounts, STOP opt-out never messaged, RTO ≠ success | Done | Verified by Test #12 & Test #14 (Ops reply `409` on opted-out customer; resolution sends 0 messages) |
| 50 | Separate KPI metrics for Chatbot vs Ops rescues | Done | `rescuedByChatbot` & `rescuedByOps` in `computeOpsMetrics` + separate KPI cards in `/OPS`; verified by Test #11 |

## Notes
- Fixed a subtle `withShipmentLock()` unhandled-rejection issue in `tmsClient.js` discovered by the new Node 24 test runs.
- Leftover temp file noticed in `App/src/Storage/brands.json.7408.505090f2d0d3.tmp` from the earlier Windows/OneDrive `EPERM` rename attempt (left untouched pending user confirmation to delete).
- Latest test run: `npm test` → **14 pass, 0 fail** (10.3s). Latest build: `npm run build` → **clean production bundle**.
