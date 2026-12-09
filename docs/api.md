# Fixerity API guide

The machine-readable document is generated from the routes the server actually registers:

```
GET http://localhost:4000/openapi.json
```

Every operation there carries `x-fixerity-source-endpoint` (defined in the v1.1 architecture document) or `x-fixerity-extension` (added by this implementation). A test fails if a route is registered without documentation. The browser client in `apps/web/src/lib/api.ts` is hand-written against these shapes (it is not generated).

## Conventions

- JSON, `/v1/` prefix, money in integer cents, timestamps in UTC ISO-8601, ids are UUIDs.
- `Authorization: Bearer <JWT>`. Identity and tenant always come from the token; a different `customer_id`/`shop_id` in a request is refused. Unknown fields are rejected (400), not ignored.
- **Errors** always look like `{"error": {"code", "message", "request_id", "details?"}}`. A resource you may not see and a resource that does not exist both answer `403 FORBIDDEN` with no detail.
- **Idempotency:** every mutating endpoint accepts `Idempotency-Key: <uuid>`. The response is stored for 24 h per caller + method + path; the same key with a different body is `409 IDEMPOTENCY_KEY_REUSED`. Money operations additionally use durable keys in the database that outlive that cache.
- **Pagination:** `?page=1&limit=20` → `{items, page, limit, total}`.
- **Status fields:** `status` is the source's JSR status; `pipeline.stage` is the separate progress field (`CLARIFYING`, `MATCHING_TIMEOUT`, `NO_MATCH`, `PAYMENT_FAILED`, …). Job status and payment status are separate too.

## Endpoints from the source (§4.2–4.5)

