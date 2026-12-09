import type { JobStatus, PaymentStatus, ProposalStatus } from './enums.js';

export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION';
  constructor(
    readonly machine: string,
    readonly from: string,
    readonly event: string,
  ) {
    super(`${machine}: event ${event} is not allowed in state ${from}`);
  }
}

type Table<S extends string, E extends string> = Partial<Record<S, Partial<Record<E, S>>>>;

function makeMachine<S extends string, E extends string>(name: string, table: Table<S, E>, terminal: readonly S[]) {
  return {
    name,
    terminal,
    isTerminal: (s: S): boolean => terminal.includes(s),
    can: (from: S, event: E): boolean => table[from]?.[event] !== undefined,
    /** Returns the next state or throws InvalidTransitionError. Terminal states never transition. */
    next(from: S, event: E): S {
      const to = table[from]?.[event];
      if (to === undefined) throw new InvalidTransitionError(name, from, event);
      return to;
    },
  };
}

/* ---------- Contract proposal (source 2.5.3) ---------- */
export type ProposalEvent =
  | 'CUSTOMER_CONFIRM'
  | 'CUSTOMER_DECLINE'
  | 'EXPIRE'
  | 'SHOP_ACK'
  | 'SHOP_AUTO_ACCEPT'
  | 'SHOP_DECLINE'
  | 'SHOP_TIMEOUT'
  | 'INELIGIBLE' // eligibility/time recheck failed at confirmation
  | 'INVALIDATED' // customer edited constraints -> stale proposal
  | 'ACTIVATION_SUCCEEDED'
  | 'ACTIVATION_FAILED';

export const proposalMachine = makeMachine<ProposalStatus, ProposalEvent>(
  'proposal',
  {
    PENDING: {
      CUSTOMER_CONFIRM: 'CUSTOMER_CONFIRMED',
      CUSTOMER_DECLINE: 'DECLINED',
      EXPIRE: 'EXPIRED',
      INELIGIBLE: 'DECLINED',
      INVALIDATED: 'DECLINED',
    },
    CUSTOMER_CONFIRMED: {
      SHOP_ACK: 'SHOP_CONFIRMED',
      SHOP_AUTO_ACCEPT: 'SHOP_CONFIRMED',
      SHOP_DECLINE: 'DECLINED',
      SHOP_TIMEOUT: 'DECLINED',
      INELIGIBLE: 'DECLINED',
      INVALIDATED: 'DECLINED',
    },
    SHOP_CONFIRMED: {
      ACTIVATION_SUCCEEDED: 'ACTIVATED',
      ACTIVATION_FAILED: 'DECLINED',
    },
  },
  ['ACTIVATED', 'DECLINED', 'EXPIRED'],
);

export const PROPOSAL_EXPIRY_SECONDS = 1800;
export const SHOP_ACK_TIMEOUT_SECONDS = 900;

/** auto_accept_threshold satisfied by the MAE composite score (source 2.2.1 / 2.5.3). */
export function autoAcceptSatisfied(threshold: number | null | undefined, compositeScore: number): boolean {
  return threshold !== null && threshold !== undefined && compositeScore >= threshold;
}

/** Flags the customer must explicitly acknowledge before confirming (source 2.5.2). */
export function requiredAcknowledgements(flags: {
  budgetCeilingExceeded: boolean;
  scopeWarning: boolean;
}): ('budget_ceiling_exceeded' | 'scope_warning')[] {
  const out: ('budget_ceiling_exceeded' | 'scope_warning')[] = [];
  if (flags.budgetCeilingExceeded) out.push('budget_ceiling_exceeded');
  if (flags.scopeWarning) out.push('scope_warning');
  return out;
}

/* ---------- Job lifecycle (source 2.6.1) ---------- */
export type JobEvent =
  | 'SHOP_ACKNOWLEDGE'
  | 'SHOP_ARRIVED'
  | 'SHOP_COMPLETED'
  | 'NO_SHOW'
  | 'CUSTOMER_RATE'
  | 'AUTO_RATE'
  | 'OPEN_DISPUTE'
  | 'SETTLE'
  | 'DISPUTE_RESOLVED_SETTLED'
  | 'DISPUTE_RESOLVED_REFUNDED';

