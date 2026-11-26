import { type Clock } from '../../../src/shared/clock';

/** Instant of the challenge example message; the default start of every FixedClock. */
export const DEFAULT_TEST_INSTANT = '2026-07-29T15:00:00.000Z';

/** Deterministic clock: time only moves when the test says so. */
export class FixedClock implements Clock {
  private current: number;

  constructor(start: Date | string = DEFAULT_TEST_INSTANT) {
    this.current = FixedClock.toMillis(start);
  }

  /** A fresh Date on every call, so callers can never mutate the clock. */
  now(): Date {
    return new Date(this.current);
  }

  set(at: Date | string): void {
    this.current = FixedClock.toMillis(at);
  }

  /** Moves time forward and returns the new current instant. */
  advance(ms: number): Date {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError('FixedClock only moves forward by a finite, non-negative amount');
    }
    this.current += ms;
    return this.now();
  }

  private static toMillis(value: Date | string): number {
    const millis = typeof value === 'string' ? Date.parse(value) : value.getTime();
    if (Number.isNaN(millis)) {
      throw new RangeError(`Invalid instant: ${String(value)}`);
    }
    return millis;
  }
}
