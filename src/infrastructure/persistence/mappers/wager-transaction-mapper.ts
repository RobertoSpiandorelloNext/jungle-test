import { PermanentInfrastructureError } from '../../../application/errors';
import { Money } from '../../../domain/money/money';
import { FailureCode, isFailureCode } from '../../../domain/wagering/failure-code';
import {
  WagerTransaction,
  WagerTransactionKind,
  type WagerTransactionState,
  WagerTransactionStatus,
} from '../../../domain/wagering/wager-transaction';
import { type RecordData } from '../records/record-data';
import { WagerTransactionRecord } from '../records/wager-transaction-record';
import { enumFromColumn, moneyFromColumn, nullable, optional } from './column-values';

const KINDS = Object.values(WagerTransactionKind);
const STATUSES = Object.values(WagerTransactionStatus);

/** Columns a transaction may change after it was inserted (the business columns are immutable). */
export type WagerTransactionChanges = Pick<
  RecordData<WagerTransactionRecord>,
  | 'status'
  | 'referenceTransactionId'
  | 'failureCode'
  | 'resultBalanceAmount'
  | 'resultBalanceCurrency'
  | 'referenceAttempts'
  | 'nextReferenceAttemptAt'
  | 'updatedAt'
  | 'processedAt'
>;

export function toWagerTransactionRecord(tx: WagerTransaction): WagerTransactionRecord {
  const state = tx.toState();
  return WagerTransactionRecord.of({
    id: state.id,
    providerId: state.providerId,
    externalTransactionId: state.externalTransactionId,
    idempotencyKey: state.idempotencyKey,
    payloadHash: state.payloadHash,
    walletId: state.walletId,
    playerId: state.playerId,
    roundId: state.roundId,
    gameId: state.gameId,
    kind: state.kind,
    amount: state.money.toString(),
    currency: state.money.currency,
    referenceExternalTransactionId: nullable(state.referenceExternalTransactionId),
    correlationId: nullable(state.correlationId),
    createdAt: state.createdAt,
    ...changesFromState(state),
  });
}

export function toWagerTransactionChanges(tx: WagerTransaction): WagerTransactionChanges {
  return changesFromState(tx.toState());
}

function changesFromState(state: WagerTransactionState): WagerTransactionChanges {
  return {
    status: state.status,
    referenceTransactionId: nullable(state.referenceTransactionId),
    failureCode: nullable(state.failureCode),
    resultBalanceAmount: state.resultBalance?.toString() ?? null,
    resultBalanceCurrency: state.resultBalance?.currency ?? null,
    referenceAttempts: state.referenceAttempts,
    nextReferenceAttemptAt: nullable(state.nextReferenceAttemptAt),
    updatedAt: state.updatedAt,
    processedAt: nullable(state.processedAt),
  };
}

export function toWagerTransaction(record: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: record.id,
    providerId: record.providerId,
    externalTransactionId: record.externalTransactionId,
    idempotencyKey: record.idempotencyKey,
    payloadHash: record.payloadHash,
    walletId: record.walletId,
    playerId: record.playerId,
    roundId: record.roundId,
    gameId: record.gameId,
    kind: enumFromColumn(KINDS, record.kind, 'wager_transactions.kind'),
    money: moneyFromColumn(record.amount, record.currency, 'wager_transactions.amount'),
    referenceExternalTransactionId: optional(record.referenceExternalTransactionId),
    correlationId: optional(record.correlationId),
    createdAt: record.createdAt,
    status: enumFromColumn(STATUSES, record.status, 'wager_transactions.status'),
    referenceTransactionId: optional(record.referenceTransactionId),
    failureCode: record.failureCode === null ? undefined : failureCodeFromColumn(record.failureCode),
    processedAt: optional(record.processedAt),
    resultBalance: resultBalanceFromColumns(record),
    referenceAttempts: record.referenceAttempts,
    nextReferenceAttemptAt: optional(record.nextReferenceAttemptAt),
    updatedAt: record.updatedAt,
  });
}

function failureCodeFromColumn(value: string): FailureCode {
  if (isFailureCode(value)) return value;
  throw new PermanentInfrastructureError('Column wager_transactions.failure_code holds an unknown failure code');
}

function resultBalanceFromColumns(record: WagerTransactionRecord): Money | undefined {
  const { resultBalanceAmount: amount, resultBalanceCurrency: currency } = record;
  if (amount === null || currency === null) return undefined;
  return moneyFromColumn(amount, currency, 'wager_transactions.result_balance_amount');
}
