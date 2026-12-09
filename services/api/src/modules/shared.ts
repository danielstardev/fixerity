import type { PipelineStage } from '@fixerity/domain';

/** Column lists shared by several modules (ranges are exposed as explicit start/end instants). */
export const JSR_COLS = `j.jsr_id, j.customer_id, j.version, j.category, j.sub_type, j.urgency_tier, j.location_zip, j.location_address,
  ST_Y(j.location::geometry) AS lat, ST_X(j.location::geometry) AS lng,
  lower(j.availability_window) AS window_start, upper(j.availability_window) AS window_end,
  j.budget_ceiling_cents, j.scope_narrative, j.complexity_estimate, j.estimated_value_cents, j.classification_confidence,
  j.scope_exceeds_ceiling, j.media_s3_keys, j.status, j.created_at, j.pipeline_stage, j.pipeline_detail, j.urgency_source,
  j.classifier_source, j.taxonomy_version, j.safety_notice, j.clarification_rounds, j.matching_attempts, j.next_matching_at,
  j.current_mae_result_id, j.updated_at, j.cancelled_at, j.normalized_text, j.match_preferences`;

export interface JsrRow {
  jsr_id: string;
  customer_id: string;
  version: number;
  category: 'HVAC' | 'Plumbing' | 'Electrical' | 'General' | null;
  sub_type: string | null;
  urgency_tier: 'T1' | 'T2' | 'T3';
  location_zip: string;
  location_address: string | null;
  lat: number;
  lng: number;
  window_start: Date | null;
  window_end: Date | null;
  budget_ceiling_cents: number | null;
  scope_narrative: string;
  complexity_estimate: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  estimated_value_cents: number | null;
  classification_confidence: number;
  scope_exceeds_ceiling: boolean;
  media_s3_keys: string[];
  status: string;
  created_at: Date;
  pipeline_stage: PipelineStage | 'PAYMENT_FAILED' | 'REMATCH_OFFERED';
  pipeline_detail: Record<string, unknown>;
  urgency_source: string;
  classifier_source: string;
  taxonomy_version: string | null;
  safety_notice: string | null;
  clarification_rounds: number;
  matching_attempts: number;
  next_matching_at: Date | null;
  current_mae_result_id: string | null;
  updated_at: Date;
  cancelled_at: Date | null;
  normalized_text: string | null;
  match_preferences: { min_performance_score?: number; min_jobs_completed?: number; notes?: string[] };
}

export const P_COLS = `p.proposal_id, p.jsr_id, p.shop_id, p.customer_id, p.mae_result_id, p.candidate_id, p.pricing_id,
  p.base_price_cents, p.platform_fee_cents, p.customer_price_cents, p.shop_net_cents, p.price_ceiling_cents, p.yia_multiplier::text AS yia_multiplier,
  p.scope_narrative, lower(p.appointment_window) AS appointment_start, upper(p.appointment_window) AS appointment_end,
  p.cancellation_policy, p.expiry_at, p.budget_ceiling_exceeded, p.insurance_unverified, p.scope_warning, p.status,
  p.customer_confirmed_at, p.shop_confirmed_at, p.pdf_s3_key, p.pdf_status, p.pdf_attempts, p.created_at, p.jsr_version, p.composite_score,
  p.estimated_hours, p.acknowledged_flags, p.shop_ack_deadline, p.shop_auto_accepted, p.status_reason, p.decline_reason,
  p.closed_at, p.version, p.updated_at`;

export interface ProposalRow {
  proposal_id: string;
  jsr_id: string;
  shop_id: string;
  customer_id: string;
  mae_result_id: string;
  candidate_id: string;
  pricing_id: string;
  base_price_cents: number;
  platform_fee_cents: number;
  customer_price_cents: number;
  shop_net_cents: number;
  price_ceiling_cents: number;
  yia_multiplier: string;
  scope_narrative: string;
  appointment_start: Date;
  appointment_end: Date;
  cancellation_policy: Record<string, unknown>;
  expiry_at: Date;
  budget_ceiling_exceeded: boolean;
  insurance_unverified: boolean;
  scope_warning: boolean;
  status: 'PENDING' | 'CUSTOMER_CONFIRMED' | 'SHOP_CONFIRMED' | 'ACTIVATED' | 'EXPIRED' | 'DECLINED';
  customer_confirmed_at: Date | null;
  shop_confirmed_at: Date | null;
  pdf_s3_key: string | null;
  pdf_status: 'PENDING' | 'READY' | 'FAILED';
  pdf_attempts: number;
  created_at: Date;
  jsr_version: number;
  composite_score: number;
  estimated_hours: number;
  acknowledged_flags: string[];
  shop_ack_deadline: Date | null;
  shop_auto_accepted: boolean;
  status_reason: string | null;
  decline_reason: string | null;
  closed_at: Date | null;
  version: number;
  updated_at: Date;
}

/** Truthful, server-driven progress text for each pipeline stage (no client-side countdowns). */
export const STAGE_MESSAGES: Record<string, string> = {
  CLARIFYING: 'We need one more detail to understand the job.',
  NEEDS_REVIEW: 'Our team is reviewing your request. This usually takes about 15 minutes — an estimate, not a guarantee.',
  QUEUED_FOR_MATCHING: 'Your request is queued for matching.',
  MATCHING: 'Looking for eligible shops.',
  MATCHING_TIMEOUT: 'Matching is taking longer than expected. We retry automatically.',
  NO_MATCH: 'No shop is currently available for this request.',
  AWAITING_PRICING: 'Shops were found. The price is being reviewed before a proposal is prepared.',
  PROPOSAL_PENDING: 'A proposal is ready for you to review.',
  AWAITING_SHOP: 'You confirmed. Waiting for the shop to confirm.',
  ACTIVATING: 'Both sides confirmed. Authorizing payment and reserving the appointment.',
  ACTIVATED: 'Your job is booked.',
  CANDIDATES_EXHAUSTED: 'None of the available shops could take this job. Please revise your request.',
  CANCELLED: 'This request was cancelled.',
  PAYMENT_FAILED: 'The payment authorization did not go through. Update your payment method and try again.',
  REMATCH_OFFERED: 'The shop did not arrive. You can ask us to find another shop.',
};

/** Reasons a closed proposal does NOT exclude its shop from later matching runs for the same request. */
export const NON_EXCLUDING_REASONS = ['PAYMENT_FAILED', 'NO_PAYMENT_METHOD', 'AUTH_SHORT', 'PAYMENT_ACTION_TIMEOUT', 'ACTIVATION_ERROR', 'SLOT_TAKEN', 'CONSTRAINTS_EDITED', 'JSR_CANCELLED'];
export const PAYMENT_FAILURE_REASONS = ['PAYMENT_FAILED', 'NO_PAYMENT_METHOD', 'AUTH_SHORT', 'PAYMENT_ACTION_TIMEOUT'];
