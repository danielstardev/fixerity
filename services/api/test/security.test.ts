import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl } from '@fixerity/db';
import { signServiceToken } from '../src/auth/tokens.js';
import { ROUTE_DOCS } from '../src/openapi.js';
import { client, completeJob, newCustomer, pump, seedWorld, startTestApp, toActiveJob, toProposal, uuid, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

describe('cross-tenant access (IDOR) is denied with no resource information', () => {
  it('customers cannot see or act on another customer\'s request, proposal, job, payment or upload', async () => {
    const victim = await newCustomer(t);
    const attacker = await newCustomer(t);
    const j = await toActiveJob(t, w, victim.client);
    const pay = (await victim.client.get('/v1/payments')).body.items[0];
    const cases: [string, 'get' | 'post' | 'del' | 'patch', unknown?][] = [
      [`/v1/intents/${j.jsrId}`, 'get'],
      [`/v1/intents/${j.jsrId}`, 'del'],
      [`/v1/intents/${j.jsrId}`, 'patch', { budget_ceiling_cents: 1 }],
      [`/v1/intents/${j.jsrId}/retry`, 'post', {}],
      [`/v1/intents/${j.jsrId}/clarifications`, 'post', { question_id: 'q_trade', option_id: 'water' }],
      [`/v1/proposals/${j.proposal.proposal_id}`, 'get'],
      [`/v1/proposals/${j.proposal.proposal_id}/confirm`, 'post', {}],
      [`/v1/proposals/${j.proposal.proposal_id}/decline`, 'post', {}],
      [`/v1/proposals/${j.proposal.proposal_id}/pdf`, 'get'],
      [`/v1/jobs/${j.jobId}`, 'get'],
      [`/v1/jobs/${j.jobId}/rate`, 'post', { rating: 1 }],
      [`/v1/jobs/${j.jobId}/dispute`, 'post', { reason_code: 'QUALITY', description: 'not my job but I dispute it' }],
      [`/v1/payments/${pay.payment_id}/receipt`, 'get'],
    ];
    const missing = uuid();
    for (const [url, method, body] of cases) {
      const real = method === 'get' || method === 'del' ? await attacker.client[method](url) : await attacker.client[method](url, body);
      const ghostUrl = url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, missing);
      const ghost = method === 'get' || method === 'del' ? await attacker.client[method](ghostUrl) : await attacker.client[method](ghostUrl, body);
      expect({ url, status: real.status }).toEqual({ url, status: 403 });
      // "not yours" is indistinguishable from "does not exist"
      expect({ url, code: real.body.error.code, message: real.body.error.message }).toEqual({ url, code: ghost.body.error.code, message: ghost.body.error.message });
      expect(JSON.stringify(real.body)).not.toMatch(/Demo Way|98101|leak|price|cents/i);
    }
    // lists only ever contain the caller's rows
    expect((await attacker.client.get('/v1/intents')).body.items).toEqual([]);
    expect((await attacker.client.get('/v1/proposals')).body.items).toEqual([]);
    expect((await attacker.client.get('/v1/jobs')).body.items).toEqual([]);
    expect((await attacker.client.get('/v1/payments')).body.items).toEqual([]);
    expect((await attacker.client.get('/v1/notifications')).body.items.every((n: any) => n.entity_id !== j.jobId)).toBe(true);
    // nothing changed for the victim
    expect((await victim.client.get(`/v1/jobs/${j.jobId}`)).body).toMatchObject({ status: 'ACTIVATED', customer_rating: null, dispute: null });
    // ids that are not UUIDs get the same answer
    expect((await attacker.client.get("/v1/jobs/1 OR 1=1")).status).toBe(403);
  });

  it('a customer id in the body never overrides the token', async () => {
    const a = await newCustomer(t);
    const b = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { customer_id: b.customerId, raw_description: 'kitchen sink leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    expect(r.status).toBe(403);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM job_scope_records WHERE customer_id = $1', [b.customerId])).rows[0].n).toBe(0);
    const own = await a.client.post('/v1/intents', { customer_id: a.customerId, raw_description: 'kitchen sink leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    expect(own.status).toBe(201);
  });

  it('shops cannot reach another shop\'s agent, proposals, jobs or earnings', async () => {
    const c = await newCustomer(t);
    const j = await toActiveJob(t, w, c.client);
    const other = Object.values(w.shops).find((s) => s.id !== j.shop.id)!;
    for (const [url, method] of [[`/v1/shop/proposals/${j.proposal.proposal_id}`, 'get'], [`/v1/shop/proposals/${j.proposal.proposal_id}/ack`, 'post'], [`/v1/shop/jobs/${j.jobId}`, 'get'], [`/v1/shop/jobs/${j.jobId}/arrived`, 'post'], [`/v1/shop/jobs/${j.jobId}/completed`, 'post'], [`/v1/proposals/${j.proposal.proposal_id}/pdf`, 'get']] as const) {
      const r = method === 'get' ? await other.client.get(url) : await other.client.post(url, {});
      expect({ url, status: r.status }).toEqual({ url, status: 403 });
    }
    expect((await other.client.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'x', amount_cents: 1 }] })).status).toBe(403);
    expect((await other.client.get('/v1/shop/jobs')).body.items.every((x: any) => x.job_id !== j.jobId)).toBe(true);
    expect((await other.client.get('/v1/shop/payments')).body.items.every((x: any) => x.job_id !== j.jobId)).toBe(true);
    // the shop sees its own agent only: there is no id parameter to tamper with
    expect((await other.client.get('/v1/shop/agent')).body.shop.shop_id).toBe(other.id);
    // a shop sees the customer's street address only for its own active job, and never the customer's contact details
    const mine = (await j.shop.client.get(`/v1/shop/jobs/${j.jobId}`)).body;
    expect(mine.service_address).toBe('100 Demo Way, Seattle, WA 98101');
    expect(JSON.stringify(mine)).not.toMatch(/@example\.test/);
  });

  it('role guards: every role is confined to its own endpoints', async () => {
    const c = await newCustomer(t);
    const shop = w.shops.shop1!.client;
    const customerOnly = ['/v1/intents', '/v1/proposals', '/v1/jobs', '/v1/payments', '/v1/payment-methods'];
    const shopOnly = ['/v1/shop/agent', '/v1/shop/proposals', '/v1/shop/jobs', '/v1/shop/performance', '/v1/shop/payments', '/v1/shop/documents'];
    const opsOnly = ['/v1/ops/queue', '/v1/ops/dashboard', '/v1/ops/pricing', '/v1/ops/supply-gaps', '/v1/ops/shops', '/v1/ops/audit', `/v1/ops/shops/${w.shops.shop1!.id}`];
    for (const url of customerOnly) {
      expect({ url, s: (await shop.get(url)).status, o: (await w.ops.get(url)).status, anon: (await client(t.app).get(url)).status }).toEqual({ url, s: 403, o: 403, anon: 401 });
      expect((await c.client.get(url)).status).toBe(200);
    }
    for (const url of shopOnly) {
      expect({ url, c: (await c.client.get(url)).status, o: (await w.ops.get(url)).status, anon: (await client(t.app).get(url)).status }).toEqual({ url, c: 403, o: 403, anon: 401 });
      expect((await shop.get(url)).status).toBe(200);
    }
    for (const url of opsOnly) {
      expect({ url, c: (await c.client.get(url)).status, s: (await shop.get(url)).status, anon: (await client(t.app).get(url)).status }).toEqual({ url, c: 403, s: 403, anon: 401 });
      expect((await w.ops.get(url)).status).toBe(200);
    }
    for (const [url, body] of [['/v1/dev/clock/advance', { hours: 1 }], ['/v1/dev/tick', {}], ['/v1/dev/fake-gateway/replay-webhooks', {}], [`/v1/ops/shops/${w.shops.shop1!.id}/suspend`, { flag_code: 'OPS_MANUAL', reason: 'nope' }]] as const) {
      expect((await c.client.post(url, body)).status).toBe(403);
      expect((await shop.post(url, body)).status).toBe(403);
    }
  });

  it('internal endpoints accept service tokens only', async () => {
    const c = await newCustomer(t);
    const internal = t.deps.routes.filter((r) => r.url.startsWith('/internal/'));
    expect(internal.length).toBeGreaterThan(20);
    for (const r of internal) {
      const url = r.url.replace(/:[a-z_]+/g, uuid());
      for (const who of [client(t.app), c.client, w.shops.shop1!.client, w.ops]) {
        const res = await t.app.inject({ method: r.method as 'GET', url, headers: who === client(t.app) ? {} : undefined });
        expect(res.statusCode).toBe(401); // no token at all
        void who;
      }
      const asUser = r.method === 'GET' ? await w.ops.get(url) : r.method === 'PUT' ? await w.ops.put(url, {}) : await w.ops.post(url, {});
      expect({ url: r.url, status: asUser.status }).toEqual({ url: r.url, status: 401 }); // a user JWT is not a service JWT
    }
    // a service token works on /internal and is useless on user endpoints
    const svc = await signServiceToken(t.deps.config.auth.serviceJwtSecret, 'test');
    expect((await client(t.app, svc).get('/internal/ticks')).status).toBe(200);
    expect((await client(t.app, svc).get('/v1/ops/queue')).status).toBe(401);
    const forged = await signServiceToken('not-the-real-secret-not-the-real-secret', 'test');
    expect((await client(t.app, forged).get('/internal/ticks')).status).toBe(401);
  });

  it('errors use a stable envelope and never leak internals', async () => {
    const c = await newCustomer(t);
    const bad = await c.client.post('/v1/intents', { raw_description: 5 });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body)).toEqual(['error']);
    expect(bad.body.error).toMatchObject({ code: 'INVALID_INPUT' });
    expect(bad.body.error.request_id).toBe(bad.headers['x-request-id']);
    const broken = await t.app.inject({ method: 'POST', url: '/v1/auth/login', payload: '{not json', headers: { 'content-type': 'application/json' } });
    expect(broken.statusCode).toBe(400);
    expect((await client(t.app).get('/v1/nope')).body.error.code).toBe('NOT_FOUND');
    const sqli = await client(t.app).post('/v1/auth/login', { email: "a'; DROP TABLE customers;--@x.test", password: 'x' });
    expect([400, 401]).toContain(sqli.status);
    for (const r of [bad, sqli]) expect(JSON.stringify(r.body)).not.toMatch(/select |insert |pg_|stack|at .*\.ts|node_modules/i);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM customers')).rows[0].n).toBeGreaterThan(0);
  });
});

