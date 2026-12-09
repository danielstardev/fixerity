import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Producer } from 'kafkajs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTopics, httpApiClient, makeKafka, startAgent, type RuntimeEnv } from '@fixerity/agent-runtime';
import { publishOutboxOnce } from '@fixerity/worker';
import { ALL_AGENTS, newCustomer, seedWorld, shopOf, startTestApp, type TestApp, type World } from './helpers.js';

/**
 * The same pipeline as the other suites, but over the REAL transport: the API listens on a TCP
 * port, the outbox is published to the local Kafka broker, and every agent runs as a Kafka
 * consumer calling the API over HTTP with a service token. Topics are prefixed `test.`.
 */
let t: TestApp;
let w: World;
let env: RuntimeEnv;
let producer: Producer;
let publishing = true;
let publisher: Promise<void>;
const agents: { stop: () => Promise<void> }[] = [];
const run = randomUUID().slice(0, 8);

const until = async <T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 45_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};

beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  const port = (t.app.server.address() as AddressInfo).port;
  env = { brokers: t.deps.config.kafkaBrokers, topicPrefix: t.deps.config.topicPrefix, apiUrl: `http://127.0.0.1:${port}`, serviceSecret: t.deps.config.auth.serviceJwtSecret };
  const kafka = makeKafka(env, `fixerity-test-${run}`);
  await ensureTopics(kafka, env.topicPrefix);
  // unique consumer groups that start at the end of each topic: earlier runs are not replayed
  for (const agent of ALL_AGENTS) {
    agents.push(await startAgent(agent, { env, api: httpApiClient(env.apiUrl, env.serviceSecret, agent.name), groupId: `test-${run}-${agent.name}`, fromBeginning: false, log: () => undefined }));
  }
  producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();
  const worker = httpApiClient(env.apiUrl, env.serviceSecret, 'worker');
  publisher = (async () => {
    while (publishing) {
      const n = await publishOutboxOnce(worker, producer, env.topicPrefix).catch(() => 0);
      if (n === 0) await new Promise((r) => setTimeout(r, 100));
    }
  })();
}, 120_000);

afterAll(async () => {
  publishing = false;
  await publisher;
  await Promise.all(agents.map((a) => a.stop()));
  await producer?.disconnect();
  await t.stop();
}, 60_000);

