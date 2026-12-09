import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { EventEnvelope, Topic } from '@fixerity/contracts';

process.env.FIXERITY_ENV = 'test';
// The suite is written for advisory pricing (the default); a developer's local .env must not change that.
// Tests of automatic mode switch it on themselves.
process.env.YIA_ADVISORY_MODE = 'true';
// Agent-to-agent conversations are off for the suite unless a run asks for them (AGENT_TALKS=true); their own
// tests switch them on.
process.env.AGENT_TALKS ??= 'false';

const { databaseUrl, migrate } = await import('@fixerity/db');
const { buildServer, createDeps } = await import('../src/app.js');
const { signServiceToken } = await import('../src/auth/tokens.js');
const { loadConfig } = await import('../src/config.js');
const { closePool } = await import('../src/lib/db.js');
const { registerRoutes } = await import('../src/routes.js');
const { DEMO, DEMO_PASSWORD, DEMO_SHOPS, seedDemo } = await import('../src/seed.js');
const { TICKS } = await import('../src/modules/system.js');
const { tickFakeWebhooks } = await import('../src/modules/payments.js');
const { processEvent, toApiError } = await import('@fixerity/agent-runtime');
const { matchingAgent } = await import('@fixerity/matching');
const { yieldAgent } = await import('@fixerity/yield');
const { contractAgent } = await import('@fixerity/contract');
const { shopAgent } = await import('@fixerity/shop-agent');
const { activationAgent } = await import('@fixerity/activation');
const { trustAgent } = await import('@fixerity/trust');
import type { Agent, ApiClient } from '@fixerity/agent-runtime';
import type { FakeGateway } from '../src/payments/fake.js';

export type Deps = Awaited<ReturnType<typeof createDeps>>;
export { DEMO, DEMO_PASSWORD, DEMO_SHOPS };

export const ALL_AGENTS: Agent[] = [matchingAgent, yieldAgent, contractAgent, shopAgent, activationAgent, trustAgent];

export const TEST_EPOCH = new Date('2027-01-12T18:00:00Z');

export interface TestApp {
  app: FastifyInstance;
  deps: Deps;
  admin: pg.Client;
  /** every event the in-process bus delivered, in order */
  events: { topic: string; type: string; payload: Record<string, any> }[];
  stop: () => Promise<void>;
}

/** Real Postgres (+PostGIS) and Redis; the isolated `fixerity_test` database and `fxt:` key prefix. */
export async function startTestApp(): Promise<TestApp> {
  await migrate(databaseUrl('admin'), () => undefined);
  const admin = new pg.Client({ connectionString: databaseUrl('admin') });
  await admin.connect();
  await resetDatabase(admin);
  const deps = await createDeps(loadConfig());
  const keys = await deps.redis.keys(`${deps.config.redisPrefix}*`);
  if (keys.length) await deps.redis.call('DEL', ...keys); // raw call: keys() already includes the prefix
  // Deterministic start instant regardless of the wall clock: a Tuesday, 10:00 in America/Los_Angeles.
  // Time still flows from there; tests move it with advance(), never by waiting.
  deps.clock.setOffsetMs(TEST_EPOCH.getTime() - Date.now());
  const app = await buildServer(deps, registerRoutes);
  await app.ready();
  return {
    app,
    deps,
    admin,
    events: [],
    stop: async () => {
      await app.close();
      deps.redis.disconnect();
      await closePool();
      await admin.end();
    },
  };
}

