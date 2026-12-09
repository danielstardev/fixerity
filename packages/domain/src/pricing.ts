import type { Complexity } from './enums.js';

/**
 * Money rules: every amount is an integer number of cents. Fractional factors (hours, multiplier,
 * fee rate, ceiling multiplier) are converted to scaled integers and combined with BigInt so no
 * binary floating point touches a monetary value. Rounding is half-up (amounts are non-negative).
 */

export const PLATFORM_CAP_CENTS = 250_000; // $2,500 MVP cap (source 2.2.1)
export const DEFAULT_FEE_RATE = '0.10';
export const DEFAULT_CEILING_MULTIPLIER = '1.15';
export const MIN_MULTIPLIER = 0.8;
export const MAX_MULTIPLIER = 1.25;

const HOURS: Record<Complexity, string> = { LOW: '1.5', MEDIUM: '3.0', HIGH: '5.0' };

export function complexityToHours(c: Complexity): number {
  return Number(HOURS[c]);
}

/** Parse a non-negative decimal (string or number) into an integer scaled by 10^scale, exactly. */
export function toScaled(value: string | number, scale: number): bigint {
  const s = typeof value === 'number' ? value.toFixed(scale) : value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new RangeError(`not a non-negative decimal: ${value}`);
  const [intPart, fracRaw = ''] = s.split('.') as [string, string?];
  if (fracRaw.length > scale && /[1-9]/.test(fracRaw.slice(scale))) {
    throw new RangeError(`too many decimal places (max ${scale}): ${value}`);
  }
  const frac = fracRaw.slice(0, scale).padEnd(scale, '0');
  return BigInt(intPart + frac);
}

function divRoundHalfUp(n: bigint, d: bigint): bigint {
  return (n * 2n + d) / (d * 2n);
}

function assertCents(n: number, name: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${name} must be a non-negative integer of cents`);
}

/** Raw pre-YIA price used by the MAE: base rate x estimated hours. */
export function rawPriceCents(baseRateCentsPerHr: number, complexity: Complexity): number {
  return adjustedBasePriceCents(baseRateCentsPerHr, complexity, '1.000');
}

/** adjusted_price_cents = round(rate * hours * multiplier)  (source 2.4.2) */
export function adjustedBasePriceCents(
  baseRateCentsPerHr: number,
  complexity: Complexity,
  multiplier: string | number,
): number {
  assertCents(baseRateCentsPerHr, 'baseRateCentsPerHr');
  const hours = toScaled(HOURS[complexity], 1); // tenths of an hour
  const mult = toScaled(multiplier, 3); // thousandths
  return Number(divRoundHalfUp(BigInt(baseRateCentsPerHr) * hours * mult, 10_000n));
}

export interface PriceBreakdown {
  basePriceCents: number;
  platformFeeCents: number;
  customerPriceCents: number;
  shopNetCents: number;
  priceCeilingCents: number;
  yiaMultiplier: string; // 3 decimals, NUMERIC(4,3)
}

/** round(customer_price * 1.15) — the same expression the DB CHECK constraint enforces. */
export function priceCeilingCents(customerPriceCents: number, ceilingMultiplier = DEFAULT_CEILING_MULTIPLIER): number {
  assertCents(customerPriceCents, 'customerPriceCents');
  return Number(divRoundHalfUp(BigInt(customerPriceCents) * toScaled(ceilingMultiplier, 4), 10_000n));
}

export function platformFeeCents(basePriceCents: number, feeRate = DEFAULT_FEE_RATE): number {
  assertCents(basePriceCents, 'basePriceCents');
  return Number(divRoundHalfUp(BigInt(basePriceCents) * toScaled(feeRate, 4), 10_000n));
}

export function formatMultiplier(m: string | number): string {
  const scaled = toScaled(typeof m === 'number' ? m.toFixed(3) : m, 3);
  const s = scaled.toString().padStart(4, '0');
  return `${s.slice(0, -3)}.${s.slice(-3)}`;
}

export function computePriceBreakdown(input: {
  baseRateCentsPerHr: number;
  complexity: Complexity;
  multiplier: string | number;
  feeRate?: string;
  ceilingMultiplier?: string;
}): PriceBreakdown {
  const m = Number(input.multiplier);
  if (!(m >= MIN_MULTIPLIER && m <= MAX_MULTIPLIER)) {
    throw new RangeError(`multiplier ${input.multiplier} outside [${MIN_MULTIPLIER}, ${MAX_MULTIPLIER}]`);
  }
  const base = adjustedBasePriceCents(input.baseRateCentsPerHr, input.complexity, input.multiplier);
  const fee = platformFeeCents(base, input.feeRate);
  const total = base + fee;
  return {
    basePriceCents: base,
    platformFeeCents: fee,
    customerPriceCents: total,
    shopNetCents: base,
    priceCeilingCents: priceCeilingCents(total, input.ceilingMultiplier),
    yiaMultiplier: formatMultiplier(input.multiplier),
  };
}

/**
 * Open product decision (documented in docs/implementation-status.md): the source does not say
 * whether the $2,500 cap applies to the base price or the customer total. Default is the
 * conservative reading: the customer total must fit under the cap.
 */
export function exceedsPlatformCap(p: Pick<PriceBreakdown, 'customerPriceCents'>, capCents = PLATFORM_CAP_CENTS): boolean {
  return p.customerPriceCents > capCents;
}
