/**
 * Errors raised by use cases and by infrastructure adapters (translated from
 * driver/broker errors). Each carries a stable `code` and whether retrying the
 * same request can succeed (`retryable`), which drives HTTP status codes and
 * SQS ack/retry/DLQ decisions.
 */
export abstract class ApplicationError extends Error {
  abstract readonly code: string;
  abstract readonly retryable: boolean;

  protected constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class WalletNotFoundError extends ApplicationError {
  override readonly code = 'WALLET_NOT_FOUND';
  override readonly retryable = false;

  constructor(readonly walletId: string) {
    super(`Wallet ${walletId} not found`);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  override readonly code = 'WALLET_ALREADY_EXISTS';
  override readonly retryable = false;

  constructor(
    readonly playerId: string,
    readonly currency: string,
  ) {
    super(`Player ${playerId} already has a ${currency} wallet`);
  }
}

export class TransactionNotFoundError extends ApplicationError {
  override readonly code = 'TRANSACTION_NOT_FOUND';
  override readonly retryable = false;

  constructor(description: string) {
    super(`Wager transaction ${description} not found`);
  }
}

/** Same idempotency key (per provider) reused with a different business payload. */
export class IdempotencyConflictError extends ApplicationError {
  override readonly code = 'IDEMPOTENCY_KEY_CONFLICT';
  override readonly retryable = false;

  constructor(
    readonly idempotencyKey: string,
    readonly existingTransactionId: string,
  ) {
    super(`Idempotency key ${idempotencyKey} was already used with a different payload`);
  }
}

/** Same (providerId, externalTransactionId) submitted under a different idempotency key. */
export class ExternalTransactionConflictError extends ApplicationError {
  override readonly code = 'EXTERNAL_TRANSACTION_CONFLICT';
  override readonly retryable = false;

  constructor(
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly existingTransactionId: string,
  ) {
    super(`External transaction ${providerId}/${externalTransactionId} already exists under another idempotency key`);
  }
}

/** Same (consumerName, messageId) delivered with a different body. */
export class InboxConflictError extends ApplicationError {
  override readonly code = 'INBOX_MESSAGE_CONFLICT';
  override readonly retryable = false;

  constructor(readonly messageId: string) {
    super(`Message ${messageId} was already consumed with a different payload`);
  }
}

export class InvalidCursorError extends ApplicationError {
  override readonly code = 'INVALID_CURSOR';
  override readonly retryable = false;

  constructor() {
    super('The pagination cursor is invalid');
  }
}

export type TransientReason =
  | 'LOCK_TIMEOUT'
  | 'DEADLOCK'
  | 'SERIALIZATION_FAILURE'
  | 'CONCURRENCY_CONFLICT'
  | 'DATABASE_UNAVAILABLE'
  | 'BROKER_UNAVAILABLE';

/** Temporary infrastructure condition: the very same request may succeed later. */
export class TransientInfrastructureError extends ApplicationError {
  override readonly retryable = true;
  override readonly code: TransientReason;

  constructor(
    readonly reason: TransientReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.code = reason;
  }
}

/**
 * A unique constraint fired for a write the caller may want to resolve by
 * re-reading (e.g. two instances inserting the same idempotency key).
 */
export class UniqueViolationError extends ApplicationError {
  override readonly code = 'UNIQUE_VIOLATION';
  override readonly retryable = false;

  constructor(
    readonly constraint: string,
    options?: { cause?: unknown },
  ) {
    super(`Unique constraint ${constraint} violated`, options);
  }
}

/** Any other infrastructure failure that retrying the same request will not fix. */
export class PermanentInfrastructureError extends ApplicationError {
  override readonly code = 'PERMANENT_INFRASTRUCTURE_ERROR';
  override readonly retryable = false;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}
