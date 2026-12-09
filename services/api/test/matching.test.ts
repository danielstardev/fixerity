import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advance, approveNeutral, client, currentProposal, newCustomer, pump, seedWorld, shopOf, startTestApp, submitIntent, tick, uniqueEmail, DEMO_PASSWORD, SEATTLE, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const mae = async (jsrId: string) => (await t.admin.query('SELECT * FROM mae_results WHERE jsr_id = $1 ORDER BY attempt_no DESC LIMIT 1', [jsrId])).rows[0];
const view = async (c: { get: (u: string) => Promise<any> }, jsrId: string) => (await c.get(`/v1/intents/${jsrId}`)).body;

describe('MAE: hard filters, ranking, partial and no-match', () => {
  it('reads Shop Agent data from PostgreSQL on a cache miss and from Redis afterwards', async () => {
    const keys = await t.deps.redis.keys(`${t.deps.config.redisPrefix}sas:agent:*`);
    if (keys.length) await t.deps.redis.call('DEL', ...keys);
    const a = await newCustomer(t);
    const first = await submitIntent(t, a.client);
    expect((await mae(first.body.jsr_id)).data_source).toBe('postgres');
    const second = await submitIntent(t, a.client);
    expect((await mae(second.body.jsr_id)).data_source).toBe('redis');
    const ttl = await t.deps.redis.ttl(`sas:agent:${w.shops.shop1!.id}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it('distance comes from PostGIS and the radius filter uses it', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const cands = await t.admin.query('SELECT c.shop_id, c.distance_m, c.distance_score FROM mae_result_candidates c JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1', [r.body.jsr_id]);
    const shop2 = cands.rows.find((c) => c.shop_id === w.shops.shop2!.id);
    // Seattle fixture (47.6097,-122.3331) to Bellevue (47.6101,-122.2015): about 9.9 km geodesic
    expect(shop2.distance_m).toBeGreaterThan(9700);
    expect(shop2.distance_m).toBeLessThan(10100);
    expect(shop2.distance_score).toBeCloseTo(1 - shop2.distance_m / 30000, 3);
    // the Tacoma shop is ~40 km away with a 10 km radius
    const tacoma = await t.admin.query('SELECT ST_Distance(a.base_location, j.location)::int AS m FROM shop_agents a, job_scope_records j WHERE a.shop_id = $1 AND j.jsr_id = $2', [w.shops.shop5!.id, r.body.jsr_id]);
    expect(tacoma.rows[0].m).toBeGreaterThan(35000);
    expect(cands.rows.find((c) => c.shop_id === w.shops.shop5!.id)).toBeUndefined();
    expect((await mae(r.body.jsr_id)).constraint_analysis.eliminatedBy.RADIUS).toBe(1);
  });

  it('partial match: fewer than three eligible shops are returned as-is, missing ranks marked unavailable', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client, 'the breaker keeps tripping in the garage'); // Electrical: only shop3
    expect(r.body.classification).toMatchObject({ category: 'Electrical', sub_type: 'breaker_panel' });
    const v = await view(a.client, r.body.jsr_id);
    expect(v.pipeline.stage).toBe('AWAITING_PRICING');
    expect(v.matching.eligible_shops).toBe(1);
    expect(v.matching.candidates).toMatchObject([{ rank: 1, available: true, shop_id: w.shops.shop3!.id }, { rank: 2, available: false }, { rank: 3, available: false }]);
    // a single eligible shop: all prices equal -> price score 0.5 (source 2.3.2)
    expect(v.matching.candidates[0].price_score).toBe(0.5);
    expect((await mae(r.body.jsr_id)).constraint_analysis.eliminatedBy).toMatchObject({ ACTIVE_UNSUSPENDED: 1, CATEGORY: 3 });
  });

  it('no match: constraint analysis, supply gap, Ops item and only time/budget offered for relaxation', async () => {
    const a = await newCustomer(t);
    // a customer window that no shop calendar can satisfy (02:00-03:00 local, tomorrow night)
    const start = new Date(t.deps.clock.now().getTime() + 30 * 3_600_000);
    start.setUTCHours(10, 0, 0, 0); // 02:00 or 03:00 Pacific
    const r = await submitIntent(t, a.client, 'My kitchen sink is leaking', { availability_window: { start: start.toISOString(), end: new Date(start.getTime() + 3_600_000).toISOString() } });
    expect(r.status).toBe(201);
    const v = await view(a.client, r.body.jsr_id);
    expect(v.status).toBe('PENDING');
    expect(v.pipeline.stage).toBe('NO_MATCH');
    expect(v.matching).toMatchObject({ no_match: true, eligible_shops: 0, relaxable_options: ['TIME_WINDOW'] });
    expect(v.matching.candidates.every((c: any) => !c.available)).toBe(true);
    expect(v.can_retry).toBe(true);
    const m = await mae(r.body.jsr_id);
    expect(m.no_match).toBe(true);
    expect(m.constraint_analysis).toMatchObject({ decisiveFilter: 'AVAILABILITY', eliminatedBy: { ACTIVE_UNSUSPENDED: 1, RADIUS: 1, AVAILABILITY: 3 } });
    expect(t.events.some((e) => e.topic === 'intent.no_match' && e.type === 'JSR_NO_MATCH' && e.payload.jsr_id === r.body.jsr_id)).toBe(true);
    const gaps = await w.ops.get('/v1/ops/supply-gaps?zip=98101&category=Plumbing');
    expect(gaps.body.items.some((g: any) => g.jsr_id === r.body.jsr_id)).toBe(true);
    expect((await w.ops.get('/v1/ops/queue?type=NO_MATCH')).body.items.some((i: any) => i.subject_id === r.body.jsr_id)).toBe(true);

    // the customer relaxes the time window: versioned edit, previous version kept, matching re-runs
    const edit = await a.client.patch(`/v1/intents/${r.body.jsr_id}`, { availability_window: null, expected_version: 1 });
    expect(edit.status).toBe(200);
    expect(edit.body.version).toBe(2);
    await pump(t);
    const v2 = await view(a.client, r.body.jsr_id);
    expect(v2.pipeline.stage).toBe('AWAITING_PRICING');
    expect(v2.matching.eligible_shops).toBe(3);
    expect((await t.admin.query('SELECT version, reason FROM jsr_revisions WHERE jsr_id = $1', [r.body.jsr_id])).rows).toEqual([{ version: 1, reason: 'CONSTRAINTS_EDITED' }]);
    // both attempts are preserved as immutable rows
    expect((await t.admin.query('SELECT attempt_no, no_match FROM mae_results WHERE jsr_id = $1 ORDER BY attempt_no', [r.body.jsr_id])).rows).toEqual([{ attempt_no: 1, no_match: true }, { attempt_no: 2, no_match: false }]);
    expect((await a.client.patch(`/v1/intents/${r.body.jsr_id}`, { budget_ceiling_cents: 50000, expected_version: 1 })).status).toBe(409);
  });

  it('job value outside a shop min/max is filtered, and a scope above the $2,500 cap finds no shop', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client, 'we need a whole house repipe, replace all pipes');
    expect(r.body.classification).toMatchObject({ sub_type: 'repipe', complexity: 'HIGH', estimated_value_cents: 400000 });
    expect(r.body.scope_exceeds_ceiling).toBe(true);
    const v = await view(a.client, r.body.jsr_id);
    expect(v.pipeline.stage).toBe('NO_MATCH');
    expect(v.matching.relaxable_options).toEqual(['BUDGET']);
    expect((await mae(r.body.jsr_id)).constraint_analysis).toMatchObject({ decisiveFilter: 'JOB_VALUE', eliminatedBy: { JOB_VALUE: 3 } });
  });

  it('urgency preference and calendar override dates are honoured', async () => {
    // shop1 stops taking next-day (T2) work; shop3 closes for the next three local days
    expect((await w.shops.shop1!.client.patch('/v1/shop/agent', { preferred_urgency_tiers: ['T1', 'T3'] })).status).toBe(200);
    const cal = (await w.shops.shop3!.client.get('/v1/shop/agent')).body.agent.availability_calendar;
    const day = (offset: number) => new Date(t.deps.clock.now().getTime() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const closed = [0, 1, 2, 3].map((d) => ({ date: day(d), intervals: [] }));
    expect((await w.shops.shop3!.client.put('/v1/shop/agent/calendar', { availability_calendar: { ...cal, overrides: closed } })).status).toBe(200);
    await pump(t);
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const v = await view(a.client, r.body.jsr_id);
    expect(v.matching.candidates.filter((c: any) => c.available).map((c: any) => c.shop_id)).toEqual([w.shops.shop2!.id]);
    expect((await mae(r.body.jsr_id)).constraint_analysis.eliminatedBy).toMatchObject({ URGENCY: 1, AVAILABILITY: 1 });
    // restore
    await w.shops.shop1!.client.patch('/v1/shop/agent', { preferred_urgency_tiers: ['T1', 'T2', 'T3'] });
    await w.shops.shop3!.client.put('/v1/shop/agent/calendar', { availability_calendar: { ...cal, overrides: [] } });
    await pump(t);
  });

  it('suspended shops are never offered; clearing the cause restores them', async () => {
    // Ops suspends shop2 manually; shop1 lets its insurance run out (auto flag)
    expect((await w.ops.post(`/v1/ops/shops/${w.shops.shop2!.id}/suspend`, { flag_code: 'OPS_MANUAL', reason: 'customer complaint under review' })).status).toBe(200);
    const soon = new Date(t.deps.clock.now().getTime() + 3 * 86_400_000).toISOString().slice(0, 10);
    const s1 = await w.shops.shop1!.client.patch('/v1/shop/agent', { insurance_expiry: soon });
    expect(s1.body.agent.suspension_flags).toEqual(['INSURANCE_EXPIRING']);
    await pump(t);
    expect(t.events.filter((e) => e.topic === 'shop.suspended').length).toBeGreaterThanOrEqual(2);
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const v = await view(a.client, r.body.jsr_id);
    expect(v.matching.candidates.filter((c: any) => c.available).map((c: any) => c.shop_id)).toEqual([w.shops.shop3!.id]);
    expect((await mae(r.body.jsr_id)).constraint_analysis.eliminatedBy.ACTIVE_UNSUSPENDED).toBe(3);

    const later = new Date(t.deps.clock.now().getTime() + 300 * 86_400_000).toISOString().slice(0, 10);
    expect((await w.shops.shop1!.client.patch('/v1/shop/agent', { insurance_expiry: later })).body.agent.suspension_flags).toEqual([]); // auto-cleared
    expect((await w.ops.post(`/v1/ops/shops/${w.shops.shop2!.id}/reinstate`, { flag_code: 'OPS_MANUAL', notes: 'resolved' })).body.agent.suspension_flags).toEqual([]);
    await pump(t);
    const b = await newCustomer(t);
    const r2 = await submitIntent(t, b.client);
    expect((await view(b.client, r2.body.jsr_id)).matching.eligible_shops).toBe(3);
  });

  it('equal prices score 0.5 each, and near-equal composites are ordered by the tie-break keys and logged', async () => {
    // give all three shops the same rate; shop1 (12 jobs) and shop2 (8 jobs) then land within 0.02... or not:
    for (const k of ['shop1', 'shop2', 'shop3']) expect((await w.shops[k]!.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 10000 })).status).toBe(200);
    await pump(t);
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const cands = (await t.admin.query('SELECT c.rank, c.shop_id, c.price_score, c.composite_score, c.raw_price_cents, (c.scoring_inputs->>\'jobsCompleted\')::int AS jobs, c.distance_m FROM mae_result_candidates c JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1 ORDER BY c.rank', [r.body.jsr_id])).rows;
    expect(cands.map((c) => c.price_score)).toEqual([0.5, 0.5, 0.5]);
    expect(cands.map((c) => c.raw_price_cents)).toEqual([15000, 15000, 15000]);
    const m = await mae(r.body.jsr_id);
    // every recorded tie group is ordered by jobs completed (desc), then distance (asc)
    for (const tie of m.ties as { anchorScore: number; shopIds: string[] }[]) {
      const group = tie.shopIds.map((id) => cands.find((c) => c.shop_id === id)!).filter(Boolean);
      for (let i = 1; i < group.length; i++) {
        expect(tie.anchorScore - group[i]!.composite_score).toBeLessThan(0.02);
        expect(group[i - 1]!.jobs > group[i]!.jobs || (group[i - 1]!.jobs === group[i]!.jobs && group[i - 1]!.distance_m <= group[i]!.distance_m)).toBe(true);
      }
    }
    // candidates outside a tie group are in strict score order
    for (let i = 1; i < cands.length; i++) {
      const tied = (m.ties as { shopIds: string[] }[]).some((g) => g.shopIds.includes(cands[i]!.shop_id) && g.shopIds.includes(cands[i - 1]!.shop_id));
      if (!tied) expect(cands[i - 1]!.composite_score).toBeGreaterThanOrEqual(cands[i]!.composite_score);
    }
    // restore seeded rates
    await w.shops.shop1!.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 9000 });
    await w.shops.shop2!.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 11000 });
    await pump(t);
  });

  it('scoring inputs are stored immutably and attempts cannot be rewritten', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const c = (await t.admin.query('SELECT c.candidate_id, c.scoring_inputs, m.scoring_weights, m.mae_result_id FROM mae_result_candidates c JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1 AND c.rank = 1', [r.body.jsr_id])).rows[0];
    expect(c.scoring_inputs).toMatchObject({ baseRateCentsPerHr: 9000, performanceScore: 8.2, jobsCompleted: 12, serviceRadiusKm: 25, estimatedHours: 1.5 });
    expect(c.scoring_weights).toEqual({ price: 0.35, performance: 0.3, availability: 0.2, distance: 0.15 });
    await expect(t.admin.query('UPDATE mae_result_candidates SET composite_score = 1 WHERE candidate_id = $1', [c.candidate_id])).rejects.toThrow(/append-only/);
    await expect(t.admin.query('DELETE FROM mae_results WHERE mae_result_id = $1', [c.mae_result_id])).rejects.toThrow(/append-only/);
  });
});

describe('MAE timeout and retry', () => {
  it('over 2s -> MATCHING_TIMEOUT, retried after 30s, at most 3 times, then Operations', async () => {
    const a = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: SEATTLE });
    const id = r.body.jsr_id;
    let n = 0;
    const slow = () => (n += 3000); // every measurement is 3 seconds later than the previous one
    await pump(t, { now: slow });
    let v = await view(a.client, id);
    expect(v.pipeline).toMatchObject({ stage: 'MATCHING_TIMEOUT', matching_attempts: 1, detail: { reason: 'TIMEOUT', exhausted: false } });
    expect(v.matching).toBeNull(); // nothing fabricated

    expect(await tick(t, 'matching-retry')).toBe(0); // not yet: 30s delay
    advance(t, 31 / 3600);
    expect(await tick(t, 'matching-retry')).toBe(1);
    await pump(t, { now: slow });
    expect((await view(a.client, id)).pipeline).toMatchObject({ stage: 'MATCHING_TIMEOUT', matching_attempts: 2 });
    advance(t, 31 / 3600);
    await tick(t, 'matching-retry');
    await pump(t, { now: slow });
    v = await view(a.client, id);
    expect(v.pipeline).toMatchObject({ stage: 'MATCHING_TIMEOUT', matching_attempts: 3, detail: { exhausted: true } });
    advance(t, 31 / 3600);
    expect(await tick(t, 'matching-retry')).toBe(0); // no fourth automatic attempt
    expect((await w.ops.get('/v1/ops/queue?type=MATCHING_FAILED')).body.items.some((i: any) => i.subject_id === id)).toBe(true);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM mae_results WHERE jsr_id = $1', [id])).rows[0].n).toBe(0);

    // once the engine is healthy again the customer (or Ops) can re-run it
    expect((await a.client.post(`/v1/intents/${id}/retry`)).status).toBe(200);
    await pump(t);
    expect((await view(a.client, id)).pipeline.stage).toBe('AWAITING_PRICING');
  });
});

describe('slot race', () => {
  it('two requests offered the same shop slot: the first activation reserves it, the second falls back to the next candidate', async () => {
    const a = await newCustomer(t);
    const b = await newCustomer(t);
    const ra = await submitIntent(t, a.client);
    const rb = await submitIntent(t, b.client);
    await approveNeutral(t, w, ra.body.jsr_id);
    await approveNeutral(t, w, rb.body.jsr_id);
    const pa = await currentProposal(a.client, ra.body.jsr_id);
    const pb = await currentProposal(b.client, rb.body.jsr_id);
    expect(pa.shop_id).toBe(pb.shop_id);
    // requested seconds apart, so the two offered slots overlap (they need not be identical)
    expect(new Date(pb.appointment_start).getTime()).toBeLessThan(new Date(pa.appointment_end).getTime());
    expect(new Date(pa.appointment_start).getTime()).toBeLessThan(new Date(pb.appointment_end).getTime());
    const shop = shopOf(w, pa.shop_id);
    for (const [c, p] of [[a, pa], [b, pb]] as const) expect((await c.client.post(`/v1/proposals/${p.proposal_id}/confirm`, {})).status).toBe(200);
    await pump(t);
    // both ACKs land; activation is where the exclusion constraint decides
    expect((await shop.client.post(`/v1/shop/proposals/${pa.proposal_id}/ack`)).status).toBe(200);
    expect((await shop.client.post(`/v1/shop/proposals/${pb.proposal_id}/ack`)).status).toBe(200);
    await pump(t);
    const fa = (await a.client.get(`/v1/proposals/${pa.proposal_id}`)).body;
    const fb = (await b.client.get(`/v1/proposals/${pb.proposal_id}`)).body;
    expect(fa.status).toBe('ACTIVATED');
    expect(fb).toMatchObject({ status: 'DECLINED', status_reason: 'SLOT_TAKEN', job: null });
    // compensation: the loser's hold never stays behind
    const payB = await t.admin.query('SELECT status FROM payments WHERE proposal_id = $1', [pb.proposal_id]);
    expect(payB.rowCount === 0 || payB.rows[0].status === 'VOIDED').toBe(true);
    const active = await t.admin.query("SELECT count(*)::int AS n FROM reservations WHERE shop_id = $1 AND status = 'ACTIVE' AND slot && tstzrange($2::timestamptz, $3::timestamptz)", [pa.shop_id, pa.appointment_start, pa.appointment_end]);
    expect(active.rows[0].n).toBe(1);
    // the database itself refuses a double booking
    await expect(t.admin.query("INSERT INTO reservations (shop_id, proposal_id, slot) VALUES ($1, $2, tstzrange($3::timestamptz, $4::timestamptz, '[)'))", [pa.shop_id, pb.proposal_id, pa.appointment_start, pa.appointment_end])).rejects.toThrow(/exclusion|conflicting/);
    // customer B was moved to the next candidate automatically
    const next = await currentProposal(b.client, rb.body.jsr_id);
    expect(next.shop_id).not.toBe(pa.shop_id);
    expect(next.status).toBe('PENDING');
    // back-to-back slots do not overlap (half-open ranges): a new request gets the following slot for that shop
    const c = await newCustomer(t);
    const rc = await submitIntent(t, c.client);
    const cand = (await view(c.client, rc.body.jsr_id)).matching.candidates.find((x: any) => x.shop_id === pa.shop_id);
    expect(new Date(cand.slot_start).getTime()).toBe(new Date(pa.appointment_end).getTime());
  });
});

describe('shop onboarding feeds matching only after concierge activation', () => {
  it('a newly registered, fully configured shop is not matched until Ops activates it', async () => {
    const reg = await client(t.app).post('/v1/auth/register/shop', { email: uniqueEmail('newshop'), password: DEMO_PASSWORD, display_name: 'Nia New', business_name: 'New Shop HVAC (test)' });
    const shop = client(t.app, reg.body.token);
    const shopId = reg.body.identity.shop_id;
    const cfg = {
      service_categories: ['HVAC'], service_sub_types: { HVAC: ['thermostat', 'ac_repair'] }, service_radius_km: 20, base_location: { lat: 47.61, lng: -122.33 },
      base_rate_cents_per_hr: 9500, minimum_job_value_cents: 0, maximum_job_value_cents: 200000,
      availability_calendar: { timezone: 'America/Los_Angeles', weekly: { mon: [{ start: '00:00', end: '24:00' }], tue: [{ start: '00:00', end: '24:00' }], wed: [{ start: '00:00', end: '24:00' }], thu: [{ start: '00:00', end: '24:00' }], fri: [{ start: '00:00', end: '24:00' }], sat: [{ start: '00:00', end: '24:00' }], sun: [{ start: '00:00', end: '24:00' }] }, overrides: [] },
      auto_accept_threshold: null, preferred_urgency_tiers: ['T1', 'T2', 'T3'], license_numbers: null, insurance_expiry: null,
    };
    expect((await shop.patch('/v1/shop/agent', cfg)).status).toBe(200);
    await pump(t);
    const a = await newCustomer(t);
    const before = await submitIntent(t, a.client, 'my thermostat is blank');
    const cands = (v: any) => v.matching.candidates.filter((c: any) => c.available).map((c: any) => c.shop_id);
    expect(cands(await view(a.client, before.body.jsr_id))).toEqual([w.shops.shop3!.id]);

    await shop.post('/v1/shop/payout-account');
    await w.ops.post(`/v1/ops/shops/${shopId}/verify`, { documents_verified: true, payout_account_verified: true });
    expect((await w.ops.post(`/v1/ops/shops/${shopId}/activate`)).status).toBe(200);
    await pump(t);
    const after = await submitIntent(t, a.client, 'my thermostat is blank');
    expect(new Set(cands(await view(a.client, after.body.jsr_id)))).toEqual(new Set([w.shops.shop3!.id, shopId]));
    // sub-type allowlist: this shop does not list furnace work
    const furnace = await submitIntent(t, a.client, 'the furnace has no heat');
    expect(cands(await view(a.client, furnace.body.jsr_id))).toEqual([w.shops.shop3!.id]);
    expect((await mae(furnace.body.jsr_id)).constraint_analysis.eliminatedBy.SUB_TYPE).toBe(1);
    await w.ops.post(`/v1/ops/shops/${shopId}/deactivate`, { reason: 'test cleanup' });
    await pump(t);
  });
});
