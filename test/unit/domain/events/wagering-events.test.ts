import { describe, expect, test } from 'bun:test';
import { type EventMetadata } from '../../../../src/domain/events/integration-event';
import {
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  type WagerTransactionProcessedData,
  WagerTransactionRejected,
} from '../../../../src/domain/events/wagering-events';
import { Money } from '../../../../src/domain/money/money';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import { type WagerTransaction, WagerTransactionKind } from '../../../../src/domain/wagering/wager-transaction';
import {
  aWagerTransaction,
  brl,
  GAME_ID,
  instant,
  PLAYER_ID,
  PROVIDER_ID,
  ROUND_ID,
  WALLET_ID,
} from '../../../support/fakes';
import { expectJsonSafe } from './json-safety';

const DECIDED_AT = instant('2026-07-29T15:00:05.000Z');
const NEXT_ATTEMPT = instant('2026-07-29T15:00:06.000Z');
const META: EventMetadata = { eventId: 'event-1', correlationId: 'corr-1', occurredAt: DECIDED_AT };
const BET_ID = '0192f298-0000-7000-8000-0000000000b1';

function bet(): WagerTransaction {
  return aWagerTransaction({ externalTransactionId: 'transaction-123' });
}

function refund(): WagerTransaction {
  return aWagerTransaction({
    kind: WagerTransactionKind.Refund,
    externalTransactionId: 'refund-1',
    referenceExternalTransactionId: 'transaction-123',
  });
}

type TransactionDescription = Omit<WagerTransactionProcessedData, 'referenceTransactionId' | 'balance' | 'processedAt'>;

/** The fields every wagering event repeats about its transaction. */
function describeTx(tx: WagerTransaction, referenceExternalTransactionId: string | null): TransactionDescription {
  return {
    transactionId: tx.id,
    providerId: PROVIDER_ID,
    externalTransactionId: tx.externalTransactionId,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind: tx.kind,
    money: { amount: '25.00', currency: 'BRL' },
    referenceExternalTransactionId,
  };
}

describe('WagerTransactionProcessed', () => {
  test('describes the applied transaction and the balance observed', () => {
    const tx = bet();
    tx.markProcessed(undefined, DECIDED_AT, brl('975.00'));

    const event = WagerTransactionProcessed.from(tx, META);

    expect(event.eventType).toBe('WagerTransactionProcessed');
    expect(event.version).toBe(1);
    expect(event.aggregateId).toBe(tx.id);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data).toEqual({
      ...describeTx(tx, null),
      referenceTransactionId: null,
      balance: { amount: '975.00', currency: 'BRL' },
      processedAt: '2026-07-29T15:00:05.000Z',
    });
    expect(event.data.money).not.toBeInstanceOf(Money);
    expectJsonSafe(event.data);
  });

  test('serializes the challenge envelope: type and version from the class, the transaction as aggregate', () => {
    const tx = bet();
    tx.markProcessed(undefined, DECIDED_AT, brl('975.00'));
    const event = WagerTransactionProcessed.from(tx, { ...META, causationId: 'msg-123' });

    const envelope = event.toJSON();

    expect(envelope).toEqual({
      eventId: 'event-1',
      eventType: 'WagerTransactionProcessed',
      aggregateId: tx.id,
      correlationId: 'corr-1',
      causationId: 'msg-123',
      occurredAt: '2026-07-29T15:00:05.000Z',
      version: 1,
      data: event.data,
    });
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });

  test('includes the resolved reference of a reversal', () => {
    const tx = refund();
    tx.markProcessed(BET_ID, DECIDED_AT, brl('1000.00'));

    const event = WagerTransactionProcessed.from(tx, META);

    expect(event.data.referenceExternalTransactionId).toBe('transaction-123');
    expect(event.data.referenceTransactionId).toBe(BET_ID);
  });

  test('is emitted for LOSS too, with the unchanged balance', () => {
    const tx = aWagerTransaction({ kind: WagerTransactionKind.Loss, externalTransactionId: 'loss-1', money: brl('0.00') });
    tx.markProcessed(undefined, DECIDED_AT, brl('975.00'));

    const event = WagerTransactionProcessed.from(tx, META);

    expect(event.data.kind).toBe(WagerTransactionKind.Loss);
    expect(event.data.money).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(event.data.balance).toEqual({ amount: '975.00', currency: 'BRL' });
  });

  test('cannot be built for a transaction that was not processed', () => {
    expect(() => WagerTransactionProcessed.from(bet(), META)).toThrow('processedAt is required');
  });
});

