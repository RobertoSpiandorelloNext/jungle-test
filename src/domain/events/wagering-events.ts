import { type MoneyProps } from '../money/money';
import { FailureCode } from '../wagering/failure-code';
import { WagerTransaction, WagerTransactionKind } from '../wagering/wager-transaction';
import { type EventMetadata, IntegrationEvent } from './integration-event';

interface WagerTransactionRef {
  readonly transactionId: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerTransactionKind;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId: string | null;
}

function describe(tx: WagerTransaction): WagerTransactionRef {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
  };
}

function requireDate(value: Date | undefined, field: string): string {
  if (value === undefined) throw new Error(`${field} is required to build this event`);
  return value.toISOString();
}

export interface WagerTransactionProcessedData extends WagerTransactionRef {
  readonly referenceTransactionId: string | null;
  readonly balance: MoneyProps | null;
  readonly processedAt: string;
}

/** Any applied transaction, including LOSS (which does not move the balance). */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  override readonly eventType = 'WagerTransactionProcessed';
  override readonly version = 1;

  static from(tx: WagerTransaction, meta: EventMetadata): WagerTransactionProcessed {
    return new WagerTransactionProcessed({
      ...meta,
      aggregateId: tx.id,
      partitionKey: tx.walletId,
      data: {
        ...describe(tx),
        referenceTransactionId: tx.referenceTransactionId ?? null,
        balance: tx.resultBalance?.toJSON() ?? null,
        processedAt: requireDate(tx.processedAt, 'processedAt'),
      },
    });
  }
}

export interface WagerTransactionRejectedData extends WagerTransactionRef {
  readonly failureCode: FailureCode;
  readonly balance: MoneyProps | null;
  readonly rejectedAt: string;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  override readonly eventType = 'WagerTransactionRejected';
  override readonly version = 1;

  static from(tx: WagerTransaction, meta: EventMetadata): WagerTransactionRejected {
    if (tx.failureCode === undefined) throw new Error('failureCode is required to build this event');
    return new WagerTransactionRejected({
      ...meta,
      aggregateId: tx.id,
      partitionKey: tx.walletId,
      data: {
        ...describe(tx),
        failureCode: tx.failureCode,
        balance: tx.resultBalance?.toJSON() ?? null,
        rejectedAt: tx.updatedAt.toISOString(),
      },
    });
  }
}

export interface WagerTransactionPendingReferenceData extends WagerTransactionRef {
  readonly nextAttemptAt: string;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  override readonly eventType = 'WagerTransactionPendingReference';
  override readonly version = 1;

  static from(tx: WagerTransaction, meta: EventMetadata): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference({
      ...meta,
      aggregateId: tx.id,
      partitionKey: tx.walletId,
      data: {
        ...describe(tx),
        nextAttemptAt: requireDate(tx.nextReferenceAttemptAt, 'nextReferenceAttemptAt'),
      },
    });
  }
}

export interface WagerTransactionFailedData extends WagerTransactionRef {
  readonly failureCode: FailureCode;
  readonly failedAt: string;
}

export class WagerTransactionFailed extends IntegrationEvent<WagerTransactionFailedData> {
  override readonly eventType = 'WagerTransactionFailed';
  override readonly version = 1;

  static from(tx: WagerTransaction, meta: EventMetadata): WagerTransactionFailed {
    if (tx.failureCode === undefined) throw new Error('failureCode is required to build this event');
    return new WagerTransactionFailed({
      ...meta,
      aggregateId: tx.id,
      partitionKey: tx.walletId,
      data: { ...describe(tx), failureCode: tx.failureCode, failedAt: tx.updatedAt.toISOString() },
    });
  }
}
