import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { client, newCustomer, pump, seedWorld, startTestApp, submitIntent, SEATTLE, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

async function upload(c: Awaited<ReturnType<typeof newCustomer>>['client'], body: Buffer, mime = 'image/png', purpose = 'INTAKE_MEDIA') {
  const created = await c.post('/v1/uploads', { purpose, mime_type: mime, size_bytes: body.length });
  const url = new URL(created.body.upload.url);
  const put = await t.app.inject({ method: 'PUT', url: url.pathname + url.search, payload: body, headers: { 'content-type': mime } });
  return { created, put };
}

describe('CA intake', () => {
  it('normalizes, strips PII, expands abbreviations and infers urgency', async () => {
    const c = await newCustomer(t);
    const r = await submitIntent(t, c.client, '  My AC   is not cooling, call me at 206-555-0199 or pat@example.com  ASAP ');
    expect(r.status).toBe(201);
    expect(r.body.classification).toMatchObject({ category: 'HVAC', sub_type: 'ac_repair', urgency_tier: 'T1', urgency_source: 'inferred' });
    expect(r.body.classification.scope_narrative).toBe('My air conditioning is not cooling, call me at [phone] or [email] as soon as possible');
    const stored = await t.admin.query('SELECT scope_narrative, normalized_text FROM job_scope_records WHERE jsr_id = $1', [r.body.jsr_id]);
    expect(JSON.stringify(stored.rows[0])).not.toMatch(/206|pat@example/);
    // events carry ids and coarse facts only
    expect(JSON.stringify(t.events)).not.toMatch(/206-555|pat@example/);
  });

  it('explicit urgency overrides inference; the default is T2', async () => {
    const c = await newCustomer(t);
    expect((await submitIntent(t, c.client, 'toilet keeps running, urgent', { urgency_tier: 'T3' })).body.classification).toMatchObject({ urgency_tier: 'T3', urgency_source: 'explicit' });
    expect((await submitIntent(t, c.client, 'toilet keeps running')).body.classification).toMatchObject({ urgency_tier: 'T2', urgency_source: 'default' });
  });

  it('rejects descriptions over 500 normalized characters, unknown fields and bad windows', async () => {
    const c = await newCustomer(t);
    const long = await c.client.post('/v1/intents', { raw_description: 'leak '.repeat(120), location: SEATTLE });
    expect(long.status).toBe(400);
    expect(long.body.error.code).toBe('INVALID_INPUT');
    expect((await c.client.post('/v1/intents', { raw_description: 'leak', location: SEATTLE, status: 'CLEARED' })).status).toBe(400);
    expect((await c.client.post('/v1/intents', { raw_description: 'leak', location: SEATTLE, budget_ceiling_cents: 10.5 })).status).toBe(400);
    const past = await c.client.post('/v1/intents', { raw_description: 'leak', location: SEATTLE, availability_window: { start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z' } });
    expect(past.status).toBe(400);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM job_scope_records WHERE customer_id = $1', [c.customerId])).rows[0].n).toBe(0);
  });

  it('location: retries the geocoder twice, then 422 LOCATION_UNRESOLVABLE', async () => {
    const c = await newCustomer(t);
    const flaky = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: { address: 'FLAKY 100 Demo Way, Seattle, WA 98101' } });
    expect(flaky.status).toBe(201); // first attempt failed, a retry succeeded
    expect(flaky.body.location).toMatchObject({ zip: '98101' });
    for (const location of [{ address: 'UNRESOLVABLE nowhere 00000' }, { address: '1 Unknown Rd' }, { address: '5 Far St, Miami, FL 33101', lat: 25.77, lng: -80.19 }]) {
      const r = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('LOCATION_UNRESOLVABLE');
    }
    // explicit coordinates inside the metro with a ZIP are accepted
    expect((await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: { address: '9 Other St, Seattle, WA 98109', lat: 47.63, lng: -122.34 } })).status).toBe(201);
  });

  it('allows at most 3 concurrent requests per customer (429), freeing a slot on cancel', async () => {
    const c = await newCustomer(t);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE })).body.jsr_id);
    const fourth = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('RATE_LIMITED');
    expect((await c.client.del(`/v1/intents/${ids[0]}`)).status).toBe(204);
    expect((await c.client.del(`/v1/intents/${ids[0]}`)).status).toBe(204); // idempotent
    expect((await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE })).status).toBe(201);
    await pump(t);
    expect(t.events.some((e) => e.topic === 'intent.cancelled' && e.payload.jsr_id === ids[0])).toBe(true);
    // the cancelled request is never matched
    expect((await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [ids[0]])).rows[0].n).toBe(0);
  });

  it('concurrent submissions cannot exceed the limit', async () => {
    const c = await newCustomer(t);
    const rs = await Promise.all(Array.from({ length: 6 }, () => c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(3);
    expect(rs.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it('attachments: owned, uploaded through a signed URL, validated, max 3', async () => {
    const c = await newCustomer(t);
    const other = await newCustomer(t);
    const ok = await upload(c.client, PNG);
    expect(ok.created.status).toBe(201);
    expect(ok.put.statusCode).toBe(200);
    // wrong bytes for the declared type, tampered signature, unsupported type, oversize
    const fake = await upload(c.client, Buffer.from('<script>alert(1)</script>'.padEnd(64)));
    expect(fake.put.statusCode).toBe(422);
    const url = new URL(ok.created.body.upload.url);
    expect((await t.app.inject({ method: 'PUT', url: `${url.pathname}${url.search.replace(/sig=[^&]+/, 'sig=AAAAAAAAAAAAAAAAAAAA')}`, payload: PNG, headers: { 'content-type': 'image/png' } })).statusCode).toBe(403);
    expect((await c.client.post('/v1/uploads', { purpose: 'INTAKE_MEDIA', mime_type: 'application/x-msdownload', size_bytes: 10 })).status).toBe(400);
    expect((await c.client.post('/v1/uploads', { purpose: 'INTAKE_MEDIA', mime_type: 'image/png', size_bytes: 50 * 1024 * 1024 })).status).toBe(400);
    expect((await c.client.post('/v1/uploads', { purpose: 'SHOP_DOCUMENT', mime_type: 'image/png', size_bytes: 10 })).status).toBe(403);

    const mine = ok.created.body.object_id;
    const theirs = (await upload(other.client, PNG)).created.body.object_id;
    const stolen = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE, media_attachments: [theirs] });
    expect(stolen.status).toBe(403);
    expect(JSON.stringify(stolen.body)).not.toContain(theirs);
    const tooMany = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE, media_attachments: [mine, mine, mine, mine] });
    expect(tooMany.status).toBe(400);
    const notUploaded = (await c.client.post('/v1/uploads', { purpose: 'INTAKE_MEDIA', mime_type: 'image/png', size_bytes: 100 })).body.object_id;
    expect((await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE, media_attachments: [notUploaded] })).status).toBe(400);

    const good = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE, media_attachments: [mine] });
    expect(good.status).toBe(201);
    expect(good.body.media_count).toBe(1);
    // private: download only through a signed link, and only for the owner
    expect((await other.client.get(`/v1/uploads/${mine}/url`)).status).toBe(403);
    const link = await c.client.get(`/v1/uploads/${mine}/url`);
    const dl = new URL(link.body.url);
    const file = await t.app.inject({ method: 'GET', url: dl.pathname + dl.search });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(PNG)).toBe(true);
    expect((await t.app.inject({ method: 'GET', url: `${dl.pathname}?key=${encodeURIComponent(dl.searchParams.get('key')!)}&op=get&exp=${dl.searchParams.get('exp')}&sig=${'x'.repeat(43)}` })).statusCode).toBe(403);
  });

  it('emergency text gets safety guidance and no promise of emergency dispatch', async () => {
    const c = await newCustomer(t);
    const r = await submitIntent(t, c.client, 'I smell gas near the furnace and the heating stopped');
    expect(r.status).toBe(201);
    expect(r.body.safety_notice).toMatch(/leave the building/i);
    expect(r.body.safety_notice).toMatch(/does not provide emergency dispatch/i);
  });
});

