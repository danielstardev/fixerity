# Fixerity — architecture (as built)

Core MVP of the v1.1 architecture. Local, single metro, fake payments by default. **Not production ready** — see [production-readiness.md](production-readiness.md).

## Runtime topology

```mermaid
flowchart LR
  subgraph Browser
    WEB[Next.js web app<br/>apps/web]
  end

  subgraph API["services/api — shared API + data layer (Fastify)"]
    PUB[/"/v1 public REST<br/>JWT, role guards, idempotency"/]
    INT[/"/internal REST<br/>service JWT only"/]
    TICK[/"durable timers<br/>(run on the API clock)"/]
    GW[PaymentGateway<br/>fake · Stripe test]
    CAI[Classifier adapter<br/>OpenAI · keyword fallback]
  end

  subgraph Agents["agent services — stateless, no DB access"]
    MAE[matching<br/>MAE]
    YIA[yield<br/>YIA]
    CGA[contract<br/>CGA + PDF]
    SA[shop-agent<br/>auto-accept, cache refresh]
    ACT[activation]
    TMA[trust<br/>TMA]
  end

  WRK[services/worker<br/>outbox publisher + timer clock]
  PG[(PostgreSQL 15 + PostGIS<br/>RLS, outbox, inbox, audit, ledger)]
  RD[(Redis<br/>shop projection 30s, idempotency 24h)]
  KF{{Kafka<br/>topic catalogue}}
  FS[(private object storage<br/>local disk, signed URLs)]
  OAI[(OpenAI API)]

  WEB -- HTTPS/JSON --> PUB
  PUB --> PG
  PUB --> RD
  PUB --> FS
  CAI -. PII-stripped text .-> OAI
  PUB --- CAI
  INT --> PG
  TICK --> PG
  GW --> PG

  WRK -- claim / ack outbox --> INT
  WRK -- publish --> KF
  WRK -- every N seconds --> TICK

  KF --> MAE & YIA & CGA & SA & ACT & TMA
  MAE & YIA & CGA & SA & ACT & TMA -- read inputs / post results --> INT
```

Rules that hold everywhere:

- **Agents never call each other.** They consume Kafka topics and talk to the shared API. The only writer to the database is the API.
- **Every state change and its event are one transaction** (transactional outbox). The worker publishes outbox rows to Kafka at-least-once; consumers deduplicate by event id through the inbox table, retry transient failures with backoff and dead-letter poison events.
- **Lifecycle events are partitioned by job id**, pipeline events by JSR id, so per-entity order is preserved.
- **One clock.** The API owns an injectable clock; timers run inside the API and the worker only says "now". The demo clock offset is persisted, so it survives restarts.
- **Agents hold no state.** Stop and restart any of them at any time.

## The pipeline

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant API as API (CA intake)
  participant K as Kafka
  participant MAE as matching
  participant YIA as yield
  participant OPS as Operations
  participant CGA as contract
  participant S as Shop / shop-agent
  participant ACT as activation
  participant GW as Payment gateway
  participant TMA as trust

  C->>API: POST /v1/intents (text, address)
  API->>API: normalize, strip PII, classify (OpenAI / keyword), clarify ≤ 2 rounds
  API-->>K: intent.created (JSR_CREATED)
  K-->>MAE: 
  MAE->>API: GET inputs (pool, PostGIS distance, reservations)
  MAE->>API: POST result (immutable attempt, top 3)
  API-->>K: mae.result_ready
  K-->>YIA: 
  YIA->>API: POST recommendations (advisory)
  OPS->>API: approve / override / no adjustment (advisory mode; automatic mode applies the recommendation at once)
  API-->>K: yia.pricing_ready
  K-->>CGA: 
  CGA->>API: POST proposal (terms re-verified) + PDF
  C->>API: confirm (acknowledge flags)
  API-->>K: proposal.customer_confirmed
  S->>API: ACK (or auto-accept by rule)
  API-->>K: proposal.shop_confirmed
  K-->>ACT: 
  ACT->>API: begin (recheck, reserve slot)
  ACT->>API: authorize
  API->>GW: manual-capture hold (idempotency key)
  ACT->>API: finalize → job ACTIVATED
  S->>API: acknowledge → arrived → completed → invoice
  C->>API: rate (≤ 24h) / dispute (≤ 72h)
  API-->>K: job.lifecycle_event
  K-->>TMA: 
  TMA->>API: score once (EWMA)
  Note over API,GW: 72h after completion, no open dispute, valid invoice
  API->>GW: capture, then transfer (each exactly once)
  API-->>K: job.settled, payment.transfer_created
