import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import { HOUR_MS, SETTLEMENT_DELAY_HOURS, captureBlockReason, paymentMachine, proposalMachine, type JobStatus, type PaymentStatus } from '@fixerity/domain';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, isExclusionViolation, many, one, withTx, type Tx } from '../lib/db.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit, emit, notifyParty, openOpsItem } from '../lib/events.js';
import { pageOf, prorate } from '../lib/util.js';
import { FAKE_FIXTURES, FakeGateway } from '../payments/fake.js';
import { GatewayError, GatewayTimeoutError, WebhookSignatureError, type GatewayPayment } from '../payments/gateway.js';
import { recordJobEvent, transitionJob } from './jobCore.js';
import { closeProposal } from './proposals.js';
import { evaluateShop, refreshProjection } from './sas.js';
import { P_COLS, PAYMENT_FAILURE_REASONS, type ProposalRow } from './shared.js';

/* ------------------------------------------------------------------------------------------
 * Payments, activation and settlement.
 *
 * - Payment status is tracked separately from job status.
 * - An authorization is a card HOLD. It is not legal escrow and not settled funds.
 * - Every money operation has one durable row in payment_operations whose idempotency key is
 *   sent to the gateway; a unique index allows exactly one live AUTHORIZE / CAPTURE / TRANSFER /
 *   VOID per payment, which is what makes settlement safe under concurrency and retries.
 * - Webhooks only trigger a re-read of the authoritative gateway state.
 * ---------------------------------------------------------------------------------------- */

export interface PaymentRow {
  payment_id: string;
  proposal_id: string;
  job_id: string | null;
  customer_id: string;
  shop_id: string;
  gateway: 'fake' | 'stripe';
  gateway_payment_ref: string | null;
  payment_method_id: string | null;
  status: PaymentStatus;
  currency: string;
  amount_requested_cents: number;
  amount_authorized_cents: number;
  amount_captured_cents: number;
  amount_refunded_cents: number;
  ceiling_cents: number;
  capture_before: Date | null;
  transfer_ref: string | null;
  transfer_status: 'NONE' | 'PENDING' | 'CREATED' | 'FAILED';
  transfer_amount_cents: number;
  failure_code: string | null;
  created_at: Date;
  updated_at: Date;
}
interface OpRow {
  operation_id: string;
  payment_id: string;
  operation: string;
  idempotency_key: string;
  amount_cents: number;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
}

const ledger = (tx: Tx, e: { paymentId: string; jobId: string | null; operationId: string | null; type: string; amount: number; memo: string; now: Date }) =>
  tx.query('INSERT INTO ledger_entries (payment_id, job_id, operation_id, entry_type, amount_cents, memo, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (operation_id, entry_type) DO NOTHING', [
    e.paymentId, e.jobId, e.operationId, e.type, e.amount, e.memo, e.now,
  ]);

/** Applies the gateway's authoritative answer about an authorization to our payment row. */
async function applyAuthResult(deps: Deps, tx: Tx, pay: PaymentRow, auth: GatewayPayment): Promise<PaymentStatus> {
  const now = deps.clock.now();
  if (pay.status !== 'AUTH_PENDING' && pay.status !== 'REQUIRES_ACTION') return pay.status; // late / replayed / out-of-order information
  const op = await one<OpRow>(tx, "SELECT * FROM payment_operations WHERE payment_id = $1 AND operation = 'AUTHORIZE'", [pay.payment_id]);
  if (auth.status === 'authorized') {
    const to = paymentMachine.next(pay.status, 'AUTHORIZED');
    await tx.query('UPDATE payments SET status = $2, gateway_payment_ref = $3, amount_authorized_cents = $4, capture_before = $5, updated_at = $6, version = version + 1 WHERE payment_id = $1', [pay.payment_id, to, auth.ref, auth.amountAuthorizedCents, auth.captureBefore, now]);
    if (op) await tx.query("UPDATE payment_operations SET status = 'SUCCEEDED', gateway_ref = $2, completed_at = $3 WHERE operation_id = $1", [op.operation_id, auth.ref, now]);
    await ledger(tx, { paymentId: pay.payment_id, jobId: pay.job_id, operationId: op?.operation_id ?? null, type: 'AUTHORIZATION', amount: auth.amountAuthorizedCents, memo: 'Card hold placed (an authorization, not a charge)', now });
    // Topic name is from the source catalogue; what it signals is a confirmed HOLD.
    await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PAYMENT_ESCROW_CHARGED, type: 'PAYMENT_AUTHORIZED', key: pay.proposal_id, payload: { payment_id: pay.payment_id, proposal_id: pay.proposal_id, amount_authorized_cents: auth.amountAuthorizedCents } });
    return to;
  }
  if (auth.status === 'requires_action') {
    if (pay.status === 'REQUIRES_ACTION') return pay.status;
    const to = paymentMachine.next(pay.status, 'REQUIRES_ACTION');
    await tx.query('UPDATE payments SET status = $2, gateway_payment_ref = $3, updated_at = $4, version = version + 1 WHERE payment_id = $1', [pay.payment_id, to, auth.ref, now]);
    return to;
  }
  // failed / canceled / expired before any hold existed
  const to = paymentMachine.next(pay.status, 'AUTH_FAILED');
  await tx.query('UPDATE payments SET status = $2, gateway_payment_ref = coalesce(gateway_payment_ref, nullif($3, \'\')), failure_code = $4, updated_at = $5, version = version + 1 WHERE payment_id = $1', [pay.payment_id, to, auth.ref, auth.failureCode ?? auth.status, now]);
  if (op) await tx.query("UPDATE payment_operations SET status = 'FAILED', error_code = $2, completed_at = $3 WHERE operation_id = $1", [op.operation_id, auth.failureCode ?? auth.status, now]);
  await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PAYMENT_ESCROW_CHARGED, type: 'PAYMENT_AUTH_FAILED', key: pay.proposal_id, payload: { payment_id: pay.payment_id, proposal_id: pay.proposal_id, failure_code: auth.failureCode ?? auth.status } });
  return to;
}

/** Releases a hold. Runs inside the caller's transaction, holding the payment row lock. */
export async function voidPayment(deps: Deps, tx: Tx, paymentId: string, reason: string): Promise<boolean> {
  const pay = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 FOR UPDATE', [paymentId]);
  if (!pay || !['AUTH_PENDING', 'REQUIRES_ACTION', 'AUTHORIZED'].includes(pay.status)) return false;
  const now = deps.clock.now();
  const key = `void_${pay.payment_id}`;
  await tx.query("INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents, created_at) VALUES ($1,'VOID',$2,$3,$4) ON CONFLICT DO NOTHING", [pay.payment_id, key, pay.amount_authorized_cents, now]);
  const op = (await one<OpRow>(tx, 'SELECT * FROM payment_operations WHERE idempotency_key = $1', [key]))!;
  if (pay.gateway_payment_ref) await deps.gateway.cancel({ idempotencyKey: key, ref: pay.gateway_payment_ref });
  await tx.query('UPDATE payments SET status = $2, updated_at = $3, version = version + 1 WHERE payment_id = $1', [pay.payment_id, paymentMachine.next(pay.status, 'VOID'), now]);
  await tx.query("UPDATE payment_operations SET status = 'SUCCEEDED', completed_at = $2 WHERE operation_id = $1", [op.operation_id, now]);
  if (pay.status === 'AUTHORIZED') await ledger(tx, { paymentId: pay.payment_id, jobId: pay.job_id, operationId: op.operation_id, type: 'AUTH_VOID', amount: pay.amount_authorized_cents, memo: `Hold released (${reason}); nothing was charged`, now });
  await audit(tx, SERVICE_CTX, now, { action: 'PAYMENT_VOIDED', entityType: 'payment', entityId: pay.payment_id, detail: { reason } });
  return true;
}

