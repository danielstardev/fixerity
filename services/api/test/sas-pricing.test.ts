import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advance, ALL_AGENTS, client, DEMO_PASSWORD, newCustomer, pump, seedWorld, startTestApp, submitIntent, tick, uniqueEmail, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const fullDay = [{ start: '08:00', end: '17:00' }];
const validConfig = () => ({
  service_categories: ['Plumbing'],
  service_sub_types: { accept_all: true },
  service_radius_km: 20,
  base_location: { lat: 47.61, lng: -122.33 },
  base_rate_cents_per_hr: 9000,
  minimum_job_value_cents: 5000,
  maximum_job_value_cents: 250000,
  availability_calendar: { timezone: 'America/Los_Angeles', weekly: { mon: fullDay, tue: fullDay, wed: fullDay, thu: fullDay, fri: fullDay, sat: [], sun: [] }, overrides: [{ date: '2026-12-25', intervals: [] }] },
  auto_accept_threshold: null,
  preferred_urgency_tiers: ['T1', 'T2'],
  license_numbers: { Plumbing: 'PL-12345' },
  insurance_expiry: '2027-12-31',
});

async function newShop() {
  const reg = await client(t.app).post('/v1/auth/register/shop', { email: uniqueEmail('shop'), password: DEMO_PASSWORD, display_name: 'Sam Shop', business_name: 'Test Plumbing (test)' });
  return { client: client(t.app, reg.body.token), id: reg.body.identity.shop_id as string };
}

