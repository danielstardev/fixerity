import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContractAgent, renderProposalPdf } from '@fixerity/contract';
import { advance, ALL_AGENTS, approveNeutral, currentProposal, newCustomer, pump, seedWorld, shopOf, startTestApp, submitIntent, tick, toProposal, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

const stage = async (c: { get: (u: string) => Promise<any> }, jsrId: string) => (await c.get(`/v1/intents/${jsrId}`)).body.pipeline.stage;
const rank = async (proposalId: string) => (await t.admin.query('SELECT c.rank FROM contract_proposals p JOIN mae_result_candidates c USING (candidate_id) WHERE p.proposal_id = $1', [proposalId])).rows[0].rank;

describe('CGA: one proposal at a time, fallback to the next candidate', () => {
  it('expired proposal -> EXPIRED by the durable expiry worker -> next candidate', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    expect(await rank(proposal.proposal_id)).toBe(1);
    advance(t, 29 / 60);
    expect(await tick(t, 'proposal-expiry')).toBe(0); // 29 minutes: still valid
    advance(t, 2 / 60);
    expect(await tick(t, 'proposal-expiry')).toBe(1);
    await pump(t);
    const old = (await a.client.get(`/v1/proposals/${proposal.proposal_id}`)).body;
    expect(old).toMatchObject({ status: 'EXPIRED', status_reason: 'EXPIRED', actionable: false });
    expect(t.events.some((e) => e.topic === 'proposal.expired' && e.payload.proposal_id === proposal.proposal_id)).toBe(true);
    const next = await currentProposal(a.client, jsrId);
    expect(next.proposal_id).not.toBe(proposal.proposal_id);
    expect(next.shop_id).not.toBe(proposal.shop_id);
    expect(await rank(next.proposal_id)).toBe(2);
    // an expired proposal can no longer be confirmed, and terminal states never move
    const late = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({ code: 'PROPOSAL_NOT_ACTIONABLE', details: { status: 'EXPIRED' } });
    await expect(t.admin.query("UPDATE contract_proposals SET status = 'PENDING' WHERE proposal_id = $1", [proposal.proposal_id])).rejects.toThrow(/terminal state/);
  });

  it('confirming after expiry but before the worker ran is refused and still falls back', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    advance(t, 31 / 60);
    const r = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PROPOSAL_EXPIRED');
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${proposal.proposal_id}`)).body.status).toBe('EXPIRED');
    expect((await currentProposal(a.client, jsrId)).shop_id).not.toBe(proposal.shop_id);
  });

  it('customer declines each candidate in turn; a declined shop is not offered again; then the customer is asked to revise', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    const seen = [proposal.shop_id];
    let current = proposal;
    for (let i = 0; i < 2; i++) {
      const d = await a.client.post(`/v1/proposals/${current.proposal_id}/decline`, { decline_reason: 'too expensive' });
      expect(d.status).toBe(200);
      expect(d.body).toMatchObject({ status: 'DECLINED', status_reason: 'CUSTOMER_DECLINED', decline_reason: 'too expensive' });
      await pump(t);
      current = await currentProposal(a.client, jsrId);
      expect(seen).not.toContain(current.shop_id);
      seen.push(current.shop_id);
    }
    expect(new Set(seen).size).toBe(3);
    // third decline: every candidate was attempted -> a fresh matching run excludes all three -> exhausted
    await a.client.post(`/v1/proposals/${current.proposal_id}/decline`, {});
    await pump(t);
    const v = (await a.client.get(`/v1/intents/${jsrId}`)).body;
    expect(v.pipeline.stage).toBe('CANDIDATES_EXHAUSTED');
    expect(v.pipeline.message).toMatch(/revise your request/i);
    expect(v.current_proposal_id).toBeNull();
    expect(v.proposals.map((p: any) => p.status)).toEqual(['DECLINED', 'DECLINED', 'DECLINED']);
    const runs = await t.admin.query('SELECT attempt_no, no_match, cardinality(excluded_shop_ids) AS excluded FROM mae_results WHERE jsr_id = $1 ORDER BY attempt_no', [jsrId]);
    expect(runs.rows).toEqual([{ attempt_no: 1, no_match: false, excluded: 0 }, { attempt_no: 2, no_match: true, excluded: 3 }]);
    // retrying without changing anything does not resurrect a declined shop
    await a.client.post(`/v1/intents/${jsrId}/retry`);
    await pump(t);
    expect(await stage(a.client, jsrId)).toBe('CANDIDATES_EXHAUSTED');
    expect((await t.admin.query('SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1', [jsrId])).rows[0].n).toBe(3);
  });

  it('shop ACK timeout (15 min) -> DECLINED -> next candidate automatically', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    await pump(t);
    expect(await stage(a.client, jsrId)).toBe('AWAITING_SHOP');
    advance(t, 14 / 60);
    expect(await tick(t, 'shop-ack-timeout')).toBe(0);
    advance(t, 2 / 60);
    expect(await tick(t, 'shop-ack-timeout')).toBe(1);
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${proposal.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'SHOP_TIMEOUT' });
    // too late for the shop
    const late = await shopOf(w, proposal.shop_id).client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`);
    expect(late.status).toBe(409);
    const next = await currentProposal(a.client, jsrId);
    expect(next.shop_id).not.toBe(proposal.shop_id);
    expect(next.status).toBe('PENDING'); // the customer must confirm the new proposal; nothing carries over
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs WHERE jsr_id = $1', [jsrId])).rows[0].n).toBe(0);
  });

  it('shop declines -> next candidate; an ACK after the deadline is refused', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    const shop = shopOf(w, proposal.shop_id);
    // not visible to the shop before the customer confirms
    expect((await shop.client.get(`/v1/shop/proposals/${proposal.proposal_id}`)).status).toBe(403);
    expect((await shop.client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`)).status).toBe(403);
    await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    await pump(t);
    expect((await shop.client.post(`/v1/shop/proposals/${proposal.proposal_id}/decline`, {})).status).toBe(400); // a reason is required
    const d = await shop.client.post(`/v1/shop/proposals/${proposal.proposal_id}/decline`, { decline_reason: 'fully booked' });
    expect(d.body).toMatchObject({ status: 'DECLINED', status_reason: 'SHOP_DECLINED' });
    await pump(t);
    const next = await currentProposal(a.client, jsrId);
    expect(next.shop_id).not.toBe(proposal.shop_id);

    await a.client.post(`/v1/proposals/${next.proposal_id}/confirm`, {});
    await pump(t);
    advance(t, 16 / 60);
    const late = await shopOf(w, next.shop_id).client.post(`/v1/shop/proposals/${next.proposal_id}/ack`);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('ACK_WINDOW_CLOSED');
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${next.proposal_id}`)).body.status).toBe('DECLINED');
  });

  it('auto-accept threshold: the Shop Agent confirms for the shop, but never without customer confirmation or payment', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const top = (await a.client.get(`/v1/intents/${r.body.jsr_id}`)).body.matching.candidates[0];
    const shop = shopOf(w, top.shop_id);
    // threshold just above the score: no auto-accept
    await shop.client.patch('/v1/shop/agent', { auto_accept_threshold: Math.min(1, Math.round((top.composite_score + 0.05) * 100) / 100) });
    await approveNeutral(t, w, r.body.jsr_id);
    const p = await currentProposal(a.client, r.body.jsr_id);
    expect(p.status).toBe('PENDING'); // creating a proposal never auto-confirms anything
    await a.client.post(`/v1/proposals/${p.proposal_id}/confirm`, {});
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${p.proposal_id}`)).body).toMatchObject({ status: 'CUSTOMER_CONFIRMED', shop_auto_accepted: false });
    await shop.client.post(`/v1/shop/proposals/${p.proposal_id}/decline`, { decline_reason: 'test' });
    await pump(t);

    // threshold at or below the score: auto-accept after the customer confirms
    const b = await newCustomer(t);
    const r2 = await submitIntent(t, b.client);
    const top2 = (await b.client.get(`/v1/intents/${r2.body.jsr_id}`)).body.matching.candidates[0];
    expect(top2.shop_id).toBe(top.shop_id);
    await shop.client.patch('/v1/shop/agent', { auto_accept_threshold: Math.floor(top2.composite_score * 100) / 100 });
    await approveNeutral(t, w, r2.body.jsr_id);
    const p2 = await currentProposal(b.client, r2.body.jsr_id);
    await pump(t);
    expect((await b.client.get(`/v1/proposals/${p2.proposal_id}`)).body.status).toBe('PENDING'); // still waiting for the customer
    await b.client.post(`/v1/proposals/${p2.proposal_id}/confirm`, {});
    await pump(t);
    const done = (await b.client.get(`/v1/proposals/${p2.proposal_id}`)).body;
    expect(done).toMatchObject({ status: 'ACTIVATED', shop_auto_accepted: true });
    expect(done.payment.status).toBe('AUTHORIZED'); // payment was still required
    expect(done.job.status).toBe('ACTIVATED'); // and the job still needs the shop's own acknowledgement
    await shop.client.patch('/v1/shop/agent', { auto_accept_threshold: null });

    // with a failing card, auto-accept does not produce a booking
    const c = await newCustomer(t, 'decline');
    await shop.client.patch('/v1/shop/agent', { auto_accept_threshold: 0 });
    const r3 = await submitIntent(t, c.client);
    await approveNeutral(t, w, r3.body.jsr_id);
    const p3 = await currentProposal(c.client, r3.body.jsr_id);
    await c.client.post(`/v1/proposals/${p3.proposal_id}/confirm`, {});
    await pump(t);
    expect((await c.client.get(`/v1/proposals/${p3.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'PAYMENT_FAILED', job: null });
    await shop.client.patch('/v1/shop/agent', { auto_accept_threshold: null });
  });

  it('duplicate and concurrent confirmations confirm once', async () => {
    const a = await newCustomer(t);
    const { proposal } = await toProposal(t, w, a.client);
    const rs = await Promise.all(Array.from({ length: 5 }, () => a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {})));
    expect(rs.every((r) => r.status === 200 && r.body.status === 'CUSTOMER_CONFIRMED')).toBe(true);
    await pump(t);
    expect(t.events.filter((e) => e.topic === 'proposal.customer_confirmed' && e.payload.proposal_id === proposal.proposal_id)).toHaveLength(1);
    const shop = shopOf(w, proposal.shop_id);
    const acks = await Promise.all(Array.from({ length: 5 }, () => shop.client.post(`/v1/shop/proposals/${proposal.proposal_id}/ack`)));
    expect(acks.every((r) => r.status === 200)).toBe(true);
    await pump(t);
    expect(t.events.filter((e) => e.topic === 'proposal.shop_confirmed' && e.payload.proposal_id === proposal.proposal_id)).toHaveLength(1);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM jobs WHERE proposal_id = $1', [proposal.proposal_id])).rows[0].n).toBe(1);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM payments WHERE proposal_id = $1', [proposal.proposal_id])).rows[0].n).toBe(1);
    expect((await t.admin.query('SELECT count(*)::int AS n FROM fake_gateway_intents WHERE idempotency_key = $1', [`auth_${proposal.proposal_id}`])).rows[0].n).toBe(1);
    // the same Idempotency-Key replays the stored answer
    const key = '11111111-2222-4333-8444-555555555555';
    const first = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {}, { 'idempotency-key': key });
    const again = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {}, { 'idempotency-key': key });
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.status).toBe(first.body.status);
  });

  it('budget flag must be explicitly acknowledged; insurance warning is disclosed; a payment method is required', async () => {
    await t.admin.query('UPDATE shop_agents SET insurance_expiry = NULL WHERE shop_id = $1', [w.shops.shop1!.id]);
    const a = await newCustomer(t, null); // no payment method yet
    const { proposal } = await toProposal(t, w, a.client, 'My kitchen sink is leaking', { budget_ceiling_cents: 10000 });
    expect(proposal).toMatchObject({ budget_ceiling_exceeded: true, scope_warning: false, insurance_unverified: true, required_acknowledgements: ['budget_ceiling_exceeded'] });
    const noAck = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    expect(noAck.status).toBe(422);
    expect(noAck.body.error).toMatchObject({ code: 'ACKNOWLEDGEMENT_REQUIRED', details: { required: ['budget_ceiling_exceeded'] } });
    const noMethod = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, { acknowledged_flags: ['budget_ceiling_exceeded'] });
    expect(noMethod.status).toBe(422);
    expect(noMethod.body.error.code).toBe('PAYMENT_METHOD_REQUIRED');
    await a.client.post('/v1/payment-methods', { fixture: 'ok' });
    const ok = await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, { acknowledged_flags: ['budget_ceiling_exceeded'] });
    expect(ok.status).toBe(200);
    expect(ok.body.acknowledged_flags).toEqual(['budget_ceiling_exceeded']);
    await t.admin.query("UPDATE shop_agents SET insurance_expiry = '2028-01-01' WHERE shop_id = $1", [w.shops.shop1!.id]);
    await shopOf(w, proposal.shop_id).client.post(`/v1/shop/proposals/${proposal.proposal_id}/decline`, { decline_reason: 'test cleanup' });
    await pump(t);
  });

  it('confirmed commercial terms are immutable, and editing constraints invalidates the stale proposal', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    for (const sql of ['UPDATE contract_proposals SET customer_price_cents = 1, base_price_cents = 1, platform_fee_cents = 0, shop_net_cents = 1, price_ceiling_cents = 1 WHERE proposal_id = $1', "UPDATE contract_proposals SET scope_narrative = 'changed' WHERE proposal_id = $1", "UPDATE contract_proposals SET expiry_at = now() + interval '1 year' WHERE proposal_id = $1", 'DELETE FROM contract_proposals WHERE proposal_id = $1']) {
      await expect(t.admin.query(sql, [proposal.proposal_id])).rejects.toThrow(/immutable|append-only/);
    }
    // arithmetic is enforced by the database as well
    await expect(t.admin.query("INSERT INTO contract_proposals (jsr_id, shop_id, customer_id, mae_result_id, base_price_cents, platform_fee_cents, customer_price_cents, shop_net_cents, price_ceiling_cents, yia_multiplier, scope_narrative, appointment_window, cancellation_policy, expiry_at, candidate_id, pricing_id, jsr_version, composite_score, estimated_hours, snapshot) SELECT jsr_id, shop_id, customer_id, mae_result_id, 100, 10, 999, 100, 1149, 1, 'x', appointment_window, '{}', now(), candidate_id, pricing_id, 1, 0.5, 1.5, '{}' FROM contract_proposals WHERE proposal_id = $1", [proposal.proposal_id])).rejects.toThrow(/check constraint/);

    const edit = await a.client.patch(`/v1/intents/${jsrId}`, { budget_ceiling_cents: 5000 });
    expect(edit.status).toBe(200);
    expect(edit.body.version).toBe(2);
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${proposal.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'CONSTRAINTS_EDITED' });
    expect((await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {})).status).toBe(409);
    // matching re-ran for version 2; pricing must be decided again before a new proposal exists
    expect(await stage(a.client, jsrId)).toBe('AWAITING_PRICING');
    await approveNeutral(t, w, jsrId);
    const fresh = await currentProposal(a.client, jsrId);
    expect(fresh).toMatchObject({ jsr_version: 2, budget_ceiling_exceeded: true, shop_id: proposal.shop_id }); // an edit does not exclude the shop
    expect(fresh.customer_price_cents).toBe(proposal.customer_price_cents); // prices are recomputed for the new proposal, never rewritten on the old one
  });

  it('a request cannot be cancelled once the shop is being asked or the job exists', async () => {
    const a = await newCustomer(t);
    const { jsrId, proposal } = await toProposal(t, w, a.client);
    await a.client.post(`/v1/proposals/${proposal.proposal_id}/confirm`, {});
    await pump(t);
    const r = await a.client.del(`/v1/intents/${jsrId}`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CANNOT_CANCEL');
    await shopOf(w, proposal.shop_id).client.post(`/v1/shop/proposals/${proposal.proposal_id}/decline`, { decline_reason: 'test' });
    await pump(t);
    // while a proposal is merely pending, cancelling voids it
    const p2 = await currentProposal(a.client, jsrId);
    expect((await a.client.del(`/v1/intents/${jsrId}`)).status).toBe(204);
    await pump(t);
    expect((await a.client.get(`/v1/proposals/${p2.proposal_id}`)).body).toMatchObject({ status: 'DECLINED', status_reason: 'JSR_CANCELLED' });
    expect(await stage(a.client, jsrId)).toBe('CANCELLED');
    expect((await t.admin.query("SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1 AND status IN ('PENDING','CUSTOMER_CONFIRMED','SHOP_CONFIRMED')", [jsrId])).rows[0].n).toBe(0);
  });
});

