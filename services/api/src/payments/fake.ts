import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import type { Clock } from '@fixerity/domain';
import {
  GatewayError,
  GatewayTimeoutError,
  WebhookSignatureError,
  type GatewayPayment,
  type PaymentGateway,
  type WebhookEvent,
} from './gateway.js';

/**
 * Deterministic FAKE gateway for demo mode. No real money moves and nothing leaves this machine.
 * State is persisted (fake_gateway_* tables) so it survives restarts like a real processor.
 *
 * Behaviour is chosen by the tokenized test method reference:
 *   pm_fake_ok_*       hold succeeds
 *   pm_fake_decline_*  card declined
 *   pm_fake_3ds_*      authentication required first (complete with completeAction)
 *   pm_fake_timeout_*  the hold IS placed but the response is lost (ambiguous timeout)
 *   pm_fake_short_*    only half the requested amount is authorized
 */
export const FAKE_FIXTURES = ['ok', 'decline', '3ds', 'timeout', 'short'] as const;
export type FakeFixture = (typeof FAKE_FIXTURES)[number];
export const HOLD_DAYS = 7;

const hex = (n: number): string => randomBytes(n).toString('hex');
const fixtureOf = (methodRef: string): FakeFixture => {
  const m = /^pm_fake_([a-z0-9]+)_/.exec(methodRef)?.[1] as FakeFixture | undefined;
  return m && FAKE_FIXTURES.includes(m) ? m : 'ok';
};

interface IntentRow {
  intent_ref: string;
  status: 'requires_action' | 'requires_capture' | 'succeeded' | 'canceled' | 'failed';
  amount_cents: number;
  amount_capturable_cents: number;
  amount_captured_cents: number;
  amount_refunded_cents: number;
  capture_before: Date | null;
  failure_code: string | null;
  method_ref: string;
}

export class FakeGateway implements PaymentGateway {
  readonly name = 'fake' as const;
  /** Test hook: make the next capture / transfer fail or time out (the timeout still applies it). */
  failNext: { capture?: 'error' | 'timeout'; transfer?: 'error' | 'timeout' } = {};

  constructor(
    private readonly pool: () => pg.Pool,
    private readonly clock: Clock,
    private readonly webhookSecret: string,
  ) {}

  private view(r: IntentRow): GatewayPayment {
    const expired = r.status === 'requires_capture' && r.capture_before !== null && r.capture_before <= this.clock.now();
    const status =
      expired ? 'expired'
      : r.status === 'requires_capture' ? 'authorized'
      : r.status === 'succeeded' ? 'captured'
      : r.status;
    return {
      ref: r.intent_ref,
      status,
      amountAuthorizedCents: status === 'authorized' ? r.amount_capturable_cents : 0,
      amountCapturedCents: r.amount_captured_cents,
      amountRefundedCents: r.amount_refunded_cents,
      captureBefore: r.capture_before,
      failureCode: r.failure_code,
      clientSecret: null,
    };
  }

  private async row(where: 'intent_ref' | 'idempotency_key', value: string): Promise<IntentRow | null> {
    const r = await this.pool().query(`SELECT * FROM fake_gateway_intents WHERE ${where} = $1`, [value]);
    return (r.rows[0] as IntentRow | undefined) ?? null;
  }

  private async event(type: string, intentRef: string | null, extra: Record<string, unknown> = {}): Promise<void> {
    const id = `evt_fake_${hex(12)}`;
    await this.pool().query('INSERT INTO fake_gateway_events (event_id, event_type, payload) VALUES ($1,$2,$3)', [
      id,
      type,
      JSON.stringify({ id, type, data: { payment_ref: intentRef, ...extra } }),
    ]);
  }

