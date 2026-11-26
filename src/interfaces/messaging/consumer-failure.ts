import {
  ApplicationError,
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  PermanentInfrastructureError,
  TransientInfrastructureError,
  WalletNotFoundError,
} from '../../application/errors';
import { InvalidMoneyError } from '../../domain/money/money';
import { DomainError } from '../../domain/shared/domain-error';
import { InvalidWagerTransactionError } from '../../domain/wagering/wager-transaction';
import { describeError } from '../../infrastructure/messaging/sqs-errors';

/** Category stored in the `failureReason` attribute of dead-lettered messages. */
export type DeadLetterReason =
  /** The body is not JSON. */
  | 'INVALID_JSON'
  /** The envelope or its data violates the message contract. */
  | 'INVALID_MESSAGE'
  /** The operation violates a domain rule (e.g. REFUND without reference). */
  | 'INVALID_TRANSACTION'
  /** Idempotency key, external transaction id or message id reused with another payload. */
  | 'CONFLICT'
  | 'WALLET_NOT_FOUND'
  /** Infrastructure failure that retrying will not fix. */
  | 'PERMANENT_FAILURE'
  /** Transient failures until the attempt limit was reached. */
  | 'RETRIES_EXHAUSTED';

/**
 * How the consumer settles a message whose processing threw:
 * - `permanent`: redelivering the same message cannot succeed → dead-letter queue;
 * - `transient`: it may succeed later → retry with backoff, dead-letter queue once
 *   the attempt limit is reached.
 *
 * Business rejections (insufficient funds, reference rules...) are not errors: the
 * use case returns a REJECTED transaction and the message is acknowledged.
 */
export type ConsumerFailure =
  | {
      readonly kind: 'permanent';
      readonly reason: Exclude<DeadLetterReason, 'RETRIES_EXHAUSTED'>;
      readonly code: string;
      readonly detail: string;
    }
  | { readonly kind: 'transient'; readonly code: string; readonly detail: string };

export function classifyConsumerError(error: unknown): ConsumerFailure {
  if (error instanceof InvalidMoneyError || error instanceof InvalidWagerTransactionError) {
    return permanent('INVALID_TRANSACTION', error);
  }
  if (
    error instanceof IdempotencyConflictError ||
    error instanceof ExternalTransactionConflictError ||
    error instanceof InboxConflictError
  ) {
    return permanent('CONFLICT', error);
  }
  if (error instanceof WalletNotFoundError) return permanent('WALLET_NOT_FOUND', error);
  if (error instanceof PermanentInfrastructureError) return permanent('PERMANENT_FAILURE', error);
  if (error instanceof TransientInfrastructureError) {
    return { kind: 'transient', code: error.reason, detail: error.message };
  }
  // Anything else (unique violations still racing, unexpected domain or programming
  // errors, broker failures) is retried; the attempt limit sends a persistent
  // failure to the dead-letter queue instead of blocking its message group forever.
  if (error instanceof ApplicationError || error instanceof DomainError) {
    return { kind: 'transient', code: error.code, detail: error.message };
  }
  return { kind: 'transient', code: 'UNEXPECTED_ERROR', detail: describeError(error) };
}

function permanent(
  reason: Exclude<DeadLetterReason, 'RETRIES_EXHAUSTED'>,
  error: ApplicationError | DomainError,
): ConsumerFailure {
  return { kind: 'permanent', reason, code: error.code, detail: error.message };
}
