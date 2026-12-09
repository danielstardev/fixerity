import { describe, expect, it } from 'vitest';
import { availabilityCalendarSchema, resolveAvailability, tierWindow, type AvailabilityCalendar } from '../src/index.js';

const nineToFive = [{ start: '09:00', end: '17:00' }];
function cal(over: Partial<AvailabilityCalendar> = {}): AvailabilityCalendar {
  return availabilityCalendarSchema.parse({
    timezone: 'America/Los_Angeles',
    weekly: { mon: nineToFive, tue: nineToFive, wed: nineToFive, thu: nineToFive, fri: nineToFive },
    overrides: [],
    ...over,
  });
}
const d = (s: string) => new Date(s);

describe('tier windows', () => {
  it('T1 now-24h, T2 24-48h, T3 48-72h', () => {
    const from = d('2026-11-23T18:00:00Z');
    expect(tierWindow('T1', from)).toEqual({ start: from, end: d('2026-11-24T18:00:00Z') });
    expect(tierWindow('T2', from)).toEqual({ start: d('2026-11-24T18:00:00Z'), end: d('2026-11-25T18:00:00Z') });
    expect(tierWindow('T3', from)).toEqual({ start: d('2026-11-25T18:00:00Z'), end: d('2026-11-26T18:00:00Z') });
  });
});

describe('resolveAvailability', () => {
  // Monday 2026-11-23 10:00 PST = 18:00Z
  const from = d('2026-11-23T18:00:00Z');

  it('slot at window open scores 1.0', () => {
    const slot = resolveAvailability(cal(), 'T1', from, { durationHours: 1.5 });
    expect(slot).toEqual({ start: from, end: d('2026-11-23T19:30:00Z'), proximityScore: 1 });
  });

  it('proximity decreases linearly toward window close', () => {
    // Mon 18:00 PST: shop closed, next opening Tue 09:00 PST = 17:00Z, 15h into the 24h window
    const evening = d('2026-11-24T02:00:00Z');
    const slot = resolveAvailability(cal(), 'T1', evening, { durationHours: 1.5 })!;
    expect(slot.start).toEqual(d('2026-11-24T17:00:00Z'));
    expect(slot.proximityScore).toBe(0.375);
  });

  it('returns null when nothing starts inside the window (never fabricates)', () => {
    // Friday 18:00 PST -> next opening is Monday, outside T1
    expect(resolveAvailability(cal(), 'T1', d('2026-11-28T02:00:00Z'), { durationHours: 1.5 })).toBeNull();
  });

  it('requires sufficient duration inside one working interval', () => {
    // 16:00 PST Monday, 3h job cannot finish by 17:00 -> Tuesday 09:00
    const slot = resolveAvailability(cal(), 'T1', d('2026-11-24T00:00:00Z'), { durationHours: 3 })!;
    expect(slot.start).toEqual(d('2026-11-24T17:00:00Z'));
    // a job longer than any working interval never fits
    expect(resolveAvailability(cal(), 'T1', from, { durationHours: 9 })).toBeNull();
  });

  it('skips existing reservations using half-open intervals', () => {
    const reservations = [{ start: d('2026-11-23T18:00:00Z'), end: d('2026-11-23T20:00:00Z') }];
    const slot = resolveAvailability(cal(), 'T1', from, { durationHours: 1.5, reservations })!;
    expect(slot.start).toEqual(d('2026-11-23T20:00:00Z')); // starts exactly when the reservation ends
    // a slot ending exactly when a reservation starts is allowed
    const later = [{ start: d('2026-11-23T19:30:00Z'), end: d('2026-11-23T21:00:00Z') }];
    expect(resolveAvailability(cal(), 'T1', from, { durationHours: 1.5, reservations: later })!.start).toEqual(from);
  });

  it('honours the customer window', () => {
    const customerWindow = { start: d('2026-11-23T22:00:00Z'), end: d('2026-11-24T01:00:00Z') };
    expect(resolveAvailability(cal(), 'T1', from, { durationHours: 1.5, customerWindow })!.start).toEqual(d('2026-11-23T22:00:00Z'));
    const tooShort = { start: d('2026-11-23T22:00:00Z'), end: d('2026-11-23T23:00:00Z') };
    expect(resolveAvailability(cal(), 'T1', from, { durationHours: 1.5, customerWindow: tooShort })).toBeNull();
  });

  it('override date closes a normally open day', () => {
    const c = cal({ overrides: [{ date: '2026-11-23', intervals: [] }] });
    const slot = resolveAvailability(c, 'T1', from, { durationHours: 1.5 })!;
    expect(slot.start).toEqual(d('2026-11-24T17:00:00Z'));
  });

  it('override date opens a normally closed day', () => {
    // Saturday 2026-11-28 is closed in the weekly schedule
    const sat = d('2026-11-28T18:00:00Z');
    expect(resolveAvailability(cal(), 'T1', sat, { durationHours: 1.5 })).toBeNull();
    const c = cal({ overrides: [{ date: '2026-11-28', intervals: [{ start: '10:00', end: '14:00' }] }] });
    expect(resolveAvailability(c, 'T1', sat, { durationHours: 1.5 })!.start).toEqual(sat);
  });

  it('uses the shop timezone across DST changes', () => {
    // US DST starts 2027-03-14. 09:00 local is 17:00Z on Fri Mar 12 (PST) but 16:00Z on Mon Mar 15 (PDT).
    const before = resolveAvailability(cal(), 'T1', d('2027-03-12T08:00:00Z'), { durationHours: 1.5 })!;
    expect(before.start).toEqual(d('2027-03-12T17:00:00Z'));
    const after = resolveAvailability(cal(), 'T1', d('2027-03-15T08:00:00Z'), { durationHours: 1.5 })!;
    expect(after.start).toEqual(d('2027-03-15T16:00:00Z'));
    // DST ends 2026-11-01: Mon Nov 2 09:00 PST = 17:00Z
    expect(resolveAvailability(cal(), 'T1', d('2026-11-02T08:00:00Z'), { durationHours: 1.5 })!.start).toEqual(d('2026-11-02T17:00:00Z'));
  });

  it('T2 and T3 look at later windows', () => {
    expect(resolveAvailability(cal(), 'T2', from, { durationHours: 1.5 })!.start).toEqual(d('2026-11-24T18:00:00Z'));
    expect(resolveAvailability(cal(), 'T3', from, { durationHours: 1.5 })!.start).toEqual(d('2026-11-25T18:00:00Z'));
  });
});

describe('calendar validation', () => {
  it('rejects bad timezones, inverted and overlapping intervals, duplicate overrides', () => {
    const base = { timezone: 'America/Los_Angeles', weekly: {}, overrides: [] };
    expect(availabilityCalendarSchema.safeParse({ ...base, timezone: 'Mars/Olympus' }).success).toBe(false);
    expect(availabilityCalendarSchema.safeParse({ ...base, weekly: { mon: [{ start: '17:00', end: '09:00' }] } }).success).toBe(false);
    expect(
      availabilityCalendarSchema.safeParse({ ...base, weekly: { mon: [{ start: '09:00', end: '12:00' }, { start: '11:00', end: '13:00' }] } }).success,
    ).toBe(false);
    expect(
      availabilityCalendarSchema.safeParse({ ...base, overrides: [{ date: '2026-12-25', intervals: [] }, { date: '2026-12-25', intervals: [] }] }).success,
    ).toBe(false);
    expect(availabilityCalendarSchema.safeParse(base).success).toBe(true);
  });
});
