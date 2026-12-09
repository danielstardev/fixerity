import { describe, expect, it } from 'vitest';
import { TEST_CARDS, checkCard, formatCardNumber, formatExpiry, luhnValid, sampleFor, testCardFor } from './test-cards';

const NOW = new Date(2026, 11, 7); // 7 December 2026
const good = { name: 'Casey Customer', number: '4242 4242 4242 4242', expiry: '12/29', cvc: '123', zip: '98101' };

describe('demo card entry', () => {
  it('every test card is a valid 16-digit number with its own last four digits', () => {
    for (const c of TEST_CARDS) expect(luhnValid(c.number), c.number).toBe(true);
    expect(new Set(TEST_CARDS.map((c) => c.number.slice(-4))).size).toBe(TEST_CARDS.length);
    expect(TEST_CARDS.map((c) => c.fixture).sort()).toEqual(['3ds', 'decline', 'ok', 'short', 'timeout']);
  });

  it('formats what is typed', () => {
    expect(formatCardNumber('4242424242424242999')).toBe('4242 4242 4242 4242');
    expect(formatCardNumber('4242-42')).toBe('4242 42');
    expect(formatExpiry('1229')).toBe('12/29');
    expect(formatExpiry('1')).toBe('1');
  });

  it('accepts a test card and names its token', () => {
    expect(checkCard(good, NOW)).toEqual({ ok: true, fixture: 'ok', last4: '4242' });
    expect(checkCard({ ...good, number: '4000002500003155' }, NOW)).toMatchObject({ ok: true, fixture: '3ds', last4: '3155' });
    expect(testCardFor('4000 0000 0000 0002')?.fixture).toBe('decline');
  });

  it('refuses a valid card number that is not a test card', () => {
    const r = checkCard({ ...good, number: '5555 5555 5555 4444' }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.number).toMatch(/only accepts the test cards/);
  });

  it('reports each field that is wrong', () => {
    const r = checkCard({ name: '', number: '4242 4242 4242 4241', expiry: '11/26', cvc: '12', zip: '981' }, NOW);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.name).toBeTruthy();
    expect(r.errors.number).toMatch(/not valid/);
    expect(r.errors.expiry).toMatch(/expired/);
    expect(r.errors.cvc).toBeTruthy();
    expect(r.errors.zip).toBeTruthy();
    expect(checkCard({ ...good, expiry: '13/30' }, NOW)).toMatchObject({ ok: false, errors: { expiry: expect.stringMatching(/month/) } });
    expect(checkCard({ ...good, expiry: '12/26' }, NOW).ok).toBe(true); // the current month is still valid
    expect(checkCard({ ...good, number: '4242' }, NOW)).toMatchObject({ ok: false, errors: { number: expect.stringMatching(/16 digits/) } });
  });

  it('the sample filled in for a tester passes the check', () => {
    for (const c of TEST_CARDS) expect(checkCard(sampleFor(c, 'Riley Demo', NOW), NOW)).toMatchObject({ ok: true, fixture: c.fixture });
  });
});
