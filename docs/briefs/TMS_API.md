# Dellivery TMS sandbox
Base URL: https://d2fx6o52qv8n2b.cloudfront.net
Auth: `Authorization: Bearer <key>`. Get a key: `POST /v1/sandbox/tenants {"name"}`
Limits: 30 requests/minute per key (429 + Retry-After). Flaky: retry 5xx. Writes accept `Idempotency-Key`.

- GET /v1/ndr?status=open|closed&page=1&per_page=50 (next_page is null at the end; ?awb= for one)
- GET /v1/shipments/{awb} (shipment, status, timeline)
- POST /v1/shipments/{awb}/reattempt {"date":"YYYY-MM-DD","slot":"morning|afternoon|evening","note"}
- POST /v1/shipments/{awb}/address {"line1","landmark","city","pincode"}
- POST /v1/shipments/{awb}/payment-mode {"mode":"prepaid"}
- POST /v1/shipments/{awb}/rto {"reason"}
- POST /v1/shipments/{awb}/opt-out {}
- GET /v1/pincodes/{pincode} (serviceability)
- POST /v1/webhooks {"url"} (ndr.created events)
- POST /v1/sandbox/ndr {"reason_code","language","customer_name"} (create a test NDR)

Re-attempt dates: today to 3 days ahead (IST), not Sunday.
