# Architecture

One **Node + Express** server with a **React + Vite** frontend. In production, Express also serves the built website. All data is stored as JSON in `App/src/Storage`.

## Diagram

```mermaid
flowchart TD
  rider["Delivery person marks failed"] --> orch["Orchestrator"]
  tms["TMS sandbox"] -->|"webhook or polling"| orch
  orch --> agent["Agent with AI model or rules"]
  orch --> chat["Customer chat"]
  chat --> orch
  orch --> client["TMS client"]
  client --> tms
  orch --> store["JSON storage"]
  store --> ops["Ops console and TMS page"]
  ops -->|"takeover or resolve"| orch
```

## Backend Modules (`App/src/Backend`)

| File | Responsibility |
|---|---|
| `server.js` | API routes, role checks, eval hooks, webhook |
| `orchestrator.js` | Conversation flow and write-back |
| `agent.js` | Understands messages and writes replies |
| `tmsClient.js` | TMS calls, retries, rate limit, idempotency |
| `store.js` | Atomic JSON reads and writes, timelines |
| `security.js` | Password hashing, sessions, PII masking |
| `brands.js` | Brand tone, allowed actions, languages |
| `evalRunner.js` | 300 sample conversation evaluation |

## Data Model

| File | Main fields |
|---|---|
| `users.json` | id, name, email, phone, language, salt, passwordHash |
| `orders.json` | id, awb, customerId, brand, productName, quantity, total, address, status |
| `conversations.json` | id, awb, ndrId, reasonCode, language, messages, status, outcome, mode, optedOut |
| `timelines.json` | per AWB: type, label, detail, time |
| `brands.json` | name, products, tone, allowedActions, languages |
| `idempotency.json` | write key and its result |

A customer has many orders. A failed order opens a conversation, and each AWB has one timeline.

## Failed Delivery Flow

1. The delivery is marked failed, or an NDR arrives from the TMS.
2. A conversation is opened in the customer's language.
3. The customer replies and confirms the outcome.
4. TMS shipments are written back. Shop orders stay local.
5. The timeline and Ops console are updated.

## TMS Reliability

- Limit of 30 requests per minute
- Retry with backoff, honouring `Retry-After`
- `Idempotency-Key` on every write
- Shipment is checked before an uncertain write is retried
- Failed writes are queued and retried

## Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| JSON files | Simple, no database | One server only |
| Web chat instead of WhatsApp | Quick to build and test | No real reply rates |
| Rule fallback | Works when AI is unavailable | Replies are repetitive |
| Confirm before writing | Fewer wrong reschedules | One extra message |
| Eval TMS key in memory only | Never saved to disk | Conversation cannot resume after restart |
| Render free plan | No cost | Sleeps and loses saved data |

## Known Gaps

- TMS webhook has no signature check
- Staff logins are prototype passwords
- Live TMS and AI need more testing
