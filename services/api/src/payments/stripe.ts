import Stripe from 'stripe';
import {
  GatewayError,
  GatewayTimeoutError,
  WebhookSignatureError,
  type GatewayPayment,
  type PaymentGateway,
  type WebhookEvent,
} from './gateway.js';

/**
 * Stripe adapter — TEST MODE ONLY. config.ts refuses any key that is not sk_test_.
 *
 * STATUS: written against the Stripe API but NOT EXERCISED: no Stripe test credentials were
 * supplied (see docs/implementation-status.md). Do not rely on it until it has been run against a
 * Stripe test account, and never switch to live keys before legal review and Stripe's approval of
 * the settlement design (authorization windows, funds flow, refunds, fees).
 *
 * Model: manual-capture PaymentIntent at activation (a hold, not escrow), capture at settlement,
 * then a separate Transfer to the shop's Connect account.
 */
export class StripeGateway implements PaymentGateway {
  readonly name = 'stripe' as const;
  private readonly stripe: Stripe;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string,
  ) {
    if (!secretKey.startsWith('sk_test_')) throw new Error('Stripe adapter accepts TEST keys only');
    this.stripe = new Stripe(secretKey, { maxNetworkRetries: 0, timeout: 15_000 });
  }

  private view(pi: Stripe.PaymentIntent): GatewayPayment {
    const charge = typeof pi.latest_charge === 'object' && pi.latest_charge ? pi.latest_charge : null;
    const captureBefore = charge?.payment_method_details?.card?.capture_before;
    const status: GatewayPayment['status'] =
      pi.status === 'requires_capture' ? 'authorized'
      : pi.status === 'succeeded' ? 'captured'
      : pi.status === 'canceled' ? (pi.cancellation_reason === 'automatic' ? 'expired' : 'canceled')
      : pi.status === 'requires_action' || pi.status === 'requires_confirmation' || pi.status === 'processing' ? 'requires_action'
      : 'failed';
    return {
      ref: pi.id,
      status,
      amountAuthorizedCents: pi.amount_capturable ?? 0,
      amountCapturedCents: pi.amount_received ?? 0,
      amountRefundedCents: charge?.amount_refunded ?? 0,
      captureBefore: captureBefore ? new Date(captureBefore * 1000) : null,
      failureCode: pi.last_payment_error?.code ?? null,
      clientSecret: pi.client_secret,
    };
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Stripe.errors.StripeConnectionError || e instanceof Stripe.errors.StripeAPIError) throw new GatewayTimeoutError(e.message);
      if (e instanceof Stripe.errors.StripeError) throw new GatewayError(e.code ?? e.type, e.message);
      throw e;
    }
  }

  async authorize(i: Parameters<PaymentGateway['authorize']>[0]): Promise<GatewayPayment> {
    try {
      const pi = await this.stripe.paymentIntents.create(
        {
          amount: i.amountCents,
          currency: i.currency,
          customer: i.customerRef ?? undefined,
          payment_method: i.methodRef,
          capture_method: 'manual',
          confirm: true,
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          transfer_group: i.metadata.proposal_id,
          metadata: i.metadata,
          expand: ['latest_charge'],
        },
        { idempotencyKey: i.idempotencyKey },
      );
      return this.view(pi);
    } catch (e) {
      if (e instanceof Stripe.errors.StripeCardError) {
        const pi = e.payment_intent;
        return {
          ref: pi?.id ?? '',
          status: 'failed',
          amountAuthorizedCents: 0,
          amountCapturedCents: 0,
          amountRefundedCents: 0,
          captureBefore: null,
          failureCode: e.code ?? 'card_error',
        };
      }
      if (e instanceof Stripe.errors.StripeConnectionError || e instanceof Stripe.errors.StripeAPIError) throw new GatewayTimeoutError(e.message);
      if (e instanceof Stripe.errors.StripeError) throw new GatewayError(e.code ?? e.type, e.message);
      throw e;
    }
  }

  async retrieve(ref: string): Promise<GatewayPayment> {
    return this.view(await this.call(() => this.stripe.paymentIntents.retrieve(ref, { expand: ['latest_charge'] })));
  }

  async capture(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<GatewayPayment> {
    return this.view(
      await this.call(() =>
        this.stripe.paymentIntents.capture(i.ref, { amount_to_capture: i.amountCents, expand: ['latest_charge'] }, { idempotencyKey: i.idempotencyKey }),
      ),
    );
  }

  async cancel(i: { idempotencyKey: string; ref: string }): Promise<GatewayPayment> {
    return this.view(await this.call(() => this.stripe.paymentIntents.cancel(i.ref, { expand: ['latest_charge'] }, { idempotencyKey: i.idempotencyKey })));
  }

  async refund(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<{ refundRef: string }> {
    const r = await this.call(() => this.stripe.refunds.create({ payment_intent: i.ref, amount: i.amountCents }, { idempotencyKey: i.idempotencyKey }));
    return { refundRef: r.id };
  }

  async transfer(i: Parameters<PaymentGateway['transfer']>[0]): Promise<{ transferRef: string }> {
    const pi = await this.call(() => this.stripe.paymentIntents.retrieve(i.sourcePaymentRef));
    const charge = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
    const t = await this.call(() =>
      this.stripe.transfers.create(
        { amount: i.amountCents, currency: i.currency, destination: i.destinationAccountRef, source_transaction: charge, metadata: i.metadata },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    return { transferRef: t.id };
  }

  async createConnectAccount(i: { shopId: string; returnUrl: string }): Promise<{ accountRef: string; onboardingUrl: string | null }> {
    const account = await this.call(() =>
      this.stripe.accounts.create({ type: 'express', capabilities: { transfers: { requested: true } }, metadata: { shop_id: i.shopId } }),
    );
    const link = await this.call(() =>
      this.stripe.accountLinks.create({ account: account.id, type: 'account_onboarding', refresh_url: i.returnUrl, return_url: i.returnUrl }),
    );
    return { accountRef: account.id, onboardingUrl: link.url };
  }

  async accountStatus(accountRef: string): Promise<{ payoutsEnabled: boolean }> {
    const a = await this.call(() => this.stripe.accounts.retrieve(accountRef));
    return { payoutsEnabled: Boolean(a.payouts_enabled && a.capabilities?.transfers === 'active') };
  }

  async createSetupIntent(i: { customerRef: string | null; customerId: string }): Promise<{ clientSecret: string; customerRef: string }> {
    const customerRef = i.customerRef ?? (await this.call(() => this.stripe.customers.create({ metadata: { customer_id: i.customerId } }))).id;
    const si = await this.call(() => this.stripe.setupIntents.create({ customer: customerRef, usage: 'off_session', automatic_payment_methods: { enabled: true } }));
    return { clientSecret: si.client_secret!, customerRef };
  }

  async describeMethod(methodRef: string): Promise<{ brand: string | null; last4: string | null }> {
    const pm = await this.call(() => this.stripe.paymentMethods.retrieve(methodRef));
    return { brand: pm.card?.brand ?? null, last4: pm.card?.last4 ?? null };
  }

  verifyWebhook(rawBody: Buffer, signatureHeader: string | undefined): WebhookEvent {
    let evt: Stripe.Event;
    try {
      evt = this.stripe.webhooks.constructEvent(rawBody, signatureHeader ?? '', this.webhookSecret);
    } catch (e) {
      throw new WebhookSignatureError((e as Error).message);
    }
    const obj = evt.data.object as { id?: string; object?: string; payment_intent?: string | null; source_transaction?: string | null };
    const paymentRef = obj.object === 'payment_intent' ? (obj.id ?? null) : typeof obj.payment_intent === 'string' ? obj.payment_intent : null;
    return { id: evt.id, type: evt.type, paymentRef, accountRef: obj.object === 'account' ? (obj.id ?? null) : null };
  }
}