describe('database row-level security (defence in depth behind the API)', () => {
  it('the application role sees only the tenant set for the transaction', async () => {
    const a = await newCustomer(t);
    const b = await newCustomer(t);
    const ja = await toProposal(t, w, a.client);
    await toProposal(t, w, b.client);
    const app = new pg.Client({ connectionString: databaseUrl('app') });
    await app.connect();
    try {
      const as = async (role: string, customerId: string, shopId: string, sql: string, params: unknown[] = []) => {
        await app.query('BEGIN');
        await app.query("SELECT set_config('app.role', $1, true), set_config('app.customer_id', $2, true), set_config('app.shop_id', $3, true)", [role, customerId, shopId]);
        try {
          return await app.query(sql, params);
        } finally {
          await app.query('ROLLBACK');
        }
      };
      // no context at all: nothing is visible
      expect((await as('', '', '', 'SELECT count(*)::int AS n FROM job_scope_records')).rows[0].n).toBe(0);
      expect((await as('customer', a.customerId, '', 'SELECT DISTINCT customer_id FROM job_scope_records')).rows).toEqual([{ customer_id: a.customerId }]);
      expect((await as('customer', a.customerId, '', 'SELECT DISTINCT customer_id FROM contract_proposals')).rows).toEqual([{ customer_id: a.customerId }]);
      expect((await as('customer', b.customerId, '', 'SELECT count(*)::int AS n FROM contract_proposals WHERE proposal_id = $1', [ja.proposal.proposal_id])).rows[0].n).toBe(0);
      // cross-tenant writes are refused or affect nothing
      expect((await as('customer', b.customerId, '', "UPDATE job_scope_records SET scope_narrative = 'hacked' WHERE jsr_id = $1", [ja.jsrId])).rowCount).toBe(0);
      await expect(as('customer', b.customerId, '', "INSERT INTO job_scope_records (customer_id, urgency_tier, location, location_zip, scope_narrative, classification_confidence) VALUES ($1, 'T2', ST_SetSRID(ST_MakePoint(-122.3, 47.6), 4326)::geography, '98101', 'x', 0.1)", [a.customerId])).rejects.toThrow(/row-level security/);
      // a shop sees only its own agent, proposals and reservations; a customer sees no shop agent
      expect((await as('shop', '', w.shops.shop2!.id, 'SELECT shop_id FROM shop_agents')).rows).toEqual([{ shop_id: w.shops.shop2!.id }]);
      expect((await as('customer', a.customerId, '', 'SELECT count(*)::int AS n FROM shop_agents')).rows[0].n).toBe(0);
      expect((await as('shop', '', w.shops.shop2!.id, 'UPDATE shop_agents SET active = false WHERE shop_id = $1', [w.shops.shop1!.id])).rowCount).toBe(0);
      // payments can only be written by the service role
      await expect(as('customer', a.customerId, '', "UPDATE payments SET status = 'CAPTURED'")).resolves.toMatchObject({ rowCount: 0 });
      // Operations and services see everything
      expect((await as('ops', '', '', 'SELECT count(DISTINCT customer_id)::int AS n FROM job_scope_records')).rows[0].n).toBeGreaterThanOrEqual(2);
    } finally {
      await app.end();
    }
  });
});

