import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { databaseUrl, loadEnv } from '@fixerity/db';

/**
 * Simple load test against the RUNNING local stack (pnpm demo). It measures; it does not assert
 * SLO compliance. Each request uses its own freshly registered customer and goes through the real
 * pipeline: intake (Customer Agent) -> Kafka -> matching -> pricing recommendation -> Ops decision
 * -> proposal -> customer confirm -> shop ACK -> activation (fake authorization + reservation).
 *
 *   pnpm load -- --requests=18 --concurrency=3
 *
 * It writes demo data (customers, requests, jobs). Run `pnpm --filter @fixerity/api reset-demo`
 * afterwards to return to the clean seed.
 */
loadEnv();
const arg = (name: string, fallback: number): number => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback);
const REQUESTS = arg('requests', 18);
const CONCURRENCY = arg('concurrency', 3);
const api = process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4000}`;
const PASSWORD = 'demo-password-1';

type Res = { status: number; body: any; ms: number };
async function call(method: string, path: string, body?: unknown, token?: string): Promise<Res> {
  const t0 = performance.now();
  const r = await fetch(api + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method !== 'GET' ? { 'idempotency-key': randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, ms: performance.now() - t0 };
}
const login = async (email: string): Promise<string> => (await call('POST', '/v1/auth/login', { email, password: PASSWORD })).body.token;
async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<{ value: T; ms: number } | null> {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    const v = await fn();
    if (v) return { value: v, ms: performance.now() - t0 };
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
const pct = (xs: number[], p: number): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const line = (name: string, xs: number[], target: string): string =>
  `${name.padEnd(46)} n=${String(xs.length).padStart(3)}  p50 ${pct(xs, 50).toFixed(0).padStart(6)} ms  p95 ${pct(xs, 95).toFixed(0).padStart(6)} ms  max ${Math.max(...xs).toFixed(0).padStart(6)} ms   target: ${target}`;

const ready = await call('GET', '/ready');
if (ready.status !== 200) throw new Error(`the API is not ready at ${api}`);
const opsToken = await login('ops@example.test');
const shopTokens = new Map<string, string>();
for (const n of [1, 2, 3, 4, 5]) {
  const token = await login(`shop${n}@example.test`);
  shopTokens.set((await call('GET', '/v1/me', undefined, token)).body.identity.shop_id, token);
}
const db = new pg.Client({ connectionString: databaseUrl('admin') });
await db.connect();
const startedAt = new Date();

const m = { intake: [] as number[], toRecommendation: [] as number[], toProposal: [] as number[], activation: [] as number[], pipeline: [] as number[] };
const outcomes: Record<string, number> = {};
const bump = (k: string): void => void (outcomes[k] = (outcomes[k] ?? 0) + 1);

async function one(i: number): Promise<void> {
  const reg = await call('POST', '/v1/auth/register/customer', { email: `load-${randomUUID().slice(0, 12)}@example.test`, password: PASSWORD, display_name: `Load ${i}` });
  const token = reg.body.token as string;
  await call('POST', '/v1/payment-methods', { fixture: 'ok' }, token);

  const intent = await call('POST', '/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } }, token);
  if (intent.status !== 201) return bump(`intake ${intent.status}`);
  m.intake.push(intent.ms);
  if (intent.body.pipeline.stage !== 'QUEUED_FOR_MATCHING') return bump(`intake stage ${intent.body.pipeline.stage}`);
  const id = intent.body.jsr_id as string;

  const rec = await until(async () => {
    const v = (await call('GET', `/v1/intents/${id}`, undefined, token)).body;
    if (['NO_MATCH', 'CANDIDATES_EXHAUSTED', 'MATCHING_TIMEOUT'].includes(v.pipeline.stage)) return v;
    const pending = (await call('GET', '/v1/ops/pricing', undefined, opsToken)).body.items.find((x: any) => x.jsr_id === id);
    return pending ? { ...v, mae: pending.mae_result_id } : null;
  });
  if (!rec) return bump('timeout waiting for matching');
  if (!rec.value.mae) return bump(`matching ended ${rec.value.pipeline.stage}`);
  m.toRecommendation.push(rec.ms);

  // --- human step (not timed): Operations applies no adjustment ---
  await call('POST', `/v1/ops/yia/${rec.value.mae}/approve`, { action: 'NO_ADJUSTMENT' }, opsToken);
  const prop = await until(async () => (await call('GET', `/v1/intents/${id}`, undefined, token)).body.current_proposal_id as string | null);
  if (!prop) return bump('timeout waiting for proposal');
  m.toProposal.push(prop.ms);

  // --- human steps (not timed): the customer confirms, the shop acknowledges ---
  const p = (await call('GET', `/v1/proposals/${prop.value}`, undefined, token)).body;
  const conf = await call('POST', `/v1/proposals/${prop.value}/confirm`, { acknowledged_flags: p.required_acknowledgements }, token);
  if (conf.status !== 200) return bump(`confirm ${conf.status} ${conf.body?.error?.code}`);
  const ack = await call('POST', `/v1/shop/proposals/${prop.value}/ack`, {}, shopTokens.get(p.shop_id));
  if (ack.status !== 200) return bump(`ack ${ack.status} ${ack.body?.error?.code}`);
  const act = await until(async () => {
    const s = (await call('GET', `/v1/proposals/${prop.value}`, undefined, token)).body;
    return s.status === 'ACTIVATED' || s.status === 'DECLINED' ? s : null;
  });
  if (!act) return bump('timeout waiting for activation');
  if (act.value.status !== 'ACTIVATED') return bump(`activation ended ${act.value.status_reason}`);
  m.activation.push(ack.ms + act.ms);
  m.pipeline.push(intent.ms + rec.ms + prop.ms + ack.ms + act.ms);
  bump('activated');
}

const wall = performance.now();
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < REQUESTS) await one(next++).catch((e) => bump(`error ${(e as Error).message.slice(0, 60)}`));
}));
const seconds = (performance.now() - wall) / 1000;

const mae = (await db.query('SELECT duration_ms, data_source FROM mae_results WHERE ran_at >= $1', [startedAt])).rows as { duration_ms: number; data_source: string }[];
const classifier = (await db.query('SELECT classifier_source, count(*)::int AS n FROM job_scope_records WHERE created_at >= $1 GROUP BY 1', [startedAt])).rows;
const dead = (await db.query('SELECT count(*)::int AS n FROM dead_letters WHERE created_at >= $1', [startedAt])).rows[0].n;
await db.end();

console.log(`\nFixerity load test  -  ${REQUESTS} requests, concurrency ${CONCURRENCY}, ${seconds.toFixed(1)} s wall clock, ${new Date().toISOString()}`);
console.log(`API ${api}; classifier used: ${classifier.map((c: any) => `${c.classifier_source} x${c.n}`).join(', ')}; shop data source: ${[...new Set(mae.map((x) => x.data_source))].join('/')}`);
console.log('Measured on this machine only. These are measurements, not a claim of SLO compliance.\n');
console.log(line('CA: POST /v1/intents (includes the model call)', m.intake, 'inference < 800 ms, service p95 < 3000 ms'));
console.log(line('MAE: scoring run (duration_ms it reported)', mae.map((x) => x.duration_ms), 'p95 < 2000 ms'));
console.log(line('intake accepted -> pricing recommendation', m.toRecommendation, '(part of pipeline)'));
console.log(line('Ops decision -> proposal ready', m.toProposal, '(part of pipeline)'));
console.log(line('shop ACK -> job activated', m.activation, 'p95 < 20000 ms'));
console.log(line('pipeline total, human waits excluded', m.pipeline, 'p95 < 8000 ms'));
console.log(`\noutcomes: ${Object.entries(outcomes).map(([k, v]) => `${k}: ${v}`).join('; ')}`);
console.log(`dead-lettered events during the run: ${dead}`);
