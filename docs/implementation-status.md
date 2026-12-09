# Fixerity — implementation status

Source of truth for what is built, what was actually run, and what is still open.
Spec: [tech_overview.txt](tech_overview.txt). Last updated: 2026-11-23.

**This is not production ready.** See [production-readiness.md](production-readiness.md) and "Blockers and gaps" below.

## Checklist (delivery gates from brief §12)

| Stage | Scope | State |
|---|---|---|
| A | Scaffold, migrations, local infra, local auth, seed, basic pages, typed contracts | **Done.** Docker Compose written but unverified (this machine cannot run Docker) |
| B | SAS onboarding + validation, CA intake/clarification | **Done** |
| C | MAE filters/ranking/no-match, YIA advisory, Ops queue | **Done** |
| D | CGA proposal, lifecycle timers, dual confirmation, reservation | **Done** |
| E | Fake payment + Stripe test adapter, activation, job tracking, invoice/rating/dispute/settlement, performance | **Done with the fake gateway.** Stripe adapter written, **never run** (no credentials) |
| F | Integration tests, E2E browser test, docs, security checks | **Done** (see gaps: one browser scenario; no external security review) |

## What has actually been run (2026-11-23, this machine)

| Command | Result |
|---|---|
| `pnpm typecheck` | pass — 14 packages (`tsc`, strict) |
| `pnpm lint` | pass — 0 errors, 0 warnings (ESLint 9 + typescript-eslint) |
| `pnpm --filter @fixerity/web build` | pass — Next.js 15.1.6, 25 static pages + dynamic routes |
| `pnpm test:unit` | **95 passed**, 1 skipped — `packages/domain` 90 (5 files); `services/customer-agent` 5 (the skipped one is the opt-in live OpenAI call) |
| `RUN_OPENAI_LIVE=1 pnpm --filter @fixerity/customer-agent exec vitest run` | 6 passed — real OpenAI call: "My kitchen sink is leaking" → Plumbing / leak_repair, confidence 0.9, 1.5 s; a vague sentence → no category, confidence 0 |
| `pnpm test:integration` | **113 passed, 0 failed**, 10 files — real PostgreSQL 15 + PostGIS, Redis, and (one suite) real Kafka. Breakdown below |
| `pnpm e2e` | **1 passed** (test 56 s, run 1.4 min) on the final code, started right after a cold boot of the stack — Playwright/Chromium through the real UI against the running stack (API, worker, 6 agents over Kafka, web, OpenAI classifier): the full acceptance scenario from request to SETTLED. History: passed, then **failed once**, then passed — see "E2E failure and fix" below |
| `pnpm load -- --requests=18 --concurrency=3` | completed, 0 dead letters — measurements below |
| `node scripts/smoke.mjs` | pass against the running stack |
| `pnpm bootstrap` | pass on this machine as an idempotent re-run (roles, both databases, extensions, 4 migrations up to date, seed) — not rehearsed on a clean clone, see below |

Integration suites (`services/api/test`):

| Suite | Tests | Covers |
|---|---|---|
| `acceptance.test.ts` | 16 | the §13 demo scenario step by step, exactly-once capture/transfer, state after restart |
| `auth.test.ts` | 9 | registration, login, token tampering, throttling, password reset, idempotency keys |
| `intake.test.ts` | 13 | PII stripping, urgency, 500-char limit, geocoder retry → 422, 3-request limit (incl. concurrent), attachments (ownership, MIME, size, signed URLs), safety notice, clarification rounds, NEEDS_REVIEW → Ops classify/reject, classifier cannot fabricate a scope |
| `matching.test.ts` | 12 | Redis → Postgres fallback, PostGIS distance/radius, partial match, no match + supply gap + relax options + versioned edit, job-value filter, urgency + calendar overrides, suspended/inactive exclusion, equal prices and tie order, immutable attempts, timeout → 30 s retry ×3 → Ops, slot race, onboarding → activation → matching |
| `sas-pricing.test.ts` | 11 | invalid price/rule config, privileged fields, concierge activation, license re-verification, cache rebuild, insurance suspension; YIA signals/clamp, approve/override/no-adjustment, bounds, fallback after 60 s, stale result |
| `proposals.test.ts` | 12 | expiry worker, late confirm, decline → next candidate → exhausted, shop ACK timeout, shop decline, auto-accept (never bypasses customer or payment), duplicate/concurrent confirmations, flag acknowledgement, immutable terms, constraint edit, cancel rules, PDF retry ×5 |
| `payments.test.ts` | 16 | tokenized methods, decline, authentication-required, abandoned authentication, ambiguous timeout, short authorization, ineligible at activation, webhook signature/replay/out-of-order, concurrent settlement, capture timeout resume, transfer failure + retry, capture failure, expired authorization, over-capture refused, ledger immutability, no secrets in events/audit |
| `jobs.test.ts` | 12 | state machine and parties, invoice rules, scope creep, rating window + auto-rate (3.5 internal), score exactly once, ceiling breach + 2 h SLA, dispute freeze + adjustment + PARTIAL, REFUND, RELEASE, dispute window, no-show + re-match, UNRESPONSIVE flag, address removal |
| `security.test.ts` | 9 | IDOR across customers and shops (403, no detail), body id spoofing, role guards on every area, internal endpoints (service tokens only), error envelope, database RLS queried directly as the app role, audit/history immutability for app role and owner, OpenAPI covers every route |
| `kafka.test.ts` | 3 | pipeline over the real broker (outbox → Kafka → consumers → API over HTTP), redelivery deduplicated by the inbox, malformed messages skipped and poison events dead-lettered |

