import { describe, expect, test } from 'bun:test';
import {
  ApplicationError,
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  InvalidCursorError,
  PermanentInfrastructureError,
  TransactionNotFoundError,
  TransientInfrastructureError,
  type TransientReason,
  UniqueViolationError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
} from '../../../src/application/errors';

/*
 * `code` and `retryable` are the contract the HTTP layer (status codes) and the
 * SQS consumer (ack / retry / DLQ) rely on, so they are pinned here.
 */
describe('application errors', () => {
  test.each([
    ['WalletNotFoundError', () => new WalletNotFoundError('w-1'), 'WALLET_NOT_FOUND'],
    ['WalletAlreadyExistsError', () => new WalletAlreadyExistsError('p-1', 'BRL'), 'WALLET_ALREADY_EXISTS'],
    ['TransactionNotFoundError', () => new TransactionNotFoundError('tx-1'), 'TRANSACTION_NOT_FOUND'],
    ['IdempotencyConflictError', () => new IdempotencyConflictError('key-1', 'tx-1'), 'IDEMPOTENCY_KEY_CONFLICT'],
    [
      'ExternalTransactionConflictError',
      () => new ExternalTransactionConflictError('provider-a', 'ext-1', 'tx-1'),
      'EXTERNAL_TRANSACTION_CONFLICT',
    ],
    ['InboxConflictError', () => new InboxConflictError('msg-1'), 'INBOX_MESSAGE_CONFLICT'],
    ['InvalidCursorError', () => new InvalidCursorError(), 'INVALID_CURSOR'],
    ['UniqueViolationError', () => new UniqueViolationError('uq_x'), 'UNIQUE_VIOLATION'],
    ['PermanentInfrastructureError', () => new PermanentInfrastructureError('boom'), 'PERMANENT_INFRASTRUCTURE_ERROR'],
  ])('%s is a non-retryable ApplicationError with a stable code', (name, create, code) => {
    const error = create();

    expect(error).toBeInstanceOf(ApplicationError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(name);
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(false);
    expect(error.message.length).toBeGreaterThan(0);
  });

  test.each<[TransientReason]>([
    ['LOCK_TIMEOUT'],
    ['DEADLOCK'],
    ['SERIALIZATION_FAILURE'],
    ['CONCURRENCY_CONFLICT'],
    ['DATABASE_UNAVAILABLE'],
    ['BROKER_UNAVAILABLE'],
  ])('TransientInfrastructureError(%s) is retryable and uses the reason as its code', (reason) => {
    const error = new TransientInfrastructureError(reason, 'temporary');

    expect(error).toBeInstanceOf(ApplicationError);
    expect(error.retryable).toBe(true);
    expect(error.code).toBe(reason);
    expect(error.reason).toBe(reason);
  });

  test('infrastructure errors keep the driver error as their cause', () => {
    const driverError = new Error('connection terminated');

    expect(new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'db down', { cause: driverError }).cause).toBe(
      driverError,
    );
    expect(new UniqueViolationError('uq_x', { cause: driverError }).cause).toBe(driverError);
    expect(new PermanentInfrastructureError('broken', { cause: driverError }).cause).toBe(driverError);
  });

  test('conflict errors expose what they conflict with', () => {
    const idempotency = new IdempotencyConflictError('provider-a:ext-1', 'tx-1');
    const external = new ExternalTransactionConflictError('provider-a', 'ext-1', 'tx-2');
    const unique = new UniqueViolationError('uq_wager_tx_provider_idempotency');

    expect([idempotency.idempotencyKey, idempotency.existingTransactionId]).toEqual(['provider-a:ext-1', 'tx-1']);
    expect([external.providerId, external.externalTransactionId, external.existingTransactionId]).toEqual([
      'provider-a',
      'ext-1',
      'tx-2',
    ]);
    expect(unique.constraint).toBe('uq_wager_tx_provider_idempotency');
  });
});
