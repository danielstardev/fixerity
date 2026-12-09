export const CATEGORIES = ['HVAC', 'Plumbing', 'Electrical', 'General'] as const;
export type Category = (typeof CATEGORIES)[number];

export const URGENCY_TIERS = ['T1', 'T2', 'T3'] as const;
export type UrgencyTier = (typeof URGENCY_TIERS)[number];

export const COMPLEXITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type Complexity = (typeof COMPLEXITIES)[number];

/** JSR status exactly as in source schema 3.2.2. Pipeline progress is tracked separately. */
export const JSR_STATUSES = ['PENDING', 'MATCHED', 'CLEARED', 'CANCELLED', 'NEEDS_REVIEW'] as const;
export type JsrStatus = (typeof JSR_STATUSES)[number];

/**
 * Pipeline stage of a JSR. Extension to the source (which omits MATCHING_TIMEOUT / no-match
 * from the JSR status enum): kept in a distinct column so JSR status and job status are never conflated.
 */
export const PIPELINE_STAGES = [
  'CLARIFYING',
  'NEEDS_REVIEW',
  'QUEUED_FOR_MATCHING',
  'MATCHING',
  'MATCHING_TIMEOUT',
  'NO_MATCH',
  'AWAITING_PRICING',
  'PROPOSAL_PENDING',
  'AWAITING_SHOP',
  'ACTIVATING',
  'ACTIVATED',
  'CANDIDATES_EXHAUSTED',
  'CANCELLED',
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const PROPOSAL_STATUSES = [
  'PENDING',
  'CUSTOMER_CONFIRMED',
  'SHOP_CONFIRMED',
  'ACTIVATED',
  'EXPIRED',
  'DECLINED',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const JOB_STATUSES = [
  'ACTIVATED',
  'ACKNOWLEDGED',
  'IN_PROGRESS',
  'COMPLETED',
  'RATED',
  'AUTO_RATED',
  'DISPUTED',
  'NO_SHOW',
  'SETTLED',
  'REFUNDED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'AUTH_PENDING',
  'REQUIRES_ACTION',
  'AUTHORIZED',
  'CAPTURE_PENDING',
  'CAPTURED',
  'VOIDED',
  'FAILED',
  'AUTH_EXPIRED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const INVOICE_STATUSES = ['SUBMITTED', 'APPROVED', 'HELD', 'PAID', 'DISPUTED'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const SUSPENSION_FLAGS = [
  'INSURANCE_EXPIRING',
  'PERFORMANCE_LOW',
  'UNRESPONSIVE',
  'DISPUTE_OPEN',
  'LICENSE_INVALID',
  'NO_PAYOUT_ACCOUNT',
  'PERFORMANCE_SPIRAL',
  'OPS_MANUAL',
] as const;
export type SuspensionFlag = (typeof SUSPENSION_FLAGS)[number];

export const DISPUTE_OUTCOMES = ['RELEASE', 'PARTIAL', 'REFUND'] as const;
export type DisputeOutcome = (typeof DISPUTE_OUTCOMES)[number];

export const ROLES = ['customer', 'shop', 'ops', 'service'] as const;
export type Role = (typeof ROLES)[number];

/** Categories for which a license number is mandatory (source 2.2.1: "required for E/P"). */
export const LICENSED_CATEGORIES: readonly Category[] = ['Electrical', 'Plumbing'];