describe('audit immutability', () => {
  it('audit and history tables are append-only for the application role and for the owner', async () => {
    const c = await newCustomer(t);
    const j = await toActiveJob(t, w, c.client);
    await completeJob(t, j.shop, j.jobId);
    const tables = ['audit_log', 'job_lifecycle_events', 'ledger_entries', 'mae_results', 'mae_result_candidates', 'supply_gaps', 'jsr_revisions', 'performance_score_events', 'dispute_resolutions'];
    const app = new pg.Client({ connectionString: databaseUrl('app') });
    await app.connect();
    try {
      for (const table of tables) {
        // application role: the privilege itself is missing
        await expect(app.query(`UPDATE ${table} SET ctid = ctid`)).rejects.toThrow(/permission denied|cannot assign|append-only/);
        await expect(app.query(`DELETE FROM ${table}`)).rejects.toThrow(/permission denied/);
        await expect(app.query(`TRUNCATE ${table}`)).rejects.toThrow(/permission denied|must be owner/);
        // table owner: the trigger still refuses
        // (a row trigger has nothing to refuse on an empty table, so only populated tables are probed with DELETE)
        const rows = (await t.admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
        if (rows > 0) await expect(t.admin.query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
        await expect(t.admin.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(/append-only/);
      }
      await expect(t.admin.query("UPDATE audit_log SET action = 'TAMPERED'")).rejects.toThrow(/append-only/);
      await expect(app.query('SELECT * FROM schema_migrations')).rejects.toThrow(/permission denied/);
    } finally {
      await app.end();
    }
    // every state change left a trail with actor and role
    const trail = await t.admin.query("SELECT action, actor_role FROM audit_log WHERE entity_id = $1 ORDER BY occurred_at, audit_id", [j.jobId]);
    expect(trail.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['JOB_ACTIVATED', 'JOB_SHOP_ACKNOWLEDGE', 'JOB_SHOP_ARRIVED', 'JOB_SHOP_COMPLETED']));
    const ops = await w.ops.get(`/v1/ops/audit?entity_type=job&entity_id=${j.jobId}`);
    expect(ops.body.items.length).toBe(trail.rowCount);
  });
});

describe('API documentation', () => {
  it('every registered route is described in the OpenAPI document, and nothing documented is missing', async () => {
    const doc = (await client(t.app).get('/openapi.json')).body;
    expect(doc.openapi).toBe('3.1.0');
    const registered = t.deps.routes.map((r) => `${r.method} ${r.url}`);
    expect(registered.filter((r) => !ROUTE_DOCS[r])).toEqual([]);
    // the Stripe webhook route is only mounted when the Stripe gateway is selected
    expect(Object.keys(ROUTE_DOCS).filter((r) => !registered.includes(r))).toEqual(['POST /v1/webhooks/stripe']);
    expect(JSON.stringify(doc)).not.toContain('UNDOCUMENTED');
    expect(doc.paths['/v1/intents'].post['x-fixerity-source-endpoint']).toBe(true);
    expect(doc.paths['/v1/intents/{jsr_id}/clarifications'].post['x-fixerity-extension']).toBe(true);
    await pump(t);
  });
});
