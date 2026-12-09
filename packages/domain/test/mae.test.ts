import { describe, expect, it } from 'vitest';
import { runMatching, subTypeMatches, validateWeights, type MaeJsrInput, type MaeShopInput } from '../src/index.js';

const slot = (proximityScore = 1) => ({ start: new Date('2026-11-23T18:00:00Z'), end: new Date('2026-11-23T19:30:00Z'), proximityScore });
const jsr: MaeJsrInput = { jsrId: 'jsr-1', category: 'Plumbing', subType: 'leak_repair', urgencyTier: 'T1', complexity: 'LOW', estimatedValueCents: 18000 };

function shop(id: string, over: Partial<MaeShopInput> = {}): MaeShopInput {
  return {
    shopId: id,
    active: true,
    suspensionFlags: [],
    serviceCategories: ['Plumbing'],
    serviceSubTypes: { accept_all: true },
    serviceRadiusKm: 20,
    baseRateCentsPerHr: 10000,
    minimumJobValueCents: 5000,
    maximumJobValueCents: 250000,
    preferredUrgencyTiers: ['T1', 'T2', 'T3'],
    performanceScore: 8,
    jobsCompleted: 10,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    distanceM: 5000,
    slot: slot(),
    ...over,
  };
}

describe('MAE hard filters', () => {
  it('excludes in the mandated order and reports attrition', () => {
    const pool = [
      shop('ok'),
      shop('inactive', { active: false, serviceCategories: ['HVAC'] }), // fails filter 1 first
      shop('suspended', { suspensionFlags: ['DISPUTE_OPEN'] }),
      shop('wrong-cat', { serviceCategories: ['HVAC'] }),
      shop('wrong-sub', { serviceSubTypes: { Plumbing: ['drain_clog'] } }),
      shop('too-far', { distanceM: 20001 }),
      shop('wrong-tier', { preferredUrgencyTiers: ['T3'] }),
      shop('no-slot', { slot: null }),
      shop('min-too-high', { minimumJobValueCents: 18001 }),
      shop('max-too-low', { maximumJobValueCents: 17999 }),
    ];
    const r = runMatching(jsr, pool);
    expect(r.candidates.map((c) => c.shopId)).toEqual(['ok']);
    expect(r.shopsInPool).toBe(10);
    expect(r.shopsFiltered).toBe(1);
    expect(r.constraintAnalysis.eliminatedBy).toEqual({
      ACTIVE_UNSUSPENDED: 2, CATEGORY: 1, SUB_TYPE: 1, RADIUS: 1, URGENCY: 1, AVAILABILITY: 1, JOB_VALUE: 2, CUSTOMER_PREFERENCE: 0,
    });
  });

  it('radius and job value boundaries are inclusive', () => {
    const r = runMatching(jsr, [shop('edge', { distanceM: 20000, minimumJobValueCents: 18000, maximumJobValueCents: 18000 })]);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.distanceScore).toBe(0);
  });

  it('sub-type allowlist vs accept_all', () => {
    expect(subTypeMatches({ accept_all: true }, 'Plumbing', 'anything')).toBe(true);
    expect(subTypeMatches({ Plumbing: ['leak_repair'] }, 'Plumbing', 'leak_repair')).toBe(true);
    expect(subTypeMatches({ HVAC: ['leak_repair'] }, 'Plumbing', 'leak_repair')).toBe(false);
  });

  it('no match -> noMatch with constraint analysis and relax options', () => {
    const r = runMatching(jsr, [shop('a', { slot: null }), shop('b', { active: false })]);
    expect(r.noMatch).toBe(true);
    expect(r.candidates).toEqual([]);
    expect(r.constraintAnalysis.decisiveFilter).toBe('AVAILABILITY');
    expect(r.constraintAnalysis.relaxableOptions).toEqual(['TIME_WINDOW']);
    expect(runMatching(jsr, []).constraintAnalysis.decisiveFilter).toBeNull();
  });

  it('partial match returns 1-2 candidates; more than 3 eligible returns top 3', () => {
    expect(runMatching(jsr, [shop('a'), shop('b', { baseRateCentsPerHr: 12000 })]).candidates).toHaveLength(2);
    const five = ['a', 'b', 'c', 'd', 'e'].map((id, i) => shop(id, { baseRateCentsPerHr: 9000 + i * 1500 }));
    const r = runMatching(jsr, five);
    expect(r.candidates.map((c) => c.rank)).toEqual([1, 2, 3]);
    expect(r.ranking).toHaveLength(5);
  });

  it('does not re-offer already attempted shops', () => {
    const r = runMatching(jsr, [shop('a'), shop('b', { baseRateCentsPerHr: 12000 })], { excludeShopIds: ['a'] });
    expect(r.candidates.map((c) => c.shopId)).toEqual(['b']);
    expect(r.constraintAnalysis.alreadyAttempted).toBe(1);
  });
});

