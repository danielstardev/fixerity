# Fixerity — working notes for Claude Code

Core MVP of a home-services transaction clearinghouse. Spec: `docs/tech_overview.txt`. **Read `docs/implementation-status.md` first** when resuming work: it lists what exists, what was actually run, every decision, and what is open. Never claim production readiness.

## Commands

```bash
pnpm bootstrap                 # install + bootstrap DB + migrate + seed
pnpm demo                  # build web, start API + worker + 6 agents + web (pnpm dev = web in dev mode)
pnpm typecheck && pnpm lint
pnpm test                  # unit (packages/domain, services/customer-agent) + integration (services/api)
pnpm --filter @fixerity/api exec vitest run test/<file>.test.ts     # one integration suite
pnpm e2e                   # Playwright against the RUNNING stack; resets local demo data
pnpm load                  # measured latencies against the running stack
pnpm reset-demo            # empty local DB and reseed (local, non-production only)
node scripts/smoke.mjs     # quick check of a running stack
```

Local infrastructure on this machine is native Windows (no Docker): PostgreSQL service `postgresql-x64-15`, Redis service `Memurai`, Kafka at `C:\kafka` (not a service; `scripts/start-kafka.ps1`, auto-started by `pnpm dev`). The repository lives at `C:\dev\fixerity`, deliberately outside OneDrive.

## Shell gotchas on this machine

- Multi-file bash heredocs containing quotes or backticks fail under Git Bash, and `node -e "…"` with backticks gets shell-expanded. Write files with the Write tool; put longer scripts in a file and run that.
- Report only what was executed. If a test was not run, say so.

## Architecture rules (do not break these)

- **Agents never call each other and never touch the database.** They consume Kafka and call `/internal/*` on the API with a service JWT. `src/handler.ts` holds the logic, `src/main.ts` only starts the consumer. The API is the only writer.
- **State change + event = one transaction** (`emit()` writes the outbox row). Never publish to Kafka directly from a handler.
- **Consumers are idempotent.** Delivery is at-least-once; the inbox dedupes by event id, and every internal endpoint tolerates a repeat (returns current state or `409`).
- **Time comes from `deps.clock`** (and `ctx.now` in agents), never `Date.now()`/`new Date()` in business logic. Signed-URL expiry is the one deliberate exception (real time).
- **Timers live in the API** (`TICKS` in `services/api/src/modules/system.ts`); the worker only triggers them.
- **Adapters are read at call time** (`deps.gateway`, `deps.classifier`, `deps.geocoder`, `deps.storage`) so tests can substitute them. Do not destructure them when registering routes.

## Domain rules that are easy to get wrong

- Money is integer cents with BigInt scaled arithmetic and half-up rounding (`packages/domain/src/pricing.ts`, `prorate()` in the API). No floats on money.
- `customer_price = base + fee`, `shop_net = base`, `ceiling = round(customer_price × 1.15)` — also enforced by database CHECKs. Confirmed proposal terms are immutable (trigger); never recompute them.
- **An authorization is a card hold — not escrow, not a charge, not "paid".** Never show a booking before activation succeeds, and never show SETTLED before capture *and* transfer are verified.
- Payment status, job status, proposal status, JSR status and `pipeline_stage` are five separate things. Do not merge them.
- Every money operation has one `payment_operations` row whose idempotency key goes to the gateway. A gateway timeout is ambiguous: reconcile with the same key, never guess. Never capture above the authorized amount or the contract ceiling, or while a dispute is open.
- YIA is advisory: a person decides. The only automatic value is the audited 1.000 fallback when the YIA is unavailable.
- The proposal ACK and the job acknowledgement are different actions. Auto-accept replaces only the shop's proposal ACK.
- A job is scored exactly once; a later dispute is one audited ADJUSTMENT row.
- Shops cannot edit `active`, `performance_score`, `jobs_completed`, `current_utilization`, `suspension_flags`, verification flags or their id. Activation is Ops-only, after validation.
- Classifier output is always passed through `sanitizeClassification`; nothing outside the controlled vocabulary becomes a scope. Only PII-stripped, normalized text is sent to a classifier.
- Tenant identity comes from the JWT. Load the caller's own row under their RLS context first, then `elevate(tx)` for cross-tenant work in the same transaction. Not-yours and not-found both answer `403` with no detail.
- Use `customer` / `shop` in code, tables, endpoints and events (never consumer/provider).

## Conventions

- TypeScript strict, ESM, `.js` import specifiers, zod `.strict()` schemas on every request body.
- API modules live in `services/api/src/modules/*.ts`; each exports `register…Routes` and its timers. New routes must be added to `ROUTE_DOCS` in `src/openapi.ts` (a test enforces it).
- Migrations are forward-only: add `db/migrations/V<n>__name.sql`; never edit an applied file (checksums are validated).
- Tests: integration tests drive the real agent handlers through `pump(t)` (in-process bus) and move time with `advance(t, hours)`; assert on database state, not just HTTP responses. Record real results in `docs/implementation-status.md`.
- Record any decision that interprets or departs from the spec in `docs/implementation-status.md` instead of silently changing a rule.

## Never

- Deploy, create external accounts, or use live payment credentials without explicit approval. Stripe keys must be `sk_test_`.
- Put secrets, the OpenAI key, payment tokens or personal data in code, logs, events, docs or commits. `.env` is git-ignored; keep it that way.
- Commit or push unless asked.
