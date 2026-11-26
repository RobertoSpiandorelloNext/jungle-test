import { InvariantViolationError } from '../shared/domain-error';

export interface ReferenceRetryPolicyProps {
  /** Scheduled resolution attempts before the transaction is rejected with REFERENCE_NOT_FOUND. */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

/**
 * Exponential backoff for PENDING_REFERENCE transactions.
 *
 * delay(n) = min(baseDelayMs * 2^n, maxDelayMs), where n is the number of
 * attempts already made. With the defaults (1 s base, 60 s cap, 10 attempts) a
 * missing reference is awaited for about 5 minutes (1+2+4+8+16+32+60×4 = 303 s)
 * before being rejected.
 */
export class ReferenceRetryPolicy {
  static readonly DEFAULTS: ReferenceRetryPolicyProps = Object.freeze({
    maxAttempts: 10,
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
  });

  private constructor(private readonly props: ReferenceRetryPolicyProps) {}

  static create(props: ReferenceRetryPolicyProps = ReferenceRetryPolicy.DEFAULTS): ReferenceRetryPolicy {
    const { maxAttempts, baseDelayMs, maxDelayMs } = props;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      throw new InvariantViolationError('maxAttempts must be a positive integer');
    }
    if (!(baseDelayMs > 0) || !(maxDelayMs >= baseDelayMs)) {
      throw new InvariantViolationError('delays must satisfy 0 < baseDelayMs <= maxDelayMs');
    }
    return new ReferenceRetryPolicy(Object.freeze({ ...props }));
  }

  get maxAttempts(): number {
    return this.props.maxAttempts;
  }

  delayFor(attemptsSoFar: number): number {
    const exponent = Math.min(Math.max(attemptsSoFar, 0), 30);
    return Math.min(this.props.baseDelayMs * 2 ** exponent, this.props.maxDelayMs);
  }

  nextAttemptAt(attemptsSoFar: number, now: Date): Date {
    return new Date(now.getTime() + this.delayFor(attemptsSoFar));
  }

  /** True when the attempt that just failed was the last one allowed. */
  isExhausted(attemptsAfterThisOne: number): boolean {
    return attemptsAfterThisOne >= this.props.maxAttempts;
  }

  /** Total time a reference is awaited, from acceptance to rejection. */
  totalWindowMs(): number {
    let total = 0;
    for (let attempt = 0; attempt < this.props.maxAttempts; attempt += 1) {
      total += this.delayFor(attempt);
    }
    return total;
  }
}
