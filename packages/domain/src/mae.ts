import type { Category, Complexity, SuspensionFlag, UrgencyTier } from './enums.js';
import type { AvailableSlot } from './availability.js';
import { rawPriceCents } from './pricing.js';

/**
 * Matching & Allocation Engine: pure, stateless scoring (source 2.3). It performs no I/O.
 * Distance (PostGIS) and slot resolution are supplied by the caller as immutable inputs.
 */

export interface MaeWeights {
  price: number;
  performance: number;
  availability: number;
  distance: number;
}
export const DEFAULT_MAE_WEIGHTS: MaeWeights = { price: 0.35, performance: 0.3, availability: 0.2, distance: 0.15 };
export const DEFAULT_TIE_THRESHOLD = 0.02;
export const COLD_START_JOBS = 5;
export const COLD_START_FLOOR = 0.65;
export const MAX_CANDIDATES = 3;

export type SubTypeConfig = { accept_all: true } | Partial<Record<Category, string[]>>;

export interface MaeShopInput {
  shopId: string;
  active: boolean;
  suspensionFlags: SuspensionFlag[] | string[];
  serviceCategories: Category[];
  serviceSubTypes: SubTypeConfig;
  serviceRadiusKm: number;
  baseRateCentsPerHr: number;
  minimumJobValueCents: number;
  maximumJobValueCents: number;
  preferredUrgencyTiers: UrgencyTier[];
  performanceScore: number; // 0..10
  jobsCompleted: number;
  createdAt: Date;
  /** metres from shop base to the job location, computed by PostGIS */
  distanceM: number;
  /** resolved slot for the JSR's urgency tier, or null when none exists */
  slot: AvailableSlot | null;
}

export interface MaeJsrInput {
  jsrId: string;
  category: Category;
  subType: string;
  urgencyTier: UrgencyTier;
  complexity: Complexity;
  estimatedValueCents: number;
  /** hard requirements the customer gave their agent (optional) */
  preferences?: { minPerformanceScore?: number; minJobsCompleted?: number };
}

/** Hard filters, in the mandated evaluation order. */
export const FILTERS = [
  'ACTIVE_UNSUSPENDED',
  'CATEGORY',
  'SUB_TYPE',
  'RADIUS',
  'URGENCY',
  'AVAILABILITY',
  'JOB_VALUE',
  'CUSTOMER_PREFERENCE',
] as const;
export type FilterName = (typeof FILTERS)[number];

export function subTypeMatches(cfg: SubTypeConfig, category: Category, subType: string): boolean {
  if ('accept_all' in cfg && cfg.accept_all === true) return true;
  return ((cfg as Partial<Record<Category, string[]>>)[category] ?? []).includes(subType);
}

export function firstFailedFilter(shop: MaeShopInput, jsr: MaeJsrInput): FilterName | null {
  if (!shop.active || shop.suspensionFlags.length > 0) return 'ACTIVE_UNSUSPENDED';
  if (!shop.serviceCategories.includes(jsr.category)) return 'CATEGORY';
  if (!subTypeMatches(shop.serviceSubTypes, jsr.category, jsr.subType)) return 'SUB_TYPE';
  if (!(shop.distanceM <= shop.serviceRadiusKm * 1000)) return 'RADIUS';
  if (!shop.preferredUrgencyTiers.includes(jsr.urgencyTier)) return 'URGENCY';
  if (shop.slot === null) return 'AVAILABILITY';
  if (!(shop.minimumJobValueCents <= jsr.estimatedValueCents && jsr.estimatedValueCents <= shop.maximumJobValueCents)) {
    return 'JOB_VALUE';
  }
  // The customer's own requirements come last, so the analysis shows how many otherwise suitable
  // shops they ruled out.
  const p = jsr.preferences;
  if (p?.minPerformanceScore !== undefined && shop.performanceScore < p.minPerformanceScore) return 'CUSTOMER_PREFERENCE';
  if (p?.minJobsCompleted !== undefined && shop.jobsCompleted < p.minJobsCompleted) return 'CUSTOMER_PREFERENCE';
  return null;
}

export interface MaeCandidate {
  shopId: string;
  rank: number;
  compositeScore: number;
  priceScore: number;
  performanceScore: number;
  availabilityScore: number;
  distanceScore: number;
  rawPriceCents: number;
  distanceM: number;
  slot: AvailableSlot;
  jobsCompleted: number;
  tieGroup: number | null;
}

export interface ConstraintAnalysis {
  /** how many shops each filter removed, in evaluation order */
  eliminatedBy: Record<FilterName, number>;
  /** shops skipped because a proposal to them was already attempted for this JSR */
  alreadyAttempted: number;
  /** the filter that removed the last remaining shops (null when the pool was empty) */
  decisiveFilter: FilterName | null;
  /** constraints a customer may relax; credentials and safety filters are never offered */
  relaxableOptions: ('TIME_WINDOW' | 'BUDGET' | 'PREFERENCES')[];
}

export interface MaeResult {
  jsrId: string;
  shopsInPool: number;
  shopsFiltered: number; // count passing all hard filters
  noMatch: boolean;
  constraintAnalysis: ConstraintAnalysis;
  scoringWeights: MaeWeights;
  tieThreshold: number;
  /** top candidates, at most 3; 1–2 allowed (partial match) */
  candidates: MaeCandidate[];
  /** every eligible shop in final order (for the immutable audit row) */
  ranking: MaeCandidate[];
  ties: { anchorScore: number; shopIds: string[] }[];
}

const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;