  async authorize(i: Parameters<PaymentGateway['authorize']>[0]): Promise<GatewayPayment> {
    const prior = await this.row('idempotency_key', i.idempotencyKey);
    if (prior) return this.view(prior); // same key => original outcome, never a second hold
    const fixture = fixtureOf(i.methodRef);
    const now = this.clock.now();
    const ref = `pi_fake_${hex(12)}`;
    let status: IntentRow['status'] = 'requires_capture';
    let capturable = i.amountCents;
    let failure: string | null = null;
    if (fixture === 'decline') [status, capturable, failure] = ['failed', 0, 'card_declined'];
    if (fixture === '3ds') [status, capturable] = ['requires_action', 0];
    if (fixture === 'short') capturable = Math.floor(i.amountCents / 2);
    const captureBefore = status === 'requires_capture' ? new Date(now.getTime() + HOLD_DAYS * 86_400_000) : null;
    const ins = await this.pool().query(
      `INSERT INTO fake_gateway_intents (intent_ref, idempotency_key, method_ref, amount_cents, status, amount_capturable_cents, capture_before, failure_code, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (idempotency_key) DO NOTHING`,
      [ref, i.idempotencyKey, i.methodRef, i.amountCents, status, capturable, captureBefore, failure, now],
    );
    const row = (await this.row('idempotency_key', i.idempotencyKey))!;
    if (ins.rowCount === 1) {
      if (status === 'requires_capture') await this.event('payment_intent.amount_capturable_updated', ref);
      if (status === 'failed') await this.event('payment_intent.payment_failed', ref);
      if (fixture === 'timeout') throw new GatewayTimeoutError(); // applied, but the caller cannot know
    }
    return this.view(row);
  }

  async retrieve(ref: string): Promise<GatewayPayment> {
    const r = await this.row('intent_ref', ref);
    if (!r) throw new GatewayError('resource_missing');
    return this.view(r);
  }

  /** Runs `apply` once per idempotency key; repeats return without re-applying. */
  private async once(key: string, kind: string, intentRef: string | null, amount: number, apply: () => Promise<string | null>): Promise<string | null> {
    const prior = await this.pool().query('SELECT result_ref FROM fake_gateway_operations WHERE idempotency_key = $1', [key]);
    if (prior.rowCount) return (prior.rows[0] as { result_ref: string | null }).result_ref;
    const resultRef = await apply();
    await this.pool().query(
      'INSERT INTO fake_gateway_operations (idempotency_key, kind, intent_ref, amount_cents, result_ref, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [key, kind, intentRef, amount, resultRef, this.clock.now()],
    );
    return resultRef;
  }

