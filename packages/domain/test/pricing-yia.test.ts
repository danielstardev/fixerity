import { describe, expect, it } from 'vitest';
import {
  adjustedBasePriceCents,
  computePriceBreakdown,
  computeYiaRecommendation,
  demandSignal,
  exceedsPlatformCap,
  isMultiplierAllowed,
  platformFeeCents,
  priceCeilingCents,
  proximitySignal,
  rawPriceCents,
  toScaled,
  utilizationSignal,
} from '../src/index.js';

describe('pricing (integer cents, exact decimal arithmetic)', () => {
  it('complexity hours LOW=1.5, MEDIUM=3, HIGH=5', () => {
    expect(rawPriceCents(10000, 'LOW')).toBe(15000);
    expect(rawPriceCents(10000, 'MEDIUM')).toBe(30000);
    expect(rawPriceCents(10000, 'HIGH')).toBe(50000);
  });

  it('adjusted base = round(rate * hours * multiplier), half-up', () => {
    expect(adjustedBasePriceCents(9500, 'LOW', '1.000')).toBe(14250);
    expect(adjustedBasePriceCents(9999, 'LOW', '0.915')).toBe(13724); // 13723.6275
    expect(adjustedBasePriceCents(3333, 'LOW', '1.000')).toBe(5000); // 4999.5 rounds up
    expect(adjustedBasePriceCents(11111, 'MEDIUM', '1.250')).toBe(41666); // 41666.25
  });

  it('fee 10%, total, shop net and ceiling 115%', () => {
    const p = computePriceBreakdown({ baseRateCentsPerHr: 9500, complexity: 'LOW', multiplier: '1.000' });
    expect(p).toEqual({
      basePriceCents: 14250,
      platformFeeCents: 1425,
      customerPriceCents: 15675,
      shopNetCents: 14250,
      priceCeilingCents: 18026, // 18026.25
      yiaMultiplier: '1.000',
    });
    expect(p.customerPriceCents).toBe(p.basePriceCents + p.platformFeeCents);
  });

  it('avoids binary floating point errors', () => {
    expect(platformFeeCents(1005)).toBe(101); // 100.5 -> 101 (1005*0.1 = 100.50000000000001 in floats)
    expect(priceCeilingCents(1010)).toBe(1162); // 1161.5 -> 1162
    expect(priceCeilingCents(30)).toBe(35); // 34.5; float 30*1.15 = 34.49999999999999
  });

  it('rejects invalid price configuration', () => {
    expect(() => adjustedBasePriceCents(-1, 'LOW', '1')).toThrow(RangeError);
    expect(() => adjustedBasePriceCents(100.5, 'LOW', '1')).toThrow(RangeError);
    expect(() => computePriceBreakdown({ baseRateCentsPerHr: 100, complexity: 'LOW', multiplier: '1.30' })).toThrow(RangeError);
    expect(() => computePriceBreakdown({ baseRateCentsPerHr: 100, complexity: 'LOW', multiplier: '0.79' })).toThrow(RangeError);
    expect(() => toScaled('abc', 3)).toThrow(RangeError);
    expect(() => toScaled('1.0005', 3)).toThrow(RangeError);
  });

  it('platform cap applies conservatively to the customer total', () => {
    expect(exceedsPlatformCap({ customerPriceCents: 250000 })).toBe(false);
    expect(exceedsPlatformCap({ customerPriceCents: 250001 })).toBe(true);
  });
});

describe('YIA signals and multiplier', () => {
  it('utilization signal', () => {
    expect(utilizationSignal(0)).toBeCloseTo(-0.15, 10);
    expect(utilizationSignal(0.2)).toBeCloseTo(-0.075, 10);
    expect(utilizationSignal(0.4)).toBe(0);
    expect(utilizationSignal(0.8)).toBe(0);
    expect(utilizationSignal(0.9)).toBeCloseTo(0.1, 10);
    expect(utilizationSignal(1)).toBeCloseTo(0.2, 10);
    expect(() => utilizationSignal(1.2)).toThrow(RangeError);
  });

  it('proximity signal boundaries', () => {
    expect(proximitySignal(3.99)).toBe(-0.1);
    expect(proximitySignal(4)).toBe(-0.05);
    expect(proximitySignal(24)).toBe(-0.05);
    expect(proximitySignal(24.01)).toBe(0);
  });

  it('demand signal tests the higher threshold first', () => {
    expect(demandSignal(2)).toBe(0);
    expect(demandSignal(3)).toBe(0.1);
    expect(demandSignal(4)).toBe(0.1);
    expect(demandSignal(5)).toBe(0.15);
  });

  it('weighted multiplier: 1 + .40u + .35p + .25d', () => {
    const neutral = computeYiaRecommendation({ utilization: 0.5, hoursUntilStart: 30, demandCount: 0 });
    expect(neutral.multiplier).toBe('1.000');
    const low = computeYiaRecommendation({ utilization: 0, hoursUntilStart: 2, demandCount: 0 });
    expect(low.unclamped).toBeCloseTo(1 - 0.06 - 0.035, 10);
    expect(low.multiplier).toBe('0.905');
    const high = computeYiaRecommendation({ utilization: 1, hoursUntilStart: 48, demandCount: 6 });
    expect(high.multiplier).toBe('1.118'); // 1 + .08 + .0375 = 1.1175
    expect(high.clamped).toBe(false);
  });

  it('clamps to [0.80, 1.25]', () => {
    const cfg = { minMultiplier: 0.95, maxMultiplier: 1.05, demandThresholdLow: 3, demandThresholdHigh: 5 };
    expect(computeYiaRecommendation({ utilization: 0, hoursUntilStart: 1, demandCount: 0 }, cfg)).toMatchObject({ multiplier: '0.950', clamped: true });
    expect(computeYiaRecommendation({ utilization: 1, hoursUntilStart: 48, demandCount: 9 }, cfg)).toMatchObject({ multiplier: '1.050', clamped: true });
    expect(isMultiplierAllowed(0.8)).toBe(true);
    expect(isMultiplierAllowed(1.25)).toBe(true);
    expect(isMultiplierAllowed(1.26)).toBe(false);
    expect(isMultiplierAllowed(0.79)).toBe(false);
    expect(isMultiplierAllowed(Number.NaN)).toBe(false);
  });
});
