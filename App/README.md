# Dellivery NDR Rescue

Full-stack pilot application that rescues failed cash-on-delivery (COD) shipments via multilingual chat (**English, Hindi, Tamil, Hinglish**), backed by **React + Vite** and **Node + Express** using **JSON-only atomic storage** in `src/Storage` (no Supabase or external database).

## Quick Start

```bash
cd App
npm install
cp .env.example .env   # edit optional TMS_API_KEY / AI_* / ENABLE_EVAL
npm run dev
```

- Frontend: `http://localhost:5173` (proxies `/api` to backend and blocks `src/Storage`, `src/Backend`, and `.env`)
- Backend API: `http://localhost:4000`

## Portals & Prototype Staff Logins

| Route | Purpose | Login |
|---|---|---|
| `/` | Home with centered **Dellivery** brand, Sign In & Sign Up (top right) | Customer account (unique name + Gmail + 10-digit phone + language + password) |
| `/shop` | Customer portal: 5 original sample brands with original SVG logos, order form, Track products, Delivered products (with delivery time), Chat | Customer session |
| `/deliveryperson` | Tabs: Orders, Delivered, Failed. Deliver or Not deliver (`unreachable`, `wrong address`, `not ordered`, `refused`) | `rider` / `rider123` |
| `/TMS` | Tabs: NDR reports, Success NDR, Failed NDR (sorted oldest-first by age). Sync TMS sandbox, create test NDR, view timelines | `tms` / `tms123` |
| `/OPS` | Tabs: Open NDR, Success by chatbot, Failed, Brand Settings, Eval (300 Samples). Filters, takeover/hand-back, unguessable WhatsApp chat link, shipment timeline, KPIs incl. INR cost/rescue | `ops` / `ops123` |
| `/chat/:token` | Standalone WhatsApp-style chat page opened via unguessable link from `/OPS` or `/TMS` (shows live shipment timeline) | Unguessable link token |

> **Note:** Shop orders created locally are clearly labelled **Local only (not in TMS sandbox)** and never hit the live TMS API.

## Environment Variables (`App/.env`)

See [`.env.example`](./.env.example). Leave `AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL` blank to run with the built-in multilingual rule-based fallback.

- `ENABLE_EVAL=true`: Enables the exact eval hooks:
  - `POST /api/eval/conversations` `{ "awb", "tms_api_key" }` → `{ "conversation_id", "messages": [{ "text" }] }`
  - `POST /api/eval/conversations/:id/messages` `{ "text" }` → `{ "messages": [{ "text" }] }`
  - Supplied `tms_api_key` is used for **reads and writes** and kept **strictly in memory** (never logged or written to JSON).
- `TMS_POLL_INTERVAL_SECONDS`: Optional background poller (set e.g. `60` when `TMS_API_KEY` is configured).
- `REMINDER_DELAY_MINUTES`: Delay before sending the single reminder to non-responders.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`: Optional bonus test-mode outbound voice reminder for non-responders.

## Testing & Build

```bash
cd App
npm test
npm run build
```

## Security & Git Hygiene

- All data is stored atomically (temp file + `fsync` + rename via one queued store) in `src/Storage/{users,orders,conversations,timelines,brands,idempotency}.json`.
- `.env`, `src/Storage/*.json`, and the pilot pack (`docs/briefs/*dellivery_pack*`, `*.jsonl`) are git-ignored.
- Customer names, phones, emails, addresses, and pincodes are masked before AI prompts and logs.
- API keys are scrubbed from all logs and errors.

## Deployment Note

Use a host with a persistent disk for `App/src/Storage/` so JSON state survives restarts.
