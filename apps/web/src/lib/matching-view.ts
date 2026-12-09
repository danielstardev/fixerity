/**
 * What the customer dashboard's "Live matching" panel shows, worked out from one request as the API reports it.
 * Pure display state: no stage is ever advanced by a timer and nothing here is an API field. If the server
 * says a request is queued, the panel says queued; a shop appears only when the matching run returned it.
 */

/** The subset of a request (IntentDetail) this needs; kept structural so it can be tested without the API types. */
export interface MatchingInput {
  pipeline: { stage: string; message: string };
  matching: { eligible_shops: number; candidates: { available: boolean }[] } | null;
  proposals: unknown[];
  job: unknown | null;
  current_proposal_id: string | null;
  clarification?: unknown | null;
  /** the agents' conversations for the current matching result */
  talks?: { status: string }[];
  can_retry: boolean;
  updated_at: string;
  server_time: string;
}

export const STEP_LABELS = ['Request', 'Contact', 'Qualify', 'Compare', 'Approve', 'Book'] as const;
export type StepState = 'done' | 'now' | 'todo' | 'stuck';

/**
 * Which kind of work is going on, which decides the motion:
 * - queued: accepted, matching has not started (indeterminate bar, no contact shown)
 * - preparing: the request itself is being checked
 * - needs-details: the agent is waiting for the customer (no busy motion)
 * - contacting: the matching run is under way (lines flow to one honest waiting row)
 * - pricing: matches are in, the proposal is being prepared (shimmer on the result area)
 * - approval: a proposal waits for the customer (calm, no busy motion)
 * - booking: the customer approved; the pro's confirmation / payment hold / reservation is in progress
 * - booked: the job exists
 * - stuck: no match, candidates used up or payment failed (motion stops, a next step is offered)
 * - closed: cancelled
 */
export type Phase = 'queued' | 'preparing' | 'needs-details' | 'contacting' | 'pricing' | 'approval' | 'booking' | 'booked' | 'stuck' | 'closed';

export interface MatchingView {
  phase: Phase;
  /** real pending work is going on (drives every looping animation) */
  busy: boolean;
  steps: { label: (typeof STEP_LABELS)[number]; state: StepState }[];
  chip: string;
  /** the request has sat in the queue far longer than a search normally takes to start */
  stale: boolean;
  /** the customer's agent is still talking with at least one shop's agent (the proposal follows) */
  talking: boolean;
}

const CHIP: Record<string, string> = {
  CLARIFYING: 'Needs details',
  NEEDS_REVIEW: 'Being checked',
  QUEUED_FOR_MATCHING: 'Search starting',
  MATCHING: 'Contacting shop agents',
  MATCHING_TIMEOUT: 'Searching again',
  NO_MATCH: 'No match yet',
  AWAITING_PRICING: 'Preparing your proposal',
  PROPOSAL_PENDING: 'Needs your approval',
  AWAITING_SHOP: 'Waiting for the pro',
  ACTIVATING: 'Confirming booking',
  CANDIDATES_EXHAUSTED: 'Needs a change',
  PAYMENT_FAILED: 'Payment needed',
  REMATCH_OFFERED: 'Rematch offered',
  ACTIVATED: 'Booked',
  CANCELLED: 'Cancelled',
};

const PHASE: Record<string, Phase> = {
  CLARIFYING: 'needs-details',
  NEEDS_REVIEW: 'preparing',
  QUEUED_FOR_MATCHING: 'queued',
  MATCHING: 'contacting',
  MATCHING_TIMEOUT: 'contacting',
  NO_MATCH: 'stuck',
  AWAITING_PRICING: 'pricing',
  PROPOSAL_PENDING: 'approval',
  AWAITING_SHOP: 'booking',
  ACTIVATING: 'booking',
  CANDIDATES_EXHAUSTED: 'stuck',
  PAYMENT_FAILED: 'stuck',
  REMATCH_OFFERED: 'approval',
  ACTIVATED: 'booked',
  CANCELLED: 'closed',
};

/** A queued request older than this is called out as "still waiting" (the search normally starts within seconds). */
export const QUEUE_STALE_MS = 60_000;

export function matchingView(j: MatchingInput): MatchingView {
  const stage = j.pipeline.stage;
  const phase: Phase = j.job !== null ? 'booked' : (PHASE[stage] ?? 'preparing');
  const found = j.matching?.candidates.some((c) => c.available) ?? false;
  const done = [
    !['CLARIFYING', 'NEEDS_REVIEW'].includes(stage), // Request: requirements are complete and accepted
    j.matching !== null, // Contact: a matching run has come back
    found, // Qualify: at least one pro qualified and is available
    j.proposals.length > 0, // Compare: a priced proposal exists
    phase === 'booking' || phase === 'booked', // Approve: the customer confirmed one
    phase === 'booked', // Book: the job exists
  ];
  const now = done.findIndex((d) => !d);
  const halted = phase === 'stuck' || phase === 'closed';
  const steps = STEP_LABELS.map((label, i) => ({ label, state: (done[i] ? 'done' : i === now ? (halted ? 'stuck' : 'now') : 'todo') as StepState }));
  const age = Date.parse(j.server_time) - Date.parse(j.updated_at);
  // only while the proposal is still being prepared: an open conversation of a request that has moved on is not "talking"
  const talking = phase === 'pricing' && (j.talks ?? []).some((t) => t.status === 'OPEN');
  return {
    phase,
    busy: phase === 'queued' || phase === 'preparing' || phase === 'contacting' || phase === 'pricing' || phase === 'booking',
    steps,
    chip: talking ? 'Agents are talking' : (CHIP[stage] ?? stage),
    talking,
    stale: phase === 'queued' && Number.isFinite(age) && age > QUEUE_STALE_MS,
  };
}
