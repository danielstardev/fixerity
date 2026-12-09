# Fixerity — core MVP

A transaction clearinghouse for home services, built from the v1.1 architecture brief ([docs/tech_overview.txt](docs/tech_overview.txt)). A customer describes a job; bounded agents structure it, match it to eligible shops, price it, produce one contract proposal, activate it after both sides confirm, and track the job through settlement.

> **Not production ready.** Fake payments by default (clearly labelled DEMO MODE); no real money moves; all seed data is fictional. Read [docs/production-readiness.md](docs/production-readiness.md) before thinking about a deployment, and [docs/implementation-status.md](docs/implementation-status.md) for exactly what was built, what was run, and what is still open.

## What you need

- Node.js 22 and pnpm 9 (`corepack enable`)
- PostgreSQL 15 with PostGIS, Redis 7 (or compatible), Kafka 3.x (single broker)
- Optional: an OpenAI API key (the Customer Agent classifier). Without one, a local keyword classifier is used — it is not a trained model and is labelled as such in the UI and API.

No AWS account, Kubernetes, Stripe account or paid service is needed to run it.

## First-time setup

```bash
cp .env.example .env        # then edit: database passwords, three long random secrets, optional OPENAI_API_KEY
pnpm bootstrap                  # install, create roles + databases + extensions, migrate, seed demo data
```

`pnpm bootstrap` runs `pnpm install`, `pnpm db:bootstrap` (needs `PG_SUPERUSER_URL`), `pnpm db:migrate` and `pnpm seed`. Each step can be run on its own and is safe to repeat.

### Dependencies on this machine (Windows, no Docker)

Docker cannot run here (a VM without nested virtualization), so the services run natively:

| Service | How it runs | Start it |
|---|---|---|
| PostgreSQL 15 + PostGIS 3.6 | Windows service | `Start-Service postgresql-x64-15` (starts with Windows) |
| Redis (Memurai) | Windows service | `Start-Service Memurai` (starts with Windows) |
| Kafka 3.9 (KRaft) | `C:\kafka`, **not** a service | started automatically by `pnpm dev` / `pnpm demo`, or `powershell -File scripts\start-kafka.ps1` |

### Dependencies with Docker (unverified)

`infra/compose/docker-compose.yml` defines PostGIS, Redis and Kafka (and, with `--profile app`, the application). **It has never been started** — it was written on a machine that cannot run Docker. Expect to adjust it.

```bash
docker compose -f infra/compose/docker-compose.yml up -d
```

## Run it

```bash
pnpm demo      # builds the web app, then starts API, worker, six agents and the web app
# or
pnpm dev       # same, with the web app in dev mode (hot reload)
```

- Web: <http://localhost:3000>  API: <http://localhost:4000>  API docs: <http://localhost:4000/openapi.json>
- Everything binds to localhost only. Stop with `Ctrl+C`.
- `node scripts/smoke.mjs` checks a running stack from the command line.

### Demo logins

Password for every account: **`demo-password-1`**

| Role | Email | Notes |
|---|---|---|
| Customer | `casey@example.test` | has a default fake payment method |
| Operations | `ops@example.test` | pricing approval, queue, shop activation, demo clock |
| Shop | `shop1@example.test` | Rainier Plumbing Co — eligible |
| Shop | `shop2@example.test` | Emerald City Pipeworks — eligible |
| Shop | `shop3@example.test` | Cascade Home Services — eligible, new (all four trades) |
| Shop (showcase) | `showcase01@example.test` … `showcase70@example.test` | seventy extra fictional shops with live agents, added by `pnpm seed:showcase` |
| Shop | `shop4@example.test` | inactive: awaiting concierge activation |
| Shop | `shop5@example.test` | Tacoma: outside its service radius for Seattle addresses |

`pnpm reset-demo` empties the local database and seeds this data again (it refuses to run against anything but a local, non-production database).

### Walk through the demo (about five minutes)

Use three browser windows (or private windows), one per role.

