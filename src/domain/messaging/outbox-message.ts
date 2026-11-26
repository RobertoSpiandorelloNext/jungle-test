import { IntegrationEvent } from '../events/integration-event';
import { InvariantViolationError } from '../shared/domain-error';

export interface OutboxBackoff {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_OUTBOX_BACKOFF: OutboxBackoff = Object.freeze({ baseDelayMs: 500, maxDelayMs: 60_000 });

export interface OutboxMessageState {
  readonly id: string;
  readonly aggregateId: string;
  readonly partitionKey: string;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
  readonly attempts: number;
  readonly nextAttemptAt?: Date;
  readonly publishedAt?: Date;
  readonly lastError?: string;
}

/**
 * Integration event waiting to be published. Written in the same SQL transaction
 * as the state change that produced it (transactional outbox); a relay publishes
 * it afterwards. The id is the event id, so a re-publication after a crash is
 * recognizable by consumers.
 */
export class OutboxMessage {
  private constructor(
    readonly id: string,
    readonly aggregateId: string,
    readonly partitionKey: string,
    readonly eventType: string,
    readonly eventVersion: number,
    readonly payload: Readonly<Record<string, unknown>>,
    readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt?: Date,
    private _publishedAt?: Date,
    private _lastError?: string,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const payload = Object.freeze({ ...event.toJSON() }) as Readonly<Record<string, unknown>>;
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.partitionKey,
      event.eventType,
      event.version,
      payload,
      event.occurredAt,
      0,
      event.occurredAt,
    );
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.partitionKey,
      state.eventType,
      state.eventVersion,
      state.payload,
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
      state.lastError,
    );
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  get lastError(): string | undefined {
    return this._lastError;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt.getTime() <= now.getTime());
  }

  markPublished(at: Date): void {
    if (!this.isPending()) {
      throw new InvariantViolationError(`outbox message ${this.id} is already published`);
    }
    this._publishedAt = at;
    this._nextAttemptAt = undefined;
    this._lastError = undefined;
  }

  /** Increments attempts and schedules the next try with capped exponential backoff. */
  scheduleRetry(now: Date, error?: string, backoff: OutboxBackoff = DEFAULT_OUTBOX_BACKOFF): void {
    if (!this.isPending()) {
      throw new InvariantViolationError(`outbox message ${this.id} is already published`);
    }
    this._attempts += 1;
    const exponent = Math.min(this._attempts - 1, 30);
    const delay = Math.min(backoff.baseDelayMs * 2 ** exponent, backoff.maxDelayMs);
    this._nextAttemptAt = new Date(now.getTime() + delay);
    this._lastError = error?.slice(0, 1000);
  }

  toState(): OutboxMessageState {
    return {
      id: this.id,
      aggregateId: this.aggregateId,
      partitionKey: this.partitionKey,
      eventType: this.eventType,
      eventVersion: this.eventVersion,
      payload: this.payload,
      occurredAt: this.occurredAt,
      attempts: this._attempts,
      nextAttemptAt: this._nextAttemptAt,
      publishedAt: this._publishedAt,
      lastError: this._lastError,
    };
  }
}