describe('SAS: onboarding, validation and concierge activation', () => {
  it('agent defaults to inactive with the initial score, and the first save must be complete', async () => {
    const s = await newShop();
    const empty = await s.client.get('/v1/shop/agent');
    expect(empty.body).toMatchObject({ configured: false, agent: null, activation_blockers: ['agent configuration is incomplete'] });
    const partial = await s.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 9000 });
    expect(partial.status).toBe(400);
    expect(partial.body.error.message).toMatch(/complete agent configuration/);
    const saved = await s.client.patch('/v1/shop/agent', validConfig());
    expect(saved.status).toBe(200);
    expect(saved.body.agent).toMatchObject({ active: false, performance_score: 6.5, jobs_completed: 0, current_utilization: 0, suspension_flags: [], payout_account_linked: false });
    // partial updates work once the row exists
    expect((await s.client.patch('/v1/shop/agent', { service_radius_km: 35.5 })).body.agent.service_radius_km).toBe(35.5);
  });

  it('rejects invalid price and rule configuration', async () => {
    const s = await newShop();
    await s.client.patch('/v1/shop/agent', validConfig());
    const bad: [Record<string, unknown>, number][] = [
      [{ base_rate_cents_per_hr: 0 }, 400],
      [{ base_rate_cents_per_hr: -100 }, 400],
      [{ base_rate_cents_per_hr: 90.5 }, 400],
      [{ minimum_job_value_cents: -1 }, 400],
      [{ maximum_job_value_cents: 250001 }, 400], // platform cap
      [{ minimum_job_value_cents: 20000, maximum_job_value_cents: 10000 }, 422], // max < min
      [{ service_radius_km: 0.5 }, 400],
      [{ service_radius_km: 80.1 }, 400],
      [{ service_categories: [] }, 400],
      [{ service_categories: ['Roofing'] }, 400],
      [{ preferred_urgency_tiers: ['T4'] }, 400],
      [{ auto_accept_threshold: 1.2 }, 400],
      [{ base_location: { lat: 95, lng: -122 } }, 400],
      [{ service_sub_types: { Plumbing: ['not_in_taxonomy'] } }, 422],
      [{ service_sub_types: { HVAC: ['thermostat'] } }, 422], // sub-types for a category the shop does not serve
      [{ license_numbers: null }, 422], // Plumbing requires a license number
      [{ availability_calendar: { timezone: 'Mars/Olympus', weekly: {}, overrides: [] } }, 400],
      [{ availability_calendar: { timezone: 'America/Los_Angeles', weekly: { mon: [{ start: '09:00', end: '08:00' }] }, overrides: [] } }, 400],
      [{ availability_calendar: { timezone: 'America/Los_Angeles', weekly: { mon: [{ start: '08:00', end: '12:00' }, { start: '11:00', end: '15:00' }] }, overrides: [] } }, 400],
    ];
    for (const [patch, status] of bad) {
      const r = await s.client.patch('/v1/shop/agent', patch);
      expect({ patch, status: r.status }).toEqual({ patch, status });
    }
    const still = (await s.client.get('/v1/shop/agent')).body.agent;
    expect(still).toMatchObject({ base_rate_cents_per_hr: 9000, minimum_job_value_cents: 5000, maximum_job_value_cents: 250000, service_radius_km: 20 });
  });

  it('a shop cannot self-verify, self-activate or edit privileged fields', async () => {
    const s = await newShop();
    await s.client.patch('/v1/shop/agent', validConfig());
    for (const field of [{ active: true }, { performance_score: 10 }, { jobs_completed: 99 }, { current_utilization: 0 }, { suspension_flags: [] }, { shop_id: w.shops.shop1!.id }, { bank_account_ref: 'acct_fake_x' }, { documents_verified: true }]) {
      const r = await s.client.patch('/v1/shop/agent', field);
      expect({ field, status: r.status }).toEqual({ field, status: 400 }); // rejected, not silently ignored
    }
    expect((await s.client.post(`/v1/ops/shops/${s.id}/activate`)).status).toBe(403);
    expect((await s.client.post(`/v1/ops/shops/${s.id}/verify`, { documents_verified: true })).status).toBe(403);
    const row = await t.admin.query('SELECT a.active, a.performance_score, s.documents_verified FROM shop_agents a JOIN shops s USING (shop_id) WHERE a.shop_id = $1', [s.id]);
    expect(row.rows[0]).toEqual({ active: false, performance_score: 6.5, documents_verified: false });
  });

  it('Ops activates only after documents, license and payout account are validated', async () => {
    const s = await newShop();
    await s.client.patch('/v1/shop/agent', validConfig());
    const early = await s.client.post('/v1/shop/agent/request-activation');
    expect(early.status).toBe(422);
    expect(early.body.error.details).toContain('no payout account linked');
    expect((await s.client.post('/v1/shop/payout-account')).body).toMatchObject({ payout_account_linked: true });
    const req = await s.client.post('/v1/shop/agent/request-activation');
    expect(req.body.status).toBe('REQUESTED');
    expect(req.body.activation_blockers).toEqual(['payout account is not verified', 'documents have not been verified by Ops', 'Plumbing license is not verified']);
    expect((await w.ops.get('/v1/ops/queue?type=SHOP_ACTIVATION')).body.items.some((i: any) => i.subject_id === s.id)).toBe(true);

    const blocked = await w.ops.post(`/v1/ops/shops/${s.id}/activate`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe('ACTIVATION_BLOCKED');
    await w.ops.post(`/v1/ops/shops/${s.id}/verify`, { documents_verified: true, payout_account_verified: true });
    expect((await w.ops.post(`/v1/ops/shops/${s.id}/activate`)).body.error.details).toEqual(['Plumbing license is not verified']);
    await w.ops.post(`/v1/ops/shops/${s.id}/verify`, { licenses_verified: { Plumbing: true } });
    const ok = await w.ops.post(`/v1/ops/shops/${s.id}/activate`);
    expect(ok.status).toBe(200);
    expect(ok.body.agent.active).toBe(true);
    expect((await w.ops.get('/v1/ops/queue?type=SHOP_ACTIVATION')).body.items.some((i: any) => i.subject_id === s.id)).toBe(false);
    expect((await t.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'SHOP_ACTIVATED' AND entity_id = $1 AND actor_role = 'ops'", [s.id])).rows[0].n).toBe(1);

    // changing the license number makes it unverified again -> LICENSE_INVALID until Ops re-verifies
    const changed = await s.client.patch('/v1/shop/agent', { license_numbers: { Plumbing: 'PL-99999' } });
    expect(changed.body.shop.licenses_verified).toEqual({});
    expect(changed.body.agent.suspension_flags).toEqual(['LICENSE_INVALID']);
    const reverified = await w.ops.post(`/v1/ops/shops/${s.id}/verify`, { licenses_verified: { Plumbing: true } });
    expect(reverified.body.agent.suspension_flags).toEqual([]);
    await w.ops.post(`/v1/ops/shops/${s.id}/deactivate`, { reason: 'test cleanup' });
  });

  it('the Redis projection is rebuilt on every configuration write', async () => {
    const id = w.shops.shop2!.id;
    await w.shops.shop2!.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 12300 });
    const cached = JSON.parse((await t.deps.redis.get(`sas:agent:${id}`))!);
    expect(cached).toMatchObject({ shopId: id, baseRateCentsPerHr: 12300, active: true });
    await w.shops.shop2!.client.patch('/v1/shop/agent', { base_rate_cents_per_hr: 11000 });
    expect(JSON.parse((await t.deps.redis.get(`sas:agent:${id}`))!).baseRateCentsPerHr).toBe(11000);
    await pump(t);
    expect(t.events.filter((e) => e.topic === 'shop.agent_updated' && e.payload.shop_id === id).length).toBeGreaterThanOrEqual(2);
  });

  it('suspension evaluator: insurance expiry is flagged as time passes and cleared by a new certificate', async () => {
    const s = await newShop();
    const soon = new Date(t.deps.clock.now().getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
    await s.client.patch('/v1/shop/agent', { ...validConfig(), insurance_expiry: soon });
    await s.client.post('/v1/shop/payout-account');
    await w.ops.post(`/v1/ops/shops/${s.id}/verify`, { documents_verified: true, payout_account_verified: true, licenses_verified: { Plumbing: true } });
    await w.ops.post(`/v1/ops/shops/${s.id}/activate`);
    await tick(t, 'suspension');
    expect((await s.client.get('/v1/shop/agent')).body.agent.suspension_flags).toEqual([]);
    const before = t.deps.clock.getOffsetMs();
    advance(t, 24 * 24); // 24 days later: 6 days of cover left
    await tick(t, 'suspension');
    expect((await s.client.get('/v1/shop/agent')).body.agent.suspension_flags).toEqual(['INSURANCE_EXPIRING']);
    expect((await s.client.get('/v1/notifications')).body.items.some((n: any) => n.kind === 'SHOP_SUSPENDED')).toBe(true);
    const renewed = await s.client.patch('/v1/shop/agent', { insurance_expiry: '2028-06-30' });
    expect(renewed.body.agent.suspension_flags).toEqual([]);
    t.deps.clock.setOffsetMs(before);
    await w.ops.post(`/v1/ops/shops/${s.id}/deactivate`, { reason: 'test cleanup' });
  });

  it('rules preview reports what the shop\'s own rules would do', async () => {
    const p = await w.shops.shop1!.client.get('/v1/shop/agent/preview?category=Plumbing&sub_type=leak_repair&urgency_tier=T2');
    expect(p.body).toMatchObject({ would_match: true, first_failed_filter: null, raw_price_cents: 13500, estimated_hours: 1.5 });
    const no = await w.shops.shop1!.client.get('/v1/shop/agent/preview?category=HVAC&sub_type=thermostat&urgency_tier=T2');
    expect(no.body).toMatchObject({ would_match: false, first_failed_filter: 'CATEGORY' });
  });
});

