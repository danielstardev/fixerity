import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleJob } from '../src/modules/payments.js';
import { advance, approveNeutral, completeJob, currentProposal, fakeGateway, newCustomer, pump, seedWorld, shopOf, startTestApp, tick, toActiveJob, toProposal, type Client, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const payOf = async (proposalId: string) => (await t.admin.query('SELECT * FROM payments WHERE proposal_id = $1', [proposalId])).rows[0];
const payOfJob = async (jobId: string) => (await t.admin.query('SELECT * FROM payments WHERE job_id = $1', [jobId])).rows[0];
const ledgerOf = async (paymentId: string) => (await t.admin.query('SELECT entry_type, amount_cents FROM ledger_entries WHERE payment_id = $1 ORDER BY entry_type COLLATE "C"', [paymentId])).rows;

/** Confirms and ACKs a fresh proposal for a customer whose default method uses the given fixture. */
async function activateWith(fixture: string): Promise<{ c: Client; jsrId: string; proposal: any }> {
  const c = await newCustomer(t, fixture);
  const { jsrId, proposal } = await toProposal(t, w, c.client);
  await c.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
  await pump(t);
  await shopOf(w, proposal.shop_id).client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`);
  await pump(t);
  return { c: c.client, jsrId, proposal: (await c.client.get(`/v1/proposals/${proposal.proposal_id}`)).body };
}

/** Rated, invoiced job, ready for settlement once 72h have passed. */
async function ratedJob(invoiceCents?: number) {
  const c = await newCustomer(t);
  const j = await toActiveJob(t, w, c.client);
  await completeJob(t, j.shop, j.jobId);
  const total = invoiceCents ?? j.proposal.customer_price_cents;
  const inv = await j.shop.client.post(`/v1/shop/jobs/${j.jobId}/invoice`, { line_items: [{ description: 'Work', amount_cents: total }] });
  await c.client.post(`/v1/jobs/${j.jobId}/rate`, { rating: 4 });
  await pump(t);
  return { ...j, c: c.client, invoice: inv.body };
}

describe('activation and authorization', () => {
  it('payment methods are tokenized fixtures in demo mode and clearly labelled', async () => {
    const c = await newCustomer(t, null);
    const list = await c.client.get('/v1/payment-methods');
    expect(list.body).toMatchObject({ gateway: 'fake', demo_mode: true, items: [] });
    expect(list.body.notice).toMatch(/DEMO MODE/);
    // no raw card data is accepted anywhere
    expect((await c.client.post('/v1/payment-methods', { card_number: '4242424242424242', cvc: '123' })).status).toBe(400);
    const added = await c.client.post('/v1/payment-methods', { fixture: 'ok' });
    expect(added.status).toBe(201);
    expect(added.body.items).toMatchObject([{ gateway: 'fake', last4: '4242', is_default: true }]);
    expect(JSON.stringify(added.body)).not.toMatch(/pm_fake/); // the gateway token itself is not echoed
    const second = await c.client.post('/v1/payment-methods', { fixture: 'decline' });
    expect(second.body.items.filter((m: any) => m.is_default)).toHaveLength(1);
    const first = second.body.items[0].payment_method_id;
    expect((await c.client.post(`/v1/payment-methods/${first}/default`)).body.items.find((m: any) => m.is_default).payment_method_id).toBe(first);
    const other = await newCustomer(t, null);
    expect((await other.client.post(`/v1/payment-methods/${first}/default`)).status).toBe(403);
    expect((await other.client.del(`/v1/payment-methods/${first}`)).status).toBe(403);
    expect((await c.client.del(`/v1/payment-methods/${first}`)).status).toBe(204);
    // removing the default card hands the default to the card that is left
    const left = (await c.client.get('/v1/payment-methods')).body.items;
    expect(left).toMatchObject([{ last4: '0002', is_default: true }]);
    expect((await c.client.del(`/v1/payment-methods/${left[0].payment_method_id}`)).status).toBe(204);
    expect((await c.client.get('/v1/payment-methods')).body.items).toEqual([]);
  });

  it('declined card: nothing is booked, the slot is released, the proposal is voided, and a retry works after fixing payment', async () => {
    const { c, jsrId, proposal } = await activateWith('decline');
    expect(proposal).toMatchObject({ status: 'DECLINED', status_reason: 'PAYMENT_FAILED', job: null });
    expect(proposal.payment).toMatchObject({ status: 'FAILED', failure_code: 'card_declined' });
    const pay = await payOf(proposal.proposal_id);
    expect(pay).toMatchObject({ status: 'FAILED', amount_authorized_cents: 0, amount_captured_cents: 0 });
    expect((await t.admin.query('SELECT status, release_reason FROM reservations WHERE proposal_id = $1', [proposal.proposal_id])).rows).toEqual([{ status: 'RELEASED', release_reason: 'PAYMENT_FAILED' }]);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs WHERE jsr_id = $1', [jsrId])).rows[0].n).toBe(0);
    expect(await ledgerOf(pay.payment_id)).toEqual([]); // no hold ever existed
    const v = (await c.get(`/v1/intents/${jsrId}`)).body;
    expect(v.pipeline.stage).toBe('PAYMENT_FAILED');
    expect(v.can_retry).toBe(true);
    expect((await c.get('/v1/notifications')).body.items.some((n: any) => n.kind === 'PAYMENT_FAILED')).toBe(true);

    // the customer adds a working method and retries: the same shop may be offered again
    await c.post('/v1/payment-methods', { fixture: 'ok' });
    expect((await c.post(`/v1/intents/${jsrId}/retry`)).status).toBe(200);
    await pump(t);
    await approveNeutral(t, w, jsrId);
    const p2 = await currentProposal(c, jsrId);
    expect(p2.shop_id).toBe(proposal.shop_id);
    await c.post(`/v1/proposals/${p2.proposal_id}/confirm`, {});
    await pump(t);
    await shopOf(w, p2.shop_id).client.post(`/v1/shop/proposals/${p2.proposal_id}/ack`);
    await pump(t);
    expect((await c.get(`/v1/proposals/${p2.proposal_id}`)).body.status).toBe('ACTIVATED');
  });

  it('authentication required: no job until the hold is confirmed through the webhook path', async () => {
    const { c, jsrId, proposal } = await activateWith('3ds');
    expect(proposal.status).toBe('SHOP_CONFIRMED');
    expect(proposal.payment.status).toBe('REQUIRES_ACTION');
    expect(proposal.job).toBeNull(); // not booked on confirmation alone
    expect((await c.get(`/v1/intents/${jsrId}`)).body.pipeline.stage).toBe('ACTIVATING');
    const done = await c.post(`/v1/payments/${proposal.payment.payment_id}/complete-action`, { succeed: true });
    expect(done.body.status).toBe('AUTHORIZED');
    await pump(t);
    const p = (await c.get(`/v1/proposals/${proposal.proposal_id}`)).body;
    expect(p.status).toBe('ACTIVATED');
    expect(p.job.status).toBe('ACTIVATED');
    expect((await c.post(`/v1/payments/${proposal.payment.payment_id}/complete-action`, {})).status).toBe(409);
  });

  it('authentication failed or never completed: activation is compensated', async () => {
    const failed = await activateWith('3ds');
    await failed.c.post(`/v1/payments/${failed.proposal.payment.payment_id}/complete-action`, { succeed: false });
    await pump(t);
    expect((await failed.c.get(`/v1/proposals/${failed.proposal.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'PAYMENT_FAILED', job: null });

    const abandoned = await activateWith('3ds');
    advance(t, 14 / 60);
    expect(await tick(t, 'activation-timeout')).toBe(0);
    advance(t, 2 / 60);
    expect(await tick(t, 'activation-timeout')).toBe(1);
    await pump(t);
    const p = (await abandoned.c.get(`/v1/proposals/${abandoned.proposal.proposal_id}`)).body;
    expect(p).toMatchObject({ status: 'DECLINED', status_reason: 'PAYMENT_ACTION_TIMEOUT', job: null });
    expect((await payOf(p.proposal_id)).status).toBe('VOIDED');
    expect((await t.admin.query("SELECT count(*)::int AS n FROM reservations WHERE proposal_id = $1 AND status = 'ACTIVE'", [p.proposal_id])).rows[0].n).toBe(0);
    expect((await abandoned.c.get(`/v1/intents/${abandoned.jsrId}`)).body.pipeline.stage).toBe('PAYMENT_FAILED');
  });

  it('ambiguous gateway timeout is reconciled with the same idempotency key: one hold, one job', async () => {
    const { proposal } = await activateWith('timeout');
    expect(proposal.status).toBe('ACTIVATED');
    const intents = await t.admin.query('SELECT status FROM fake_gateway_intents WHERE idempotency_key = $1', [`auth_${proposal.proposal_id}`]);
    expect(intents.rows).toEqual([{ status: 'requires_capture' }]);
    const ops = await t.admin.query("SELECT status FROM payment_operations WHERE idempotency_key = $1", [`auth_${proposal.proposal_id}`]);
    expect(ops.rows).toEqual([{ status: 'SUCCEEDED' }]);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs WHERE proposal_id = $1', [proposal.proposal_id])).rows[0].n).toBe(1);
  });

  it('a short authorization never activates: the hold is released and the slot freed', async () => {
    const { c, jsrId, proposal } = await activateWith('short');
    expect(proposal).toMatchObject({ status: 'DECLINED', status_reason: 'AUTH_SHORT', job: null });
    const pay = await payOf(proposal.proposal_id);
    expect(pay.status).toBe('VOIDED');
    expect(pay.amount_authorized_cents).toBeLessThan(pay.amount_requested_cents);
    expect(await ledgerOf(pay.payment_id)).toEqual([
      { entry_type: 'AUTHORIZATION', amount_cents: pay.amount_authorized_cents },
      { entry_type: 'AUTH_VOID', amount_cents: pay.amount_authorized_cents },
    ]);
    expect((await t.admin.query('SELECT status FROM fake_gateway_intents WHERE intent_ref = $1', [pay.gateway_payment_ref])).rows[0].status).toBe('canceled');
    expect((await t.admin.query("SELECT count(*)::int AS n FROM reservations WHERE proposal_id = $1 AND status = 'ACTIVE'", [proposal.proposal_id])).rows[0].n).toBe(0);
    expect((await c.get(`/v1/intents/${jsrId}`)).body.pipeline.stage).toBe('PAYMENT_FAILED');
  });

  it('a shop that becomes ineligible between ACK and activation is skipped, with nothing charged', async () => {
    const c = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, c.client);
    await c.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    await pump(t);
    await shopOf(w, proposal.shop_id).client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`);
    await w.ops.post(`/v1/ops/shops/${proposal.shop_id}/suspend`, { flag_code: 'OPS_MANUAL', reason: 'test: suspended before activation' });
    await pump(t);
    expect((await c.client.get(`/v1/proposals/${proposal.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'SHOP_INELIGIBLE', payment: null, job: null });
    expect((await currentProposal(c.client, jsrId)).shop_id).not.toBe(proposal.shop_id);
    await w.ops.post(`/v1/ops/shops/${proposal.shop_id}/reinstate`, { flag_code: 'OPS_MANUAL', notes: 'test cleanup' });
    await pump(t);
  });
});