### Load test (measured, not a compliance claim)

One run, this VM (QEMU guest, everything on one machine, OpenAI in the loop), 18 requests at concurrency 3, 28 s wall clock:

| Measure | p50 | p95 | Source target |
|---|---|---|---|
| `POST /v1/intents` (includes the OpenAI call) | 900 ms | 2111 ms | inference < 800 ms; service p95 < 3 s |
| MAE run (as reported by the agent, includes its API calls) | 102 ms | 422 ms | p95 < 2 s |
| intake accepted → pricing recommendation | 964 ms | 1982 ms | — |
| Ops decision → proposal ready | 579 ms | 3086 ms | — |
| shop ACK → job activated | 698 ms | 1502 ms | p95 < 20 s |
| pipeline total, human waits excluded (n = 11) | 3690 ms | 7103 ms | p95 < 8 s |

11 requests activated on the first proposal; 7 lost a slot race to a concurrent request (`SLOT_TAKEN`, the designed fallback) and are not in the last two rows. The classifier call alone exceeds the 800 ms inference target. A sample of 18 on one VM says nothing about production behaviour.

### E2E failure and fix

The second E2E run, taken immediately after restarting the stack, failed at "matching returns three shops". The first matching run after a cold start took 2,286 ms (PostGIS/pgcrypto library loads on fresh database connections, cold HTTP connection, timezone data), which is over the 2,000 ms MAE budget. The system did what the source specifies — `MATCHING_TIMEOUT`, automatic retry 33 s later, success in 97 ms — but the test only waited 30 s. Changes: the API warms its database connections at start, agents warm their HTTP connection and the matching agent its scoring path; the test now allows for one automatic retry (90 s). Re-run from a cold start: first matching run 211 ms, test passed. The automatic-retry path itself is covered by `matching.test.ts`.

### Not run / not verified

- **Docker Compose and the Dockerfile** — never started (no virtualization on this machine).
- **Stripe adapter** and Stripe webhook route — no test credentials; zero executions.
- **Cognito adapter** — no user pool; zero executions.
- **A clean-clone rehearsal** — `pnpm bootstrap` and `pnpm demo` were run here, in the working copy that was built up during development, not from a fresh `git clone` on a second machine.
- **Remote Customer Agent mode** (`CA_SERVICE_URL` → `services/customer-agent/src/main.ts`) — compiles; not exercised. The in-process classifier is what ran.
- Browser coverage beyond the one acceptance scenario; other screens were only exercised by building them and by the API tests underneath.

## Local environment (this machine)

Docker cannot run here: the machine is a QEMU VM without nested virtualization (`HCS_E_HYPERV_NOT_INSTALLED`). The same services run natively on Windows:

| Service | How | Address |
|---|---|---|
| PostgreSQL 15 + PostGIS 3.6 | Windows service `postgresql-x64-15` | `localhost:5432` |
| Redis API 7.2 (Memurai Developer) | Windows service `Memurai` | `localhost:6379` |
| Kafka 3.9.2 (KRaft, single broker) | `C:\kafka`, **not a service** — `pnpm dev`/`pnpm demo` start it, or `scripts\start-kafka.ps1` | `localhost:9092` |
| Object storage | local disk adapter (`.local-storage/`) with signed URLs; no S3-compatible store installed | — |

## Decisions (where the brief or source left a choice)