1. **Customer** → *New request*: type `My kitchen sink is leaking`, pick the first address, submit. The request page shows a Plumbing job and, within seconds, three ranked shops.
2. **Operations** → *Pricing*: click **No adjustment (1.000)**. (With `YIA_ADVISORY_MODE=true`, the default, pricing is advisory: nothing reaches the customer until a person decides. With `YIA_ADVISORY_MODE=false` this step is skipped: the recommendation is applied automatically and the proposal appears by itself.)
3. **Customer**: open the proposal ($148.50, ceiling $170.78) and **Confirm**. It is not booked yet.
4. **Shop** (`shop1`) → *Proposals*: **Acknowledge**. The card is authorized (a hold, not a charge) and the job appears on both dashboards.
5. **Shop** → the job: **Acknowledge**, **Arrived**, **Completed**, then submit an invoice.
6. **Customer** → the job: rate it.
7. **Operations** → *Dashboard* → demo controls: advance the clock by 73 hours, then **Run timers**. The payment is captured, the shop transfer is created, and the job becomes **SETTLED**. Shop *Payments* and *Performance* now show the result.

Other things to try: a vague description (`something is wrong in the bathroom`) to see clarification; the fake payment methods *decline*, *3ds*, *timeout*, *short* under customer *Payments*; declining a proposal to get the next shop; opening a dispute after completion.

## Tests

```bash
pnpm typecheck          # every package
pnpm lint
pnpm test               # unit tests (domain rules, classifier adapter) + integration tests
pnpm e2e                # Playwright; needs the stack running (pnpm demo). RESETS local demo data first.
pnpm load               # small load test against the running stack; prints measured latencies
```

- Integration tests use a separate database (`fixerity_test`), the real PostgreSQL/PostGIS and Redis, and the real agent handlers. One suite (`kafka.test.ts`) runs the pipeline over the real Kafka broker with `test.`-prefixed topics.
- Timers are tested by moving the application clock, never by waiting.
- `RUN_OPENAI_LIVE=1 pnpm --filter @fixerity/customer-agent test` additionally calls the real OpenAI API once.
- First-time browser install: `pnpm --filter @fixerity/e2e install-browser`.

Actual results of the last runs are recorded in [docs/implementation-status.md](docs/implementation-status.md).

## Configuration

Everything is in `.env` (see `.env.example`; never commit `.env`). Highlights:

| Variable | Meaning |
|---|---|
| `CA_CLASSIFIER` | `auto` (OpenAI if `OPENAI_API_KEY` is set, else keyword), `openai`, or `local` |
| `PAYMENT_GATEWAY` | `fake` (default, demo mode) or `stripe` — **test keys only**; the API refuses to start with a key that is not `sk_test_…`. The Stripe adapter is untested. |
| `FIXERITY_ENV` | `development`, `test` or `production`. Demo controls (clock, fake-gateway buttons, mail sink) do not exist in `production`. |
| `MAE_*`, `YIA_*`, `CGA_*`, `CA_*` | the thresholds and weights from the source appendix |

## Where things are

See [docs/architecture.md](docs/architecture.md) for the diagram and [docs/api.md](docs/api.md) for the API and event guide. In short: `apps/web` (UI), `services/api` (all persistence and REST), `services/{matching,yield,contract,shop-agent,activation,trust}` (one stateless Kafka consumer each), `services/worker` (outbox publisher and timers), `services/customer-agent` (classifier adapters), `packages/domain` (pure business rules), `db/migrations` (forward-only SQL).

## Troubleshooting

- **`Kafka is not reachable on port 9092`** — after a reboot Kafka is not running; `pnpm dev`/`pnpm demo` start it on this machine, otherwise run `scripts\start-kafka.ps1`.
- **A request sits at "queued for matching"** — the worker or the matching agent is not running; check the `worker` and `matching` lines in the `pnpm dev` output.
- **`could not load library postgis-3.dll`** (Windows) — copy `libwinpthread-1.dll` from `PostgreSQL\15\bin\postgisgui` into `PostgreSQL\15\bin`.
- **429 on a new request** — a customer may have three open requests; cancel one.
- **Port 3000/4000 in use** — a previous stack is still running; stop it first.