```

Failure paths are explicit, not retried blindly: low confidence → clarification → Ops review; no match → supply gap + relax options; MAE timeout → 30 s retry ×3 → Ops; YIA down → audited 1.000 fallback; PDF failure → backoff ×5 without losing the proposal; declined/expired/timeout → next candidate; payment failure → proposal voided, slot released; no-show → hold released, re-match offered.

## Repository layout

| Path | What it is |
|---|---|
| `apps/web` | Next.js UI (plain, replaceable components; all data from the API) |
| `services/api` | Public and internal REST, all persistence, payment adapters, timers, seed |
| `services/customer-agent` | Classifier adapters (OpenAI + fallback); optional standalone inference process |
| `services/matching`, `yield`, `contract`, `shop-agent`, `activation`, `trust` | One Kafka consumer each: `src/handler.ts` (logic) + `src/main.ts` (entrypoint) |
| `services/worker` | Outbox → Kafka publisher and timer clock |
| `packages/domain` | Pure business rules: pricing, YIA, availability, MAE, state machines, scoring, CA text rules, taxonomy |
| `packages/contracts` | Topic catalogue, event envelope, shared API types |
| `packages/db` | Env loading, migration runner, bootstrap |
| `packages/agent-runtime` | Kafka consumer loop, inbox dedupe, retry/dead-letter, service-token API client |
| `db/migrations` | Forward-only SQL (Flyway naming) |
| `tests/e2e` | Playwright browser test |
| `infra/compose` | Docker Compose + Dockerfile (unverified) |

## Data model notes

- UUID keys, `TIMESTAMPTZ` in UTC, money as `INTEGER` cents. Reference tables follow the source; extension tables/columns are marked `ext` in the migrations.
- **Row-level security** on tenant tables. The API connects as `fixerity_app` (not the owner) and sets `app.role`, `app.customer_id`, `app.shop_id` per transaction from the verified JWT.
- **Append-only** (trigger + revoked privileges): `audit_log`, `job_lifecycle_events`, `ledger_entries`, `mae_results`, `mae_result_candidates`, `supply_gaps`, `jsr_revisions`, `performance_score_events`, `dispute_resolutions`. Proposal terms are immutable after insert.
- **Concurrency guards in the schema:** reservation `EXCLUDE` on half-open ranges; one live proposal per JSR; one live job per JSR; one live AUTHORIZE/CAPTURE/TRANSFER/VOID per payment; one job score per job.

## Mapping to the production design in the source

| Local (this repo) | Production target (source §1.2, §5) | Status |
|---|---|---|
| Fastify on localhost, CORS to the web origin | Kong + AWS API Gateway, WAF, TLS 1.3 | not built; no rate limiting beyond login throttling |
| Local JWT issuer (HS256) | Cognito user pools (customer/shop/ops) + machine clients | adapter written, **untested** |
| Service JWT (shared secret) | mTLS + Cognito client credentials | not built |
| PostgreSQL 15 + PostGIS (one instance) | Aurora PostgreSQL Multi-AZ + read replicas | same SQL; PostGIS is available on Aurora |
| Redis (Memurai locally) | ElastiCache primary + replica | same commands |
| Single Kafka broker (KRaft), 3 partitions, RF 1 | MSK, 3 brokers, RF 3, 7–90 day retention | topic names identical; retention not configured locally |
| Local disk + HMAC-signed URLs | S3 + CloudFront signed URLs | interface only; S3 adapter not written |
| OpenAI API (owner decision) | Fine-tuned DistilBERT on GPU nodes | different by decision; see implementation-status |
| Fake gateway / Stripe test adapter | Stripe Connect, manual-capture PaymentIntents | Stripe adapter **untested** |
| `pnpm dev` child processes | EKS deployments, HPA, PDBs, Helm, ArgoCD | not built |
| Console JSON logs | Datadog APM/logs/RUM/synthetics, PagerDuty | not built |
| `.env` file | AWS Secrets Manager + KMS, rotation | not built |
| Node migration runner (Flyway file naming) | Flyway as a pre-deploy Kubernetes Job | same files |
| — | OpenSearch, Terraform, DR region | not built |