/** Empties every table. Append-only triggers are bypassed by the owner for test setup only. */
export async function resetDatabase(admin: pg.Client): Promise<void> {
  const tables = (await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations','spatial_ref_sys')")).rows as { tablename: string }[];
  const names = tables.map((t) => `"${t.tablename}"`);
  await admin.query('BEGIN');
  for (const n of names) await admin.query(`ALTER TABLE ${n} DISABLE TRIGGER USER`);
  await admin.query(`TRUNCATE ${names.join(', ')} RESTART IDENTITY CASCADE`);
  for (const n of names) await admin.query(`ALTER TABLE ${n} ENABLE TRIGGER USER`);
  await admin.query('COMMIT');
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Record<string, unknown>;
}

export function client(app: FastifyInstance, token?: string) {
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const r = await app.inject({
      method,
      url,
      payload: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    });
    let parsed: unknown = null;
    try {
      parsed = r.body ? JSON.parse(r.body) : null;
    } catch {
      parsed = r.body;
    }
    return { status: r.statusCode, body: parsed, headers: r.headers };
  };
  return {
    get: (url: string, headers?: Record<string, string>) => call('GET', url, undefined, headers),
    post: (url: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', url, body, headers),
    put: (url: string, body: unknown = {}, headers?: Record<string, string>) => call('PUT', url, body, headers),
    patch: (url: string, body: unknown = {}, headers?: Record<string, string>) => call('PATCH', url, body, headers),
    del: (url: string, headers?: Record<string, string>) => call('DELETE', url, undefined, headers),
  };
}
export type Client = ReturnType<typeof client>;

export const uuid = (): string => randomUUID();
export const uniqueEmail = (prefix = 'user'): string => `${prefix}-${randomUUID().slice(0, 8)}@example.test`;

/* ---------- agents and timers, driven in-process ---------- */

/** The same ApiClient the agents use over HTTP, bound to the in-process server with a service token. */
export function serviceApi(t: TestApp, service: string): ApiClient {
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<any> => {
    const token = await signServiceToken(t.deps.config.auth.serviceJwtSecret, service);
    const r = await t.app.inject({ method, url: path, payload: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
    const json: unknown = r.body ? JSON.parse(r.body) : null;
    if (r.statusCode >= 400) throw toApiError(r.statusCode, json);
    return json;
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b ?? {}) };
}

/**
 * In-process event bus: drains the transactional outbox and hands each event to the REAL agent
 * handlers (through the same inbox-dedupe / retry / dead-letter path the Kafka runner uses), until
 * the system is quiet. Kafka itself is exercised separately in kafka.test.ts.
 */
export async function pump(t: TestApp, opts: { agents?: Agent[]; now?: () => number } = {}): Promise<void> {
  const agents = opts.agents ?? ALL_AGENTS;
  const bus = serviceApi(t, 'test-bus');
  for (let round = 0; round < 60; round++) {
    const { events } = (await bus.post('/internal/outbox/claim', { limit: 200 })) as { events: { topic: Topic; envelope: EventEnvelope<any> }[] };
    if (events.length === 0) {
      const w = await tickFakeWebhooks(t.deps); // the fake gateway "calls" our webhook endpoint
      if (w.delivered === 0) return;
      continue;
    }
    for (const e of events) {
      t.events.push({ topic: e.topic, type: e.envelope.event_type, payload: e.envelope.payload });
      for (const agent of agents) {
        if (!agent.topics.includes(e.topic)) continue;
        await processEvent(agent, e.topic, e.envelope, { api: serviceApi(t, agent.name), now: opts.now ?? (() => performance.now()), log: () => undefined }, { sleep: async () => undefined });
      }
    }
    await bus.post('/internal/outbox/ack', { published: events.map((e) => e.envelope.event_id), failed: [] });
  }
  throw new Error('event pipeline did not settle');
}

export async function tick(t: TestApp, name: keyof typeof TICKS | string): Promise<unknown> {
  const run = TICKS[name];
  if (!run) throw new Error(`unknown tick ${name}`);
  return run.run(t.deps);
}

/** Moves the application clock (the same mechanism as the demo-clock endpoint). */
export function advance(t: TestApp, hours: number): void {
  t.deps.clock.setOffsetMs(t.deps.clock.getOffsetMs() + Math.round(hours * 3_600_000));
}

export const fakeGateway = (t: TestApp): FakeGateway => t.deps.gateway as FakeGateway;

/* ---------- scenario helpers ---------- */

export interface World {
  customer: Client;
  customerToken: string;
  customerId: string;
  ops: Client;
  shops: Record<string, { client: Client; id: string; token: string }>;
}

export async function login(t: TestApp, email: string, password = DEMO_PASSWORD): Promise<{ token: string; identity: any }> {
  const r = await client(t.app).post('/v1/auth/login', { email, password });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${JSON.stringify(r.body)}`);
  return r.body;
}

/** Seeds the demo data set (customer, Ops, five shops) and signs everyone in. */
export async function seedWorld(t: TestApp): Promise<World> {
  const seeded = await seedDemo({ piiKey: t.deps.config.piiKey, now: t.deps.clock.now(), gateway: 'fake' });
  const c = await login(t, DEMO.customer.email);
  const o = await login(t, DEMO.ops.email);
  const shops: World['shops'] = {};
  for (const s of DEMO_SHOPS) {
    const l = await login(t, s.email);
    shops[s.key] = { client: client(t.app, l.token), id: seeded.shops[s.key]!, token: l.token };
  }
  return { customer: client(t.app, c.token), customerToken: c.token, customerId: seeded.customerId, ops: client(t.app, o.token), shops };
}

export const SEATTLE = { address: '100 Demo Way, Seattle, WA 98101' };

/** A fresh customer (own tenant) with a default fake payment method. */
export async function newCustomer(t: TestApp, fixture: string | null = 'ok'): Promise<{ client: Client; token: string; customerId: string; email: string }> {
  const email = uniqueEmail('cust');
  const reg = await client(t.app).post('/v1/auth/register/customer', { email, password: DEMO_PASSWORD, display_name: 'Test Customer' });
  const c = client(t.app, reg.body.token);
  if (fixture) await c.post('/v1/payment-methods', { fixture });
  return { client: c, token: reg.body.token, customerId: reg.body.identity.customer_id, email };
}

export async function submitIntent(t: TestApp, c: Client, description = 'My kitchen sink is leaking', extra: Record<string, unknown> = {}): Promise<Res> {
  const r = await c.post('/v1/intents', { raw_description: description, location: SEATTLE, ...extra });
  await pump(t);
  return r;
}

/** Ops applies no adjustment (1.000) to every candidate of the request's current matching result. */
export async function approveNeutral(t: TestApp, w: World, jsrId: string): Promise<void> {
  const row = await t.admin.query('SELECT current_mae_result_id FROM job_scope_records WHERE jsr_id = $1', [jsrId]);
  const r = await w.ops.post(`/v1/ops/yia/${row.rows[0].current_mae_result_id}/approve`, { action: 'NO_ADJUSTMENT' });
  if (r.status !== 200) throw new Error(`pricing approval failed: ${JSON.stringify(r.body)}`);
  await pump(t);
}

export async function currentProposal(c: Client, jsrId: string): Promise<any> {
  const j = await c.get(`/v1/intents/${jsrId}`);
  if (!j.body.current_proposal_id) throw new Error(`no live proposal; request is ${j.body.pipeline?.stage}: ${JSON.stringify(j.body.pipeline)}`);
  return (await c.get(`/v1/proposals/${j.body.current_proposal_id}`)).body;
}

/** Intake -> matching -> neutral pricing -> proposal. Returns the request id and the live proposal. */
export async function toProposal(t: TestApp, w: World, c: Client = w.customer, description?: string, extra?: Record<string, unknown>): Promise<{ jsrId: string; proposal: any }> {
  const intent = await submitIntent(t, c, description, extra);
  if (intent.status !== 201) throw new Error(`intent failed: ${JSON.stringify(intent.body)}`);
  await approveNeutral(t, w, intent.body.jsr_id);
  return { jsrId: intent.body.jsr_id, proposal: await currentProposal(c, intent.body.jsr_id) };
}

export const shopOf = (w: World, shopId: string) => Object.values(w.shops).find((s) => s.id === shopId)!;

/** ... -> customer confirms -> shop ACKs -> activation. Returns the active job id. */
export async function toActiveJob(t: TestApp, w: World, c: Client = w.customer): Promise<{ jsrId: string; proposal: any; jobId: string; shop: World['shops'][string] }> {
  const { jsrId, proposal } = await toProposal(t, w, c);
  const conf = await c.post(`/v1/proposals/${proposal.proposal_id}/confirm`, { acknowledged_flags: proposal.required_acknowledgements });
  if (conf.status !== 200) throw new Error(`confirm failed: ${JSON.stringify(conf.body)}`);
  await pump(t);
  const shop = shopOf(w, proposal.shop_id);
  const ack = await shop.client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`);
  if (ack.status !== 200) throw new Error(`ack failed: ${JSON.stringify(ack.body)}`);
  await pump(t);
  const p = (await c.get(`/v1/proposals/${proposal.proposal_id}`)).body;
  if (!p.job) throw new Error(`job was not activated: proposal ${p.status} (${p.status_reason}), payment ${JSON.stringify(p.payment)}`);
  return { jsrId, proposal: p, jobId: p.job.job_id, shop };
}

/** Shop acknowledges, arrives and completes; returns after the events were processed. */
export async function completeJob(t: TestApp, shop: World['shops'][string], jobId: string): Promise<void> {
  for (const step of ['ack', 'arrived', 'completed']) {
    const r = await shop.client.post(`/v1/shop/jobs/${jobId}/${step}`);
    if (r.status !== 200) throw new Error(`${step} failed: ${JSON.stringify(r.body)}`);
  }
  await pump(t);
}