describe('pipeline over real Kafka', () => {
  let jsrId: string;
  let proposalId: string;

  it('intake -> matching -> pricing recommendation flows through Kafka', async () => {
    const c = await newCustomer(t);
    const started = Date.now();
    const r = await c.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    expect(r.status).toBe(201);
    jsrId = r.body.jsr_id;
    await until('pricing recommendations', async () => (await t.admin.query("SELECT count(*)::int AS n FROM pricing_decisions d JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1", [jsrId])).rows[0].n === 3);
    console.log(`[kafka] intake -> matching -> pricing recommendation: ${Date.now() - started} ms`);
    const stage = (await c.client.get(`/v1/intents/${jsrId}`)).body.pipeline.stage;
    expect(stage).toBe('AWAITING_PRICING');
    // published rows are marked, with the envelope fields intact
    const out = await t.admin.query("SELECT topic, event_type, published_at IS NOT NULL AS published FROM outbox WHERE partition_key = $1 ORDER BY created_seq", [jsrId]);
    expect(out.rows).toEqual([
      { topic: 'intent.created', event_type: 'JSR_CREATED', published: true },
      { topic: 'mae.result_ready', event_type: 'MAE_RESULT_READY', published: true },
    ]);

    const mae = (await t.admin.query('SELECT current_mae_result_id AS id FROM job_scope_records WHERE jsr_id = $1', [jsrId])).rows[0].id;
    expect((await w.ops.post(`/v1/ops/yia/${mae}/approve`, { action: 'NO_ADJUSTMENT' })).status).toBe(200);
    const p = await until('proposal with PDF', async () => (await t.admin.query("SELECT proposal_id, shop_id FROM contract_proposals WHERE jsr_id = $1 AND status = 'PENDING' AND pdf_status = 'READY'", [jsrId])).rows[0]);
    proposalId = p.proposal_id;

    expect((await c.client.post(`/v1/proposals/${proposalId}/confirm`, {})).status).toBe(200);
    const shop = shopOf(w, p.shop_id);
    await until('shop sees the proposal', async () => (await shop.client.get('/v1/shop/proposals')).body.items.length === 1);
    const t0 = Date.now();
    expect((await shop.client.post(`/v1/shop/proposals/${proposalId}/ack`)).status).toBe(200);
    const job = await until('activated job', async () => (await t.admin.query("SELECT job_id FROM jobs WHERE proposal_id = $1 AND status = 'ACTIVATED'", [proposalId])).rows[0]);
    console.log(`[kafka] shop ACK -> job activated (hold placed, slot reserved): ${Date.now() - t0} ms`);
    expect((await t.admin.query('SELECT status FROM payments WHERE job_id = $1', [job.job_id])).rows[0].status).toBe('AUTHORIZED');
    // each consumer recorded the events it handled (inbox), exactly once per event
    const inbox = await t.admin.query('SELECT consumer, count(*)::int AS n, count(DISTINCT event_id)::int AS d FROM inbox GROUP BY consumer');
    expect(inbox.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of inbox.rows) expect(row.n).toBe(row.d);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM dead_letters')).rows[0].n).toBe(0);
  }, 120_000);

  it('a redelivered event is deduplicated by the consumer inbox', async () => {
    const before = (await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [jsrId])).rows[0].n;
    const row = (await t.admin.query("SELECT event_id, event_type, schema_version, correlation_id, occurred_at, partition_key, payload FROM outbox WHERE partition_key = $1 AND topic = 'intent.created'", [jsrId])).rows[0];
    const envelope = { ...row, occurred_at: row.occurred_at.toISOString() };
    for (let i = 0; i < 3; i++) await producer.send({ topic: `${env.topicPrefix}intent.created`, messages: [{ key: row.partition_key, value: JSON.stringify(envelope) }] });
    await new Promise((r) => setTimeout(r, 2500));
    expect((await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [jsrId])).rows[0].n).toBe(before);
    expect((await t.admin.query("SELECT count(*)::int AS n FROM inbox WHERE consumer = 'matching' AND event_id = $1", [row.event_id])).rows[0].n).toBe(1);
  }, 60_000);

  it('malformed messages are skipped and poison events are dead-lettered without blocking the topic', async () => {
    const poisonId = randomUUID();
    const ghost = randomUUID();
    await producer.send({
      topic: `${env.topicPrefix}mae.result_ready`,
      messages: [
        { key: 'x', value: 'this is not json' },
        { key: 'x', value: JSON.stringify({ hello: 'no envelope' }) },
        // a well-formed event about a matching result that does not exist: the API answers 404, which will never succeed
        { key: ghost, value: JSON.stringify({ event_id: poisonId, event_type: 'MAE_RESULT_READY', schema_version: 1, correlation_id: randomUUID(), occurred_at: new Date().toISOString(), partition_key: ghost, payload: { jsr_id: ghost, mae_result_id: ghost } }) },
      ],
    });
    const dead = await until('dead letter', async () => (await t.admin.query('SELECT consumer, topic, attempts, error FROM dead_letters WHERE event_id = $1', [poisonId])).rows[0]);
    expect(dead).toMatchObject({ consumer: 'yield', topic: 'mae.result_ready', attempts: 1 });
    expect(dead.error).toMatch(/not found/);
    // the consumer keeps working afterwards
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/intents', { raw_description: 'toilet keeps running', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    await until('next request priced', async () => (await t.admin.query('SELECT count(*)::int AS n FROM pricing_decisions d JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1', [r.body.jsr_id])).rows[0].n > 0);
  }, 90_000);
});