/* ---------- Activation (begin -> authorize -> finalize, with compensation) ---------- */

async function activationBegin(deps: Deps, proposalId: string): Promise<{ state: string; reason?: string; payment_id?: string }> {
  const out = await withTx(SERVICE_CTX, async (tx) => {
    const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 FOR UPDATE`, [proposalId]);
    if (!p) throw notFound('proposal');
    if (p.status === 'ACTIVATED') return { state: 'ALREADY_ACTIVATED' };
    if (p.status !== 'SHOP_CONFIRMED') return { state: 'NOT_ACTIVATABLE', reason: p.status };
    const existing = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE proposal_id = $1', [proposalId]);
    if (existing) return { state: 'BEGUN', payment_id: existing.payment_id };
    const now = deps.clock.now();
    // Eligibility and time are rechecked at activation, not trusted from matching time.
    const a = await one<{ active: boolean; suspension_flags: string[] }>(tx, 'SELECT active, suspension_flags FROM shop_agents WHERE shop_id = $1', [p.shop_id]);
    if (!a || !a.active || a.suspension_flags.length > 0) return { state: 'FAILED', reason: 'SHOP_INELIGIBLE' };
    if (p.appointment_start <= now) return { state: 'FAILED', reason: 'SLOT_PASSED' };
    const method = await one<{ payment_method_id: string }>(tx, 'SELECT payment_method_id FROM payment_methods WHERE customer_id = $1 AND is_default AND deleted_at IS NULL AND gateway = $2', [p.customer_id, deps.gateway.name]);
    if (!method) return { state: 'FAILED', reason: 'NO_PAYMENT_METHOD' };
    // Slot reservation: the exclusion constraint makes a double booking impossible, even under a race.
    await tx.query('SAVEPOINT reserve');
    try {
      await tx.query("INSERT INTO reservations (shop_id, proposal_id, slot, created_at) SELECT shop_id, proposal_id, appointment_window, $2 FROM contract_proposals WHERE proposal_id = $1", [proposalId, now]);
    } catch (e) {
      await tx.query('ROLLBACK TO SAVEPOINT reserve');
      if (isExclusionViolation(e)) return { state: 'FAILED', reason: 'SLOT_TAKEN' };
      throw e;
    }
    // DECISION (documented): the hold covers the contract ceiling (customer price x 1.15) so an
    // invoice inside the agreed variance can be captured without a second authorization.
    const pay = (await one<{ payment_id: string }>(
      tx,
      'INSERT INTO payments (proposal_id, customer_id, shop_id, gateway, payment_method_id, amount_requested_cents, ceiling_cents, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$7) RETURNING payment_id',
      [proposalId, p.customer_id, p.shop_id, deps.gateway.name, method.payment_method_id, p.price_ceiling_cents, now],
    ))!;
    await tx.query("INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents, created_at) VALUES ($1,'AUTHORIZE',$2,$3,$4)", [pay.payment_id, `auth_${proposalId}`, p.price_ceiling_cents, now]);
    return { state: 'BEGUN', payment_id: pay.payment_id };
  });
  if (out.state === 'FAILED') await activationFail(deps, proposalId, out.reason!);
  return out;
}

const authInput = async (deps: Deps, pay: PaymentRow) => {
  const m = await withTx(SERVICE_CTX, (tx) =>
    one<{ gateway_method_ref: string; stripe_customer_id: string | null }>(tx, 'SELECT m.gateway_method_ref, c.stripe_customer_id FROM payment_methods m JOIN customers c USING (customer_id) WHERE m.payment_method_id = $1', [pay.payment_method_id]),
  );
  return {
    idempotencyKey: `auth_${pay.proposal_id}`,
    amountCents: pay.amount_requested_cents,
    currency: pay.currency.trim(),
    methodRef: m!.gateway_method_ref,
    customerRef: m!.stripe_customer_id,
    metadata: { proposal_id: pay.proposal_id, payment_id: pay.payment_id },
  };
};

async function activationAuthorize(deps: Deps, proposalId: string): Promise<{ status: string; failure_code?: string | null }> {
  const pay = await withTx(SERVICE_CTX, (tx) => one<PaymentRow>(tx, 'SELECT * FROM payments WHERE proposal_id = $1', [proposalId]));
  if (!pay) throw conflict('NOT_BEGUN', 'activation has not begun for this proposal');
  if (pay.status !== 'AUTH_PENDING') return { status: pay.status, failure_code: pay.failure_code };
  const input = await authInput(deps, pay);
  let auth: GatewayPayment;
  try {
    auth = await deps.gateway.authorize(input);
  } catch (e) {
    if (!(e instanceof GatewayTimeoutError)) throw e;
    // Ambiguous: the hold may exist. Reconcile with the SAME idempotency key before anything else.
    await withTx(SERVICE_CTX, (tx) => tx.query("UPDATE payment_operations SET status = 'UNKNOWN' WHERE payment_id = $1 AND operation = 'AUTHORIZE' AND status = 'PENDING'", [pay.payment_id]));
    try {
      auth = await deps.gateway.authorize(input);
    } catch (e2) {
      if (e2 instanceof GatewayTimeoutError) return { status: 'UNKNOWN' };
      throw e2;
    }
  }
  const status = await withTx(SERVICE_CTX, async (tx) => {
    const locked = (await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 FOR UPDATE', [pay.payment_id]))!;
    return applyAuthResult(deps, tx, locked, auth);
  });
  // The hold must cover what was requested; a short authorization never activates a job.
  if (status === 'AUTHORIZED' && auth.amountAuthorizedCents < pay.amount_requested_cents) return { status: 'AUTHORIZED_SHORT' };
  return { status, failure_code: auth.failureCode };
}

async function activationFinalize(deps: Deps, proposalId: string): Promise<{ status: string; job_id?: string }> {
  const { clock } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 FOR UPDATE`, [proposalId]);
    if (!p) throw notFound('proposal');
    if (p.status === 'ACTIVATED') return { status: 'ACTIVATED', job_id: (await one<{ job_id: string }>(tx, 'SELECT job_id FROM jobs WHERE proposal_id = $1', [proposalId]))?.job_id };
    if (p.status !== 'SHOP_CONFIRMED') throw conflict('NOT_ACTIVATABLE', `proposal is ${p.status}`);
    const pay = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE proposal_id = $1 FOR UPDATE', [proposalId]);
    const now = clock.now();
    // Never activate without a confirmed hold of the full requested amount that is still valid.
    if (!pay || pay.status !== 'AUTHORIZED') throw conflict('PAYMENT_NOT_AUTHORIZED', `payment is ${pay?.status ?? 'missing'}`);
    if (pay.amount_authorized_cents < pay.amount_requested_cents) throw conflict('AUTH_SHORT', 'authorized amount is below the requested amount');
    if (pay.capture_before && pay.capture_before <= now) throw conflict('AUTHORIZATION_EXPIRED', 'the authorization has expired');
    const res = await one<{ reservation_id: string }>(tx, "SELECT reservation_id FROM reservations WHERE proposal_id = $1 AND status = 'ACTIVE'", [proposalId]);
    if (!res) throw conflict('NO_RESERVATION', 'the appointment slot is not reserved');
    const job = (await one<{ job_id: string }>(
      tx,
      `INSERT INTO jobs (proposal_id, jsr_id, shop_id, customer_id, status, appointment_window, estimated_hours, created_at, updated_at)
       SELECT proposal_id, jsr_id, shop_id, customer_id, 'ACTIVATED', appointment_window, estimated_hours, $2, $2 FROM contract_proposals WHERE proposal_id = $1 RETURNING job_id`,
      [proposalId, now],
    ))!;
    await tx.query('UPDATE reservations SET job_id = $2 WHERE reservation_id = $1', [res.reservation_id, job.job_id]);
    await tx.query('UPDATE payments SET job_id = $2, updated_at = $3 WHERE payment_id = $1', [pay.payment_id, job.job_id, now]);
    await tx.query('UPDATE contract_proposals SET status = $2, updated_at = $3, version = version + 1 WHERE proposal_id = $1', [proposalId, proposalMachine.next(p.status, 'ACTIVATION_SUCCEEDED'), now]);
    await tx.query("UPDATE job_scope_records SET status = 'CLEARED', pipeline_stage = 'ACTIVATED', pipeline_detail = '{}', updated_at = $2 WHERE jsr_id = $1", [p.jsr_id, now]);
    const ref = { job_id: job.job_id, shop_id: p.shop_id, customer_id: p.customer_id, status: 'ACTIVATED' as JobStatus };
    await recordJobEvent(deps, tx, SERVICE_CTX, ref, 'JOB_ACTIVATED', null, 'ACTIVATED', { proposal_id: proposalId });
    await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PROPOSAL_ACTIVATED, type: 'PROPOSAL_ACTIVATED', key: job.job_id, payload: { proposal_id: proposalId, job_id: job.job_id, jsr_id: p.jsr_id, shop_id: p.shop_id } });
    await audit(tx, SERVICE_CTX, now, { action: 'JOB_ACTIVATED', entityType: 'job', entityId: job.job_id, detail: { proposal_id: proposalId, payment_id: pay.payment_id } });
    await notifyParty(tx, now, { customerId: p.customer_id }, { kind: 'JOB_ACTIVATED', title: 'Your job is booked', body: 'Payment is authorized (a hold, not a charge) and the appointment is reserved.', entityType: 'job', entityId: job.job_id });
    await notifyParty(tx, now, { shopId: p.shop_id }, { kind: 'JOB_ACTIVATED', title: 'New job booked', body: 'Acknowledge the job so the customer knows you are coming.', entityType: 'job', entityId: job.job_id });
    return { status: 'ACTIVATED', job_id: job.job_id };
  });
}