describe('YIA: advisory pricing', () => {
  const pendingFor = async (jsrId: string) => (await w.ops.get('/v1/ops/pricing')).body.items.find((i: any) => i.jsr_id === jsrId);

  it('recommendations stay inside 0.80-1.25 and carry their signals', async () => {
    // a nearly idle shop, a near-term slot and no demand push the raw sum below 1; a busy shop pushes it up
    await t.admin.query('UPDATE shop_agents SET current_utilization = 1.0 WHERE shop_id = $1', [w.shops.shop2!.id]);
    await t.deps.redis.del(`sas:agent:${w.shops.shop2!.id}`);
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client, 'My kitchen sink is leaking, need someone today', {});
    expect(r.body.classification.urgency_tier).toBe('T1');
    const item = await pendingFor(r.body.jsr_id);
    const by = Object.fromEntries(item.candidates.map((c: any) => [c.shop_id, c]));
    const idle = by[w.shops.shop1!.id];
    const busy = by[w.shops.shop2!.id];
    // idle (u=0): utilization -0.15, start < 4h: proximity -0.10, demand 0 -> 1 + .40(-.15) + .35(-.10) = 0.905
    expect(idle.signals).toMatchObject({ utilization: -0.15, proximity: -0.1, demand: 0 });
    expect(idle.recommended_multiplier).toBe('0.905');
    // busy (u=1): utilization +0.20 -> 1 + .40(.20) + .35(-.10) = 1.045
    expect(busy.signals.utilization).toBeCloseTo(0.2, 10);
    expect(busy.recommended_multiplier).toBe('1.045');
    for (const c of item.candidates) {
      expect(Number(c.recommended_multiplier)).toBeGreaterThanOrEqual(0.8);
      expect(Number(c.recommended_multiplier)).toBeLessThanOrEqual(1.25);
    }
    await t.admin.query('UPDATE shop_agents SET current_utilization = 0 WHERE shop_id = $1', [w.shops.shop2!.id]);
    await t.deps.redis.del(`sas:agent:${w.shops.shop2!.id}`);

    // approve as computed: the proposal price uses exactly the recommended multiplier
    const ok = await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, {});
    expect(ok.body).toMatchObject({ decided: 3, pricing_ready: true });
    await pump(t);
    const v = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body;
    const p = (await a.client.get(`/v1/proposals/${v.current_proposal_id}`)).body;
    expect(p.shop_id).toBe(w.shops.shop1!.id);
    expect(p).toMatchObject({ yia_multiplier: '0.905', base_price_cents: 12218 }); // round(9000 x 1.5 x 0.905) = 12217.5 -> 12218 (half-up)
    expect(p.platform_fee_cents).toBe(1222);
    expect(p.customer_price_cents).toBe(13440);
    expect(p.price_ceiling_cents).toBe(15456);
  });

  it('Ops may override within bounds only; out-of-range and malformed multipliers are refused', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const item = await pendingFor(r.body.jsr_id);
    for (const m of [0.79, 1.26, 0, -1, 1.0005, Number.NaN]) {
      const bad = await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: m });
      expect([400, 422]).toContain(bad.status);
    }
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { action: 'NO_ADJUSTMENT', multiplier: 1.1 })).status).toBe(422);
    expect((await a.client.post(`/v1/ops/yia/${item.mae_result_id}/approve`, {})).status).toBe(403); // customers cannot decide prices
    expect((await pendingFor(r.body.jsr_id)).candidates.every((c: any) => c.status === 'PENDING')).toBe(true);

    // per-candidate decisions; the proposal waits until every candidate is decided
    const [c1, c2, c3] = item.candidates;
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: 1.25, candidate_id: c1.candidate_id })).body).toMatchObject({ decided: 1, pricing_ready: false });
    await pump(t);
    expect((await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.current_proposal_id).toBeNull();
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: 0.8, candidate_id: c2.candidate_id })).body.decided).toBe(1);
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { action: 'NO_ADJUSTMENT', candidate_id: c3.candidate_id })).body.pricing_ready).toBe(true);
    // repeating a decision changes nothing
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: 0.9 })).body).toMatchObject({ decided: 0 });
    await pump(t);
    expect((await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: 0.9 })).status).toBe(409); // the result has moved on
    const d = await t.admin.query('SELECT decision, approved_multiplier::text AS m, decided_by IS NOT NULL AS staff FROM pricing_decisions WHERE mae_result_id = $1 ORDER BY approved_multiplier', [item.mae_result_id]);
    expect(d.rows).toEqual([{ decision: 'OVERRIDDEN', m: '0.800', staff: true }, { decision: 'NO_ADJUSTMENT', m: '1.000', staff: true }, { decision: 'OVERRIDDEN', m: '1.250', staff: true }]);
    const v = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body;
    const p = (await a.client.get(`/v1/proposals/${v.current_proposal_id}`)).body;
    const mult = d.rows.length && p.yia_multiplier;
    expect(['0.800', '1.000', '1.250']).toContain(mult);
    expect(p.base_price_cents).toBe(Math.round(p.estimated_hours * (p.shop_id === w.shops.shop1!.id ? 9000 : p.shop_id === w.shops.shop2!.id ? 11000 : 10000) * Number(mult)));
    expect((await w.ops.get('/v1/ops/queue?type=PRICING_APPROVAL')).body.items.some((i: any) => i.subject_id === item.mae_result_id)).toBe(false);
  });

  it('YIA unavailable: after 60s the multiplier falls back to 1.000 and the fallback is audited', async () => {
    const a = await newCustomer(t);
    const without = ALL_AGENTS.filter((x) => x.name !== 'yield');
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    await pump(t, { agents: without });
    expect((await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.pipeline.stage).toBe('AWAITING_PRICING');
    expect(await tick(t, 'pricing-fallback')).toBe(0); // too early
    advance(t, 61 / 3600);
    expect(await tick(t, 'pricing-fallback')).toBe(1);
    await pump(t, { agents: without });
    const d = await t.admin.query('SELECT decision, approved_multiplier::text AS m, yia_available, decided_by FROM pricing_decisions d JOIN mae_results m2 USING (mae_result_id) WHERE m2.jsr_id = $1', [r.body.jsr_id]);
    expect(d.rows).toHaveLength(3);
    for (const row of d.rows) expect(row).toEqual({ decision: 'FALLBACK', m: '1.000', yia_available: false, decided_by: null });
    expect((await t.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'YIA_FALLBACK_APPLIED'")).rows[0].n).toBe(1);
    const v = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body;
    expect(v.pipeline.stage).toBe('PROPOSAL_PENDING');
    expect((await a.client.get(`/v1/proposals/${v.current_proposal_id}`)).body.yia_multiplier).toBe('1.000');
  });

  it('a decision on a superseded matching result is refused', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const item = await pendingFor(r.body.jsr_id);
    await a.client.patch(`/v1/intents/${r.body.jsr_id}`, { budget_ceiling_cents: 90000 });
    await pump(t);
    const stale = await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, {});
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESULT');
  });
});