  async capture(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<GatewayPayment> {
    const mode = this.failNext.capture;
    this.failNext.capture = undefined;
    if (mode === 'error') throw new GatewayError('processing_error');
    await this.once(i.idempotencyKey, 'capture', i.ref, i.amountCents, async () => {
      const cur = await this.retrieve(i.ref);
      if (cur.status === 'expired') throw new GatewayError('authorization_expired');
      if (cur.status !== 'authorized') throw new GatewayError('payment_intent_unexpected_state');
      if (i.amountCents <= 0 || i.amountCents > cur.amountAuthorizedCents) throw new GatewayError('amount_too_large');
      const upd = await this.pool().query(
        `UPDATE fake_gateway_intents SET status = 'succeeded', amount_captured_cents = $2, amount_capturable_cents = 0
         WHERE intent_ref = $1 AND status = 'requires_capture'`,
        [i.ref, i.amountCents],
      );
      if (upd.rowCount !== 1) throw new GatewayError('payment_intent_unexpected_state');
      await this.event('payment_intent.succeeded', i.ref);
      return null;
    });
    if (mode === 'timeout') throw new GatewayTimeoutError();
    return this.retrieve(i.ref);
  }

  async cancel(i: { idempotencyKey: string; ref: string }): Promise<GatewayPayment> {
    await this.once(i.idempotencyKey, 'cancel', i.ref, 0, async () => {
      const upd = await this.pool().query(
        `UPDATE fake_gateway_intents SET status = 'canceled', amount_capturable_cents = 0
         WHERE intent_ref = $1 AND status IN ('requires_capture','requires_action')`,
        [i.ref],
      );
      if (upd.rowCount === 1) await this.event('payment_intent.canceled', i.ref);
      return null;
    });
    return this.retrieve(i.ref);
  }

  async refund(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<{ refundRef: string }> {
    const ref = await this.once(i.idempotencyKey, 'refund', i.ref, i.amountCents, async () => {
      const upd = await this.pool().query(
        `UPDATE fake_gateway_intents SET amount_refunded_cents = amount_refunded_cents + $2
         WHERE intent_ref = $1 AND status = 'succeeded' AND amount_refunded_cents + $2 <= amount_captured_cents`,
        [i.ref, i.amountCents],
      );
      if (upd.rowCount !== 1) throw new GatewayError('refund_not_allowed');
      const r = `re_fake_${hex(12)}`;
      await this.event('charge.refunded', i.ref, { refund_ref: r });
      return r;
    });
    return { refundRef: ref! };
  }

  async transfer(i: Parameters<PaymentGateway['transfer']>[0]): Promise<{ transferRef: string }> {
    const mode = this.failNext.transfer;
    this.failNext.transfer = undefined;
    if (mode === 'error') throw new GatewayError('transfer_failed');
    if (!i.destinationAccountRef.startsWith('acct_fake_')) throw new GatewayError('account_invalid');
    const ref = await this.once(i.idempotencyKey, 'transfer', i.sourcePaymentRef, i.amountCents, async () => {
      const src = await this.retrieve(i.sourcePaymentRef);
      if (src.status !== 'captured' || i.amountCents > src.amountCapturedCents - src.amountRefundedCents) throw new GatewayError('insufficient_funds');
      const r = `tr_fake_${hex(12)}`;
      await this.event('transfer.created', i.sourcePaymentRef, { transfer_ref: r, account_ref: i.destinationAccountRef });
      return r;
    });
    if (mode === 'timeout') throw new GatewayTimeoutError();
    return { transferRef: ref! };
  }

  async createConnectAccount(): Promise<{ accountRef: string; onboardingUrl: string | null }> {
    return { accountRef: `acct_fake_${hex(8)}`, onboardingUrl: null };
  }

  async accountStatus(accountRef: string): Promise<{ payoutsEnabled: boolean }> {
    return { payoutsEnabled: accountRef.startsWith('acct_fake_') };
  }

  async createSetupIntent(): Promise<{ clientSecret: string; customerRef: string }> {
    throw new GatewayError('not_applicable', 'the fake gateway uses test method fixtures instead of card entry');
  }

  async describeMethod(methodRef: string): Promise<{ brand: string | null; last4: string | null }> {
    const last4: Record<FakeFixture, string> = { ok: '4242', decline: '0002', '3ds': '3155', timeout: '9999', short: '5555' };
    return { brand: 'test', last4: last4[fixtureOf(methodRef)] };
  }

  /* ---------- demo-only controls (never part of the PaymentGateway interface) ---------- */

  /** Simulates the customer finishing (or failing) the authentication step. */
  async completeAction(ref: string, succeed: boolean): Promise<void> {
    const now = this.clock.now();
    const upd = await this.pool().query(
      succeed
        ? `UPDATE fake_gateway_intents SET status = 'requires_capture', amount_capturable_cents = amount_cents, capture_before = $2
           WHERE intent_ref = $1 AND status = 'requires_action'`
        : `UPDATE fake_gateway_intents SET status = 'failed', failure_code = 'authentication_failed' WHERE intent_ref = $1 AND status = 'requires_action' AND $2::timestamptz IS NOT NULL`,
      [ref, new Date(now.getTime() + HOLD_DAYS * 86_400_000)],
    );
    if (upd.rowCount === 1) await this.event(succeed ? 'payment_intent.amount_capturable_updated' : 'payment_intent.payment_failed', ref);
  }

  sign(rawBody: string): string {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', this.webhookSecret).update(`${t}.${rawBody}`).digest('hex')}`;
  }

  /** Events not yet delivered to the webhook endpoint, oldest first. `all` replays delivered ones too. */
  async events(all = false): Promise<{ eventId: string; raw: string }[]> {
    const r = await this.pool().query(`SELECT event_id, payload FROM fake_gateway_events ${all ? '' : 'WHERE delivered_at IS NULL'} ORDER BY created_seq LIMIT 200`);
    return (r.rows as { event_id: string; payload: unknown }[]).map((e) => ({ eventId: e.event_id, raw: JSON.stringify(e.payload) }));
  }

  async markDelivered(eventId: string): Promise<void> {
    await this.pool().query('UPDATE fake_gateway_events SET delivered_at = now() WHERE event_id = $1', [eventId]);
  }

  verifyWebhook(rawBody: Buffer, signatureHeader: string | undefined): WebhookEvent {
    const parts = Object.fromEntries((signatureHeader ?? '').split(',').map((p) => p.split('=') as [string, string]));
    if (!parts.t || !parts.v1) throw new WebhookSignatureError('missing signature');
    const want = Buffer.from(createHmac('sha256', this.webhookSecret).update(`${parts.t}.`).update(rawBody).digest('hex'));
    const got = Buffer.from(parts.v1);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new WebhookSignatureError('signature mismatch');
    const body = JSON.parse(rawBody.toString('utf8')) as { id: string; type: string; data?: { payment_ref?: string | null; account_ref?: string | null } };
    return { id: body.id, type: body.type, paymentRef: body.data?.payment_ref ?? null, accountRef: body.data?.account_ref ?? null };
  }
}
