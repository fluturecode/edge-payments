/**
 * Time is injected, never read directly, so lease expiry, backoff and "release windows" can be tested and demonstrated without sleeping.
 * In mock mode the walkthrough drives a ManualClock; in production the system clock is used.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock that only moves when told to. Used by tests and by the mock-mode walkthrough ("accelerated clock (demo)"). */
export class ManualClock implements Clock {
  #now: Date;
  constructor(start: Date = new Date('2026-01-01T00:00:00.000Z')) {
    this.#now = start;
  }
  now(): Date {
    return new Date(this.#now);
  }
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new Error('a clock only moves forward');
    this.#now = new Date(this.#now.getTime() + ms);
  }
}