export function validateWeights(w: MaeWeights): void {
  const vals = [w.price, w.performance, w.availability, w.distance];
  if (vals.some((v) => !Number.isFinite(v) || v < 0)) throw new RangeError('MAE weights must be non-negative numbers');
  if (Math.abs(vals.reduce((a, b) => a + b, 0) - 1) > 1e-9) throw new RangeError('MAE weights must sum to 1');
}

export function runMatching(
  jsr: MaeJsrInput,
  pool: MaeShopInput[],
  opts: { weights?: MaeWeights; tieThreshold?: number; excludeShopIds?: Iterable<string> } = {},
): MaeResult {
  const weights = opts.weights ?? DEFAULT_MAE_WEIGHTS;
  validateWeights(weights);
  const tieThreshold = opts.tieThreshold ?? DEFAULT_TIE_THRESHOLD;
  const excluded = new Set(opts.excludeShopIds ?? []);

  const eliminatedBy = Object.fromEntries(FILTERS.map((f) => [f, 0])) as Record<FilterName, number>;
  let alreadyAttempted = 0;
  const eligible: MaeShopInput[] = [];
  for (const shop of pool) {
    const failed = firstFailedFilter(shop, jsr);
    if (failed) {
      eliminatedBy[failed] += 1;
    } else if (excluded.has(shop.shopId)) {
      alreadyAttempted += 1;
    } else {
      eligible.push(shop);
    }
  }

  const prices = eligible.map((s) => rawPriceCents(s.baseRateCentsPerHr, jsr.complexity));
  const maxP = Math.max(...prices);
  const minP = Math.min(...prices);

  const scored = eligible.map((s, i): MaeCandidate => {
    const price = prices[i]!;
    const priceScore = maxP === minP ? 0.5 : (maxP - price) / (maxP - minP);
    const perfRaw = s.performanceScore / 10;
    const performanceScore = s.jobsCompleted < COLD_START_JOBS ? Math.max(perfRaw, COLD_START_FLOOR) : perfRaw;
    const availabilityScore = s.slot!.proximityScore;
    const distanceScore = Math.max(0, 1 - s.distanceM / (s.serviceRadiusKm * 1000));
    const composite =
      weights.price * priceScore +
      weights.performance * performanceScore +
      weights.availability * availabilityScore +
      weights.distance * distanceScore;
    return {
      shopId: s.shopId,
      rank: 0,
      compositeScore: round4(composite),
      priceScore: round4(priceScore),
      performanceScore: round4(performanceScore),
      availabilityScore: round4(availabilityScore),
      distanceScore: round4(distanceScore),
      rawPriceCents: price,
      distanceM: Math.round(s.distanceM),
      slot: s.slot!,
      jobsCompleted: s.jobsCompleted,
      tieGroup: null,
    };
  });

  const createdAt = new Map(eligible.map((s) => [s.shopId, s.createdAt.getTime()]));
  const byUuid = (a: MaeCandidate, b: MaeCandidate): number => (a.shopId < b.shopId ? -1 : a.shopId > b.shopId ? 1 : 0);
  // Strict total order for the initial sort so the outcome never depends on input order.
  const remaining = [...scored].sort((a, b) => b.compositeScore - a.compositeScore || byUuid(a, b));

  /**
   * Tie handling. "Differ by < 0.02" is not transitive (A~B, B~C, but not A~C), so it cannot be
   * used as a sort comparator. Instead groups are anchored to the leading score: take the highest
   * remaining score, collect everything within the threshold OF THAT ANCHOR, order the group by the
   * tie-break keys, emit it, repeat.
   */
  const ranking: MaeCandidate[] = [];
  const ties: MaeResult['ties'] = [];
  let groupNo = 0;
  while (remaining.length > 0) {
    const anchor = remaining[0]!.compositeScore;
    const group: MaeCandidate[] = [];
    while (remaining.length > 0 && round4(anchor - remaining[0]!.compositeScore) < tieThreshold) {
      group.push(remaining.shift()!);
    }
    if (group.length > 1) {
      groupNo += 1;
      group.sort(
        (a, b) =>
          b.jobsCompleted - a.jobsCompleted ||
          a.distanceM - b.distanceM ||
          createdAt.get(a.shopId)! - createdAt.get(b.shopId)! ||
          byUuid(a, b),
      );
      for (const c of group) c.tieGroup = groupNo;
      ties.push({ anchorScore: anchor, shopIds: group.map((c) => c.shopId) });
    }
    ranking.push(...group);
  }
  ranking.forEach((c, i) => (c.rank = i + 1));

  let decisiveFilter: FilterName | null = null;
  if (eligible.length === 0) {
    for (const f of FILTERS) if (eliminatedBy[f] > 0) decisiveFilter = f;
  }
  const relaxableOptions: ConstraintAnalysis['relaxableOptions'] = [];
  if (eliminatedBy.AVAILABILITY > 0 || eliminatedBy.URGENCY > 0) relaxableOptions.push('TIME_WINDOW');
  if (eliminatedBy.JOB_VALUE > 0) relaxableOptions.push('BUDGET');
  if (eliminatedBy.CUSTOMER_PREFERENCE > 0) relaxableOptions.push('PREFERENCES');

  return {
    jsrId: jsr.jsrId,
    shopsInPool: pool.length,
    shopsFiltered: eligible.length,
    noMatch: eligible.length === 0,
    constraintAnalysis: { eliminatedBy, alreadyAttempted, decisiveFilter, relaxableOptions },
    scoringWeights: weights,
    tieThreshold,
    candidates: ranking.slice(0, MAX_CANDIDATES),
    ranking,
    ties,
  };
}