describe('MAE scoring', () => {
  it('composite = .35 price + .30 perf + .20 availability + .15 distance, 4 decimals', () => {
    const pool = [
      shop('cheap', { baseRateCentsPerHr: 8000, performanceScore: 7, distanceM: 10000, slot: slot(0.5) }),
      shop('dear', { baseRateCentsPerHr: 12000, performanceScore: 9, distanceM: 2000, slot: slot(1) }),
    ];
    const r = runMatching(jsr, pool);
    const cheap = r.ranking.find((c) => c.shopId === 'cheap')!;
    const dear = r.ranking.find((c) => c.shopId === 'dear')!;
    expect(cheap).toMatchObject({ priceScore: 1, performanceScore: 0.7, availabilityScore: 0.5, distanceScore: 0.5, rawPriceCents: 12000 });
    expect(cheap.compositeScore).toBe(0.735); // .35 + .21 + .10 + .075
    expect(dear).toMatchObject({ priceScore: 0, performanceScore: 0.9, availabilityScore: 1, distanceScore: 0.9 });
    expect(dear.compositeScore).toBe(0.605); // 0 + .27 + .20 + .135
    expect(r.candidates[0]!.shopId).toBe('cheap');
  });

  it('equal prices all score 0.5 (including a single shop)', () => {
    const r = runMatching(jsr, [shop('a'), shop('b'), shop('c')]);
    expect(r.ranking.map((c) => c.priceScore)).toEqual([0.5, 0.5, 0.5]);
    expect(runMatching(jsr, [shop('solo')]).candidates[0]!.priceScore).toBe(0.5);
  });

  it('cold-start floor 0.65 for shops with < 5 completed jobs', () => {
    const r = runMatching(jsr, [
      shop('new-low', { jobsCompleted: 4, performanceScore: 3 }),
      shop('new-high', { jobsCompleted: 0, performanceScore: 9 }),
      shop('old-low', { jobsCompleted: 5, performanceScore: 3 }),
    ]);
    const perf = Object.fromEntries(r.ranking.map((c) => [c.shopId, c.performanceScore]));
    expect(perf).toEqual({ 'new-low': 0.65, 'new-high': 0.9, 'old-low': 0.3 });
  });

  it('weights must be non-negative and sum to 1', () => {
    expect(() => validateWeights({ price: 0.5, performance: 0.3, availability: 0.2, distance: 0.15 })).toThrow(RangeError);
    expect(() => validateWeights({ price: -0.1, performance: 0.5, availability: 0.3, distance: 0.3 })).toThrow(RangeError);
  });
});

describe('MAE tie-breaking', () => {
  // identical price/availability/distance; composite differs only through performance (.30 * perf/10)
  const withPerf = (id: string, perf: number, over: Partial<MaeShopInput> = {}) => shop(id, { performanceScore: perf, ...over });

  it('difference < 0.02 is a tie: more completed jobs wins', () => {
    // 8.0 vs 7.5 -> composite differs by 0.015
    const r = runMatching(jsr, [withPerf('a', 8, { jobsCompleted: 10 }), withPerf('b', 7.5, { jobsCompleted: 50 })]);
    expect(r.candidates.map((c) => c.shopId)).toEqual(['b', 'a']);
    expect(r.ties).toHaveLength(1);
    expect(r.candidates.every((c) => c.tieGroup === 1)).toBe(true);
  });

  it('difference of exactly 0.02 is NOT a tie', () => {
    // 8.0 vs 7.3333.. is awkward; use distance: 0.15 * (dA - dB) / 20000 -> 2666.67m; use perf 8.0 vs 7.3333
    const a = withPerf('a', 9, { jobsCompleted: 10 });
    const b = withPerf('b', 9, { jobsCompleted: 50, slot: slot(0.9) }); // availability .20 * 0.1 = 0.02 lower
    const r = runMatching(jsr, [a, b]);
    expect(r.ranking[0]!.compositeScore - r.ranking[1]!.compositeScore).toBeCloseTo(0.02, 10);
    expect(r.candidates.map((c) => c.shopId)).toEqual(['a', 'b']);
    expect(r.ties).toEqual([]);
  });

  it('then smaller distance, then older account, then UUID', () => {
    const base = { performanceScore: 8, jobsCompleted: 10 };
    // distance changes the score slightly (0.15 * 100/20000 = 0.00075) but stays inside the tie band
    const byDistance = runMatching(jsr, [shop('far', { ...base, distanceM: 5100 }), shop('near', { ...base, distanceM: 5000 })]);
    expect(byDistance.candidates.map((c) => c.shopId)).toEqual(['near', 'far']);
    const byAge = runMatching(jsr, [
      shop('young', { ...base, createdAt: new Date('2026-06-01T00:00:00Z') }),
      shop('old', { ...base, createdAt: new Date('2025-06-01T00:00:00Z') }),
    ]);
    expect(byAge.candidates.map((c) => c.shopId)).toEqual(['old', 'young']);
    const byUuid = runMatching(jsr, [shop('bbb', base), shop('aaa', base)]);
    expect(byUuid.candidates.map((c) => c.shopId)).toEqual(['aaa', 'bbb']);
  });

  it('groups are anchored to the leading score (non-transitive chains do not merge)', () => {
    // scores: A = x, B = x - 0.015, C = x - 0.03. A~B and B~C, but A !~ C.
    const a = withPerf('a', 9, { jobsCompleted: 1 + 5 });
    const b = withPerf('b', 8.5, { jobsCompleted: 2 + 5 });
    const c = withPerf('c', 8, { jobsCompleted: 99 });
    const r = runMatching(jsr, [c, b, a]);
    // group 1 = {a, b} ordered by jobs -> b, a ; c stays third despite having the most jobs
    expect(r.candidates.map((x) => x.shopId)).toEqual(['b', 'a', 'c']);
    expect(r.ties).toEqual([{ anchorScore: r.ranking.find((x) => x.shopId === 'a')!.compositeScore, shopIds: ['b', 'a'] }]);
  });

  it('result is independent of input order', () => {
    const pool = ['d', 'a', 'c', 'b', 'e'].map((id, i) => shop(id, { performanceScore: 7 + (i % 3) * 0.4, jobsCompleted: 5 + i, distanceM: 4000 + i * 300 }));
    const forward = runMatching(jsr, pool).ranking.map((c) => c.shopId);
    const reversed = runMatching(jsr, [...pool].reverse()).ranking.map((c) => c.shopId);
    expect(reversed).toEqual(forward);
  });
});
