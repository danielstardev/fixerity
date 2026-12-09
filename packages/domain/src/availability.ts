import { DateTime } from 'luxon';
import { z } from 'zod';
import type { UrgencyTier } from './enums.js';
import { HOUR_MS } from './clock.js';

/**
 * Availability calendar: weekly recurring schedule in the shop's IANA timezone plus override dates.
 * All intervals are half-open [start, end) so back-to-back slots never overlap.
 */

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'expected HH:MM');
const intervalSchema = z
  .object({ start: HHMM, end: HHMM })
  .refine((i) => i.start < i.end, { message: 'interval start must be before end' });

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

function nonOverlapping(list: { start: string; end: string }[]): boolean {
  const s = [...list].sort((a, b) => a.start.localeCompare(b.start));
  return s.every((cur, i) => i === 0 || s[i - 1]!.end <= cur.start);
}
const dayIntervals = z.array(intervalSchema).max(6).refine(nonOverlapping, { message: 'intervals overlap' });

export const availabilityCalendarSchema = z.object({
  timezone: z.string().refine((tz) => DateTime.local().setZone(tz).isValid, { message: 'unknown IANA timezone' }),
  weekly: z.object({
    mon: dayIntervals.default([]),
    tue: dayIntervals.default([]),
    wed: dayIntervals.default([]),
    thu: dayIntervals.default([]),
    fri: dayIntervals.default([]),
    sat: dayIntervals.default([]),
    sun: dayIntervals.default([]),
  }),
  /** An override replaces the weekly schedule for that local date; empty intervals = closed. */
  overrides: z
    .array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), intervals: dayIntervals }))
    .max(366)
    .default([])
    .refine((o) => new Set(o.map((x) => x.date)).size === o.length, { message: 'duplicate override date' }),
});
export type AvailabilityCalendar = z.infer<typeof availabilityCalendarSchema>;

export interface TimeRange {
  start: Date;
  end: Date;
}
export interface AvailableSlot extends TimeRange {
  /** 1.0 = slot starts at window open; 0.0 = slot starts at window close */
  proximityScore: number;
}

const TIER_OFFSET_H: Record<UrgencyTier, [number, number]> = { T1: [0, 24], T2: [24, 48], T3: [48, 72] };

export function tierWindow(tier: UrgencyTier, from: Date): TimeRange {
  const [a, b] = TIER_OFFSET_H[tier];
  return { start: new Date(from.getTime() + a * HOUR_MS), end: new Date(from.getTime() + b * HOUR_MS) };
}

export function rangesOverlap(a: TimeRange, b: TimeRange): boolean {
  return a.start < b.end && b.start < a.end;
}

function localToUtc(date: string, hhmm: string, zone: string): number {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  // 24:00 is the start of the next local day. Luxon resolves DST gaps forward and
  // ambiguous (fall-back) times to the earlier offset, both deterministic.
  const base = DateTime.fromISO(date, { zone }).startOf('day');
  const dt = h === 24 ? base.plus({ days: 1 }) : base.set({ hour: h, minute: m });
  return dt.toMillis();
}

/** Working intervals in UTC ms that intersect [fromMs, toMs), merged and sorted. */
export function workingIntervals(calendar: AvailabilityCalendar, fromMs: number, toMs: number): [number, number][] {
  const zone = calendar.timezone;
  const overrides = new Map(calendar.overrides.map((o) => [o.date, o.intervals]));
  const out: [number, number][] = [];
  let day = DateTime.fromMillis(fromMs, { zone }).startOf('day').minus({ days: 1 });
  const last = DateTime.fromMillis(toMs, { zone }).startOf('day').plus({ days: 1 });
  while (day <= last) {
    const iso = day.toISODate()!;
    const weekday = WEEKDAYS[day.weekday - 1]!;
    const intervals = overrides.get(iso) ?? calendar.weekly[weekday];
    for (const i of intervals) {
      const s = localToUtc(iso, i.start, zone);
      const e = localToUtc(iso, i.end, zone);
      if (e > s && e > fromMs && s < toMs) out.push([s, e]);
    }
    day = day.plus({ days: 1 });
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const iv of out) {
    const prev = merged[merged.length - 1];
    if (prev && iv[0] <= prev[1]) prev[1] = Math.max(prev[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  return merged;
}

export interface ResolveOptions {
  /** required contiguous working time, in hours */
  durationHours: number;
  /** existing active reservations for this shop (half-open) */
  reservations?: TimeRange[];
  /** customer's allowed time range; the whole slot must fit inside it */
  customerWindow?: TimeRange | null;
}

/**
 * Earliest slot of `durationHours` that STARTS inside the urgency-tier window, lies fully inside a
 * working interval (and the customer window if given) and does not overlap a reservation.
 * Returns null when no such slot exists — availability is never fabricated.
 */
export function resolveAvailability(
  calendar: AvailabilityCalendar,
  tier: UrgencyTier,
  from: Date,
  opts: ResolveOptions,
): AvailableSlot | null {
  if (!(opts.durationHours > 0)) throw new RangeError('durationHours must be > 0');
  const win = tierWindow(tier, from);
  const winStart = win.start.getTime();
  const winEnd = win.end.getTime();
  const durMs = Math.round(opts.durationHours * HOUR_MS);
  const cwStart = opts.customerWindow ? opts.customerWindow.start.getTime() : -Infinity;
  const cwEnd = opts.customerWindow ? opts.customerWindow.end.getTime() : Infinity;
  const earliest = Math.max(winStart, cwStart);
  const reservations = (opts.reservations ?? [])
    .map((r) => [r.start.getTime(), r.end.getTime()] as [number, number])
    .sort((a, b) => a[0] - b[0]);

  for (const [ivStart, ivEnd] of workingIntervals(calendar, earliest, winEnd + durMs)) {
    let start = Math.max(ivStart, earliest);
    for (;;) {
      const end = start + durMs;
      if (start >= winEnd) return null; // intervals are sorted: nothing later can start in the window
      if (end > ivEnd || end > cwEnd) break;
      const clash = reservations.find(([rs, re]) => start < re && rs < end);
      if (!clash) {
        return {
          start: new Date(start),
          end: new Date(end),
          proximityScore: round4(1 - (start - winStart) / (winEnd - winStart)),
        };
      }
      start = clash[1];
    }
  }
  return null;
}

function round4(x: number): number {
  return Math.round(x * 1e4) / 1e4;
}
