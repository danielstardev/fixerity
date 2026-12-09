import { z } from 'zod';

/** Kafka topic catalogue (source 5.3) plus documented extension topics. */
export const TOPICS = {
  INTENT_CREATED: 'intent.created',
  INTENT_REVIEW_NEEDED: 'intent.review_needed',
  INTENT_CANCELLED: 'intent.cancelled',
  INTENT_NO_MATCH: 'intent.no_match',
  MAE_RESULT_READY: 'mae.result_ready',
  YIA_PRICING_READY: 'yia.pricing_ready',
  PROPOSAL_CREATED: 'proposal.created',
  PROPOSAL_CUSTOMER_CONFIRMED: 'proposal.customer_confirmed',
  PROPOSAL_ACTIVATED: 'proposal.activated',
  PROPOSAL_EXPIRED: 'proposal.expired',
  JOB_LIFECYCLE_EVENT: 'job.lifecycle_event',
  JOB_DISPUTED: 'job.disputed',
  JOB_SETTLED: 'job.settled',
  PAYMENT_ESCROW_CHARGED: 'payment.escrow_charged',
  PAYMENT_TRANSFER_CREATED: 'payment.transfer_created',
  SHOP_AGENT_UPDATED: 'shop.agent_updated',
  SHOP_SUSPENDED: 'shop.suspended',
  // --- extensions (not in the source catalogue; documented in docs/api.md) ---
  /** a re-match is required: proposal declined / shop timeout / activation failed / constraints edited */
  INTENT_REMATCH_REQUESTED: 'intent.rematch_requested',
  /** dual confirmation complete; the Activation Service takes over */
  PROPOSAL_SHOP_CONFIRMED: 'proposal.shop_confirmed',
  PROPOSAL_DECLINED: 'proposal.declined',
} as const;
export type Topic = (typeof TOPICS)[keyof typeof TOPICS];
export const ALL_TOPICS: Topic[] = Object.values(TOPICS);

/** Lifecycle events are partitioned by job id; pipeline events by JSR id. */
export const eventEnvelopeSchema = z.object({
  event_id: z.string().uuid(),
  event_type: z.string().min(1),
  schema_version: z.number().int().positive(),
  correlation_id: z.string().uuid(),
  occurred_at: z.string().datetime(),
  partition_key: z.string().min(1),
  payload: z.record(z.unknown()),
});
export type EventEnvelope<T = Record<string, unknown>> = Omit<z.infer<typeof eventEnvelopeSchema>, 'payload'> & { payload: T };

/** Stable error envelope returned by every API endpoint. */
export interface ErrorEnvelope {
  error: { code: string; message: string; request_id: string; details?: unknown };
}

export interface Paginated<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