| Endpoint | Notes on this implementation |
|---|---|
| `POST /v1/intents` | `media_attachments` are **object ids** from `POST /v1/uploads`, not pre-signed URLs. May return a clarification question (`pipeline.stage = CLARIFYING`). An unresolvable location is `422` and creates no record. Optional `urgency_tier`. |
| `GET/DELETE /v1/intents/:jsr_id` | GET includes progress, the open question, ranks 1–3 (missing ranks `available: false`), relax options, proposal history. DELETE is refused once the shop is being asked. |
| `GET /v1/proposals/:id`, `POST …/confirm`, `POST …/decline` | `required_acknowledgements` lists flags that must be sent back in `acknowledged_flags`. A repeated confirm returns the current state. |
| `GET /v1/jobs`, `GET /v1/jobs/:id`, `POST …/rate`, `POST …/dispute` | Dispute evidence is `evidence_object_ids` (uploaded objects). |
| `GET/POST /v1/shop/agent/training` | Conversation that trains the shop agent. POST `{ message }`; the reply lists what was learned, refused and still needed. Saves through `PATCH /v1/shop/agent`. The view also returns `knowledge` (what the agent noted beyond the fixed rules: topic, trade, statement), `knowledge_coverage` and the agent's `next_question`. |
| `DELETE /v1/shop/agent/knowledge/:knowledge_id` | Removes one note (retires the row); returns the training view. |
| `GET/POST /v1/customer/agent/brief`, `GET /v1/intents/:jsr_id/brief` | Conversation that briefs the customer agent. POST `{ message }`; when the job and address are known the agent files the request and returns `jsr_id`. |
| `GET/PATCH /v1/shop/agent`, `PUT /v1/shop/agent/calendar` | The first save must be a complete configuration. Privileged fields are rejected. |
| `GET /v1/shop/proposals`, `POST …/ack`, `POST …/decline` | `?status=PENDING` means "awaiting the shop's ACK" (the proposal's own status is then `CUSTOMER_CONFIRMED`). Shops never see a proposal before the customer confirms. |
| `GET /v1/shop/jobs`, `POST …/arrived`, `…/completed`, `…/invoice`, `GET /v1/shop/performance` | Arrival requires a prior job acknowledgement (`POST …/ack`, an extension). |
| `GET /v1/ops/queue`, `POST /v1/ops/queue/:id/resolve` | Items with a downstream effect must be resolved through their own endpoint (the generic resolve answers `409 USE_SPECIFIC_ACTION`). |
| `GET /v1/ops/shops/:id`, `POST …/suspend`, `POST …/reinstate` | |
| `GET /v1/ops/disputes/:id`, `POST …/resolve` | `RELEASE` (eligible amount), `PARTIAL` (`amount_cents` below it), `REFUND` (hold released). Recorded once; repeat calls with the same outcome are no-ops. |
| `GET /v1/ops/supply-gaps` | |
| `POST /v1/ops/yia/:result_id/approve` | `{}` approve as computed; `{multiplier}` override within 0.80–1.25; `{action: "NO_ADJUSTMENT"}` for 1.000; optional `candidate_id`. |
| `POST /v1/webhooks/stripe` | Mounted only with `PAYMENT_GATEWAY=stripe`. Signature verified over the raw body; event ids deduplicated; the handler re-reads the payment from Stripe instead of trusting the event. |

## Extension endpoints

- **Auth:** `POST /v1/auth/register/customer|shop`, `login`, `refresh`, `forgot-password`, `reset-password`, `GET /v1/me`.
- **Uploads:** `POST /v1/uploads` → signed `PUT /v1/storage/object…`; `GET /v1/uploads/:id/url` → signed download.
- **Requests:** `GET /v1/intents`, `PATCH /v1/intents/:id` (versioned constraint edit), `POST …/clarifications`, `POST …/retry`.
- **Proposals:** `GET /v1/proposals`, `GET …/pdf`, `GET /v1/shop/proposals/:id`.
- **Shop onboarding:** `GET /v1/shop/agent/preview`, `POST /v1/shop/agent/request-activation`, `POST /v1/shop/payout-account`, `GET/POST /v1/shop/documents`, `POST /v1/shop/jobs/:id/ack`, `GET /v1/shop/jobs/:id`, `GET /v1/shop/payments`.
- **Payments:** `GET/POST /v1/payment-methods`, `…/setup-intent` (Stripe), `…/:id/default`, `DELETE …/:id`, `GET /v1/payments`, `GET /v1/payments/:id/receipt`.
- **Operations:** `GET /v1/ops/dashboard`, `/audit`, `/shops`, `/pricing`; `POST /v1/ops/shops/:id/verify|activate|deactivate`; `GET/POST /v1/ops/intents/:id` (`classify`, `reject`); `POST /v1/ops/invoices/:id/resolve`; `POST /v1/ops/payments/:id/retry-transfer`.
- **Notifications:** `GET /v1/notifications`, `POST …/:id/read`.
- **Demo only (never in production mode):** `GET /v1/dev/clock`, `POST /v1/dev/clock/advance|reset`, `POST /v1/dev/tick`, `GET /v1/dev/mailbox`, `POST /v1/payments/:id/complete-action`, `POST /v1/dev/fake-gateway/replay-webhooks`, `POST /v1/webhooks/fake`.
- **Internal (`/internal/*`, service JWT only):** the endpoints agents and the worker use — matching inputs/result/timeout, pricing inputs/recommendations, contract next/proposals/exhausted/pdf, activation begin/authorize/finalize/fail, TMA facts/score/adjustment, outbox claim/ack, inbox check/mark, dead letters, timers.

## Events (Kafka)

Envelope: `{event_id, event_type, schema_version, correlation_id, occurred_at, partition_key, payload}`. Payloads carry ids and coarse facts only — no names, emails, addresses or payment tokens.

| Topic | Event types | Produced when | Consumed by |
|---|---|---|---|
| `intent.created` | `JSR_CREATED` | request released to matching | matching |
| `intent.review_needed` | `JSR_NEEDS_REVIEW` | still unclear after clarification | (Ops queue is written directly) |
| `intent.cancelled` | `JSR_CANCELLED` | customer cancel / Ops reject | — |
| `intent.no_match` | `JSR_NO_MATCH` | zero eligible shops | — |
| `intent.rematch_requested` *(ext)* | `JSR_REMATCH_REQUESTED` | retry, edit, timeout retry, candidates exhausted | matching |
| `mae.result_ready` | `MAE_RESULT_READY` | candidates persisted | yield |
| `yia.pricing_ready` | `YIA_PRICING_READY` | every candidate priced (Ops or audited fallback) | contract |
| `proposal.created` | `PROPOSAL_CREATED`, `PROPOSAL_PDF_RETRY` | proposal persisted / PDF retry due | contract (retry only) |
| `proposal.customer_confirmed` | `PROPOSAL_CUSTOMER_CONFIRMED` | customer confirmed | shop-agent |
| `proposal.shop_confirmed` *(ext)* | `PROPOSAL_SHOP_CONFIRMED` | shop ACK or auto-accept | activation |
| `proposal.expired` | `PROPOSAL_EXPIRED` | expiry worker | contract |
| `proposal.declined` *(ext)* | `PROPOSAL_DECLINED` | decline, timeout, activation failure, invalidation | contract (when `advance`) |
| `proposal.activated` | `PROPOSAL_ACTIVATED` | job created | — |
| `payment.escrow_charged` | `PAYMENT_AUTHORIZED`, `PAYMENT_AUTH_FAILED` | a hold was confirmed / failed (name kept from the source; it signals a hold, not a charge) | activation |
| `job.lifecycle_event` | `JOB_ACTIVATED`, `SHOP_ACKNOWLEDGE`, `SHOP_ARRIVED`, `SHOP_COMPLETED`, `INVOICE_SUBMITTED`, `CUSTOMER_RATE`, `AUTO_RATE`, `OPEN_DISPUTE`, `NO_SHOW`, `SETTLE`, `DISPUTE_RESOLVED_*` | every job change | trust |
| `job.disputed` | `JOB_DISPUTED` | dispute opened | trust |
| `job.settled` | `JOB_SETTLED` | captured and transferred | — |
| `payment.transfer_created` | `PAYMENT_TRANSFER_CREATED` | payout created | — |
| `shop.agent_updated` | `SHOP_AGENT_UPDATED` | any agent write | shop-agent (cache refresh) |
| `shop.suspended` | `SHOP_SUSPENDED` | a suspension flag was added | — |

The source's Notification, Calendar and Operations Queue services are not separate processes here: notifications and queue items are written by the API in the same transaction as the change that causes them.
