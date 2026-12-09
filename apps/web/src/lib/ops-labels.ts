/** Plain-language names for the codes Operations staff see. Unknown codes fall back to a readable form of the code. */
const readable = (code: string): string => {
  const s = code.toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const QUEUE: Record<string, string> = {
  JSR_NEEDS_REVIEW: 'Request needs classifying',
  PRICING_APPROVAL: 'Price needs approval',
  NO_MATCH: 'No shop found for a request',
  MATCHING_FAILED: 'Matching failed',
  INVOICE_CEILING_BREACH: 'Invoice above the agreed ceiling',
  DISPUTE: 'Customer dispute',
  NO_SHOW: 'Shop did not arrive',
  SCOPE_CREEP: 'Job ran far over its estimate',
  SHOP_ACTIVATION: 'Shop waiting for activation',
  PERFORMANCE_REVIEW: 'Shop performance review',
  PAYMENT_ISSUE: 'Payment problem',
};
const REQUEST: Record<string, string> = {
  CLARIFYING: 'Waiting for the customer’s answer',
  NEEDS_REVIEW: 'Waiting for staff to classify',
  QUEUED_FOR_MATCHING: 'Waiting for matching',
  MATCHING: 'Matching in progress',
  NO_MATCH: 'No shop found',
  MATCHING_TIMEOUT: 'Matching is being retried',
  CANDIDATES_EXHAUSTED: 'No shop left to offer',
  ACTIVATING: 'Placing the card hold',
  AGENT_TALKS: 'Agents are talking',
  AWAITING_PRICING: 'Waiting for a price',
  PROPOSAL_PENDING: 'Proposal with the customer',
  AWAITING_SHOP: 'Waiting for the shop to confirm',
  PAYMENT_FAILED: 'Card hold failed',
  REMATCH_OFFERED: 'Another shop offered',
  ACTIVATED: 'Booked',
  CANCELLED: 'Cancelled',
  REJECTED: 'Rejected by staff',
};
const PROPOSAL: Record<string, string> = {
  PENDING: 'Waiting for the customer',
  CUSTOMER_CONFIRMED: 'Waiting for the shop',
  SHOP_CONFIRMED: 'Both confirmed, placing the hold',
  ACTIVATED: 'Booked',
  DECLINED: 'Declined',
  EXPIRED: 'Expired',
  VOIDED: 'Withdrawn',
  SUPERSEDED: 'Replaced',
};
const JOB: Record<string, string> = {
  ACTIVATED: 'Booked, not started',
  ACKNOWLEDGED: 'Shop acknowledged',
  IN_PROGRESS: 'Work in progress',
  COMPLETED: 'Work done, waiting for rating',
  RATED: 'Rated, waiting to settle',
  AUTO_RATED: 'Not rated, waiting to settle',
  DISPUTED: 'In dispute',
  SETTLED: 'Paid out',
  REFUNDED: 'Refunded',
  NO_SHOW: 'Shop did not arrive',
  CANCELLED: 'Cancelled',
};
const PAYMENT: Record<string, string> = {
  AUTH_PENDING: 'Placing the card hold',
  REQUIRES_ACTION: 'Waiting for card check',
  AUTHORIZED: 'Card hold placed',
  CAPTURE_PENDING: 'Charge in progress',
  CAPTURED: 'Charged',
  VOIDED: 'Hold released',
  REFUNDED: 'Refunded',
  PARTIALLY_REFUNDED: 'Partly refunded',
  FAILED: 'Failed',
  AUTH_EXPIRED: 'Hold expired',
};
const pick = (m: Record<string, string>) => (code: string): string => m[code] ?? readable(code);

export const queueLabel = pick(QUEUE);
export const requestLabel = pick(REQUEST);
export const proposalLabel = pick(PROPOSAL);
export const jobLabel = pick(JOB);
export const paymentLabel = pick(PAYMENT);

/** Where staff go to act on an open queue item. */
export function queueHref(item: { type: string; subject_type: string; subject_id: string }): string {
  if (item.type === 'DISPUTE') return `/ops/disputes/${item.subject_id}`;
  if (item.type === 'PRICING_APPROVAL') return '/ops/pricing';
  if (item.subject_type === 'shop') return `/ops/shops/${item.subject_id}`;
  return `/ops/queue?type=${item.type}`;
}

/** "3 h 20 min", "2 days" and so on, for a positive number of milliseconds. */
export function span(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 && h < 6 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}
