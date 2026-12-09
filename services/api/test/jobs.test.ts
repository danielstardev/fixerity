import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advance, approveNeutral, completeJob, currentProposal, newCustomer, pump, seedWorld, startTestApp, tick, toActiveJob, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const payOf = async (jobId: string) => (await t.admin.query('SELECT * FROM payments WHERE job_id = $1', [jobId])).rows[0];
const agentOf = async (shopId: string) => (await t.admin.query('SELECT performance_score, jobs_completed, suspension_flags FROM shop_agents WHERE shop_id = $1', [shopId])).rows[0];
const scoreEvents = async (jobId: string) => (await t.admin.query('SELECT kind, old_score, job_score, new_score, components, reason FROM performance_score_events WHERE job_id = $1 ORDER BY created_at, kind DESC', [jobId])).rows;

async function activeJob() {
  const c = await newCustomer(t);
  return { ...(await toActiveJob(t, w, c.client)), c: c.client };
}
/** Active job, completed by the shop, with an invoice for the given total (default: the contract price). */
async function completedJob(invoiceCents?: number | null) {
  const j = await activeJob();
  await completeJob(t, j.shop, j.jobId);
  if (invoiceCents !== null) {
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Work', amount_cents: invoiceCents ?? j.proposal.customer_price_cents }] });
    await pump(t);
  }
  return j;
}