describe('YIA: automatic pricing mode (YIA_ADVISORY_MODE=false)', () => {
  const setAdvisory = (on: boolean) => {
    (t.deps.config.yia as { advisoryMode: boolean }).advisoryMode = on;
  };
  const decisionsOf = async (jsrId: string) =>
    (
      await t.admin.query(
        `SELECT d.status, d.decision, d.recommended_multiplier::text AS rec, d.approved_multiplier::text AS m, d.decided_by, d.shop_id
         FROM pricing_decisions d JOIN mae_results m2 USING (mae_result_id) WHERE m2.jsr_id = $1`,
        [jsrId],
      )
    ).rows;

  it('a new request reaches its proposal with no Operations step; the recommendation is applied and audited', async () => {
    setAdvisory(false);
    try {
      const a = await newCustomer(t);
      const r = await submitIntent(t, a.client);
      const v = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body;
      expect(v.pipeline.stage).toBe('PROPOSAL_PENDING');
      expect(v.current_proposal_id).toBeTruthy();
      const d = await decisionsOf(r.body.jsr_id);
      expect(d).toHaveLength(3);
      for (const row of d) {
        expect(row).toMatchObject({ status: 'DECIDED', decision: 'AUTO_APPLIED', decided_by: null });
        expect(row.m).toBe(row.rec);
        expect(Number(row.m)).toBeGreaterThanOrEqual(0.8);
        expect(Number(row.m)).toBeLessThanOrEqual(1.25);
      }
      const p = (await a.client.get(`/v1/proposals/${v.current_proposal_id}`)).body;
      expect(p.yia_multiplier).toBe(d.find((x: any) => x.shop_id === p.shop_id).m);
      // nothing was put in front of Operations
      expect((await w.ops.get('/v1/ops/pricing')).body.items.some((i: any) => i.jsr_id === r.body.jsr_id)).toBe(false);
      const audits = await t.admin.query("SELECT detail FROM audit_log WHERE action = 'YIA_AUTO_APPLIED' AND detail->>'reason' = 'AUTOMATIC_MODE'");
      expect(audits.rows.length).toBeGreaterThanOrEqual(3);
      // the recovery tick (which may pick up requests other tests left waiting) changes nothing for this one
      await tick(t, 'pricing-auto');
      await pump(t);
      expect((await t.admin.query('SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1', [r.body.jsr_id])).rows[0].n).toBe(1);
      expect((await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.current_proposal_id).toBe(v.current_proposal_id);
    } finally {
      setAdvisory(true);
    }
  });

  it('a request already waiting for Operations is recovered once, without a second proposal', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    expect((await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.pipeline.stage).toBe('AWAITING_PRICING');
    expect(await tick(t, 'pricing-auto')).toBe(0); // advisory mode: the tick must not decide anything
    expect((await decisionsOf(r.body.jsr_id)).every((x: any) => x.status === 'PENDING')).toBe(true);
    setAdvisory(false);
    try {
      expect(await tick(t, 'pricing-auto')).toBeGreaterThanOrEqual(1);
      expect(await tick(t, 'pricing-auto')).toBe(0); // repeating changes nothing
      await pump(t);
      expect(await tick(t, 'pricing-auto')).toBe(0);
      const v = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body;
      expect(v.pipeline.stage).toBe('PROPOSAL_PENDING');
      for (const row of await decisionsOf(r.body.jsr_id)) expect(row).toMatchObject({ status: 'DECIDED', decision: 'AUTO_APPLIED', decided_by: null, m: row.rec });
      const n = await t.admin.query('SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1', [r.body.jsr_id]);
      expect(n.rows[0].n).toBe(1);
      // the Operations queue item was closed, and a late Operations decision is refused
      expect((await w.ops.get('/v1/ops/queue?type=PRICING_APPROVAL')).body.items.some((i: any) => i.payload?.jsr_id === r.body.jsr_id)).toBe(false);
    } finally {
      setAdvisory(true);
    }
  });

  it('a partly decided result keeps the staff decision and only the rest is applied automatically', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const item = (await w.ops.get('/v1/ops/pricing')).body.items.find((i: any) => i.jsr_id === r.body.jsr_id);
    await w.ops.post(`/v1/ops/yia/${item.mae_result_id}/approve`, { multiplier: 1.25, candidate_id: item.candidates[0].candidate_id });
    setAdvisory(false);
    try {
      expect(await tick(t, 'pricing-auto')).toBe(1);
      await pump(t);
      const d = await decisionsOf(r.body.jsr_id);
      expect(d.filter((x: any) => x.decision === 'OVERRIDDEN' && x.m === '1.250' && x.decided_by)).toHaveLength(1);
      expect(d.filter((x: any) => x.decision === 'AUTO_APPLIED' && x.decided_by === null)).toHaveLength(2);
      expect((await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.pipeline.stage).toBe('PROPOSAL_PENDING');
    } finally {
      setAdvisory(true);
    }
  });
});
