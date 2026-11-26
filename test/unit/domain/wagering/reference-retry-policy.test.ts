import { describe, expect, test } from 'bun:test';
import { InvariantViolationError } from '../../../../src/domain/shared/domain-error';
import {
  ReferenceRetryPolicy,
  type ReferenceRetryPolicyProps,
} from '../../../../src/domain/wagering/reference-retry-policy';
import { instant } from '../../../support/fakes';

const NOW = instant('2026-07-29T15:00:00.000Z');

describe('ReferenceRetryPolicy', () => {
  test('defaults to 10 attempts with a 1 s base delay capped at 60 s', () => {
    const policy = ReferenceRetryPolicy.create();

    expect(ReferenceRetryPolicy.DEFAULTS).toEqual({ maxAttempts: 10, baseDelayMs: 1_000, maxDelayMs: 60_000 });
    expect(policy.maxAttempts).toBe(10);
  });

  test('doubles the delay per attempt already made, capped at maxDelayMs', () => {
    const policy = ReferenceRetryPolicy.create();

    const delays = Array.from({ length: 10 }, (_, attempts) => policy.delayFor(attempts));

    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000]);
  });

  test('clamps negative and huge attempt counts', () => {
    const policy = ReferenceRetryPolicy.create();

    expect(policy.delayFor(-5)).toBe(1_000);
    expect(policy.delayFor(1_000)).toBe(60_000);
  });

  test('nextAttemptAt is now plus the delay, deterministically', () => {
    const policy = ReferenceRetryPolicy.create({ maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 1_000 });

    expect(policy.nextAttemptAt(0, NOW)).toEqual(new Date(NOW.getTime() + 250));
    expect(policy.nextAttemptAt(2, NOW)).toEqual(new Date(NOW.getTime() + 1_000));
    expect(policy.nextAttemptAt(5, NOW)).toEqual(new Date(NOW.getTime() + 1_000));
    expect(policy.nextAttemptAt(1, NOW)).toEqual(policy.nextAttemptAt(1, NOW));
  });

  test('is exhausted once the attempt count reaches maxAttempts', () => {
    const policy = ReferenceRetryPolicy.create({ maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 100 });

    expect([1, 2, 3, 4].map((attempts) => policy.isExhausted(attempts))).toEqual([false, false, true, true]);
  });

  test('with the defaults a missing reference is awaited for 303 s before rejection', () => {
    expect(ReferenceRetryPolicy.create().totalWindowMs()).toBe(303_000);
  });

  test('the total window is the sum of the delays of every allowed attempt', () => {
    const policy = ReferenceRetryPolicy.create({ maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 300 });

    expect(policy.totalWindowMs()).toBe(100 + 200 + 300 + 300);
  });

  test.each([
    ['zero attempts', { maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 }],
    ['fractional attempts', { maxAttempts: 1.5, baseDelayMs: 1, maxDelayMs: 1 }],
    ['NaN attempts', { maxAttempts: Number.NaN, baseDelayMs: 1, maxDelayMs: 1 }],
    ['a zero base delay', { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 1 }],
    ['a negative base delay', { maxAttempts: 1, baseDelayMs: -1, maxDelayMs: 1 }],
    ['a NaN base delay', { maxAttempts: 1, baseDelayMs: Number.NaN, maxDelayMs: 1 }],
    ['a cap below the base delay', { maxAttempts: 1, baseDelayMs: 10, maxDelayMs: 9 }],
  ])('refuses %s', (_label, props: ReferenceRetryPolicyProps) => {
    expect(() => ReferenceRetryPolicy.create(props)).toThrow(InvariantViolationError);
  });

  test('accepts a cap equal to the base delay (constant backoff)', () => {
    const policy = ReferenceRetryPolicy.create({ maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 500 });

    expect([policy.delayFor(0), policy.delayFor(1)]).toEqual([500, 500]);
  });

  test('copies its configuration, so later changes to the input do not affect it', () => {
    const props = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 };
    const policy = ReferenceRetryPolicy.create(props);

    props.maxAttempts = 99;
    props.baseDelayMs = 1;

    expect(policy.maxAttempts).toBe(3);
    expect(policy.delayFor(0)).toBe(100);
  });
});