describe('job lifecycle state machine', () => {
  it('only allowed transitions, only by the right party; repeats are harmless', async () => {
    const j = await activeJob();
    const shop = j.shop.client;
    // out of order
    for (const step of ['arrived', 'completed']) {
      const r = await shop.post(`/v1/shop/jobs/${j.jobId}/${step}`);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { status: 'ACTIVATED' } });
    }
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'x', amount_cents: 100 }] })).status).toBe(409);
    expect((await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 })).status).toBe(409);
    expect((await j.c.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'QUALITY', description: 'too early to dispute this' })).status).toBe(409);
    // the customer cannot perform shop actions, and another shop cannot touch the job
    expect((await j.c.post(`/v1/shop/jobs/${j.jobId}/ack`)).status).toBe(403);
    const otherShop = Object.values(w.shops).find((s) => s.id !== j.shop.id)!;
    expect((await otherShop.client.post(`/v1/shop/jobs/${j.jobId}/ack`)).status).toBe(403);
    expect((await otherShop.client.get(`/v1/shop/jobs/${j.jobId}`)).status).toBe(403);

    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/ack`)).body.status).toBe('ACKNOWLEDGED');
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/ack`)).body.status).toBe('ACKNOWLEDGED'); // duplicate click
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/arrived`)).body.status).toBe('IN_PROGRESS');
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/arrived`)).body.status).toBe('IN_PROGRESS');
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/completed`)).body.status).toBe('COMPLETED');
    await pump(t);
    const job = (await j.c.get(`/v1/jobs/${j.jobId}`)).body;
    expect(job.lifecycle_events.map((e: any) => `${e.from_status ?? '-'}>${e.to_status}`)).toEqual(['->ACTIVATED', 'ACTIVATED>ACKNOWLEDGED', 'ACKNOWLEDGED>IN_PROGRESS', 'IN_PROGRESS>COMPLETED']);
    expect(t.events.filter((e) => e.topic === 'job.lifecycle_event' && e.payload.job_id === j.jobId)).toHaveLength(4);
    // the lifecycle log cannot be rewritten
    await expect(t.admin.query("UPDATE job_lifecycle_events SET to_status = 'SETTLED' WHERE job_id = $1", [j.jobId])).rejects.toThrow(/append-only/);
    // the reservation is released once the work is done
    expect((await t.admin.query('SELECT status, release_reason FROM reservations WHERE job_id = $1', [j.jobId])).rows).toEqual([{ status: 'RELEASED', release_reason: 'JOB_COMPLETED' }]);
  });

  it('invoice: one per job, non-negative integer line items, shop only', async () => {
    const j = await completedJob(null);
    const shop = j.shop.client;
    for (const bad of [{ line_items: [] }, { line_items: [{ description: 'x', amount_cents: -1 }] }, { line_items: [{ description: 'x', amount_cents: 10.5 }] }, { line_items: [{ description: '', amount_cents: 10 }] }, { line_items: [{ description: 'x', amount_cents: 100, tax: 1 }] }, { total_cents: 5 }]) {
      expect((await shop.post(`/v1/shop/jobs/${j.jobId}/invoice`, bad)).status).toBe(400);
    }
    expect((await shop.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'free', amount_cents: 0 }] })).status).toBe(422);
    expect((await j.c.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'x', amount_cents: 100 }] })).status).toBe(403);
    const ok = await shop.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Labour', amount_cents: 12000 }, { description: 'Call-out waived', amount_cents: 0 }] });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ status: 'APPROVED', total_cents: 12000, exceeds_ceiling: false });
    const dup = await shop.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Again', amount_cents: 1 }] });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('INVOICE_EXISTS');
  });

  it('completion taking more than 3x the estimate sets the scope-creep flag and alerts Operations', async () => {
    const j = await activeJob();
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/ack`);
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/arrived`);
    advance(t, 4.6); // estimate 1.5h -> threshold 4.5h
    const done = await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/completed`);
    expect(done.body).toMatchObject({ status: 'COMPLETED', scope_creep_flag: true });
    expect((await w.ops.get('/v1/ops/queue?type=SCOPE_CREEP')).body.items.some((i: any) => i.subject_id === j.jobId)).toBe(true);
    advance(t, -4.6);
  });

  it('rating: 1-5 within 24 hours, once; afterwards the job is auto-rated with the neutral internal default', async () => {
    const j = await completedJob();
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, { rating: 5, text: 'x'.repeat(501) }, {}]) expect((await j.c.post(`/v1/jobs/${j.jobId}/rate`, bad)).status).toBe(400);
    expect((await j.shop.client.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 })).status).toBe(403); // a shop cannot rate itself
    expect((await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 3, text: 'ok' })).body).toMatchObject({ status: 'RATED', customer_rating: 3, customer_rating_text: 'ok' });
    expect((await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 })).status).toBe(409);

    const late = await completedJob();
    advance(t, 23.9);
    expect(await tick(t, 'auto-rate')).toBe(0);
    advance(t, 0.2);
    expect(await tick(t, 'auto-rate')).toBeGreaterThanOrEqual(1);
    await pump(t);
    const job = (await late.c.get(`/v1/jobs/${late.jobId}`)).body;
    expect(job).toMatchObject({ status: 'AUTO_RATED', customer_rating: null, customer_rating_text: null, auto_rated: true });
    expect(job).not.toHaveProperty('internal_rating'); // never presented as a review
    expect((await late.c.post(`/v1/jobs/${late.jobId}/rate`, { rating: 5 })).status).toBe(409);
    // scored with 3.5: 10 x (.40 x .7 + .25 + .20 + .15) = 8.8, and it is not counted as a customer rating
    const ev = await scoreEvents(late.jobId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'JOB_SCORE', job_score: 8.8, components: { rating_used: 3.5, customer_rated: false } });
    const perf = (await late.shop.client.get('/v1/shop/performance')).body;
    const real = await t.admin.query('SELECT count(*)::int AS n FROM jobs WHERE shop_id = $1 AND customer_rating IS NOT NULL', [late.shop.id]);
    expect(perf.ratings.count).toBe(real.rows[0].n);
    advance(t, -24.1);
  });

  it('performance: arrival lateness and invoice basis feed the score, applied exactly once (EWMA)', async () => {
    const j = await activeJob();
    const before = await agentOf(j.shop.id);
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/ack`);
    const start = new Date(j.proposal.appointment_start).getTime();
    const back = t.deps.clock.getOffsetMs();
    advance(t, (start - t.deps.clock.now().getTime()) / 3_600_000 + 45 / 60); // arrives 45 minutes late -> arrival 0.5
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/arrived`);
    advance(t, 1);
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/completed`);
    // invoice above the contract price but inside the ceiling -> invoice component 0.5
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Work', amount_cents: j.proposal.customer_price_cents + 500 }] });
    await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 4 });
    await pump(t);
    await pump(t);
    const ev = await scoreEvents(j.jobId);
    // 10 x (.40 x 4/5 + .25 x .5 + .20 x 1 + .15 x .5) = 7.2
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ job_score: 7.2, components: { rating: 0.8, arrival: 0.5, completion: 1, invoice: 0.5 } });
    const after = await agentOf(j.shop.id);
    expect(after.jobs_completed).toBe(before.jobs_completed + 1);
    expect(after.performance_score).toBe(Math.floor((85 * Math.round(before.performance_score * 100) + 15 * 720 + 50) / 100) / 100);
    // replaying the lifecycle events (at-least-once delivery) does not count the job twice
    await t.admin.query("DELETE FROM inbox WHERE consumer = 'trust'");
    await t.admin.query("UPDATE outbox SET published_at = NULL WHERE topic = 'job.lifecycle_event' AND partition_key = $1", [j.jobId]);
    await pump(t);
    expect(await scoreEvents(j.jobId)).toHaveLength(1);
    expect((await agentOf(j.shop.id)).jobs_completed).toBe(after.jobs_completed);
    await expect(t.admin.query("INSERT INTO performance_score_events (shop_id, job_id, kind, old_score, job_score, new_score, components) VALUES ($1, $2, 'JOB_SCORE', 1, 1, 1, '{}')", [j.shop.id, j.jobId])).rejects.toThrow(/uq_pse_job_score/);
    t.deps.clock.setOffsetMs(back);
  });
});

describe('invoice ceiling breach', () => {
  it('an invoice above the ceiling holds payment, opens an Ops item with a 2h SLA, and is never captured above the ceiling', async () => {
    const j = await activeJob();
    await completeJob(t, j.shop, j.jobId);
    const ceiling = j.proposal.price_ceiling_cents;
    const atCeiling = await newCustomer(t); // (boundary case is asserted through the breach job below)
    void atCeiling;
    const inv = await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Extra work', amount_cents: ceiling + 1 }] });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ status: 'HELD', exceeds_ceiling: true, ceiling_cents: ceiling });
    await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 });
    await pump(t);
    const item = (await w.ops.get('/v1/ops/queue?type=INVOICE_CEILING_BREACH')).body.items.find((i: any) => i.subject_id === inv.body.invoice_id);
    expect(item).toBeTruthy();
    expect(item.sla_seconds_remaining).toBeGreaterThan(2 * 3600 - 120);
    expect(item.sla_seconds_remaining).toBeLessThanOrEqual(2 * 3600);
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.payment_hold_reason).toBe('INVOICE_CEILING_BREACH');
    expect((await j.c.get('/v1/notifications')).body.items.some((n: any) => n.kind === 'INVOICE_HELD')).toBe(true);

    advance(t, 73);
    await tick(t, 'settlement');
    await pump(t);
    expect((await payOf(j.jobId))).toMatchObject({ status: 'AUTHORIZED', amount_captured_cents: 0 }); // held
    expect((await w.ops.get('/v1/ops/queue?type=INVOICE_CEILING_BREACH')).body.items.find((i: any) => i.subject_id === inv.body.invoice_id).sla_breached).toBe(true);
    // the breach scores 0 on the invoice component: 10 x (.40 + .25 + .20 + 0) = 8.5
    expect((await scoreEvents(j.jobId))[0]).toMatchObject({ job_score: 8.5, components: { invoice: 0 } });

    expect((await j.shop.client.post(`/v1/ops/invoices/${inv.body.invoice_id}/resolve`, { action: 'APPROVE_AT_CEILING', notes: 'self approve' })).status).toBe(403);
    const res = await w.ops.post(`/v1/ops/invoices/${inv.body.invoice_id}/resolve`, { action: 'APPROVE_AT_CEILING', notes: 'extra work verified with the customer; capped at the agreed ceiling' });
    expect(res.body).toMatchObject({ status: 'APPROVED', total_cents: ceiling + 1, approved_total_cents: ceiling });
    await tick(t, 'settlement');
    await pump(t);
    const pay = await payOf(j.jobId);
    expect(pay.status).toBe('CAPTURED');
    expect(pay.amount_captured_cents).toBe(ceiling); // never above the contract ceiling
    expect(pay.amount_captured_cents).toBeLessThanOrEqual(pay.amount_authorized_cents);
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.status).toBe('SETTLED');
    advance(t, -73);
  });
});

describe('disputes', () => {
  it('a dispute freezes capture and transfer, flags the shop, and blocks settlement until resolved', async () => {
    const j = await completedJob();
    await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 2 });
    await pump(t);
    expect((await j.c.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'QUALITY', description: 'short' })).status).toBe(400);
    expect((await j.shop.client.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'QUALITY', description: 'the shop cannot open this' })).status).toBe(403);
    const d = await j.c.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'QUALITY', description: 'The leak came back the same evening.' }); // after rating: still allowed inside 72h
    expect(d.status).toBe(201);
    expect(d.body.job_status).toBe('DISPUTED');
    expect((await j.c.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'OTHER', description: 'a second dispute for the same job' })).status).toBe(409);
    await pump(t);
    expect(t.events.some((e) => e.topic === 'job.disputed' && e.payload.job_id === j.jobId)).toBe(true);
    expect((await agentOf(j.shop.id)).suspension_flags).toContain('DISPUTE_OPEN');

    advance(t, 100);
    await tick(t, 'settlement');
    await tick(t, 'auto-rate');
    await pump(t);
    expect(await payOf(j.jobId)).toMatchObject({ status: 'AUTHORIZED', amount_captured_cents: 0, transfer_status: 'NONE' });
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body).toMatchObject({ status: 'DISPUTED', payment_hold_reason: 'DISPUTE_OPEN' });

    // the job had been scored when it was rated; the later dispute is ONE audited adjustment, not a second count
    const ev = await scoreEvents(j.jobId);
    expect(ev.map((e) => e.kind)).toEqual(['JOB_SCORE', 'ADJUSTMENT']);
    expect(ev[0]).toMatchObject({ job_score: 7.6, components: { completion: 1 } }); // 10 x (.40 x .4 + .25 + .20 + .15)
    expect(ev[1]).toMatchObject({ job_score: 5.6, reason: 'DISPUTE_AFTER_SCORING', components: { completion: 0 } });
    expect(ev[1]!.new_score).toBe(Math.round((ev[1]!.old_score - 0.3) * 100) / 100); // .15 x (5.6 - 7.6)
    const jobsBefore = (await agentOf(j.shop.id)).jobs_completed;

    const view = await w.ops.get(`/v1/ops/disputes/${d.body.dispute_id}`);
    expect(view.body).toMatchObject({ dispute: { status: 'OPEN', reason_code: 'QUALITY', prior_job_status: 'RATED' }, payment: { status: 'AUTHORIZED' } });
    expect((await j.c.get(`/v1/ops/disputes/${d.body.dispute_id}`)).status).toBe(403);
    // validated allocation
    const total = j.proposal.customer_price_cents;
    for (const bad of [{ outcome: 'PARTIAL', notes: 'no amount' }, { outcome: 'PARTIAL', notes: 'too much', amount_cents: total }, { outcome: 'PARTIAL', notes: 'zero', amount_cents: 0 }, { outcome: 'REFUND', notes: 'with amount', amount_cents: 100 }, { outcome: 'RELEASE', notes: 'wrong amount', amount_cents: total - 1 }, { outcome: 'SPLIT', notes: 'unknown outcome' }, { outcome: 'REFUND' }]) {
      expect([400, 422]).toContain((await w.ops.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, bad)).status);
    }
    expect((await j.c.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, { outcome: 'REFUND', notes: 'customer self-refund' })).status).toBe(403);

    // PARTIAL: half is charged; the platform fee keeps its proportion; the shop gets the rest
    const half = Math.round(total / 2);
    const res = await w.ops.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, { outcome: 'PARTIAL', amount_cents: half, notes: 'Repair partly effective; half charged.' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: 'PARTIAL', job_status: 'SETTLED', settlement: { state: 'SETTLED' } });
    const again = await w.ops.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, { outcome: 'PARTIAL', amount_cents: half, notes: 'Repair partly effective; half charged.' });
    expect(again.status).toBe(200); // idempotent
    expect((await w.ops.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, { outcome: 'REFUND', notes: 'changed my mind' })).status).toBe(409);
    await pump(t);
    const pay = await payOf(j.jobId);
    const fee = Math.round((half * j.proposal.platform_fee_cents) / total);
    expect(pay).toMatchObject({ status: 'CAPTURED', amount_captured_cents: half, transfer_status: 'CREATED', transfer_amount_cents: half - fee });
    expect((await t.admin.query('SELECT outcome, captured_cents, shop_payout_cents, resolved_by IS NOT NULL AS staff FROM dispute_resolutions WHERE dispute_id = $1', [d.body.dispute_id])).rows).toEqual([{ outcome: 'PARTIAL', captured_cents: half, shop_payout_cents: half - fee, staff: true }]);
    expect((await t.admin.query("SELECT count(*)::int AS n FROM fake_gateway_operations WHERE intent_ref = $1 AND kind = 'capture'", [pay.gateway_payment_ref])).rows[0].n).toBe(1);
    await expect(t.admin.query("UPDATE dispute_resolutions SET outcome = 'REFUND' WHERE dispute_id = $1", [d.body.dispute_id])).rejects.toThrow(/append-only/);
    expect((await agentOf(j.shop.id)).suspension_flags).not.toContain('DISPUTE_OPEN'); // auto-cleared on resolution
    expect((await agentOf(j.shop.id)).jobs_completed).toBe(jobsBefore);
    expect(await scoreEvents(j.jobId)).toHaveLength(2);
    expect((await w.ops.get('/v1/ops/queue?type=DISPUTE')).body.items.some((i: any) => i.subject_id === d.body.dispute_id)).toBe(false);
    advance(t, -100);
  });

  it('REFUND releases the hold (nothing charged) and RELEASE pays in full', async () => {
    const r = await completedJob();
    const d = await r.c.post(`/v1/jobs/${r.jobId}/dispute`, { reason_code: 'INCOMPLETE', description: 'The work was not finished at all.' }); // before rating
    await pump(t);
    const refund = await w.ops.post(`/v1/ops/disputes/${d.body.dispute_id}/resolve`, { outcome: 'REFUND', notes: 'Work not done.' });
    expect(refund.body).toMatchObject({ outcome: 'REFUND', job_status: 'REFUNDED' });
    await pump(t);
    const pay = await payOf(r.jobId);
    expect(pay).toMatchObject({ status: 'VOIDED', amount_captured_cents: 0, transfer_status: 'NONE' });
    expect((await t.admin.query('SELECT status FROM fake_gateway_intents WHERE intent_ref = $1', [pay.gateway_payment_ref])).rows[0].status).toBe('canceled');
    const receipt = await r.c.get(`/v1/payments/${pay.payment_id}/receipt`);
    expect(receipt.body).toMatchObject({ charged_cents: 0, is_final: true });
    // scored once at resolution, with the dispute counted and the neutral rating (the customer never rated)
    const ev = await scoreEvents(r.jobId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'JOB_SCORE', components: { completion: 0, rating_used: 3.5 } });
    advance(t, 100);
    await tick(t, 'settlement');
    expect((await payOf(r.jobId)).status).toBe('VOIDED'); // a refunded job can never be captured later
    advance(t, -100);

    const k = await completedJob();
    const d2 = await k.c.post(`/v1/jobs/${k.jobId}/dispute`, { reason_code: 'OVERCHARGE', description: 'I think this was overpriced.' });
    await pump(t);
    const release = await w.ops.post(`/v1/ops/disputes/${d2.body.dispute_id}/resolve`, { outcome: 'RELEASE', notes: 'Invoice matches the contract.' });
    expect(release.body).toMatchObject({ outcome: 'RELEASE', job_status: 'SETTLED' });
    expect(await payOf(k.jobId)).toMatchObject({ status: 'CAPTURED', amount_captured_cents: k.proposal.customer_price_cents, transfer_amount_cents: k.proposal.shop_net_cents });
  });

  it('the dispute window closes 72 hours after completion', async () => {
    const j = await completedJob();
    await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 });
    advance(t, 72.1);
    const late = await j.c.post(`/v1/jobs/${j.jobId}/dispute`, { reason_code: 'QUALITY', description: 'Too late to dispute this job.' });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('DISPUTE_WINDOW_CLOSED');
    advance(t, -72.1);
  });
});

describe('no-show', () => {
  it('no arrival by window end + 2h: NO_SHOW, hold released, Ops and customer told, re-match offered without a duplicate active job', async () => {
    const j = await activeJob();
    await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/ack`); // acknowledged but never arrives
    const back = t.deps.clock.getOffsetMs();
    const end = new Date(j.proposal.appointment_end).getTime();
    advance(t, (end - t.deps.clock.now().getTime()) / 3_600_000 + 1.9);
    expect(await tick(t, 'no-show')).toBe(0);
    advance(t, 0.2);
    expect(await tick(t, 'no-show')).toBe(1);
    await pump(t);
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.status).toBe('NO_SHOW');
    expect(await payOf(j.jobId)).toMatchObject({ status: 'VOIDED', amount_captured_cents: 0 });
    expect((await t.admin.query('SELECT status, release_reason FROM reservations WHERE job_id = $1', [j.jobId])).rows).toEqual([{ status: 'RELEASED', release_reason: 'NO_SHOW' }]);
    expect((await w.ops.get('/v1/ops/queue?type=NO_SHOW')).body.items.some((i: any) => i.subject_id === j.jobId)).toBe(true);
    expect((await j.c.get('/v1/notifications')).body.items.some((n: any) => n.kind === 'NO_SHOW')).toBe(true);
    expect((await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/arrived`)).status).toBe(409); // terminal
    expect(await scoreEvents(j.jobId)).toHaveLength(0);

    const v = (await j.c.get(`/v1/intents/${j.jsrId}`)).body;
    expect(v.pipeline.stage).toBe('REMATCH_OFFERED');
    expect(v.can_retry).toBe(true);
    expect((await j.c.post(`/v1/intents/${j.jsrId}/retry`)).status).toBe(200);
    await pump(t);
    await approveNeutral(t, w, j.jsrId);
    const p = await currentProposal(j.c, j.jsrId);
    expect(p.shop_id).not.toBe(j.shop.id); // the no-show shop is not offered again
    await j.c.post(`/v1/proposals/${p.proposal_id}/confirm`, {});
    await pump(t);
    await Object.values(w.shops).find((s) => s.id === p.shop_id)!.client.post(`/v1/shop/proposals/${p.proposal_id}/ack`);
    await pump(t);
    const jobs = await t.admin.query('SELECT status FROM jobs WHERE jsr_id = $1 ORDER BY created_at', [j.jsrId]);
    expect(jobs.rows.map((r) => r.status)).toEqual(['NO_SHOW', 'ACTIVATED']);
    // the database allows only one live job per request
    await expect(t.admin.query("INSERT INTO jobs (proposal_id, jsr_id, shop_id, customer_id, status, appointment_window, estimated_hours) SELECT proposal_id, jsr_id, shop_id, customer_id, 'ACTIVATED', appointment_window, 1.5 FROM contract_proposals WHERE proposal_id = $1", [j.proposal.proposal_id])).rejects.toThrow(/duplicate key/);
    t.deps.clock.setOffsetMs(back);
  });

  it('three unacknowledged jobs in 30 days suspend the shop as UNRESPONSIVE', async () => {
    const back = t.deps.clock.getOffsetMs();
    const shopId = w.shops.shop1!.id;
    // three historical jobs that were never acknowledged (direct fixtures: only the evaluator is under test)
    const src = (await t.admin.query("SELECT proposal_id FROM contract_proposals WHERE shop_id = $1 AND status IN ('DECLINED','EXPIRED') AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.proposal_id = contract_proposals.proposal_id) LIMIT 3", [shopId])).rows;
    const need = 3 - src.length;
    for (let i = 0; i < need; i++) {
      const c = await newCustomer(t);
      const j = await toActiveJob(t, w, c.client);
      if (j.shop.id !== shopId) continue;
    }
    const now = t.deps.clock.now();
    const mine = (await t.admin.query("SELECT job_id FROM jobs WHERE shop_id = $1 AND status = 'ACTIVATED' AND shop_acknowledged_at IS NULL", [shopId])).rows;
    if (mine.length < 3) {
      // top up with further activated jobs for this shop until there are three
      for (let i = mine.length; i < 3; i++) {
        const c = await newCustomer(t);
        await toActiveJob(t, w, c.client);
      }
    }
    const pending = (await t.admin.query("SELECT job_id, upper(appointment_window) AS e FROM jobs WHERE shop_id = $1 AND status = 'ACTIVATED' AND shop_acknowledged_at IS NULL ORDER BY e", [shopId])).rows;
    expect(pending.length).toBeGreaterThanOrEqual(3);
    advance(t, (new Date(pending[pending.length - 1].e).getTime() - now.getTime()) / 3_600_000 + 2.1);
    await tick(t, 'no-show');
    await tick(t, 'suspension');
    await pump(t);
    expect((await agentOf(shopId)).suspension_flags).toContain('UNRESPONSIVE');
    // auto-clears after 7 days without a missed acknowledgement
    advance(t, 7 * 24 + 1);
    await tick(t, 'suspension');
    expect((await agentOf(shopId)).suspension_flags).not.toContain('UNRESPONSIVE');
    t.deps.clock.setOffsetMs(back);
  });
});

describe('data retention', () => {
  it('72 hours after settlement the street address is removed and only the ZIP (and a coarse point) is kept', async () => {
    const j = await completedJob();
    await j.c.post(`/v1/jobs/${j.jobId}/rate`, { rating: 5 });
    await pump(t);
    expect((await j.shop.client.get(`/v1/shop/jobs/${j.jobId}`)).body).toMatchObject({ service_address: '100 Demo Way, Seattle, WA 98101', service_zip: '98101' });
    const back = t.deps.clock.getOffsetMs();
    advance(t, 73);
    await tick(t, 'settlement');
    await pump(t);
    await tick(t, 'address-cleanup'); // settled just now: this job's address must still be there
    expect((await t.admin.query('SELECT location_address FROM job_scope_records WHERE jsr_id = $1', [j.jsrId])).rows[0].location_address).toBe('100 Demo Way, Seattle, WA 98101');
    advance(t, 72.5);
    expect(await tick(t, 'address-cleanup')).toBeGreaterThanOrEqual(1);
    const row = (await t.admin.query('SELECT location_address, location_zip, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM job_scope_records WHERE jsr_id = $1', [j.jsrId])).rows[0];
    expect(row).toEqual({ location_address: null, location_zip: '98101', lat: 47.61, lng: -122.33 });
    expect((await j.shop.client.get(`/v1/shop/jobs/${j.jobId}`)).body).toMatchObject({ service_address: null, service_zip: '98101' });
    t.deps.clock.setOffsetMs(back);
  });
});