**Classifier and intake**
1. **CA classifier uses the OpenAI API, not DistilBERT** (owner decision, 2026-11-23), behind a `Classifier` interface, model `gpt-4o-mini`, temperature 0, JSON-schema output, 2.5 s timeout. Without a key, or when the call fails, a local deterministic keyword classifier is used; its confidence values are fixtures and it is labelled `local-keyword`. Whatever a classifier returns is forced onto the controlled vocabulary.
2. **All services are TypeScript.** The brief proposes Python for CA and YIA because of local ML models; with OpenAI as the classifier and YIA being arithmetic, Python adds nothing.
3. **The CA runs in-process in the API** by default (`services/customer-agent` is a library plus an optional standalone inference process). The API remains the only producer of JSRs.
4. **Default urgency is T2** when the text has no temporal language and nothing was selected.
5. **`media_attachments` are ids of owned uploaded objects**, not pre-signed URLs as in the source contract.
6. **An unresolvable location returns 422 and creates no record or event** (a JSR requires a location; the source lists `intent.cancelled` for this case).
7. **"3 concurrent intents"** counts every request not yet ACTIVATED or CANCELLED.
8. **Clarification:** if the question bank has nothing left to ask, the request goes to Ops review even before two rounds were used.

**Conversational agents (owner decision, 2026-11-26)**
- **A shop owner trains the agent, and a customer briefs theirs, by talking to it** (typed, or dictated with the browser's speech recogniser). Manual configuration is no longer the path: `/shop/agent` and `/customer/requests/new` are conversations; the old rule sheet is kept read/write under `/shop/agent/rules` and the old request form sits collapsed under the customer conversation.
- **How a message becomes a record:** an interpreter (OpenAI `gpt-4o-mini` with a strict JSON schema, 12 s timeout; the keyword interpreter in `packages/domain/src/agentTalk.ts` when no key is set or the call fails, and always in tests) returns a fixed update shape. Pure domain code range-checks and merges it. The API then saves through the **existing** endpoints, called in-process with the caller's token (`PATCH /v1/shop/agent`, `POST /v1/intents`), so validation, authorization, audit and events are unchanged. The agent's reply is composed by the server from what was saved, never by the model.
- **Automatic steps after training:** missing settings get platform defaults (Mon–Fri 08:00–17:00 Pacific, $95/h, 25 km, no minimum, $2,500 maximum), the payout account is linked and Operations is asked to activate. **Activation and document/licence verification remain Operations actions** (source rule, unchanged).
- **Customer requirements are hard filters in matching:** minimum rating (stored as the 0–10 score; 4.5/5 = 9.0) and minimum completed jobs, as a new last filter `CUSTOMER_PREFERENCE`, with relax option `PREFERENCES`. Stored in the new column `job_scope_records.match_preferences`.
- **Schema change (V5):** table `agent_messages` (conversation + the agent's draft, row-level security by tenant) and column `job_scope_records.match_preferences`. Additive; no existing column changed.
- **What the agent refuses, and says so:** jobs above the $2,500 platform cap (so a "$5,000 minimum" is declined), trades outside the four categories (no roofing), reading an outside calendar (it uses working hours plus Fixerity bookings), cash payment (the card hold is the customer protection), relaxing the licence rule for plumbing/electrical. ZIP codes are limited to the nine demo centroids in `DEMO_ZIP_CENTROIDS`.
- **Agent knowledge beyond the fixed rules (owner decision, 2026-11-28; V6):** what an owner says about how they work that no fixed rule holds is kept as short statements in the new table `shop_agent_knowledge` (topic, optional trade, statement; row-level security by shop; a removal retires the row). Topics: specialities, work turned down, materials, property types, experience, warranty, payment terms, flexibility, things needing the owner's OK, other. Once the fixed rules exist the agent asks for these one question at a time — one question per trade the shop takes (HVAC, Plumbing, Electrical, General only) and six common ones — and the owner may skip any. Logic in `packages/domain/src/agentKnowledge.ts`. Guards on the interpreter's output: a note must be grounded in the owner's own words (`isGrounded`), must not restate a fixed rule, "skip" is decided before the model is called, an answer about one trade cannot narrow the shop's trades, and conditional statements ("for a big job I'd drive further") are notes, not rule changes. Shown on the dashboard rules panel and the training page; `DELETE /v1/shop/agent/knowledge/:id` removes a note. On the customer side, extra conditions go into the existing `match_preferences.notes` (at most six).
- **Training is limited to the four trades and happens only by conversation (owner decision, 2026-11-29).** A statement naming any other trade (roofing, landscaping, cleaning, pest control and so on) is refused on every topic and never stored (`mentionsOtherTrade`), also when it is the plain answer to the agent's question. Notes are corrected by telling the agent ("forget the warranty note"; a model may also retire a note the message replaces); the dashboard has no edit or remove control for rules or notes. `DELETE /v1/shop/agent/knowledge/:id` still exists in the API but no screen calls it. The manual rule sheet page `/shop/agent/rules` still exists and is linked only from the Train Agent page.
- **Dashboard shortcuts open dialogs:** Train Agent, Business Rules (read-only) and Verification open over the dashboard (`Dialog` in `components/dashboard.tsx`, native `<dialog>`); each button carries a status badge (done / in progress with a count / not started). The verification steps are one component (`components/verification.tsx`) used by the page and the dialog.
- **The knowledge is stored and shown but does not yet influence matching.** It is the material for agent-to-agent conversation, which is not built.
- **Not built:** agents do not exchange free-text messages with each other. "Agent-to-agent" is the matching engine applying both sides' learned rules; there is no negotiation of price or dates by chat. Voice is browser dictation only (no server speech model, no spoken replies).

**Matching and pricing**
9. **MAE results:** immutable attempt rows + `current_mae_result_id` pointer, replacing the source's `UNIQUE (jsr_id)`.
10. **Pipeline stage is a separate column** from JSR status. Two stages were added beyond the first draft: `PAYMENT_FAILED`, `REMATCH_OFFERED`.
11. **Tie-breaking** groups candidates around the leading score (the "< 0.02" rule is not transitive). UUID is the final fallback.
12. **Minimum lead time: a slot must start at least 60 minutes after the matching run** (`MAE_MIN_LEAD_MINUTES`), otherwise a same-day slot has passed before both confirmations (30 + 15 minutes) can complete. Found by a failing test.
13. **Next candidate comes from the same matching result**; when its candidates are used up, matching runs once more excluding attempted shops, and if that finds nothing the customer is asked to revise. Shops are **not** excluded for payment-side failures, slot conflicts or constraint edits; they **are** excluded after a customer/shop decline, expiry, ACK timeout or no-show.
14. **YIA multiplier is the weighted form** `clamp(1 + .40u + .35p + .25d, .80, 1.25)`; **demand** tests `>= 5` before `>= 3` and counts the current request.
15. **Utilization** = reserved hours ÷ working hours over the coming 7 days (the source says "rolling 7-day fill rate").
16a. **Agent-to-agent conversations (owner decision 2026-12-07, migration V8, `AGENT_TALKS`).** After matching, the customer's agent talks with the agents of the top three shops only: five lines each (brief, answer, one follow-up, answer, closing with a one-sentence summary and a fit of GOOD / OK / CONCERN). The proposal waits for them; a conversation still open after `AGENT_TALK_TIMEOUT_SECONDS` is closed as FAILED/TIMEOUT by the `talk-timeout` tick and the request goes on. They inform only: ranking, price, appointment and both confirmations are unchanged. The shop's agent never receives the customer's budget, name or street address. Its first line states the engine's opening and base price as they are; every other sentence must cite one numbered fact (rules, owner's notes) and is checked against it by a second model call, and anything unsupported becomes "nothing on file, the owner would confirm". Without a model the same turns are written from the same facts. Code: `services/customer-agent/src/talk.ts`, `services/api/src/modules/talks.ts`; the shop-agent service drives the turns. Known limits: the customer's agent sometimes re-asks a point already answered as unknown; shops have no screen for their agent's conversations yet (API only: `GET /v1/shop/agent/talks`).
16. **Advisory mode is the default; automatic mode exists (`YIA_ADVISORY_MODE=false`, migration V7).** In automatic mode the in-band recommendation is applied as `AUTO_APPLIED` and audited (`YIA_AUTO_APPLIED`); the `pricing-auto` tick applies it to requests that were already waiting. `decided_by` is mandatory for every decision except the audited `FALLBACK` and `AUTO_APPLIED`.

**Money**
17. **$2,500 cap applies to the customer total** (conservative). Open product decision.
18. **Invoice basis:** invoices are customer-facing totals, compared with the customer-facing price and ceiling everywhere (scoring, breach, capture).
19. **Money arithmetic** uses scaled integers (BigInt), half-up rounding, never floats.
20. **The hold placed at activation covers the contract ceiling** (price × 1.15), so an invoice inside the agreed variance can be captured without a second authorization. Capture is the invoice total, never above the ceiling or the authorized amount.
21. **Platform fee on a captured amount keeps its contract proportion** (also for PARTIAL dispute outcomes); the shop receives the rest.
22. **Ceiling breach:** Ops may approve at the ceiling (the original invoice total is kept); anything above would need a new customer authorization, which is not built.
23. **Payment-side activation failure does not move to the next shop**: the proposal is voided, the slot released, and the customer fixes payment and retries.
24. **Cancellation fee** ($25, 4 h cutoff) is recorded on the contract and never charged.
25. **A failed capture is retried with a new idempotency key, at most three times**, then held for Ops; a failed transfer is never retried automatically.

**Jobs and trust**
26. **Unacknowledged job** = not acknowledged by appointment start (the source's "≤ 15 min of appointment" is ambiguous).
27. **Scoring happens once**, when the job is rated/auto-rated and invoiced, or at dispute resolution; a dispute after scoring is one audited adjustment of `(1 − α) × (corrected − original)`.
28. **After a no-show** the activated proposal is marked superseded (migration V4) so the same request can be booked again; the source's "one activated proposal per JSR" then applies to non-superseded ones. Found by a failing test.
29. **Address removal** 72 h after settlement also coarsens the stored point to two decimals (~1 km); the ZIP is kept.

**Platform**
30. **Emails are stored encrypted (pgcrypto) plus a SHA-256 lookup hash**; login identities hold only the hash.
31. **Migrations:** Flyway file naming and forward-only checksum validation, executed by a small Node runner so local boot does not need Flyway.
32. **Storage:** local disk + HMAC-signed URLs behind an interface, because no S3-compatible server could be installed here (MinIO's download returned HTTP 410).
33. **Agents are thin Kafka consumers**; all persistence goes through the API's internal endpoints. Notification, Calendar and Operations-queue "services" from the source are writes inside the API transaction, not separate processes.
34. **OpenAPI is generated from the registered routes** plus a description table (a test enforces completeness). The browser client is hand-written, not generated.
35. **`pnpm e2e` resets the local demo database** (refuses non-local or production).
36. **Project location** is `C:\dev\fixerity`, not the OneDrive folder holding the spec.
37. **Start-up warm-up** (API database connections, agent HTTP connection, matching scoring path) so the first request after a boot is not the one that exceeds the MAE budget.
38. **`pnpm` scripts replace `make`** (no `make` on this Windows machine): `bootstrap`, `seed`, `dev`, `demo`, `test`, `e2e`, `load`.

## Source inconsistencies noted

- §1.2 says escrow "via Stripe Issuing"; §6.2 says manual-capture PaymentIntents. §6.2 is used.
- §4.5 maps `payment_intent.succeeded` to "escrow held", but with manual capture that event fires at capture. Webhooks here only trigger a re-read of the authoritative payment state.
- §4.5 mentions job status `ESCROW_HELD`, which is not in the job state machine (§2.6.1). Payment status is tracked separately.
- §3.2.3 says one MAE result per JSR while §2.3.4 and §7.1 require re-runs and an immutable audit.
- §2.4.1 lists demand thresholds in an order that makes +0.15 unreachable, and the formula adds raw signals while the comments give weights.
- §3.2.4's `UNIQUE (jsr_id, status) WHERE status = 'ACTIVATED'` conflicts with re-matching after a no-show (§2.6.3).
- An authorization is a hold, **not** legal escrow or settled funds; UI and PDF wording follows that.

## Blockers and gaps

- **Stripe:** adapter and webhook route never executed; card-entry UI (Stripe Elements) not built; Connect onboarding untested.
- **No legal review** of the payment/settlement design — required before any live payment. Authorization windows (~7 days) can be shorter than a disputed or delayed job; there is no re-authorization flow.
- **Cognito adapter untested.** Local auth has no MFA or email verification; tokens are in `localStorage`.
- **Docker Compose unverified.**
- **Taxonomy is a 26-entry seed**, not the 412 sub-types in the source; p50 values are fixtures. No trained model, no 120k training records, no classifier evaluation set.
- **Geocoder and mail are local mocks** behind interfaces. No S3 adapter.
- **No rate limiting** except login throttling. No observability beyond JSON logs.
- **Single worker assumed** for outbox publishing and timers.
- **Kafka is not a Windows service** on this machine; it must be started after a reboot (the dev scripts do it).
- **Not committed:** the repository is `git init` only; no commits were requested.
- The UI is intentionally plain; only one browser scenario is automated.
