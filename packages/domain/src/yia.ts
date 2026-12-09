import { MAX_MULTIPLIER, MIN_MULTIPLIER, formatMultiplier } from './pricing.js';

/**
 * Yield Intelligence Agent maths (source 2.4.1).
 *
 * ASSUMPTION (documented): the source formula adds the three raw signals and lists
 * "weight: 0.40 / 0.35 / 0.25" only in comments. The implementation brief asks for the weighted
 * interpretation: clamp(1 + 0.40*utilization + 0.35*proximity + 0.25*demand, 0.80, 1.25).
 */

export const YIA_WEIGHTS = { utilization: 0.4, proximity: 0.35, demand: 0.25 } as const;

export interface YiaConfig {
  minMultiplier: number;
  maxMultiplier: number;
  demandThresholdLow: number;
  demandThresholdHigh: number;
}

export const DEFAULT_YIA_CONFIG: YiaConfig = {
  minMultiplier: MIN_MULTIPLIER,
  maxMultiplier: MAX_MULTIPLIER,
  demandThresholdLow: 3,
  demandThresholdHigh: 5,
};

export function utilizationSignal(u: number): number {
  if (!(u >= 0 && u <= 1)) throw new RangeError(`utilization must be within [0,1], got ${u}`);
  if (u < 0.4) return -(0.15 * (0.4 - u)) / 0.4;
  if (u <= 0.8) return 0;
  return (0.2 * (u - 0.8)) / 0.2;
}

export function proximitySignal(hoursUntilStart: number): number {
  if (hoursUntilStart < 4) return -0.1;
  if (hoursUntilStart <= 24) return -0.05;
  return 0;
}

/** count = JSRs in the same category and ZIP during the demand window (default last 2h). */
export function demandSignal(count: number, cfg: YiaConfig = DEFAULT_YIA_CONFIG): number {
  // The source lists ">=3 -> +0.10; >=5 -> +0.15"; the higher threshold must be tested first.
  if (count >= cfg.demandThresholdHigh) return 0.15;
  if (count >= cfg.demandThresholdLow) return 0.1;
  return 0;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export interface YiaRecommendation {
  /** 3-decimal string, safe for NUMERIC(4,3) and for exact money arithmetic */
  multiplier: string;
  unclamped: number;
  clamped: boolean;
  signals: { utilization: number; proximity: number; demand: number };
  inputs: { utilization: number; hoursUntilStart: number; demandCount: number };
  weights: typeof YIA_WEIGHTS;
}

export function computeYiaRecommendation(
  inputs: { utilization: number; hoursUntilStart: number; demandCount: number },
  cfg: YiaConfig = DEFAULT_YIA_CONFIG,
): YiaRecommendation {
  const signals = {
    utilization: utilizationSignal(inputs.utilization),
    proximity: proximitySignal(inputs.hoursUntilStart),
    demand: demandSignal(inputs.demandCount, cfg),
  };
  const unclamped =
    1 +
    YIA_WEIGHTS.utilization * signals.utilization +
    YIA_WEIGHTS.proximity * signals.proximity +
    YIA_WEIGHTS.demand * signals.demand;
  const value = clamp(unclamped, cfg.minMultiplier, cfg.maxMultiplier);
  return {
    multiplier: formatMultiplier(value),
    unclamped,
    clamped: value !== unclamped,
    signals,
    inputs,
    weights: YIA_WEIGHTS,
  };
}

/** Ops override must stay inside the allowed band (source 2.4.3 b). */
export function isMultiplierAllowed(m: number, cfg: YiaConfig = DEFAULT_YIA_CONFIG): boolean {
  return Number.isFinite(m) && m >= cfg.minMultiplier && m <= cfg.maxMultiplier;
}

export const NEUTRAL_MULTIPLIER = '1.000';
