import { describe, expect, it } from 'vitest';
import {
  InputTooLongError,
  QUESTION_BANK,
  SUB_TYPES,
  classifyByKeywords,
  estimateScope,
  findSubType,
  inferUrgency,
  nextIntakeStep,
  normalizeDescription,
  safetyGuidance,
  sanitizeClassification,
  toNarrative,
} from '../src/index.js';

const classify = (text: string) => classifyByKeywords({ text: normalizeDescription(text), answers: [] });

describe('CA preprocessing', () => {
  it('normalizes whitespace and expands abbreviations', () => {
    expect(normalizeDescription('  My   AC\n is  broken ')).toBe('My air conditioning is broken');
    expect(normalizeDescription('need a/c fixed asap')).toBe('need air conditioning fixed as soon as possible');
  });

  it('strips PII before classification', () => {
    const out = normalizeDescription('Sink leaking, call 206-555-0142 or mail jo@example.com at 123 Pine Street');
    expect(out).not.toMatch(/206|555|example\.com|123 Pine/);
    expect(out).toContain('[phone]');
    expect(out).toContain('[email]');
    expect(out).toContain('[address]');
    expect(normalizeDescription('card 4242 4242 4242 4242 leak')).not.toMatch(/4242/);
  });

  it('enforces 500 characters after normalization', () => {
    expect(normalizeDescription('a'.repeat(500))).toHaveLength(500);
    expect(() => normalizeDescription('a'.repeat(501))).toThrow(InputTooLongError);
    expect(normalizeDescription(`${'a '.repeat(250)}   `).length).toBeLessThanOrEqual(500); // whitespace collapses first
    expect(() => normalizeDescription('   ')).toThrow();
  });

  it('narrative is at most 300 characters', () => {
    expect(toNarrative('short')).toBe('short');
    const long = toNarrative('word '.repeat(100).trim());
    expect(long.length).toBeLessThanOrEqual(300);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('CA urgency', () => {
  it('explicit selection overrides inference', () => {
    expect(inferUrgency('this is an emergency', 'T3')).toEqual({ tier: 'T3', source: 'explicit' });
  });
  it('infers from temporal language', () => {
    expect(inferUrgency('pipe burst need help today').tier).toBe('T1');
    expect(inferUrgency('can someone come tomorrow').tier).toBe('T2');
    expect(inferUrgency('sometime this week').tier).toBe('T3');
    expect(inferUrgency('not urgent, whenever').tier).toBe('T3'); // negation beats "urgent"
    expect(inferUrgency('my sink is leaking')).toEqual({ tier: 'T2', source: 'default' });
  });
});

describe('CA keyword classifier (local, not a trained model)', () => {
  it("classifies 'My kitchen sink is leaking' as Plumbing / leak_repair above threshold", () => {
    const r = classify('My kitchen sink is leaking');
    expect(r).toMatchObject({ category: 'Plumbing', subType: 'leak_repair', source: 'local-keyword' });
    expect(r.confidence).toBeGreaterThanOrEqual(0.75);
  });

  it('classifies representative jobs in each category', () => {
    expect(classify('AC is not cooling')).toMatchObject({ category: 'HVAC', subType: 'ac_repair' });
    expect(classify('breaker keeps tripping')).toMatchObject({ category: 'Electrical', subType: 'breaker_panel' });
    expect(classify('need someone to mount tv')).toMatchObject({ category: 'General', subType: 'handyman_small' });
  });

  it('unknown input never produces a fabricated scope', () => {
    const r = classify('something is wrong in my house');
    expect(r).toMatchObject({ category: null, subType: null });
    expect(r.confidence).toBeLessThan(0.75);
  });

  it('cross-category ambiguity is low confidence', () => {
    expect(classify('toilet and outlet').confidence).toBeLessThan(0.75);
  });

  it('a clarification answer resolves the classification', () => {
    const r = classifyByKeywords({ text: 'something is wrong', answers: [{ question: 'q', answer: 'a', implies: { category: 'Plumbing', subType: 'drain_clog' } }] });
    expect(r).toMatchObject({ category: 'Plumbing', subType: 'drain_clog' });
    expect(r.confidence).toBeGreaterThanOrEqual(0.75);
    // category-only answer without any sub-type evidence stays below threshold
    const partial = classifyByKeywords({ text: 'something is wrong', answers: [{ question: 'q', answer: 'a', implies: { category: 'Plumbing' } }] });
    expect(partial).toMatchObject({ category: 'Plumbing', subType: null });
    expect(partial.confidence).toBeLessThan(0.75);
  });

  it('sanitizes classifier output to the controlled vocabulary', () => {
    expect(sanitizeClassification({ category: 'Plumbing', subType: 'made_up', confidence: 0.99, source: 'openai' })).toMatchObject({ subType: null, confidence: 0.5 });
    expect(sanitizeClassification({ category: 'Roofing' as never, subType: 'x', confidence: 0.99, source: 'openai' })).toMatchObject({ category: null, subType: null, confidence: 0.5 });
    expect(sanitizeClassification({ category: 'Plumbing', subType: 'leak_repair', confidence: 7, source: 'openai' }).confidence).toBe(1);
    expect(sanitizeClassification({ category: 'Plumbing', subType: 'leak_repair', confidence: Number.NaN, source: 'openai' }).confidence).toBe(0);
  });
});

describe('CA clarification protocol', () => {
  const low = { category: null, subType: null, confidence: 0.2, source: 'local-keyword' as const };

  it('confident result is released', () => {
    expect(nextIntakeStep({ category: 'Plumbing', subType: 'leak_repair', confidence: 0.75, source: 'local-keyword' }, 0, [])).toEqual({ kind: 'RELEASE' });
  });

  it('asks one question at a time, at most 2 rounds, then NEEDS_REVIEW', () => {
    const first = nextIntakeStep(low, 0, []);
    expect(first).toMatchObject({ kind: 'ASK', question: { id: 'q_trade' } });
    const second = nextIntakeStep({ ...low, category: 'Plumbing', confidence: 0.55 }, 1, ['q_trade']);
    expect(second).toMatchObject({ kind: 'ASK', question: { id: 'q_plumbing' } });
    expect(nextIntakeStep({ ...low, category: 'Plumbing', confidence: 0.55 }, 2, ['q_trade', 'q_plumbing'])).toEqual({ kind: 'NEEDS_REVIEW' });
  });

  it('high confidence without a valid sub-type is still not released', () => {
    expect(nextIntakeStep({ category: 'Plumbing', subType: null, confidence: 0.99, source: 'openai' }, 2, [])).toEqual({ kind: 'NEEDS_REVIEW' });
  });

  it('keys the question on the low-confidence category and never repeats', () => {
    expect(nextIntakeStep({ ...low, category: 'HVAC' }, 0, [])).toMatchObject({ kind: 'ASK', question: { id: 'q_hvac' } });
    expect(nextIntakeStep({ ...low, category: 'HVAC' }, 1, ['q_hvac'])).toMatchObject({ kind: 'ASK', question: { id: 'q_trade' } });
  });

  it('question bank only implies sub-types that exist', () => {
    for (const q of QUESTION_BANK) {
      for (const o of q.options) {
        if (o.implies?.category && o.implies.subType) expect(findSubType(o.implies.category, o.implies.subType)).toBeDefined();
      }
    }
  });
});

describe('CA scope estimate and safety guidance', () => {
  it('complexity and p50 value come from the lookup', () => {
    expect(estimateScope('Plumbing', 'leak_repair')).toMatchObject({ complexity: 'LOW', estimatedValueCents: 18000, scopeExceedsCeiling: false });
    expect(estimateScope('HVAC', 'system_install')).toMatchObject({ complexity: 'HIGH', scopeExceedsCeiling: true });
    expect(() => estimateScope('Plumbing', 'nope')).toThrow();
  });

  it('taxonomy keys are unique and values are positive integers', () => {
    expect(new Set(SUB_TYPES.map((s) => `${s.category}:${s.subType}`)).size).toBe(SUB_TYPES.length);
    expect(SUB_TYPES.every((s) => Number.isInteger(s.p50ValueCents) && s.p50ValueCents > 0)).toBe(true);
  });

  it('gives safety guidance without promising dispatch', () => {
    expect(safetyGuidance('my sink is leaking')).toBeNull();
    const gas = safetyGuidance('I smell gas near the furnace')!;
    expect(gas).toMatch(/911/);
    expect(gas).toMatch(/does not provide emergency dispatch/);
    expect(safetyGuidance('outlet is sparking')).toMatch(/breaker/);
  });
});