export const jobMachine = makeMachine<JobStatus, JobEvent>(
  'job',
  {
    ACTIVATED: { SHOP_ACKNOWLEDGE: 'ACKNOWLEDGED', NO_SHOW: 'NO_SHOW' },
    ACKNOWLEDGED: { SHOP_ARRIVED: 'IN_PROGRESS', NO_SHOW: 'NO_SHOW' },
    IN_PROGRESS: { SHOP_COMPLETED: 'COMPLETED' },
    COMPLETED: { CUSTOMER_RATE: 'RATED', AUTO_RATE: 'AUTO_RATED', OPEN_DISPUTE: 'DISPUTED' },
    // A dispute may still be opened after rating, inside the 72h window (brief §10).
    RATED: { SETTLE: 'SETTLED', OPEN_DISPUTE: 'DISPUTED' },
    AUTO_RATED: { SETTLE: 'SETTLED', OPEN_DISPUTE: 'DISPUTED' },
    DISPUTED: { DISPUTE_RESOLVED_SETTLED: 'SETTLED', DISPUTE_RESOLVED_REFUNDED: 'REFUNDED' },
  },
  ['SETTLED', 'REFUNDED', 'NO_SHOW'],
);

export const RATING_WINDOW_HOURS = 24;
export const DISPUTE_WINDOW_HOURS = 72;
export const SETTLEMENT_DELAY_HOURS = 72;
export const NO_SHOW_GRACE_HOURS = 2;
export const SCOPE_CREEP_FACTOR = 3;
export const AUTO_RATING_DEFAULT = 3.5;
export const CEILING_BREACH_SLA_HOURS = 2;

/* ---------- Payment (kept separate from job status) ---------- */
export type PaymentEvent =
  | 'REQUIRES_ACTION'
  | 'AUTHORIZED'
  | 'AUTH_FAILED'
  | 'AUTH_EXPIRED'
  | 'VOID'
  | 'CAPTURE_REQUESTED'
  | 'CAPTURED'
  | 'CAPTURE_FAILED'
  | 'REFUND_FULL'
  | 'REFUND_PARTIAL';

export const paymentMachine = makeMachine<PaymentStatus, PaymentEvent>(
  'payment',
  {
    AUTH_PENDING: { REQUIRES_ACTION: 'REQUIRES_ACTION', AUTHORIZED: 'AUTHORIZED', AUTH_FAILED: 'FAILED', VOID: 'VOIDED' },
    REQUIRES_ACTION: { AUTHORIZED: 'AUTHORIZED', AUTH_FAILED: 'FAILED', VOID: 'VOIDED' },
    AUTHORIZED: { CAPTURE_REQUESTED: 'CAPTURE_PENDING', VOID: 'VOIDED', AUTH_EXPIRED: 'AUTH_EXPIRED' },
    CAPTURE_PENDING: { CAPTURED: 'CAPTURED', CAPTURE_FAILED: 'AUTHORIZED', AUTH_EXPIRED: 'AUTH_EXPIRED' },
    CAPTURED: { REFUND_FULL: 'REFUNDED', REFUND_PARTIAL: 'PARTIALLY_REFUNDED' },
    PARTIALLY_REFUNDED: { REFUND_FULL: 'REFUNDED', REFUND_PARTIAL: 'PARTIALLY_REFUNDED' },
  },
  ['VOIDED', 'FAILED', 'AUTH_EXPIRED', 'REFUNDED'],
);

/**
 * Capture guard: never capture more than was authorized, more than the contract ceiling,
 * after the authorization lapsed, or while a dispute is open.
 */
export function captureBlockReason(input: {
  amountCents: number;
  authorizedCents: number;
  ceilingCents: number;
  captureBefore: Date | null;
  now: Date;
  disputeOpen: boolean;
  paymentStatus: PaymentStatus;
}): string | null {
  if (input.paymentStatus !== 'AUTHORIZED' && input.paymentStatus !== 'CAPTURE_PENDING') return 'PAYMENT_NOT_AUTHORIZED';
  if (input.disputeOpen) return 'DISPUTE_OPEN';
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) return 'INVALID_AMOUNT';
  if (input.amountCents > input.authorizedCents) return 'EXCEEDS_AUTHORIZED_AMOUNT';
  if (input.amountCents > input.ceilingCents) return 'EXCEEDS_CONTRACT_CEILING';
  if (input.captureBefore && input.now >= input.captureBefore) return 'AUTHORIZATION_EXPIRED';
  return null;
}