describe('clarification protocol', () => {
  it('low confidence: one question at a time, answers persisted, released once confident', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/intents', { raw_description: 'something is wrong in the bathroom', location: SEATTLE });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('PENDING');
    expect(r.body.pipeline.stage).toBe('CLARIFYING');
    expect(r.body.classification).toMatchObject({ category: null, sub_type: null, complexity: null, estimated_value_cents: null }); // no fabricated scope
    expect(r.body.clarification).toMatchObject({ round: 1, max_rounds: 2, question_id: 'q_trade' });
    await pump(t);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [r.body.jsr_id])).rows[0].n).toBe(0); // not released yet

    expect((await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_trade', option_id: 'nope' })).status).toBe(400);
    expect((await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_hvac', option_id: 'cool' })).status).toBe(409);
    const a1 = await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_trade', option_id: 'water' });
    expect(a1.status).toBe(200);
    expect(a1.body.pipeline.stage).toBe('CLARIFYING');
    expect(a1.body.clarification).toMatchObject({ round: 2, question_id: 'q_plumbing' });
    const a2 = await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_plumbing', option_id: 'toilet' });
    expect(a2.body.pipeline.stage).toBe('QUEUED_FOR_MATCHING');
    expect(a2.body.classification).toMatchObject({ category: 'Plumbing', sub_type: 'toilet_repair', complexity: 'LOW' });
    expect(a2.body.clarification).toBeNull();
    const rounds = await t.admin.query('SELECT round_no, question_id, option_id, answer_label, answered_at IS NOT NULL AS answered FROM clarification_rounds WHERE jsr_id = $1 ORDER BY round_no', [r.body.jsr_id]);
    expect(rounds.rows).toEqual([
      { round_no: 1, question_id: 'q_trade', option_id: 'water', answer_label: 'Water, drains or pipes', answered: true },
      { round_no: 2, question_id: 'q_plumbing', option_id: 'toilet', answer_label: 'A toilet problem', answered: true },
    ]);
    // answering again is refused
    expect((await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_plumbing', option_id: 'leak' })).status).toBe(409);
  });

  it('still unclear and nothing better to ask -> NEEDS_REVIEW, Ops queue, 15-minute estimate; Ops classifies and releases', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/intents', { raw_description: 'it is making a weird noise', location: SEATTLE });
    expect(r.body.pipeline.stage).toBe('CLARIFYING');
    const a1 = await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_trade', option_id: 'unsure' });
    // the bank has nothing better to ask than the trade question, which was already used
    expect(a1.body.status).toBe('NEEDS_REVIEW');
    expect(a1.body.clarification).toBeNull();
    const jsrId = r.body.jsr_id;
    let view = (await c.client.get(`/v1/intents/${jsrId}`)).body;
    expect(view.status).toBe('NEEDS_REVIEW');
    expect(view.pipeline.stage).toBe('NEEDS_REVIEW');
    expect(view.pipeline.message).toMatch(/about 15 minutes/);
    expect(view.pipeline.message).toMatch(/not a guarantee/);
    expect(view.classification.category).toBeNull();
    await pump(t);
    expect(t.events.some((e) => e.topic === 'intent.review_needed' && e.payload.jsr_id === jsrId)).toBe(true);
    const q = await w.ops.get('/v1/ops/queue?type=JSR_NEEDS_REVIEW');
    const item = q.body.items.find((i: any) => i.subject_id === jsrId);
    expect(item).toBeTruthy();
    expect(item.sla_seconds_remaining).toBeGreaterThan(14 * 60);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [jsrId])).rows[0].n).toBe(0);
    // only the dedicated action may resolve it; a customer cannot
    expect((await w.ops.post(`/v1/ops/queue/${item.item_id}/resolve`, { action: 'CLOSE', notes: 'trying to skip' })).status).toBe(409);
    expect((await c.client.post(`/v1/ops/intents/${jsrId}/classify`, { category: 'General', sub_type: 'handyman_small' })).status).toBe(403);
    expect((await w.ops.post(`/v1/ops/intents/${jsrId}/classify`, { category: 'General', sub_type: 'not_a_real_subtype' })).status).toBe(422);
    const cls = await w.ops.post(`/v1/ops/intents/${jsrId}/classify`, { category: 'General', sub_type: 'handyman_small', notes: 'spoke to customer' });
    expect(cls.status).toBe(200);
    expect(cls.body.classification).toMatchObject({ category: 'General', sub_type: 'handyman_small', classifier_source: 'ops-manual' });
    await pump(t);
    view = (await c.client.get(`/v1/intents/${jsrId}`)).body;
    expect(view.pipeline.stage).toBe('AWAITING_PRICING');
    expect((await w.ops.get('/v1/ops/queue?type=JSR_NEEDS_REVIEW')).body.items.find((i: any) => i.subject_id === jsrId)).toBeUndefined();
  });

  it('exactly two rounds are asked when each answer stays ambiguous', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/intents', { raw_description: 'need some help at the house', location: SEATTLE });
    const a1 = await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_trade', option_id: 'power' });
    expect(a1.body.clarification).toMatchObject({ round: 2, question_id: 'q_electrical' });
    const a2 = await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_electrical', option_id: 'unsure' });
    expect(a2.body.status).toBe('NEEDS_REVIEW');
    expect(a2.body.clarification).toBeNull();
    const n = await t.admin.query('SELECT clarification_rounds FROM job_scope_records WHERE jsr_id = $1', [r.body.jsr_id]);
    expect(n.rows[0].clarification_rounds).toBe(2);
  });

  it('a classifier that fails or invents vocabulary cannot fabricate a scope', async () => {
    const real = t.deps.classifier;
    const c = await newCustomer(t);
    try {
      t.deps.classifier = { name: 'openai', classify: async () => ({ category: 'Roofing' as never, subType: 'new_roof', confidence: 0.99, source: 'openai' }) };
      const invented = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE });
      expect(invented.body.pipeline.stage).toBe('CLARIFYING');
      expect(invented.body.classification).toMatchObject({ category: null, sub_type: null });
      t.deps.classifier = { name: 'openai', classify: async () => { throw new Error('model unavailable'); } };
      const failed = await c.client.post('/v1/intents', { raw_description: 'kitchen sink leaking', location: SEATTLE });
      expect(failed.status).toBe(201);
      expect(failed.body.pipeline.stage).toBe('CLARIFYING');
      expect(failed.body.classification.confidence).toBe(0);
    } finally {
      t.deps.classifier = real;
    }
  });

  it('Ops can reject a request that cannot be scoped', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/intents', { raw_description: 'asdf qwerty', location: SEATTLE });
    await c.client.post(`/v1/intents/${r.body.jsr_id}/clarifications`, { question_id: 'q_trade', option_id: 'unsure' });
    const rej = await w.ops.post(`/v1/ops/intents/${r.body.jsr_id}/reject`, { notes: 'not a home-service job' });
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe('CANCELLED');
    expect((await client(t.app, c.token).get('/v1/notifications')).body.items.some((n: any) => n.kind === 'JSR_REJECTED')).toBe(true);
  });
});
