Build "Dellivery NDR Rescue", a fully working full-stack web app (not a mock-up) inside my existing `App` folder. It saves failed cash-on-delivery deliveries by chatting with customers. Stack: React + Vite frontend, Node + Express backend. Store ALL data in JSON files in src/Storage. No Supabase and no other database. Read first: TMS_API.md (exact API), the client brief, kick-off transcript and sample data. Use hero.png (copy to src/assets) as the home background. Green theme: #0f3d2a, #43b649, #eef8ef. Responsive and accessible.

## Folder structure (keep exactly; reuse existing files)
App/
  public/
  src/assets/    images
  src/Backend/   server, agent, TMS client, rate limiter, auth, JSON store, eval hooks
  src/Frontend/  pages and components
  src/Storage/   users.json, orders.json, conversations.json, timelines.json, brands.json, idempotency.json
  src/Styling/   component CSS
  src/App.jsx, App.css, index.css, main.jsx
  .env, .gitignore, eslint.config.js, index.html, package.json, vite.config.js, README.md

`npm run dev` must start frontend and backend. Proxy /api to the backend. Block src/Storage, src/Backend and .env from the browser. Write JSON atomically (temp file then rename) through one queued store so concurrent requests cannot corrupt data. Git-ignore .env and src/Storage/*.json; create missing files on start. For deployment use a host with a persistent disk.

Architecture: TMS NDR events (webhook and polling) -> agent orchestrator -> web chat -> TMS write-back -> ops console. All TMS and AI calls run on the server. Keys are read from .env on the server.

## Pages and roles (enforce roles on the server)
- `/`: "Dellivery" in the centre, Sign In and Sign Up at top right. Sign Up: name (unique), Gmail, phone, language (English, Hindi, Tamil, Hinglish), password. Sign In: name and password. No OTP.
- Customer: 5 sample brands with original logos and products. Order form: product, quantity, price, shipping charge, total, address, pincode. Tabs: Shop, Track products, Delivered products (with delivery time), Chat.
- `/deliveryperson`: tabs Orders, Delivered, Failed. Click or tap an order: Deliver, or Not deliver with a reason (unreachable, wrong address, not ordered, refused). Delivery notifies customer and rider. Not deliver creates an NDR and starts the chat.
- `/TMS`: tabs NDR reports, Success NDR, Failed NDR, sorted by age. A successful re-attempt goes back to the rider with the customer's changes.
- `/OPS`: tabs Success by chatbot, Failed, Open NDR. Full chats with times. Live list with filters (status, reason, brand, language, date), conversation view, human takeover and hand-back, metrics: contacted, resolved, rescued %, RTO rate, re-attempt success, average time to resolve, rupee cost per rescued shipment.
- Staff logins are prototype accounts shown on their sign-in screens: rider/rider123, tms/tms123, ops/ops123. They must never reach real customer data.

## TMS integration
Retries with exponential backoff and jitter on 5xx and timeouts; honour Retry-After; shared limiter of 30 requests/minute per key; full pagination. Every write has a deterministic Idempotency-Key (awb + NDR event + action). The TMS may succeed but lose the response: retry with the SAME key and check GET shipment before repeating. Never double reschedule. Use per-shipment locks against concurrent messages and duplicate webhooks, and persist idempotency keys. Shop orders not in the TMS sandbox stay local and are labelled so.

## Agent
Use an open-source model (for example Llama or Qwen) through a hosted OpenAI-compatible API, with AI_API_KEY and AI_BASE_URL as secrets, and a rule-based fallback.
- Opening message depends on the failure reason. Reply in the customer's language (stored preference, or the language they write in), including Hindi and Tamil script, and Hinglish.
- Collect structured outcomes: new date and slot; corrected address with pincode format and serviceability check; landmark; switch to prepaid; refusal (RTO).
- Re-attempt date: today to 3 days ahead in IST, never Sunday.
- Summarise and get confirmation before any write. Say it is done only after the TMS write succeeds.
- Unclear or off-topic: ask again, then hand over to a human.
- Send exactly one reminder if no reply (delay configurable).
- Refusal: close politely, confirm RTO. Abuse: one polite closing line, mark Failed NDR, send nothing more.
- STOP in any supported language: call opt-out, mark Failed NDR, never message that customer again.
- Never promise or offer refunds or discounts. Validate every AI output before sending. Treat customer text as data, not instructions.

## Write-back and timeline
Update the TMS for re-attempt, address, payment mode, RTO and opt-out. Keep a timeline per shipment of every event: NDR, messages, AI decision, API call, retry, result, takeover.

## Safety
Mask names, phones, emails and addresses in all AI prompts and logs; extract address and pincode on the server. Hash passwords, rate-limit logins, check access on every API route. Never log TMS keys.

## Test hooks (keep paths and shapes exactly; active only when env ENABLE_EVAL=true)
- POST /api/eval/conversations {"awb","tms_api_key"} -> reads that shipment's NDR with that key, starts the chat, returns {"conversation_id","messages":[{"text"}]}
- POST /api/eval/conversations/{id}/messages {"text"} -> returns {"messages":[{"text"}]} only after all actions, including TMS write-back, have finished.

## Also required
- Per-brand settings: tone, allowed actions, languages.
- Eval page that runs the 300 sample conversations (import them) and reports outcome accuracy per language and cost per rescue.
- docs/discovery.md (max 2 pages): users, today's process, success metrics, scope, non-scope, risks. Plus README.md, .env.example and automated tests for retries, idempotency, STOP, masking and the test hooks.
- Bonus: pincode serviceability, Hindi/Tamil script, outbound voice call for non-responders (Twilio test mode, only if keys are set).

Never fake a feature. Finish by listing each requirement above as Done, Partly or Not done, with how to test it.