describe('CGA: PDF rendering', () => {
  it('a failed render never loses the proposal; it is retried with backoff up to 5 times', async () => {
    let failures = 0;
    const flaky = createContractAgent(async (p) => {
      if (failures < 2) {
        failures += 1;
        throw new Error('renderer crashed');
      }
      return renderProposalPdf(p);
    });
    const agents = ALL_AGENTS.map((x) => (x.name === 'contract' ? flaky : x));
    const a = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    await pump(t, { agents });
    const mae = (await t.admin.query('SELECT current_mae_result_id AS id FROM job_scope_records WHERE jsr_id = $1', [r.body.jsr_id])).rows[0].id;
    await w.ops.post(`/v1/ops/yia/${mae}/approve`, { action: 'NO_ADJUSTMENT' });
    await pump(t, { agents });
    const p = await currentProposal(a.client, r.body.jsr_id);
    expect(p.status).toBe('PENDING'); // the proposal exists and is usable without its PDF
    expect(p).toMatchObject({ pdf_status: 'PENDING', pdf_attempts: 1 });
    expect((await a.client.get(`/v1/proposals/${p.proposal_id}/pdf`)).status).toBe(409);
    expect(await tick(t, 'pdf-retry')).toBe(0); // backoff: 30s
    advance(t, 31 / 3600);
    expect(await tick(t, 'pdf-retry')).toBe(1);
    await pump(t, { agents });
    expect((await a.client.get(`/v1/proposals/${p.proposal_id}`)).body).toMatchObject({ pdf_status: 'PENDING', pdf_attempts: 2 });
    advance(t, 61 / 3600); // second backoff: 60s (the retry tick also parks it for 10 minutes while in flight)
    await t.admin.query("UPDATE contract_proposals SET pdf_next_attempt_at = $2 WHERE proposal_id = $1", [p.proposal_id, t.deps.clock.now()]);
    expect(await tick(t, 'pdf-retry')).toBe(1);
    await pump(t, { agents });
    expect((await a.client.get(`/v1/proposals/${p.proposal_id}`)).body.pdf_status).toBe('READY');
    expect((await a.client.get(`/v1/proposals/${p.proposal_id}/pdf`)).status).toBe(200);
  });

  it('after 5 failed attempts the PDF is marked FAILED and the proposal still works', async () => {
    const broken = createContractAgent(async () => {
      throw new Error('renderer down');
    });
    const agents = ALL_AGENTS.map((x) => (x.name === 'contract' ? broken : x));
    const a = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: { address: '100 Demo Way, Seattle, WA 98101' } });
    await pump(t, { agents });
    const mae = (await t.admin.query('SELECT current_mae_result_id AS id FROM job_scope_records WHERE jsr_id = $1', [r.body.jsr_id])).rows[0].id;
    await w.ops.post(`/v1/ops/yia/${mae}/approve`, { action: 'NO_ADJUSTMENT' });
    await pump(t, { agents });
    const p = await currentProposal(a.client, r.body.jsr_id);
    for (let i = 0; i < 6; i++) {
      await t.admin.query('UPDATE contract_proposals SET pdf_next_attempt_at = $2 WHERE proposal_id = $1 AND pdf_next_attempt_at IS NOT NULL', [p.proposal_id, t.deps.clock.now()]);
      await tick(t, 'pdf-retry');
      await pump(t, { agents });
    }
    const final = (await a.client.get(`/v1/proposals/${p.proposal_id}`)).body;
    expect(final).toMatchObject({ pdf_status: 'FAILED', pdf_attempts: 5, status: 'PENDING', actionable: true });
    expect(await tick(t, 'pdf-retry')).toBe(0); // no sixth attempt
    expect((await a.client.post(`/v1/proposals/${p.proposal_id}/confirm`, {})).status).toBe(200);
    await shopOf(w, p.shop_id).client.post(`/v1/shop/proposals/${p.proposal_id}/decline`, { decline_reason: 'test cleanup' });
    await pump(t);
  });
});
