/**
 * Payment gateway boundary. Two adapters implement it: a deterministic FAKE (default, demo mode,
 * no real money) and Stripe TEST mode. An authorization is a card hold — it is NOT legal escrow
 * and NOT settled funds; the application never treats it as either.
 */
export type GatewayStatus = 'requires_action' | 'authorized' | 'captured' | 'canceled' | 'failed' | 'expired';

export interface GatewayPayment {
  ref: string;
  status: GatewayStatus;
  /** amount currently held and capturable */
  amountAuthorizedCents: number;
  amountCapturedCents: number;
  amountRefundedCents: number;
  /** the hold lapses at this instant; capture must happen before it */
  captureBefore: Date | null;
  failureCode: string | null;
  /** Stripe only: lets the browser complete an authentication step with Stripe.js */
  clientSecret?: string | null;
}

export interface WebhookEvent {
  id: string;
  type: string;
  paymentRef: string | null;
  accountRef: string | null;
}

/** The request may or may not have been applied. Reconcile with the same idempotency key. */
export class GatewayTimeoutError extends Error {
  constructor(message = 'gateway did not answer in time') {
    super(message);
  }
}
/** The gateway definitively refused the operation. */
export class GatewayError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}
export class WebhookSignatureError extends Error {}

export interface PaymentGateway {
  readonly name: 'fake' | 'stripe';
  /**
   * Place a manual-capture hold. Every call carries a durable idempotency key; repeating a call
   * with the same key returns the original outcome and never creates a second hold.
   */
  authorize(i: {
    idempotencyKey: string;
    amountCents: number;
    currency: string;
    methodRef: string;
    customerRef: string | null;
    metadata: Record<string, string>;
  }): Promise<GatewayPayment>;
  /** Authoritative current state (used by webhooks and reconciliation). */
  retrieve(ref: string): Promise<GatewayPayment>;
  capture(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<GatewayPayment>;
  cancel(i: { idempotencyKey: string; ref: string }): Promise<GatewayPayment>;
  refund(i: { idempotencyKey: string; ref: string; amountCents: number }): Promise<{ refundRef: string }>;
  transfer(i: {
    idempotencyKey: string;
    amountCents: number;
    currency: string;
    destinationAccountRef: string;
    sourcePaymentRef: string;
    metadata: Record<string, string>;
  }): Promise<{ transferRef: string }>;
  createConnectAccount(i: { shopId: string; returnUrl: string }): Promise<{ accountRef: string; onboardingUrl: string | null }>;
  accountStatus(accountRef: string): Promise<{ payoutsEnabled: boolean }>;
  /** Tokenized card setup. Raw card data never reaches this server. */
  createSetupIntent(i: { customerRef: string | null; customerId: string }): Promise<{ clientSecret: string; customerRef: string }>;
  describeMethod(methodRef: string): Promise<{ brand: string | null; last4: string | null }>;
  /** Verifies the signature over the exact raw bytes received; throws WebhookSignatureError. */
  verifyWebhook(rawBody: Buffer, signatureHeader: string | undefined): WebhookEvent;
}
