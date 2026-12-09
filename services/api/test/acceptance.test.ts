import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advance, approveNeutral, client, DEMO, DEMO_SHOPS, login, pump, seedWorld, shopOf, startTestApp, tick, type TestApp, type World } from './helpers.js';

/**
 * Brief section 13, the required demo scenario, end to end against real Postgres/PostGIS and
 * Redis, with the real agent handlers and the fake payment gateway. The clock is advanced, never
 * waited on.
 */
let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

describe('acceptance: "My kitchen sink is leaking" from intake to SETTLED', () => {
  let jsrId: string;
  let proposalId: string;
  let jobId: string;
  let shopKey: string;

  it('seed: customer, Ops and five shops (3 eligible, 1 inactive, 1 outside radius)', async () => {
    const r = await t.admin.query('SELECT count(*)::int AS shops, count(*) FILTER (WHERE a.active)::int AS active FROM shops s JOIN shop_agents a USING (shop_id)');
    expect(r.rows[0]).toEqual({ shops: 5, active: 4 });
    expect(DEMO_SHOPS.filter((s) => !s.active)).toHaveLength(1);
  });

  it('CA creates a Plumbing JSR', async () => {
    const r = await w.customer.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('PENDING');
    expect(r.body.classification).toMatchObject({ category: 'Plumbing', sub_type: 'leak_repair', complexity: 'LOW', scope_narrative: 'My kitchen sink is leaking', urgency_tier: 'T2' });
    expect(r.body.classification.confidence).toBeGreaterThanOrEqual(0.75);
    expect(r.body.classification.classifier_source).toBe('local-keyword'); // honest label: not a trained model
    expect(r.body.pipeline.stage).toBe('QUEUED_FOR_MATCHING');
    jsrId = r.body.jsr_id;
    await pump(t);
    expect(t.events.some((e) => e.topic === 'intent.created' && e.type === 'JSR_CREATED')).toBe(true);
  });

  it('MAE returns exactly 3 ranked eligible shops; the inactive and out-of-radius shops are excluded', async () => {
    const r = await w.customer.get(`/v1/intents/${jsrId}`);
    expect(r.body.status).toBe('MATCHED');
    expect(r.body.pipeline.stage).toBe('AWAITING_PRICING');
    const cands = r.body.matching.candidates;
    expect(cands.map((c: any) => c.rank)).toEqual([1, 2, 3]);
    expect(cands.every((c: any) => c.available)).toBe(true);
    const ids = cands.map((c: any) => c.shop_id);
    expect(new Set(ids)).toEqual(new Set([w.shops.shop1!.id, w.shops.shop2!.id, w.shops.shop3!.id]));
    expect(cands[0].composite_score).toBeGreaterThanOrEqual(cands[1].composite_score);
    expect(cands[1].composite_score).toBeGreaterThanOrEqual(cands[2].composite_score);
    const mae = await t.admin.query('SELECT shops_in_pool, shops_filtered, no_match, constraint_analysis, data_source FROM mae_results WHERE jsr_id = $1', [jsrId]);
    expect(mae.rows[0]).toMatchObject({ shops_in_pool: 5, shops_filtered: 3, no_match: false });
    expect(mae.rows[0].constraint_analysis.eliminatedBy).toMatchObject({ ACTIVE_UNSUSPENDED: 1, RADIUS: 1 });
    // raw pre-YIA price = base rate x 1.5h (LOW)
    const byShop = Object.fromEntries(cands.map((c: any) => [c.shop_id, c.raw_price_cents]));
    expect(byShop[w.shops.shop1!.id]).toBe(13500);
    expect(byShop[w.shops.shop2!.id]).toBe(16500);
    expect(byShop[w.shops.shop3!.id]).toBe(15000);
  });

  it('YIA only recommends; nothing reaches the customer until Ops decides (advisory mode)', async () => {
    const pending = await w.ops.get('/v1/ops/pricing');
    expect(pending.status).toBe(200);
    expect(pending.body.advisory_mode).toBe(true);
    expect(pending.body.items).toHaveLength(1);
    expect(pending.body.items[0].candidates).toHaveLength(3);
    for (const c of pending.body.items[0].candidates) {
      expect(Number(c.recommended_multiplier)).toBeGreaterThanOrEqual(0.8);
      expect(Number(c.recommended_multiplier)).toBeLessThanOrEqual(1.25);
      expect(c.signals).toHaveProperty('utilization');
    }
    expect((await w.customer.get(`/v1/intents/${jsrId}`)).body.current_proposal_id).toBeNull();
    const queue = await w.ops.get('/v1/ops/queue?type=PRICING_APPROVAL');
    expect(queue.body.items).toHaveLength(1);
  });

  it('Ops approves neutral pricing (1.000), with staff id and signals audited', async () => {
    await approveNeutral(t, w, jsrId);
    const d = await t.admin.query("SELECT decision, approved_multiplier, decided_by FROM pricing_decisions d JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1", [jsrId]);
    expect(d.rows).toHaveLength(3);
    const opsIdentity = (await login(t, DEMO.ops.email)).identity.identity_id;
    for (const row of d.rows) expect(row).toMatchObject({ decision: 'NO_ADJUSTMENT', approved_multiplier: 1, decided_by: opsIdentity });
    const audit = await t.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'PRICING_DECIDED' AND actor_identity = $1", [opsIdentity]);
    expect(audit.rows[0].n).toBe(3);
  });

  it('customer sees ONE actionable proposal for the top candidate, alternatives read-only, with a PDF', async () => {
    const j = await w.customer.get(`/v1/intents/${jsrId}`);
    expect(j.body.pipeline.stage).toBe('PROPOSAL_PENDING');
    proposalId = j.body.current_proposal_id;
    const p = (await w.customer.get(`/v1/proposals/${proposalId}`)).body;
    expect(p.status).toBe('PENDING');
    expect(p.actionable).toBe(true);
    expect(p.shop_id).toBe(j.body.matching.candidates[0].shop_id);
    shopKey = Object.entries(w.shops).find(([, s]) => s.id === p.shop_id)![0];
    // 9000c/h x 1.5h x 1.000 = 13500; fee 10% = 1350; total 14850; ceiling round(14850 x 1.15) = 17078
    expect(shopKey).toBe('shop1');
    expect(p).toMatchObject({ base_price_cents: 13500, platform_fee_cents: 1350, customer_price_cents: 14850, shop_net_cents: 13500, price_ceiling_cents: 17078, yia_multiplier: '1.000' });
    expect(p.cancellation_policy).toMatchObject({ customer_free_cancel_hrs: 4, fee_cents: 2500, auto_charge: false });
    expect(new Date(p.expiry_at).getTime() - new Date(p.created_at).getTime()).toBe(30 * 60_000);
    expect(p.alternatives).toHaveLength(2);
    expect(p.required_acknowledgements).toEqual([]);
    const live = await t.admin.query("SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1 AND status IN ('PENDING','CUSTOMER_CONFIRMED','SHOP_CONFIRMED')", [jsrId]);
    expect(live.rows[0].n).toBe(1);
    const pdf = await w.customer.get(`/v1/proposals/${proposalId}/pdf`);
    expect(pdf.status).toBe(200);
    const url = new URL(pdf.body.url);
    const file = await t.app.inject({ method: 'GET', url: url.pathname + url.search });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('customer confirms; no booking exists yet', async () => {
    const r = await w.customer.post(`/v1/proposals/${proposalId}/confirm`, { acknowledged_flags: [] });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('CUSTOMER_CONFIRMED');
    expect(r.body.job).toBeNull();
    await pump(t);
    // shop1 has no auto-accept rule, so it still waits for a manual ACK
    expect((await w.customer.get(`/v1/intents/${jsrId}`)).body.pipeline.stage).toBe('AWAITING_SHOP');
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n).toBe(0);
  });

  it('shop logs in, sees the pending proposal (not a marketplace of leads) and ACKs; fake authorization succeeds', async () => {
    const shop = shopOf(w, w.shops[shopKey]!.id);
    const list = await shop.client.get('/v1/shop/proposals');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ proposal_id: proposalId, awaiting_ack: true, shop_net_cents: 13500 });
    // other shops see nothing
    expect((await w.shops.shop2!.client.get('/v1/shop/proposals')).body.items).toHaveLength(0);
    const ack = await shop.client.post(`/v1/shop/proposals/${proposalId}/ack`);
    expect(ack.status).toBe(200);
    expect(ack.body.status).toBe('SHOP_CONFIRMED');
    await pump(t);

    const p = (await w.customer.get(`/v1/proposals/${proposalId}`)).body;
    expect(p.status).toBe('ACTIVATED');
    expect(p.payment.status).toBe('AUTHORIZED');
    jobId = p.job.job_id;
    const pay = await t.admin.query('SELECT status, amount_requested_cents, amount_authorized_cents, amount_captured_cents, ceiling_cents FROM payments WHERE proposal_id = $1', [proposalId]);
    // a hold for the contract ceiling; nothing captured
    expect(pay.rows[0]).toEqual({ status: 'AUTHORIZED', amount_requested_cents: 17078, amount_authorized_cents: 17078, amount_captured_cents: 0, ceiling_cents: 17078 });
    const res = await t.admin.query("SELECT status FROM reservations WHERE proposal_id = $1", [proposalId]);
    expect(res.rows[0].status).toBe('ACTIVE');
    expect((await w.customer.get(`/v1/intents/${jsrId}`)).body).toMatchObject({ status: 'CLEARED', pipeline: { stage: 'ACTIVATED' } });
  });

  it('the job appears on both role dashboards', async () => {
    const c = await w.customer.get('/v1/jobs');
    expect(c.body.items.map((j: any) => j.job_id)).toEqual([jobId]);
    expect(c.body.items[0]).toMatchObject({ status: 'ACTIVATED', amount_cents: 14850 });
    const s = await w.shops[shopKey]!.client.get('/v1/shop/jobs');
    expect(s.body.items.map((j: any) => j.job_id)).toEqual([jobId]);
    expect(s.body.items[0]).toMatchObject({ status: 'ACTIVATED', amount_cents: 13500 });
    expect((await w.shops.shop3!.client.get('/v1/shop/jobs')).body.items).toHaveLength(0);
  });

  it('shop acknowledges, arrives, completes and submits an invoice', async () => {
    const shop = w.shops[shopKey]!.client;
    const job0 = (await shop.get(`/v1/shop/jobs/${jobId}`)).body;
    advance(t, (new Date(job0.appointment_start).getTime() - t.deps.clock.now().getTime()) / 3_600_000 - 0.5); // 30 min before the slot
    expect((await shop.post(`/v1/shop/jobs/${jobId}/ack`)).body.status).toBe('ACKNOWLEDGED');
    advance(t, 0.5);
    expect((await shop.post(`/v1/shop/jobs/${jobId}/arrived`)).body.status).toBe('IN_PROGRESS');
    advance(t, 1.5);
    const done = await shop.post(`/v1/shop/jobs/${jobId}/completed`);
    expect(done.body).toMatchObject({ status: 'COMPLETED', scope_creep_flag: false });
    const inv = await shop.post(`/v1/shop/jobs/${jobId}/invoice`, { line_items: [{ description: 'Replace P-trap and reseal', amount_cents: 12000 }, { description: 'Parts', amount_cents: 2850 }] });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ status: 'APPROVED', total_cents: 14850, exceeds_ceiling: false });
    await pump(t);
  });

  it('customer rates the job', async () => {
    const r = await w.customer.post(`/v1/jobs/${jobId}/rate`, { rating: 5, text: 'Fixed quickly.' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'RATED', customer_rating: 5 });
    await pump(t);
  });

  it('nothing is captured before the 72-hour window has passed', async () => {
    advance(t, 71);
    await tick(t, 'settlement');
    await pump(t);
    const pay = await t.admin.query('SELECT status, amount_captured_cents FROM payments WHERE job_id = $1', [jobId]);
    expect(pay.rows[0]).toEqual({ status: 'AUTHORIZED', amount_captured_cents: 0 });
    expect((await w.customer.get(`/v1/jobs/${jobId}`)).body.status).toBe('RATED');
  });

  it('after +72h the payment captures and transfers exactly once and the job is SETTLED', async () => {
    advance(t, 1.01);
    await tick(t, 'settlement');
    await tick(t, 'settlement'); // a second run must not move money again
    await pump(t);
    const job = (await w.customer.get(`/v1/jobs/${jobId}`)).body;
    expect(job.status).toBe('SETTLED');
    expect(job.payment).toMatchObject({ status: 'CAPTURED', amount_captured_cents: 14850, transfer_status: 'CREATED', transfer_amount_cents: 13500 });
    const ops = await t.admin.query("SELECT o.operation, o.status, o.amount_cents FROM payment_operations o JOIN payments p USING (payment_id) WHERE p.job_id = $1 ORDER BY o.operation", [jobId]);
    expect(ops.rows).toEqual([
      { operation: 'AUTHORIZE', status: 'SUCCEEDED', amount_cents: 17078 },
      { operation: 'CAPTURE', status: 'SUCCEEDED', amount_cents: 14850 },
      { operation: 'TRANSFER', status: 'SUCCEEDED', amount_cents: 13500 },
    ]);
    const ledger = await t.admin.query('SELECT entry_type, amount_cents FROM ledger_entries l JOIN payments p USING (payment_id) WHERE p.job_id = $1 ORDER BY entry_type COLLATE "C"', [jobId]);
    expect(ledger.rows).toEqual([
      { entry_type: 'AUTHORIZATION', amount_cents: 17078 },
      { entry_type: 'CAPTURE', amount_cents: 14850 },
      { entry_type: 'PLATFORM_FEE', amount_cents: 1350 },
      { entry_type: 'SHOP_TRANSFER', amount_cents: 13500 },
    ]);
    // the gateway itself saw one capture and one transfer
    const gw = await t.admin.query('SELECT kind, count(*)::int AS n FROM fake_gateway_operations GROUP BY kind ORDER BY kind');
    expect(gw.rows).toEqual([{ kind: 'capture', n: 1 }, { kind: 'transfer', n: 1 }]);
    const inv = await t.admin.query('SELECT status, stripe_transfer_id FROM invoices WHERE job_id = $1', [jobId]);
    expect(inv.rows[0].status).toBe('PAID');
    expect(inv.rows[0].stripe_transfer_id).toMatch(/^tr_fake_/);
  });

  it('shop earnings and performance update from real data, exactly once', async () => {
    const shop = w.shops[shopKey]!.client;
    const pay = await shop.get('/v1/shop/payments');
    expect(pay.body.totals).toMatchObject({ transferred_cents: 13500, paid_jobs: 1 });
    const perf = await shop.get('/v1/shop/performance');
    // job score = 10 x (.40 x 5/5 + .25 x 1 + .20 x 1 + .15 x 1) = 10.0 ; EWMA .85 x 8.2 + .15 x 10 = 8.47
    expect(perf.body).toMatchObject({ performance_score: 8.47, jobs_completed: 13 });
    expect(perf.body.history.filter((h: any) => h.kind === 'JOB_SCORE')).toHaveLength(1);
    expect(perf.body.history[0]).toMatchObject({ old_score: 8.2, job_score: 10, new_score: 8.47 });
    expect(perf.body.ratings).toMatchObject({ count: 1 });
    const receipt = await w.customer.get(`/v1/payments/${(await w.customer.get('/v1/payments')).body.items[0].payment_id}/receipt`);
    expect(receipt.body).toMatchObject({ charged_cents: 14850, is_final: true, demo_mode: true });
  });

  it('state survives a restart (new server process state, same database)', async () => {
    const offset = t.deps.clock.getOffsetMs();
    await t.app.close();
    const { buildServer, createDeps } = await import('../src/app.js');
    const { loadConfig } = await import('../src/config.js');
    const { registerRoutes } = await import('../src/routes.js');
    t.deps.redis.disconnect();
    const deps = await createDeps(loadConfig());
    deps.clock.setOffsetMs(offset);
    const app = await buildServer(deps, registerRoutes);
    await app.ready();
    t.app = app;
    t.deps = deps;
    const token = (await login(t, DEMO.customer.email)).token;
    const job = (await client(app, token).get(`/v1/jobs/${jobId}`)).body;
    expect(job.status).toBe('SETTLED');
    expect(job.lifecycle_events.map((e: any) => e.to_status)).toEqual(['ACTIVATED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'COMPLETED', 'RATED', 'SETTLED']);
    expect(job.payment.status).toBe('CAPTURED');
  });

  it('no event was dead-lettered and nothing is left in the outbox', async () => {
    expect((await t.admin.query('SELECT count(*)::int AS n FROM dead_letters')).rows[0].n).toBe(0);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL')).rows[0].n).toBe(0);
  });
});
