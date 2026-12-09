# Fixerity — production readiness

**This system is not production ready and must not take real payments.** It is a locally runnable core MVP that demonstrates the full workflow with a fake payment gateway. This document lists what stands between it and production. Nothing here has been deployed; no external account was created; no real charge was made.

## Hard blockers (must be resolved before any live use)

| # | Blocker | Why it blocks | Owner |
|---|---|---|---|
| 1 | **Legal review of the payment and settlement design** | The design authorizes a card for the contract ceiling at activation and captures 72+ hours after completion. Whether this constitutes holding customer funds, what must be disclosed, and how refunds/cancellations work are legal questions. An authorization is not escrow; the product language ("payment held safely") must match what legally happens. | Legal / founders |
| 2 | **Stripe's approval of the funds flow** | Separate charges and transfers on Connect, manual capture, the authorization window and the platform fee model need Stripe's sign-off for this business type. | Founders + Stripe |
| 3 | **The Stripe adapter has never been run** | `services/api/src/payments/stripe.ts` was written without test credentials. It must be exercised end to end in Stripe test mode (auth, 3DS, capture, cancel, refund, transfer, webhooks, Connect onboarding) before anyone relies on it. The card-entry UI (Stripe Elements) is not built. | Engineering |
| 4 | **Authorization windows are shorter than the job timeline can be** | Card holds typically last about 7 days (less for some cards). A T3 job (up to 72 h out) + work + the 72 h dispute window is close to that, and a dispute or an Ops hold pushes past it. The code detects an expired hold and stops (never captures blind), but there is no re-authorization flow. Needs a product decision: re-authorize, capture earlier into a held balance, or shorten windows. | Product + Legal |
| 5 | **Authentication is a local development adapter** | Passwords and HS256 tokens issued by the API itself. The Cognito adapter is written but untested; there is no MFA, no email verification, no account lockout policy beyond login throttling, and tokens live in browser `localStorage`. | Engineering |
| 6 | **No production infrastructure exists** | No AWS account resources, Terraform, Helm, EKS, MSK, Aurora, ElastiCache, S3, Secrets Manager, WAF or CI/CD. Docker Compose files are unverified. | Engineering |
| 7 | **Classifier is a third-party LLM call, not the specified model** | By owner decision the Customer Agent uses the OpenAI API. Customer text (PII-stripped by regex, which is not a guarantee) leaves the system. Needs a data-processing agreement, a retention setting review, a privacy-notice update, and an evaluation set to measure accuracy — none exist. | Founders + Legal |

## Open product decisions (currently defaulted; see implementation-status for each)

- Does the $2,500 cap apply to the base price or the customer total? (default: customer total)
- Are invoices customer-facing totals (including the platform fee)? (default: yes, one basis everywhere)
- Platform fee on a partially captured amount: proportional? (default: yes)
- Hold amount at activation: the contract ceiling (default) or the contract price?
- Cancellation fee ($25, 4 h cutoff): recorded, **never charged** until a policy is approved.
- Minimum lead time before an appointment (default 60 minutes).
- After a shop's ACK timeout, expiry or decline: next candidate from the same matching result, then one fresh run excluding attempted shops (default).
- What counts as "unacknowledged" for the UNRESPONSIVE flag (default: not acknowledged by appointment start).
- Utilization window for YIA (default: reserved hours ÷ working hours over the next 7 days).
- YIA automation is a simple switch (`YIA_ADVISORY_MODE=false`): it applies the rule-based recommendation inside the 0.80–1.25 band without review. It has not been tuned or monitored against real demand; advisory mode remains the default.

## Missing artifacts (the system runs on stand-ins)

| Artifact in the source | What exists instead |
|---|---|
| Fine-tuned DistilBERT + 120k labelled records | OpenAI call with a keyword fallback; no training data, no evaluation set |
| 412-sub-type taxonomy, versioned in S3, hot-reloaded | 26 representative sub-types compiled into the code (`seed-2026.11-v1`); fixture p50 values, not market data |
| Licensed geocoding | Mock geocoder with four fixture addresses and one metro bounding box |
| Mail / SMS provider | Mail goes to a local table (`dev_mailbox`); the API refuses to send mail in production mode |
| S3-compatible storage | Local disk with HMAC-signed URLs; no S3 adapter, no malware scanning |

## Security gaps

- No rate limiting except login throttling (the source puts this at the WAF/gateway).
- No TLS locally; no mTLS between services (shared-secret service JWT instead).
- PII: emails/phones are pgcrypto-encrypted with one application key from `.env`; no KMS, no key rotation, no separate keys per data class. The address clean-up job exists; GDPR/CCPA erasure and export do not.
- PII stripping before the model call is regex-based and will miss things (names, unusual address formats).
- Uploads are validated by declared type, size and magic bytes only.
- Row-level security covers the main tenant tables, not every table (for example notifications and media objects rely on API checks).
- No dependency audit, SAST, secrets scanning or penetration test has been run.
- Demo endpoints (`/v1/dev/*`, the fake gateway controls) exist whenever `FIXERITY_ENV` is not `production`. In particular `GET /v1/dev/mailbox` exposes reset links by email address — acceptable only on a developer machine.

## Reliability and operations gaps

- Single instance of everything; no failover, backups, or restore drills.
- The outbox publisher and timers assume one worker. Two workers would publish duplicates (consumers dedupe) but timers could overlap across workers.
- Kafka: one broker, replication factor 1, default retention; the source specifies RF 3 and 7–90 day retention per topic.
- No metrics, tracing, dashboards, alerting or on-call. Logs are JSON to stdout.
- Dead letters are stored but there is no replay tool or alert.
- No load or soak testing beyond `pnpm load` (a few dozen requests on one VM).
- Data migrations are forward-only and tested only on empty/seeded databases.

## Testing gaps

- Stripe and Cognito paths: zero test coverage (no credentials).
- Docker Compose: never started.
- Browser coverage: one end-to-end scenario; other screens are exercised only through the API tests.
- No accessibility, cross-browser or mobile testing; the UI is intentionally unstyled.
- No classifier quality measurement.

## Before a staging deployment (suggested order)

1. Decide blockers 1, 2, 4 and 7 (they change the design, not just the plumbing).
2. Exercise the Stripe adapter in test mode; build card entry with Stripe Elements.
3. Wire Cognito; move tokens to HTTP-only cookies or short-lived in-memory tokens.
4. Terraform for VPC, Aurora (with PostGIS), ElastiCache, MSK, S3, Secrets Manager; an S3 storage adapter.
5. API Gateway + WAF in front of the API; rate limits; TLS everywhere.
6. Observability and alerting; dead-letter replay; backup/restore drill.
7. Security review and a penetration test.