/** Compensation: release the slot, release any hold, void the proposal. Safe to repeat. */
export async function activationFail(deps: Deps, proposalId: string, reason: string): Promise<{ status: string }> {
  const { clock } = deps;
  // Reconcile a hold we may not know about (lost response) so it can be released below.
  const early = await withTx(SERVICE_CTX, (tx) => one<PaymentRow>(tx, 'SELECT * FROM payments WHERE proposal_id = $1', [proposalId]));
  if (early && early.status === 'AUTH_PENDING' && !early.gateway_payment_ref) {
    try {
      const auth = await deps.gateway.authorize(await authInput(deps, early));
      if (auth.ref) await withTx(SERVICE_CTX, (tx) => tx.query('UPDATE payments SET gateway_payment_ref = $2 WHERE payment_id = $1 AND gateway_payment_ref IS NULL', [early.payment_id, auth.ref]));
    } catch {
      await withTx(SERVICE_CTX, (tx) => openOpsItem(tx, clock.now(), { type: 'PAYMENT_ISSUE', subjectType: 'payment', subjectId: early.payment_id, priority: 1, payload: { reason: 'AUTHORIZATION_STATE_UNKNOWN' } }));
    }
  }
  return withTx(SERVICE_CTX, async (tx) => {
    const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 FOR UPDATE`, [proposalId]);
    if (!p) throw notFound('proposal');
    if (p.status !== 'SHOP_CONFIRMED') return { status: p.status }; // already activated or already closed
    const now = clock.now();
    await tx.query("UPDATE reservations SET status = 'RELEASED', released_at = $2, release_reason = $3 WHERE proposal_id = $1 AND status = 'ACTIVE'", [proposalId, now, reason]);
    const pay = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE proposal_id = $1', [proposalId]);
    if (pay) await voidPayment(deps, tx, pay.payment_id, reason);
    const paymentSide = PAYMENT_FAILURE_REASONS.includes(reason);
    // A payment-side failure is not the shop's fault: the customer fixes payment and retries.
    // Anything else moves on to the next candidate.
    await closeProposal(deps, tx, SERVICE_CTX, p, 'ACTIVATION_FAILED', reason, { advance: !paymentSide, stage: paymentSide ? 'PAYMENT_FAILED' : undefined });
    if (paymentSide) {
      await notifyParty(tx, now, { customerId: p.customer_id }, { kind: 'PAYMENT_FAILED', title: 'Payment authorization failed', body: 'Nothing was charged. Update your payment method, then ask us to try again.', entityType: 'jsr', entityId: p.jsr_id });
    }
    return { status: 'DECLINED' };
  });
}

/* ---------- Settlement: capture, then transfer, exactly once ---------- */

export async function settleJob(deps: Deps, jobId: string): Promise<{ state: string; reason?: string }> {
  const { clock, gateway } = deps;

  // Phase 1 — decide, and durably record the intent before any money moves.
  const plan = await withTx(SERVICE_CTX, async (tx): Promise<{ state: string; reason?: string; pay?: PaymentRow; cap?: OpRow; tr?: OpRow; accountRef?: string }> => {
    const job = await one<any>(tx, 'SELECT * FROM jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
    const pay = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE job_id = $1 FOR UPDATE', [jobId]);
    if (!job || !pay) return { state: 'NOOP' };
    const now = clock.now();
    const ops = await many<OpRow>(tx, "SELECT * FROM payment_operations WHERE payment_id = $1 AND operation IN ('CAPTURE','TRANSFER') AND status <> 'FAILED'", [pay.payment_id]);
    let cap = ops.find((o) => o.operation === 'CAPTURE');
    let tr = ops.find((o) => o.operation === 'TRANSFER');
    const agent = await one<{ bank_account_ref: string | null }>(tx, 'SELECT bank_account_ref FROM shop_agents WHERE shop_id = $1', [job.shop_id]);
    const hold = async (reason: string, alertOps: boolean): Promise<{ state: string; reason: string }> => {
      await tx.query('UPDATE jobs SET payment_hold_reason = $2, updated_at = $3 WHERE job_id = $1 AND payment_hold_reason IS DISTINCT FROM $2', [jobId, reason, now]);
      if (alertOps) await openOpsItem(tx, now, { type: 'PAYMENT_ISSUE', subjectType: 'job', subjectId: jobId, priority: 2, payload: { reason, payment_id: pay.payment_id } });
      return { state: 'BLOCKED', reason };
    };

    if (pay.status === 'AUTHORIZED' && !cap) {
      const dispute = await one<{ status: string; outcome: string | null; captured_cents: number | null; shop_payout_cents: number | null }>(
        tx,
        'SELECT d.status, r.outcome, r.captured_cents, r.shop_payout_cents FROM disputes d LEFT JOIN dispute_resolutions r USING (dispute_id) WHERE d.job_id = $1',
        [jobId],
      );
      let amount: number;
      let payout: number;
      if (dispute?.status === 'RESOLVED' && dispute.outcome && dispute.outcome !== 'REFUND') {
        if (job.status !== 'DISPUTED') return { state: 'NOOP' };
        amount = dispute.captured_cents!;
        payout = dispute.shop_payout_cents!;
      } else if (dispute) {
        return { state: 'BLOCKED', reason: dispute.status === 'OPEN' ? 'DISPUTE_OPEN' : 'DISPUTE_REFUND' }; // capture is frozen
      } else {
        if (job.status !== 'RATED' && job.status !== 'AUTO_RATED') return { state: 'NOOP' };
        if (!job.job_completed_at || now.getTime() < job.job_completed_at.getTime() + SETTLEMENT_DELAY_HOURS * HOUR_MS) return { state: 'NOT_DUE' };
        const inv = await one<{ status: string; total_cents: number; approved_total_cents: number | null }>(tx, 'SELECT status, total_cents, approved_total_cents FROM invoices WHERE job_id = $1', [jobId]);
        if (!inv) return hold('NO_INVOICE', true); // due for settlement but never invoiced: a person should chase it
        if (inv.status !== 'APPROVED') return { state: 'BLOCKED', reason: `INVOICE_${inv.status}` };
        const prop = (await one<{ customer_price_cents: number; platform_fee_cents: number }>(tx, 'SELECT customer_price_cents, platform_fee_cents FROM contract_proposals WHERE proposal_id = $1', [job.proposal_id]))!;
        amount = inv.approved_total_cents ?? inv.total_cents;
        // The platform fee keeps its contract proportion of whatever is actually captured.
        payout = amount - prorate(amount, prop.platform_fee_cents, prop.customer_price_cents);
      }
      const block =
        captureBlockReason({ amountCents: amount, authorizedCents: pay.amount_authorized_cents, ceilingCents: pay.ceiling_cents, captureBefore: pay.capture_before, now, disputeOpen: dispute?.status === 'OPEN', paymentStatus: pay.status }) ??
        (agent?.bank_account_ref ? null : 'NO_PAYOUT_ACCOUNT');
      if (block) return hold(block, true);
      // A definitively failed attempt stays on record; a new attempt gets a new idempotency key.
      // After three failed captures a person must look at it.
      const failedBefore = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM payment_operations WHERE payment_id = $1 AND operation = 'CAPTURE'", [pay.payment_id]))!.n;
      if (failedBefore >= 3) return hold('CAPTURE_FAILED_REPEATEDLY', true);
      const suffix = failedBefore === 0 ? '' : `_${failedBefore + 1}`;
      cap = (await one<OpRow>(tx, "INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents, created_at) VALUES ($1,'CAPTURE',$2,$3,$4) RETURNING *", [pay.payment_id, `cap_${pay.payment_id}${suffix}`, amount, now]))!;
      tr = (await one<OpRow>(tx, "INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents, created_at) VALUES ($1,'TRANSFER',$2,$3,$4) RETURNING *", [pay.payment_id, `tr_${pay.payment_id}${suffix}`, payout, now]))!;
      await tx.query('UPDATE payments SET status = $2, updated_at = $3, version = version + 1 WHERE payment_id = $1', [pay.payment_id, paymentMachine.next(pay.status, 'CAPTURE_REQUESTED'), now]);
      await tx.query('UPDATE jobs SET payment_hold_reason = NULL WHERE job_id = $1', [jobId]);
      return { state: 'GO', pay: { ...pay, status: 'CAPTURE_PENDING' }, cap, tr, accountRef: agent!.bank_account_ref! };
    }

    const unfinished = pay.status === 'CAPTURE_PENDING' || (pay.status === 'CAPTURED' && pay.transfer_status !== 'CREATED');
    if (unfinished && cap && tr && agent?.bank_account_ref) {
      // Another worker may be mid-flight. Only pick up work that has been idle for 30 seconds.
      if (now.getTime() - pay.updated_at.getTime() < 30_000) return { state: 'IN_PROGRESS' };
      await tx.query('UPDATE payments SET updated_at = $2 WHERE payment_id = $1', [pay.payment_id, now]);
      return { state: 'GO', pay, cap, tr, accountRef: agent.bank_account_ref };
    }
    return { state: 'NOOP' };
  });
  if (plan.state !== 'GO') return { state: plan.state, reason: plan.reason };
  const pay = plan.pay!;
  const cap = plan.cap!;
  const tr = plan.tr!;
  const markUnknown = (op: OpRow) => withTx(SERVICE_CTX, (tx) => tx.query("UPDATE payment_operations SET status = 'UNKNOWN' WHERE operation_id = $1 AND status = 'PENDING'", [op.operation_id]));

  // Phase 2 — capture (idempotent at the gateway by key; recorded once here).
  if (cap.status !== 'SUCCEEDED') {
    let g: GatewayPayment;
    try {
      g = await gateway.capture({ idempotencyKey: cap.idempotency_key, ref: pay.gateway_payment_ref!, amountCents: cap.amount_cents });
    } catch (e) {
      if (e instanceof GatewayTimeoutError) {
        await markUnknown(cap); // ambiguous: resumed later with the same key, never a second capture
        return { state: 'UNKNOWN', reason: 'CAPTURE_TIMEOUT' };
      }
      const code = e instanceof GatewayError ? e.code : 'capture_error';
      await withTx(SERVICE_CTX, async (tx) => {
        const now = clock.now();
        await tx.query("UPDATE payment_operations SET status = 'FAILED', error_code = $2, completed_at = $3 WHERE operation_id = ANY($1) AND status <> 'SUCCEEDED'", [[cap.operation_id, tr.operation_id], code, now]);
        const expired = code === 'authorization_expired';
        await tx.query('UPDATE payments SET status = $2, failure_code = $3, updated_at = $4, version = version + 1 WHERE payment_id = $1 AND status = \'CAPTURE_PENDING\'', [pay.payment_id, paymentMachine.next('CAPTURE_PENDING', expired ? 'AUTH_EXPIRED' : 'CAPTURE_FAILED'), code, now]);
        await tx.query('UPDATE jobs SET payment_hold_reason = $2, updated_at = $3 WHERE job_id = $1', [jobId, expired ? 'AUTHORIZATION_EXPIRED' : 'CAPTURE_FAILED', now]);
        await openOpsItem(tx, now, { type: 'PAYMENT_ISSUE', subjectType: 'job', subjectId: jobId, priority: 1, payload: { reason: 'CAPTURE_FAILED', code, payment_id: pay.payment_id } });
      });
      return { state: 'FAILED', reason: code };
    }
    await withTx(SERVICE_CTX, async (tx) => {
      const now = clock.now();
      const won = await tx.query("UPDATE payment_operations SET status = 'SUCCEEDED', gateway_ref = $2, completed_at = $3 WHERE operation_id = $1 AND status IN ('PENDING','UNKNOWN')", [cap.operation_id, g.ref, now]);
      if (won.rowCount !== 1) return; // someone else already recorded this capture
      await tx.query("UPDATE payments SET status = $2, amount_captured_cents = $3, transfer_status = 'PENDING', updated_at = $4, version = version + 1 WHERE payment_id = $1", [pay.payment_id, paymentMachine.next('CAPTURE_PENDING', 'CAPTURED'), cap.amount_cents, now]);
      await ledger(tx, { paymentId: pay.payment_id, jobId, operationId: cap.operation_id, type: 'CAPTURE', amount: cap.amount_cents, memo: 'Captured from the authorized hold; any remainder of the hold is released', now });
      await ledger(tx, { paymentId: pay.payment_id, jobId, operationId: cap.operation_id, type: 'PLATFORM_FEE', amount: cap.amount_cents - tr.amount_cents, memo: 'Platform fee retained', now });
    });
  }

  // Phase 3 — transfer to the shop, then (and only then) the job is SETTLED.
  if (tr.status !== 'SUCCEEDED') {
    let transferRef: string | null = null;
    if (tr.amount_cents > 0) {
      try {
        transferRef = (await gateway.transfer({ idempotencyKey: tr.idempotency_key, amountCents: tr.amount_cents, currency: pay.currency.trim(), destinationAccountRef: plan.accountRef!, sourcePaymentRef: pay.gateway_payment_ref!, metadata: { job_id: jobId, payment_id: pay.payment_id } })).transferRef;
      } catch (e) {
        if (e instanceof GatewayTimeoutError) {
          await markUnknown(tr);
          return { state: 'UNKNOWN', reason: 'TRANSFER_TIMEOUT' };
        }
        const code = e instanceof GatewayError ? e.code : 'transfer_error';
        await withTx(SERVICE_CTX, async (tx) => {
          const now = clock.now();
          await tx.query("UPDATE payment_operations SET status = 'FAILED', error_code = $2, completed_at = $3 WHERE operation_id = $1 AND status <> 'SUCCEEDED'", [tr.operation_id, code, now]);
          await tx.query("UPDATE payments SET transfer_status = 'FAILED', failure_code = $2, updated_at = $3 WHERE payment_id = $1", [pay.payment_id, code, now]);
          await tx.query("UPDATE jobs SET payment_hold_reason = 'TRANSFER_FAILED', updated_at = $2 WHERE job_id = $1", [jobId, now]);
          await openOpsItem(tx, now, { type: 'PAYMENT_ISSUE', subjectType: 'job', subjectId: jobId, priority: 1, payload: { reason: 'TRANSFER_FAILED', code, payment_id: pay.payment_id } });
        });
        return { state: 'FAILED', reason: code }; // captured but not paid out: never shown as settled
      }
    }
    const settled = await withTx(SERVICE_CTX, async (tx) => {
      const now = clock.now();
      const job = await one<any>(tx, 'SELECT job_id, shop_id, customer_id, status FROM jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
      const won = await tx.query("UPDATE payment_operations SET status = 'SUCCEEDED', gateway_ref = $2, completed_at = $3 WHERE operation_id = $1 AND status IN ('PENDING','UNKNOWN')", [tr.operation_id, transferRef, now]);
      if (won.rowCount !== 1) return false;
      await tx.query("UPDATE payments SET transfer_ref = $2, transfer_status = 'CREATED', transfer_amount_cents = $3, updated_at = $4, version = version + 1 WHERE payment_id = $1", [pay.payment_id, transferRef, tr.amount_cents, now]);
      await ledger(tx, { paymentId: pay.payment_id, jobId, operationId: tr.operation_id, type: 'SHOP_TRANSFER', amount: tr.amount_cents, memo: 'Transfer to the shop payout account', now });
      await tx.query("UPDATE invoices SET status = 'PAID', stripe_transfer_id = $2 WHERE job_id = $1", [jobId, transferRef]);
      await tx.query('UPDATE jobs SET settled_at = $2, payment_released_at = $2, payment_hold_reason = NULL WHERE job_id = $1', [jobId, now]);
      await transitionJob(deps, tx, SERVICE_CTX, job, job.status === 'DISPUTED' ? 'DISPUTE_RESOLVED_SETTLED' : 'SETTLE', { captured_cents: cap.amount_cents, shop_transfer_cents: tr.amount_cents });
      await emit(tx, SERVICE_CTX, now, { topic: TOPICS.JOB_SETTLED, type: 'JOB_SETTLED', key: jobId, payload: { job_id: jobId, payment_id: pay.payment_id, captured_cents: cap.amount_cents, shop_transfer_cents: tr.amount_cents } });
      await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PAYMENT_TRANSFER_CREATED, type: 'PAYMENT_TRANSFER_CREATED', key: jobId, payload: { job_id: jobId, payment_id: pay.payment_id, amount_cents: tr.amount_cents } });
      await audit(tx, SERVICE_CTX, now, { action: 'JOB_SETTLED', entityType: 'job', entityId: jobId, detail: { captured_cents: cap.amount_cents, shop_transfer_cents: tr.amount_cents } });
      await notifyParty(tx, now, { customerId: job.customer_id }, { kind: 'PAYMENT_CAPTURED', title: 'Payment completed', body: 'Your card was charged for the completed job. A receipt is available under Payments.', entityType: 'job', entityId: jobId });
      await notifyParty(tx, now, { shopId: job.shop_id }, { kind: 'PAYOUT_SENT', title: 'Payout sent', body: 'The transfer for a completed job was created.', entityType: 'job', entityId: jobId });
      return true;
    });
    return { state: settled ? 'SETTLED' : 'IN_PROGRESS' };
  }
  return { state: 'NOOP' };
}

/** Settlement worker: due jobs, resolved disputes awaiting money movement, and interrupted runs. */
export async function tickSettlement(deps: Deps): Promise<number> {
  const now = deps.clock.now();
  const due = await withTx(SERVICE_CTX, (tx) =>
    many<{ job_id: string }>(
      tx,
      `SELECT j.job_id FROM jobs j JOIN payments p ON p.job_id = j.job_id
       WHERE (j.status IN ('RATED','AUTO_RATED') AND j.job_completed_at <= $1 AND p.status = 'AUTHORIZED')
          OR (j.status IN ('RATED','AUTO_RATED','DISPUTED') AND (p.status = 'CAPTURE_PENDING' OR (p.status = 'CAPTURED' AND p.transfer_status = 'PENDING')))
          OR (j.status = 'DISPUTED' AND p.status = 'AUTHORIZED' AND EXISTS (SELECT 1 FROM disputes d JOIN dispute_resolutions r USING (dispute_id) WHERE d.job_id = j.job_id AND r.outcome <> 'REFUND'))
       ORDER BY j.job_completed_at LIMIT 50`,
      [new Date(now.getTime() - SETTLEMENT_DELAY_HOURS * HOUR_MS)],
    ),
  );
  let settled = 0;
  for (const j of due) if ((await settleJob(deps, j.job_id)).state === 'SETTLED') settled += 1;
  return settled;
}

/** Holds that lapsed before capture: the job cannot settle from them; Operations is alerted. */
export async function tickAuthExpiry(deps: Deps): Promise<number> {
  const { clock } = deps;
  const rows = await withTx(SERVICE_CTX, (tx) => many<PaymentRow>(tx, "SELECT * FROM payments WHERE status = 'AUTHORIZED' AND capture_before <= $1 LIMIT 50", [clock.now()]));
  let n = 0;
  for (const r of rows) {
    const auth = r.gateway_payment_ref ? await deps.gateway.retrieve(r.gateway_payment_ref).catch(() => null) : null;
    if (auth && auth.status === 'authorized') continue; // the gateway still honours the hold
    await withTx(SERVICE_CTX, async (tx) => {
      const pay = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 FOR UPDATE', [r.payment_id]);
      if (!pay || pay.status !== 'AUTHORIZED') return;
      const now = clock.now();
      await tx.query('UPDATE payments SET status = $2, updated_at = $3, version = version + 1 WHERE payment_id = $1', [pay.payment_id, paymentMachine.next(pay.status, 'AUTH_EXPIRED'), now]);
      await ledger(tx, { paymentId: pay.payment_id, jobId: pay.job_id, operationId: null, type: 'AUTH_EXPIRED', amount: pay.amount_authorized_cents, memo: 'Authorization expired before capture; nothing was charged', now });
      if (pay.job_id) {
        await tx.query("UPDATE jobs SET payment_hold_reason = 'AUTHORIZATION_EXPIRED', updated_at = $2 WHERE job_id = $1", [pay.job_id, now]);
        await openOpsItem(tx, now, { type: 'PAYMENT_ISSUE', subjectType: 'job', subjectId: pay.job_id, priority: 1, payload: { reason: 'AUTHORIZATION_EXPIRED', payment_id: pay.payment_id } });
      }
      await notifyParty(tx, now, { customerId: pay.customer_id }, { kind: 'AUTH_EXPIRED', title: 'Payment authorization expired', body: 'The card hold for your job lapsed. Our team will contact you about a new authorization.', entityType: 'job', entityId: pay.job_id ?? undefined });
      await audit(tx, SERVICE_CTX, now, { action: 'PAYMENT_AUTH_EXPIRED', entityType: 'payment', entityId: pay.payment_id });
      n += 1;
    });
  }
  return n;
}

/** Activations that never completed (for example an authentication step nobody finished). */
export async function tickActivationTimeout(deps: Deps): Promise<number> {
  const cutoff = new Date(deps.clock.now().getTime() - 15 * 60_000);
  const rows = await withTx(SERVICE_CTX, (tx) =>
    many<{ proposal_id: string; pay_status: string | null }>(tx, "SELECT p.proposal_id, pay.status AS pay_status FROM contract_proposals p LEFT JOIN payments pay USING (proposal_id) WHERE p.status = 'SHOP_CONFIRMED' AND p.shop_confirmed_at <= $1 LIMIT 50", [cutoff]),
  );
  for (const r of rows) await activationFail(deps, r.proposal_id, r.pay_status === 'REQUIRES_ACTION' ? 'PAYMENT_ACTION_TIMEOUT' : r.pay_status === 'FAILED' ? 'PAYMENT_FAILED' : 'ACTIVATION_ERROR');
  return rows.length;
}

/* ---------- Webhooks ---------- */

export async function processWebhook(deps: Deps, rawBody: Buffer, signature: string | undefined): Promise<{ outcome: string }> {
  const { gateway, clock } = deps;
  let evt;
  try {
    evt = gateway.verifyWebhook(rawBody, signature); // HMAC over the exact raw bytes
  } catch (e) {
    if (e instanceof WebhookSignatureError) throw new AppError(400, 'INVALID_SIGNATURE', 'webhook signature could not be verified');
    throw e;
  }
  const fresh = await withTx(SERVICE_CTX, (tx) => tx.query('INSERT INTO webhook_events (gateway, event_id, event_type, received_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [gateway.name, evt.id, evt.type, clock.now()]));
  if (fresh.rowCount !== 1) return { outcome: 'DUPLICATE' }; // replayed event id: acknowledged, not re-applied

  let outcome = 'IGNORED';
  if (evt.paymentRef) {
    const known = await withTx(SERVICE_CTX, (tx) => one<PaymentRow>(tx, 'SELECT * FROM payments WHERE gateway_payment_ref = $1', [evt.paymentRef]));
    if (known) {
      // The event only says "something changed". The gateway is asked for the truth, so replayed
      // and out-of-order events cannot move a payment backwards.
      const auth = await gateway.retrieve(evt.paymentRef);
      outcome = await withTx(SERVICE_CTX, async (tx) => {
        const pay = (await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 FOR UPDATE', [known.payment_id]))!;
        const before = pay.status;
        const after = await applyAuthResult(deps, tx, pay, auth);
        return before === after ? 'NO_CHANGE' : `PAYMENT_${after}`;
      });
    }
  } else if (evt.accountRef && evt.type === 'account.updated') {
    const status = await gateway.accountStatus(evt.accountRef);
    const shop = await withTx(SERVICE_CTX, async (tx) => {
      const a = await one<{ shop_id: string }>(tx, 'SELECT shop_id FROM shop_agents WHERE bank_account_ref = $1', [evt.accountRef]);
      if (!a) return null;
      if (!status.payoutsEnabled) await tx.query('UPDATE shops SET payout_account_verified = false WHERE shop_id = $1', [a.shop_id]);
      await evaluateShop(deps, tx, a.shop_id);
      return a.shop_id;
    });
    if (shop) await refreshProjection(deps, shop);
    outcome = shop ? 'ACCOUNT_SYNCED' : 'IGNORED';
  }
  await withTx(SERVICE_CTX, (tx) => tx.query('UPDATE webhook_events SET processed_at = $3, outcome = $4 WHERE gateway = $1 AND event_id = $2', [gateway.name, evt.id, clock.now(), outcome.slice(0, 20)]));
  return { outcome };
}

/** Demo only: plays the fake gateway's pending events into the webhook handler, like a real processor would. */
export async function tickFakeWebhooks(deps: Deps, replayAll = false): Promise<{ delivered: number; duplicates: number }> {
  if (!(deps.gateway instanceof FakeGateway)) return { delivered: 0, duplicates: 0 };
  let delivered = 0;
  let duplicates = 0;
  for (const e of await deps.gateway.events(replayAll)) {
    const r = await processWebhook(deps, Buffer.from(e.raw), deps.gateway.sign(e.raw));
    if (r.outcome === 'DUPLICATE') duplicates += 1;
    else delivered += 1;
    await deps.gateway.markDelivered(e.eventId);
  }
  return { delivered, duplicates };
}

/* ---------- Routes ---------- */

export function registerPaymentRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;
  const demo = config.payments.gateway === 'fake';

  /* ----- Internal: Activation Service ----- */
  app.post('/internal/activation/:proposal_id/begin', { preHandler: requireService }, async (req) => activationBegin(deps, uuidParam(req, 'proposal_id')));
  app.post('/internal/activation/:proposal_id/authorize', { preHandler: requireService }, async (req) => activationAuthorize(deps, uuidParam(req, 'proposal_id')));
  app.post('/internal/activation/:proposal_id/finalize', { preHandler: requireService }, async (req) => activationFinalize(deps, uuidParam(req, 'proposal_id')));
  app.post('/internal/activation/:proposal_id/fail', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ reason: z.enum(['PAYMENT_FAILED', 'AUTH_SHORT', 'PAYMENT_ACTION_TIMEOUT', 'ACTIVATION_ERROR', 'NO_PAYMENT_METHOD', 'SLOT_TAKEN', 'SHOP_INELIGIBLE', 'SLOT_PASSED']) }).strict(), req.body);
    return activationFail(deps, uuidParam(req, 'proposal_id'), body.reason);
  });

  /* ----- Webhooks: no JWT; the signature over the raw body is the authentication ----- */
  const webhook = async (req: FastifyRequest, header: string) => {
    if (req.ctx) throw forbidden();
    const raw = (req as FastifyRequest & { rawBody?: Buffer }).rawBody;
    if (!raw) throw new AppError(400, 'INVALID_INPUT', 'missing body');
    return processWebhook(deps, raw, req.headers[header] as string | undefined);
  };
  if (demo) app.post('/v1/webhooks/fake', async (req) => webhook(req, 'x-fake-signature'));
  else app.post('/v1/webhooks/stripe', async (req) => webhook(req, 'stripe-signature'));

  /* ----- Customer: tokenized payment methods (no card data ever reaches this server) ----- */
  const methods = (tx: Tx, customerId: string) =>
    many(tx, 'SELECT payment_method_id, gateway, brand, last4, is_default, created_at FROM payment_methods WHERE customer_id = $1 AND deleted_at IS NULL AND gateway = $2 ORDER BY created_at', [customerId, deps.gateway.name]);

  app.get('/v1/payment-methods', { preHandler: requireRole('customer') }, async (req) => ({
    gateway: deps.gateway.name,
    demo_mode: demo,
    notice: demo ? 'DEMO MODE: fake payment gateway. No real money moves and no card details are collected.' : 'Stripe TEST mode. Use Stripe test cards only.',
    fixtures: demo ? FAKE_FIXTURES : [],
    items: await withTx(ctxOf(req), (tx) => methods(tx, ctxOf(req).customerId!)),
  }));

  app.post('/v1/payment-methods/setup-intent', { preHandler: requireRole('customer') }, async (req) => {
    parse(z.object({}).strict(), req.body ?? {});
    if (demo) throw conflict('NOT_APPLICABLE', 'the fake gateway uses test fixtures instead of card entry');
    const ctx = ctxOf(req);
    const c = await withTx(ctx, (tx) => one<{ stripe_customer_id: string | null }>(tx, 'SELECT stripe_customer_id FROM customers WHERE customer_id = $1', [ctx.customerId]));
    const si = await deps.gateway.createSetupIntent({ customerRef: c?.stripe_customer_id ?? null, customerId: ctx.customerId! });
    await withTx(ctx, (tx) => tx.query('UPDATE customers SET stripe_customer_id = $2 WHERE customer_id = $1 AND stripe_customer_id IS NULL', [ctx.customerId, si.customerRef]));
    return { client_secret: si.clientSecret };
  });

  app.post('/v1/payment-methods', { preHandler: requireRole('customer') }, async (req, reply) => {
    const body = parse(
      demo ? z.object({ fixture: z.enum(FAKE_FIXTURES).default('ok') }).strict() : z.object({ payment_method_id: z.string().regex(/^pm_[A-Za-z0-9]+$/) }).strict(),
      req.body ?? {},
    ) as { fixture?: string; payment_method_id?: string };
    const ref = demo ? `pm_fake_${body.fixture}_${randomBytes(6).toString('hex')}` : body.payment_method_id!;
    const info = await deps.gateway.describeMethod(ref);
    const ctx = ctxOf(req);
    const items = await withTx(ctx, async (tx) => {
      await tx.query('UPDATE payment_methods SET is_default = false WHERE customer_id = $1 AND is_default', [ctx.customerId]);
      await tx.query('INSERT INTO payment_methods (customer_id, gateway, gateway_method_ref, brand, last4, is_default, created_at) VALUES ($1,$2,$3,$4,$5,true,$6)', [ctx.customerId, deps.gateway.name, ref, info.brand, info.last4, clock.now()]);
      await audit(tx, ctx, clock.now(), { action: 'PAYMENT_METHOD_ADDED', entityType: 'customer', entityId: ctx.customerId });
      return methods(tx, ctx.customerId!);
    });
    return reply.code(201).send({ items });
  });

  app.post('/v1/payment-methods/:id/default', { preHandler: requireRole('customer') }, async (req) => {
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      if (!(await one(tx, 'SELECT 1 FROM payment_methods WHERE payment_method_id = $1 AND customer_id = $2 AND deleted_at IS NULL', [uuidParam(req, 'id'), ctx.customerId]))) throw forbidden();
      await tx.query('UPDATE payment_methods SET is_default = false WHERE customer_id = $1 AND is_default', [ctx.customerId]);
      await tx.query('UPDATE payment_methods SET is_default = true WHERE payment_method_id = $1', [uuidParam(req, 'id')]);
      return { items: await methods(tx, ctx.customerId!) };
    });
  });

  app.delete('/v1/payment-methods/:id', { preHandler: requireRole('customer') }, async (req, reply) => {
    const ctx = ctxOf(req);
    await withTx(ctx, async (tx) => {
      const r = await tx.query('UPDATE payment_methods SET deleted_at = $3, is_default = false WHERE payment_method_id = $1 AND customer_id = $2 AND deleted_at IS NULL', [uuidParam(req, 'id'), ctx.customerId, clock.now()]);
      if (r.rowCount !== 1) throw forbidden();
      // Removing the default card must not leave a customer who still has cards unable to confirm a proposal:
      // the newest remaining card takes over.
      await tx.query(
        `UPDATE payment_methods SET is_default = true
          WHERE payment_method_id = (SELECT payment_method_id FROM payment_methods WHERE customer_id = $1 AND deleted_at IS NULL AND gateway = $2 ORDER BY created_at DESC, payment_method_id LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM payment_methods WHERE customer_id = $1 AND is_default AND deleted_at IS NULL)`,
        [ctx.customerId, deps.gateway.name],
      );
    });
    return reply.code(204).send();
  });

  /* ----- Customer: payments and receipts (real ledger data only) ----- */
  const PAY_VIEW = `p.payment_id, p.proposal_id, p.job_id, p.status, p.currency, p.amount_requested_cents, p.amount_authorized_cents, p.amount_captured_cents,
    p.amount_refunded_cents, p.ceiling_cents, p.capture_before, p.transfer_status, p.transfer_amount_cents, p.failure_code, p.created_at, p.updated_at`;

  app.get('/v1/payments', { preHandler: requireRole('customer') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const items = await many(tx, `SELECT ${PAY_VIEW}, s.business_name AS shop_business_name, j.status AS job_status FROM payments p JOIN shops s ON s.shop_id = p.shop_id LEFT JOIN jobs j ON j.job_id = p.job_id WHERE p.customer_id = $1 ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`, [ctx.customerId, limit, offset]);
      const total = (await one<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM payments WHERE customer_id = $1', [ctx.customerId]))!.n;
      return { demo_mode: demo, items, page, limit, total };
    });
  });

  app.get('/v1/payments/:id/receipt', { preHandler: requireRole('customer') }, async (req) => {
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const p = await one<any>(tx, `SELECT ${PAY_VIEW}, s.business_name AS shop_business_name FROM payments p JOIN shops s ON s.shop_id = p.shop_id WHERE p.payment_id = $1 AND p.customer_id = $2`, [uuidParam(req, 'id'), ctx.customerId]);
      if (!p) throw forbidden();
      await tx.query("SELECT set_config('app.role', 'service', true)");
      const entries = await many(tx, "SELECT entry_type, amount_cents, memo, created_at FROM ledger_entries WHERE payment_id = $1 AND entry_type NOT IN ('PLATFORM_FEE','SHOP_TRANSFER') ORDER BY created_at, entry_id", [p.payment_id]);
      const invoice = p.job_id ? await one(tx, 'SELECT line_items, total_cents, approved_total_cents, status FROM invoices WHERE job_id = $1', [p.job_id]) : null;
      return {
        demo_mode: demo,
        payment: p,
        invoice,
        ledger: entries,
        /** final only once the charge is captured; a hold alone is not a charge */
        charged_cents: p.amount_captured_cents - p.amount_refunded_cents,
        is_final: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'VOIDED', 'AUTH_EXPIRED', 'FAILED'].includes(p.status),
      };
    });
  });

  /** Demo only: stands in for the customer completing card authentication in the browser. */
  if (demo && config.demoControls) {
    app.post('/v1/payments/:id/complete-action', { preHandler: requireRole('customer') }, async (req) => {
      const body = parse(z.object({ succeed: z.boolean().default(true) }).strict(), req.body ?? {});
      const ctx = ctxOf(req);
      const p = await withTx(ctx, (tx) => one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 AND customer_id = $2', [uuidParam(req, 'id'), ctx.customerId]));
      if (!p) throw forbidden();
      if (p.status !== 'REQUIRES_ACTION' || !p.gateway_payment_ref) throw conflict('NO_ACTION_REQUIRED', `payment is ${p.status}`);
      await (deps.gateway as FakeGateway).completeAction(p.gateway_payment_ref, body.succeed);
      await tickFakeWebhooks(deps); // the result still arrives through the signed webhook path
      return { status: (await withTx(ctx, (tx) => one<{ status: string }>(tx, 'SELECT status FROM payments WHERE payment_id = $1', [p.payment_id])))!.status };
    });

    app.post('/v1/dev/fake-gateway/replay-webhooks', { preHandler: requireRole('ops') }, async () => tickFakeWebhooks(deps, true));
  }

  /* ----- Shop: earnings from actual transfers ----- */
  app.get('/v1/shop/payments', { preHandler: requireRole('shop') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const items = await many(
        tx,
        `SELECT p.payment_id, p.job_id, p.status, p.amount_captured_cents, p.transfer_status, p.transfer_amount_cents, p.updated_at, j.status AS job_status, j.settled_at, j.payment_hold_reason
         FROM payments p JOIN jobs j ON j.job_id = p.job_id WHERE p.shop_id = $1 ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`,
        [ctx.shopId, limit, offset],
      );
      const totals = (await one<any>(
        tx,
        `SELECT coalesce(sum(transfer_amount_cents) FILTER (WHERE transfer_status = 'CREATED'), 0)::int AS transferred_cents,
                count(*) FILTER (WHERE transfer_status = 'CREATED')::int AS paid_jobs,
                count(*) FILTER (WHERE status IN ('AUTHORIZED','CAPTURE_PENDING') OR (status = 'CAPTURED' AND transfer_status <> 'CREATED'))::int AS pending_jobs,
                count(*)::int AS total
         FROM payments WHERE shop_id = $1 AND job_id IS NOT NULL`,
        [ctx.shopId],
      ))!;
      const acct = await one<{ linked: boolean }>(tx, 'SELECT bank_account_ref IS NOT NULL AS linked FROM shop_agents WHERE shop_id = $1', [ctx.shopId]);
      const shop = await one<{ payout_account_verified: boolean }>(tx, 'SELECT payout_account_verified FROM shops WHERE shop_id = $1', [ctx.shopId]);
      return { demo_mode: demo, payout_account: { linked: acct?.linked ?? false, verified: shop?.payout_account_verified ?? false }, totals, items, page, limit, total: totals.total };
    });
  });

  /* ----- Operations: retry a failed payout ----- */
  app.post('/v1/ops/payments/:id/retry-transfer', { preHandler: requireRole('ops') }, async (req) => {
    parse(z.object({ notes: z.string().max(1000).optional() }).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const pay = await withTx(ctx, async (tx) => {
      const p = await one<PaymentRow>(tx, 'SELECT * FROM payments WHERE payment_id = $1 FOR UPDATE', [uuidParam(req, 'id')]);
      if (!p || !p.job_id) throw notFound('payment');
      if (p.status !== 'CAPTURED' || p.transfer_status !== 'FAILED') throw conflict('NOT_RETRYABLE', 'only a captured payment with a failed transfer can be retried');
      const failed = await one<OpRow>(tx, "SELECT * FROM payment_operations WHERE payment_id = $1 AND operation = 'TRANSFER' AND status = 'FAILED' ORDER BY created_at DESC LIMIT 1", [p.payment_id]);
      if (!failed) throw unprocessable('NO_FAILED_TRANSFER', 'no failed transfer to retry');
      const n = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM payment_operations WHERE payment_id = $1 AND operation = 'TRANSFER'", [p.payment_id]))!.n;
      await tx.query("INSERT INTO payment_operations (payment_id, operation, idempotency_key, amount_cents, created_at) VALUES ($1,'TRANSFER',$2,$3,$4)", [p.payment_id, `tr_${p.payment_id}_${n + 1}`, failed.amount_cents, clock.now()]);
      // backdate the activity marker so the resumed run starts immediately
      await tx.query("UPDATE payments SET transfer_status = 'PENDING', updated_at = $2 WHERE payment_id = $1", [p.payment_id, new Date(clock.now().getTime() - 60_000)]);
      await audit(tx, ctx, clock.now(), { action: 'TRANSFER_RETRY_REQUESTED', entityType: 'payment', entityId: p.payment_id });
      return p;
    });
    return settleJob(deps, pay.job_id!);
  });
}