describe('webhooks', () => {
  it('rejects bad signatures, verifies over the raw bytes, and ignores replayed and out-of-order events', async () => {
    const gw = fakeGateway(t);
    const { proposal } = await activateWith('ok');
    const pay = await payOf(proposal.proposal_id);
    const body = JSON.stringify({ id: 'evt_test_tampered', type: 'payment_intent.payment_failed', data: { payment_ref: pay.gateway_payment_ref } });
    const post = (raw: string, sig?: string) => t.app.inject({ method: 'POST', url: '/v1/webhooks/fake', payload: raw, headers: { 'content-type': 'application/json', ...(sig ? { 'x-fake-signature': sig } : {}) } });
    expect((await post(body)).statusCode).toBe(400);
    expect((await post(body, 't=1,v1=deadbeef')).statusCode).toBe(400);
    // a valid signature for different bytes (whitespace changed) does not verify
    expect((await post(body.replace('{"id"', '{ "id"'), gw.sign(body))).statusCode).toBe(400);
    expect(JSON.parse((await post(body, 't=1,v1=deadbeef')).body).error.code).toBe('INVALID_SIGNATURE');
    expect((await t.admin.query("SELECT count(*)::int AS n FROM webhook_events WHERE event_id = 'evt_test_tampered'")).rows[0].n).toBe(0);

    // a correctly signed but stale "payment failed" claim: the gateway is asked for the truth, so nothing changes
    const ok = await post(body, gw.sign(body));
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).outcome).toBe('NO_CHANGE');
    expect((await payOf(proposal.proposal_id)).status).toBe('AUTHORIZED');
    // the same event id again is acknowledged and not re-processed
    expect(JSON.parse((await post(body, gw.sign(body))).body).outcome).toBe('DUPLICATE');

    // replaying every event the gateway ever sent changes nothing
    const before = JSON.stringify((await t.admin.query('SELECT payment_id, status, amount_authorized_cents, amount_captured_cents FROM payments ORDER BY payment_id')).rows);
    const jobs = (await t.admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n;
    const replay = await w.ops.post('/v1/dev/fake-gateway/replay-webhooks');
    expect(replay.body.duplicates).toBeGreaterThan(0);
    expect(replay.body.delivered).toBe(0);
    await pump(t);
    expect(JSON.stringify((await t.admin.query('SELECT payment_id, status, amount_authorized_cents, amount_captured_cents FROM payments ORDER BY payment_id')).rows)).toBe(before);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n).toBe(jobs);
    // a JWT does not grant access to the webhook endpoint, and unknown payments are ignored
    expect((await w.ops.post('/v1/webhooks/fake', {})).status).toBe(403);
    const stranger = JSON.stringify({ id: 'evt_test_unknown', type: 'payment_intent.succeeded', data: { payment_ref: 'pi_fake_doesnotexist' } });
    expect(JSON.parse((await post(stranger, gw.sign(stranger))).body).outcome).toBe('IGNORED');
  });
});

