import type { ReconciliationReport } from '../../../../src/application/ports/repositories';
import { Money } from '../../../../src/domain/money/money';
import type { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  WagerTransaction,
  WagerTransactionKind,
  type WagerTransactionState,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';

export const PLAYER_ID = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
export const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';
export const TRANSACTION_ID = '0192f298-345e-7e38-af88-e43f851a819d';
export const REFERENCED_TRANSACTION_ID = '0192f298-345e-7e38-af88-e43f851a8100';
export const PROVIDER_ID = 'provider-a';
export const CREATED_AT = new Date('2026-07-29T15:00:00.000Z');
export const PROCESSED_AT = new Date('2026-07-29T15:00:00.250Z');

export function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

export function walletFixture(overrides: { balance?: string; version?: number; id?: string } = {}): Wallet {
  return Wallet.rehydrate({
    id: overrides.id ?? WALLET_ID,
    playerId: PLAYER_ID,
    currency: 'BRL',
    balance: brl(overrides.balance ?? '1000.00'),
    version: overrides.version ?? 1,
    createdAt: CREATED_AT,
    updatedAt: PROCESSED_AT,
  });
}

/** A BET in the given status; outcome fields follow the status unless overridden. */
export function transactionFixture(overrides: Partial<WagerTransactionState> = {}): WagerTransaction {
  const status = overrides.status ?? WagerTransactionStatus.Processed;
  const terminal = status !== WagerTransactionStatus.Pending && status !== WagerTransactionStatus.PendingReference;
  return WagerTransaction.rehydrate({
    id: TRANSACTION_ID,
    providerId: PROVIDER_ID,
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: 'a'.repeat(64),
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: brl('25.00'),
    createdAt: CREATED_AT,
    status,
    processedAt: status === WagerTransactionStatus.Processed ? PROCESSED_AT : undefined,
    resultBalance: brl('975.00'),
    referenceAttempts: 0,
    updatedAt: terminal ? PROCESSED_AT : CREATED_AT,
    ...overrides,
  });
}

export function rejectedTransaction(code: FailureCode, balance = '10.00'): WagerTransaction {
  return transactionFixture({
    status: WagerTransactionStatus.Rejected,
    failureCode: code,
    resultBalance: brl(balance),
  });
}

export function ledgerEntryFixture(walletVersion: number, direction = LedgerDirection.Debit): WalletLedgerEntry {
  const before = brl('1000.00');
  const money = brl('25.00');
  return WalletLedgerEntry.rehydrate({
    id: `0192f2a0-0000-7000-8000-${String(walletVersion).padStart(12, '0')}`,
    walletId: WALLET_ID,
    transactionId: TRANSACTION_ID,
    direction,
    money,
    balanceBefore: before,
    balanceAfter: direction === LedgerDirection.Debit ? before.subtract(money) : before.add(money),
    walletVersion,
    createdAt: PROCESSED_AT,
  });
}

export function reconciliationFixture(overrides: Partial<ReconciliationReport> = {}): ReconciliationReport {
  return {
    id: '0192f2b0-0000-7000-8000-000000000001',
    walletId: WALLET_ID,
    storedBalance: brl('975.00'),
    calculatedBalance: brl('975.00'),
    difference: Money.zero('BRL'),
    consistent: true,
    checkedEntries: 42,
    walletVersion: 43,
    issues: [],
    checkedAt: PROCESSED_AT,
    ...overrides,
  };
}

/** The challenge's example body for POST /wagering/transactions. */
export function wagerRequestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: PROVIDER_ID,
    externalTransactionId: 'transaction-123',
    playerId: PLAYER_ID,
    walletId: WALLET_ID,
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
    ...overrides,
  };
}
