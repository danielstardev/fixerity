/** Injectable clock. All domain and service code takes time from here, never from Date.now(). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** Deterministic clock for tests and for the demo-clock endpoint (test mode only). */
export class FakeClock implements Clock {
  private current: number;
  constructor(start: Date | string) {
    this.current = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.current);
  }
  set(to: Date | string): void {
    this.current = new Date(to).getTime();
  }
  advanceMs(ms: number): void {
    this.current += ms;
  }
  advanceMinutes(m: number): void {
    this.advanceMs(m * 60_000);
  }
  advanceHours(h: number): void {
    this.advanceMs(h * 3_600_000);
  }
}

/** A clock that applies a fixed offset to another clock (used for the persisted demo-clock offset). */
export class OffsetClock implements Clock {
  constructor(
    private readonly base: Clock,
    private offsetMs = 0,
  ) {}
  now(): Date {
    return new Date(this.base.now().getTime() + this.offsetMs);
  }
  setOffsetMs(ms: number): void {
    this.offsetMs = ms;
  }
  getOffsetMs(): number {
    return this.offsetMs;
  }
}

export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;