describe('settlement', () => {
  it('concurrent settlement runs capture and transfer exactly once', async () => {
    const j = await ratedJob();
    advance(t, 73);
    const results = await Promise.all(Array.from({ length: 6 }, () => settleJob(t.deps, j.jobId)));
    expect(results.filter((r) => r.state === 'SETTLED')).toHaveLength(1);
    expect(results.filter((r) => r.state === 'IN_PROGRESS' || r.state === 'NOOP').length).toBe(5);
    await tick(t, 'settlement');
    await pump(t);
    const pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ status: 'CAPTURED', amount_captured_cents: j.proposal.customer_price_cents, transfer_status: 'CREATED', transfer_amount_cents: j.proposal.shop_net_cents });
    const gw = await t.admin.query('SELECT kind, count(*)::int AS n, sum(amount_cents)::int AS cents FROM fake_gateway_operations WHERE intent_ref = $1 GROUP BY kind ORDER BY kind', [pay.gateway_payment_ref]);
    expect(gw.rows).toEqual([{ kind: 'capture', n: 1, cents: j.proposal.customer_price_cents }, { kind: 'transfer', n: 1, cents: j.proposal.shop_net_cents }]);
    expect(await ledgerOf(pay.payment_id)).toEqual([
      { entry_type: 'AUTHORIZATION', amount_cents: j.proposal.price_ceiling_cents },
      { entry_type: 'CAPTURE', amount_cents: j.proposal.customer_price_cents },
      { entry_type: 'PLATFORM_FEE', amount_cents: j.proposal.platform_fee_cents },
      { entry_type: 'SHOP_TRANSFER', amount_cents: j.proposal.shop_net_cents },
    ]);
    expect(t.events.filter((e) => e.topic === 'job.settled' && e.payload.job_id === j.jobId)).toHaveLength(1);
    // the database would refuse a second live capture or transfer for the same payment anyway
    await expect(t.admin.query("INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents) VALUES ($1, 'CAPTURE', 'second-capture', 1)", [pay.payment_id])).rejects.toThrow(/uq_payment_op_single/);
    await expect(t.admin.query("INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents) VALUES ($1, 'TRANSFER', 'second-transfer', 1)", [pay.payment_id])).rejects.toThrow(/uq_payment_op_single/);
  });

  it('a capture that times out is resumed with the same key: captured once, then transferred', async () => {
    const j = await ratedJob();
    advance(t, 73);
    fakeGateway(t).failNext.capture = 'timeout'; // applied at the gateway, response lost
    expect(await settleJob(t.deps, j.jobId)).toMatchObject({ state: 'UNKNOWN', reason: 'CAPTURE_TIMEOUT' });
    let pay = await payOfJob(j.jobId);
    expect(pay.status).toBe('CAPTURE_PENDING');
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.status).toBe('RATED'); // an unresolved payment is never shown as settled
    expect((await settleJob(t.deps, j.jobId)).state).toBe('IN_PROGRESS'); // too soon to assume the first run died
    advance(t, 1 / 60);
    expect(await tick(t, 'settlement')).toBe(1);
    await pump(t);
    pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ status: 'CAPTURED', transfer_status: 'CREATED' });
    const gw = await t.admin.query("SELECT count(*)::int AS n FROM fake_gateway_operations WHERE intent_ref = $1 AND kind = 'capture'", [pay.gateway_payment_ref]);
    expect(gw.rows[0].n).toBe(1);
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.status).toBe('SETTLED');
  });

  it('transfer failure: captured but not paid out is not SETTLED; Ops retries the payout', async () => {
    const j = await ratedJob();
    advance(t, 73);
    fakeGateway(t).failNext.transfer = 'error';
    expect(await settleJob(t.deps, j.jobId)).toMatchObject({ state: 'FAILED', reason: 'transfer_failed' });
    let pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ status: 'CAPTURED', transfer_status: 'FAILED', transfer_amount_cents: 0 });
    const job = (await j.c.get(`/v1/jobs/${j.jobId}`)).body;
    expect(job.status).toBe('RATED');
    expect(job.payment_hold_reason).toBe('TRANSFER_FAILED');
    expect((await j.shop.client.get('/v1/shop/payments')).body.items.find((p: any) => p.job_id === j.jobId)).toMatchObject({ transfer_status: 'FAILED', transfer_amount_cents: 0 });
    expect((await w.ops.get('/v1/ops/queue?type=PAYMENT_ISSUE')).body.items.some((i: any) => i.subject_id === j.jobId)).toBe(true);
    expect(await tick(t, 'settlement')).toBe(0); // no blind automatic retry of a failed payout
    const retry = await w.ops.post(`/v1/ops/payments/${pay.payment_id}/retry-transfer`, {});
    expect(retry.body.state).toBe('SETTLED');
    await pump(t);
    pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ transfer_status: 'CREATED', transfer_amount_cents: j.proposal.shop_net_cents });
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body.status).toBe('SETTLED');
    expect((await t.admin.query("SELECT count(*)::int AS n FROM fake_gateway_operations WHERE intent_ref = $1 AND kind = 'capture'", [pay.gateway_payment_ref])).rows[0].n).toBe(1);
    expect((await w.ops.post(`/v1/ops/payments/${pay.payment_id}/retry-transfer`, {})).status).toBe(409);
  });

  it('capture failure leaves the job unsettled and alerts Operations', async () => {
    const j = await ratedJob();
    advance(t, 73);
    fakeGateway(t).failNext.capture = 'error';
    expect((await settleJob(t.deps, j.jobId)).state).toBe('FAILED');
    const pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ status: 'AUTHORIZED', amount_captured_cents: 0, transfer_status: 'NONE' });
    expect((await j.c.get(`/v1/jobs/${j.jobId}`)).body).toMatchObject({ status: 'RATED', payment_hold_reason: 'CAPTURE_FAILED' });
    // a later run starts a fresh capture attempt (the failed one stays on record)
    advance(t, 1 / 60);
    expect(await tick(t, 'settlement')).toBe(1);
    const ops = await t.admin.query("SELECT status FROM payment_operations WHERE payment_id = $1 AND operation = 'CAPTURE' ORDER BY created_at", [pay.payment_id]);
    expect(ops.rows.map((r) => r.status)).toEqual(['FAILED', 'SUCCEEDED']);
  });

  it('expired authorization: no capture, no settlement, Operations alerted', async () => {
    const j = await ratedJob();
    advance(t, 8 * 24); // the 7-day hold has lapsed
    expect(await tick(t, 'auth-expiry')).toBeGreaterThanOrEqual(1);
    await tick(t, 'settlement');
    await pump(t);
    const pay = await payOfJob(j.jobId);
    expect(pay).toMatchObject({ status: 'AUTH_EXPIRED', amount_captured_cents: 0 });
    const job = (await j.c.get(`/v1/jobs/${j.jobId}`)).body;
    expect(job.status).toBe('RATED');
    expect(job.payment_hold_reason).toBe('AUTHORIZATION_EXPIRED');
    expect((await ledgerOf(pay.payment_id)).map((l) => l.entry_type)).toEqual(['AUTHORIZATION', 'AUTH_EXPIRED']);
    expect((await w.ops.get('/v1/ops/queue?type=PAYMENT_ISSUE')).body.items.some((i: any) => i.subject_id === j.jobId)).toBe(true);
    expect((await t.admin.query("SELECT count(*)::int AS n FROM fake_gateway_operations WHERE intent_ref = $1", [pay.gateway_payment_ref])).rows[0].n).toBe(0);
    advance(t, -8 * 24);
  });

  it('the gateway itself refuses a capture above the hold, and the app never asks for one', async () => {
    const j = await ratedJob();
    const pay = await payOfJob(j.jobId);
    await expect(fakeGateway(t).capture({ idempotencyKey: 'over-capture-test', ref: pay.gateway_payment_ref, amountCents: pay.amount_authorized_cents + 1 })).rejects.toThrow(/amount_too_large/);
    await expect(t.admin.query('UPDATE payments SET amount_captured_cents = ceiling_cents + 1 WHERE payment_id = $1', [pay.payment_id])).rejects.toThrow(/check constraint/);
  });

  it('ledger and payment history are append-only', async () => {
    const row = (await t.admin.query('SELECT entry_id FROM ledger_entries LIMIT 1')).rows[0];
    await expect(t.admin.query('UPDATE ledger_entries SET amount_cents = 0 WHERE entry_id = $1', [row.entry_id])).rejects.toThrow(/append-only/);
    await expect(t.admin.query('DELETE FROM ledger_entries WHERE entry_id = $1', [row.entry_id])).rejects.toThrow(/append-only/);
    await expect(t.admin.query('TRUNCATE ledger_entries')).rejects.toThrow(/append-only/);
  });

  it('no payment secret or token reaches logs, events or the audit trail', async () => {
    const dump = JSON.stringify([t.events, (await t.admin.query('SELECT detail FROM audit_log')).rows, (await t.admin.query('SELECT payload FROM outbox')).rows, (await t.admin.query('SELECT title, body FROM notifications')).rows]);
    expect(dump).not.toMatch(/pm_fake_|pi_fake_|acct_fake_|sk_test|fake-gateway-local-secret/);
  });
});
