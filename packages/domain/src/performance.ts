/** Trust & Monitoring Agent scoring (source 2.6.2 / 2.6.3). */

export const EWMA_ALPHA = 0.85;
export const INITIAL_PERFORMANCE_SCORE = 6.5;

export function ratingComponent(rating: number): number {
  if (!(rating >= 1 && rating <= 5)) throw new RangeError('rating must be within 1..5');
  return rating / 5;
}

/** mins_late < 30 -> 1.0; < 60 -> 0.5; else 0. Early arrival counts as 0 minutes late. */
export function arrivalComponent(arrivedAt: Date, windowStart: Date): number {
  const minsLate = Math.max(0, (arrivedAt.getTime() - windowStart.getTime()) / 60_000);
  if (minsLate < 30) return 1;
  if (minsLate < 60) return 0.5;
  return 0;
}

export function completionComponent(hasDispute: boolean): number {
  return hasDispute ? 0 : 1;
}

/**
 * DECISION (documented): the source compares "invoice" with base_price and ceiling without saying
 * whether invoice totals include the platform fee. The invoice is treated as the customer-facing
 * total, so it is compared with the customer-facing price (base + fee) and the customer-facing
 * ceiling — one consistent basis everywhere (scoring, ceiling breach, capture).
 */
export function invoiceComponent(invoiceCents: number, customerPriceCents: number, ceilingCents: number): number {
  if (invoiceCents <= customerPriceCents) return 1;
  if (invoiceCents <= ceilingCents) return 0.5;
  return 0;
}

export interface JobScoreInputs {
  rating: number; // 1..5, or 3.5 for AUTO_RATED
  arrivedAt: Date;
  windowStart: Date;
  hasDispute: boolean;
  invoiceCents: number;
  customerPriceCents: number;
  ceilingCents: number;
}

export interface JobScoreBreakdown {
  rating: number;
  arrival: number;
  completion: number;
  invoice: number;
  jobScore: number; // 0..10, 2 decimals
}

export function computeJobScore(i: JobScoreInputs): JobScoreBreakdown {
  const rating = ratingComponent(i.rating);
  const arrival = arrivalComponent(i.arrivedAt, i.windowStart);
  const completion = completionComponent(i.hasDispute);
  const invoice = invoiceComponent(i.invoiceCents, i.customerPriceCents, i.ceilingCents);
  // Integer hundredths: 10 * (.40*r/5 + .25*a + .20*c + .15*i) == (80*r + 250*a + 200*c + 150*i) / 100
  const jobScore = Math.round(80 * i.rating + 250 * arrival + 200 * completion + 150 * invoice) / 100;
  return { rating, arrival, completion, invoice, jobScore };
}

/** new = alpha * old + (1 - alpha) * job_score, stored as NUMERIC(4,2). */
export function ewmaUpdate(oldScore: number, jobScore: number, alpha = EWMA_ALPHA): number {
  // Scores carry 2 decimals; work in integer hundredths so 6.905 rounds to 6.91, not 6.90.
  const a = Math.round(alpha * 100);
  const sum = a * Math.round(oldScore * 100) + (100 - a) * Math.round(jobScore * 100); // exact integer, scale 10^4
  return Math.floor((sum + 50) / 100) / 100;
}

/** Scope creep: actual duration > 3x the estimated hours. */
export function isScopeCreep(startedAt: Date, completedAt: Date, estimatedHours: number): boolean {
  return (completedAt.getTime() - startedAt.getTime()) / 3_600_000 > 3 * estimatedHours;
}

/** Performance spiral: the 3 most recent job scores are all < 4.0. `scores` is newest-first. */
export function isPerformanceSpiral(scoresNewestFirst: number[]): boolean {
  return scoresNewestFirst.length >= 3 && scoresNewestFirst.slice(0, 3).every((s) => s < 4);
}

/** PERFORMANCE_LOW: shop score < 5.0 after each of the last 2 consecutive jobs. */
export function isPerformanceLow(shopScoresAfterJobNewestFirst: number[]): boolean {
  return shopScoresAfterJobNewestFirst.length >= 2 && shopScoresAfterJobNewestFirst.slice(0, 2).every((s) => s < 5);
}

/** Dispute rate spike: disputes / completed jobs > 10% over the rolling 90 days. */
export function isDisputeRateSpike(disputes90d: number, jobsCompleted90d: number): boolean {
  return jobsCompleted90d > 0 && disputes90d / jobsCompleted90d > 0.1;
}