describe('WagerTransactionRejected', () => {
  test('carries the failure code and the balance observed at the rejection', () => {
    const tx = bet();
    tx.reject(FailureCode.InsufficientFunds, DECIDED_AT, brl('10.00'));

    const event = WagerTransactionRejected.from(tx, META);

    expect(event.eventType).toBe('WagerTransactionRejected');
    expect(event.version).toBe(1);
    expect(event.aggregateId).toBe(tx.id);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data).toEqual({
      ...describeTx(tx, null),
      failureCode: FailureCode.InsufficientFunds,
      balance: { amount: '10.00', currency: 'BRL' },
      rejectedAt: '2026-07-29T15:00:05.000Z',
    });
    expectJsonSafe(event.data);
  });

  test('cannot be built for a transaction without a failure code', () => {
    expect(() => WagerTransactionRejected.from(bet(), META)).toThrow('failureCode is required');
  });
});

describe('WagerTransactionPendingReference', () => {
  test('announces when the missing reference will be looked up again', () => {
    const tx = refund();
    tx.markPendingReference(NEXT_ATTEMPT, brl('1000.00'), DECIDED_AT);

    const event = WagerTransactionPendingReference.from(tx, META);

    expect(event.eventType).toBe('WagerTransactionPendingReference');
    expect(event.version).toBe(1);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data).toEqual({
      ...describeTx(tx, 'transaction-123'),
      nextAttemptAt: '2026-07-29T15:00:06.000Z',
    });
    expectJsonSafe(event.data);
  });

  test('cannot be built for a transaction that is not waiting', () => {
    expect(() => WagerTransactionPendingReference.from(refund(), META)).toThrow('nextReferenceAttemptAt is required');
  });
});

describe('WagerTransactionFailed', () => {
  test('carries the infrastructure failure code', () => {
    const tx = refund();
    tx.markPendingReference(NEXT_ATTEMPT, brl('1000.00'), DECIDED_AT);
    tx.fail(FailureCode.ProcessingFailed, DECIDED_AT);

    const event = WagerTransactionFailed.from(tx, META);

    expect(event.eventType).toBe('WagerTransactionFailed');
    expect(event.version).toBe(1);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data.failureCode).toBe(FailureCode.ProcessingFailed);
    expect(event.data.failedAt).toBe('2026-07-29T15:00:05.000Z');
    expectJsonSafe(event.data);
  });

  test('cannot be built without a failure code', () => {
    expect(() => WagerTransactionFailed.from(refund(), META)).toThrow('failureCode is required');
  });
});

test('every event type is distinct and named after its class', () => {
  const processed = bet();
  processed.markProcessed(undefined, DECIDED_AT, brl('1.00'));
  const rejected = bet();
  rejected.reject(FailureCode.InsufficientFunds, DECIDED_AT, brl('1.00'));
  const pending = refund();
  pending.markPendingReference(NEXT_ATTEMPT, brl('1.00'), DECIDED_AT);
  const failed = refund();
  failed.fail(FailureCode.ProcessingFailed, DECIDED_AT);

  const events = [
    WagerTransactionProcessed.from(processed, META),
    WagerTransactionRejected.from(rejected, META),
    WagerTransactionPendingReference.from(pending, META),
    WagerTransactionFailed.from(failed, META),
  ];

  const eventTypes: string[] = events.map((event) => event.eventType);

  expect(eventTypes).toEqual(events.map((event) => event.constructor.name));
  expect(new Set(eventTypes).size).toBe(events.length);
});
