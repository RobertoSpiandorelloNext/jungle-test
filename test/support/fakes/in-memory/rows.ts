import { type ReconciliationReport } from '../../../../src/application/ports/repositories';
import { InboxMessage, type InboxMessageState } from '../../../../src/domain/messaging/inbox-message';
import { OutboxMessage, type OutboxMessageState } from '../../../../src/domain/messaging/outbox-message';
import {
  WagerTransaction,
  WagerTransactionKind,
  type WagerTransactionState,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { Wallet, type WalletState } from '../../../../src/domain/wallet/wallet';
import { type LedgerEntryState, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { type TableDefinition } from './table';

/*
 * Rows are immutable snapshots of domain state, copied on the way in and on the
 * way out, so a domain object returned by a repository never aliases stored
 * state: like with a real database, a change only persists through an explicit
 * repository write.
 */

export type WalletRow = WalletState;
export type TransactionRow = WagerTransactionState;
export type LedgerRow = LedgerEntryState;
export type InboxRow = InboxMessageState;
export type OutboxRow = OutboxMessageState;
export type ReconciliationRow = ReconciliationReport;

const KEY_SEPARATOR = '\u0000';

function compositeKey(...parts: readonly (string | number)[]): string {
  return parts.join(KEY_SEPARATOR);
}

export function inboxKey(consumerName: string, messageId: string): string {
  return compositeKey(consumerName, messageId);
}

export function isReversalKind(kind: WagerTransactionKind): boolean {
  return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
}

export function isProcessedReversal(row: TransactionRow): boolean {
  return isReversalKind(row.kind) && row.status === WagerTransactionStatus.Processed;
}

export const walletsTable: TableDefinition<WalletRow> = {
  name: 'wallets',
  primaryKey: { name: 'wallets_pkey', key: (row) => row.id },
  uniqueIndexes: [{ name: 'uq_wallets_player_currency', key: (row) => compositeKey(row.playerId, row.currency) }],
};

export const transactionsTable: TableDefinition<TransactionRow> = {
  name: 'wager_transactions',
  primaryKey: { name: 'wager_transactions_pkey', key: (row) => row.id },
  uniqueIndexes: [
    { name: 'uq_wager_tx_provider_external', key: (row) => compositeKey(row.providerId, row.externalTransactionId) },
    { name: 'uq_wager_tx_provider_idempotency', key: (row) => compositeKey(row.providerId, row.idempotencyKey) },
    {
      name: 'uq_wager_tx_opening_per_wallet',
      key: (row) => (row.kind === WagerTransactionKind.Opening ? row.walletId : null),
    },
    {
      name: 'uq_wager_tx_single_reversal',
      key: (row) => (isProcessedReversal(row) ? (row.referenceTransactionId ?? null) : null),
    },
  ],
};

export const ledgerTable: TableDefinition<LedgerRow> = {
  name: 'wallet_ledger_entries',
  primaryKey: { name: 'wallet_ledger_entries_pkey', key: (row) => row.id },
  uniqueIndexes: [
    { name: 'uq_ledger_transaction', key: (row) => row.transactionId },
    { name: 'uq_ledger_wallet_version', key: (row) => compositeKey(row.walletId, row.walletVersion) },
  ],
};

export const inboxTable: TableDefinition<InboxRow> = {
  name: 'inbox_messages',
  primaryKey: { name: 'pk_inbox_messages', key: (row) => inboxKey(row.consumerName, row.messageId) },
  uniqueIndexes: [],
};

export const outboxTable: TableDefinition<OutboxRow> = {
  name: 'outbox_messages',
  primaryKey: { name: 'outbox_messages_pkey', key: (row) => row.id },
  uniqueIndexes: [],
};

export const reconciliationsTable: TableDefinition<ReconciliationRow> = {
  name: 'wallet_reconciliations',
  primaryKey: { name: 'wallet_reconciliations_pkey', key: (row) => row.id },
  uniqueIndexes: [],
};

export function copyDate(date: Date): Date {
  return new Date(date.getTime());
}

function copyOptionalDate(date: Date | undefined): Date | undefined {
  return date === undefined ? undefined : copyDate(date);
}

export function walletToRow(wallet: Wallet): WalletRow {
  return copyWalletRow(wallet.toState());
}

export function walletFromRow(row: WalletRow): Wallet {
  return Wallet.rehydrate(copyWalletRow(row));
}

function copyWalletRow(row: WalletRow): WalletRow {
  return { ...row, createdAt: copyDate(row.createdAt), updatedAt: copyDate(row.updatedAt) };
}

export function transactionToRow(tx: WagerTransaction): TransactionRow {
  return copyTransactionRow(tx.toState());
}

export function transactionFromRow(row: TransactionRow): WagerTransaction {
  return WagerTransaction.rehydrate(copyTransactionRow(row));
}

function copyTransactionRow(row: TransactionRow): TransactionRow {
  return {
    ...row,
    createdAt: copyDate(row.createdAt),
    updatedAt: copyDate(row.updatedAt),
    processedAt: copyOptionalDate(row.processedAt),
    nextReferenceAttemptAt: copyOptionalDate(row.nextReferenceAttemptAt),
  };
}

export function ledgerEntryToRow(entry: WalletLedgerEntry): LedgerRow {
  return {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    direction: entry.direction,
    money: entry.money,
    balanceBefore: entry.balanceBefore,
    balanceAfter: entry.balanceAfter,
    walletVersion: entry.walletVersion,
    createdAt: copyDate(entry.createdAt),
  };
}

export function ledgerEntryFromRow(row: LedgerRow): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({ ...row, createdAt: copyDate(row.createdAt) });
}

export function inboxToRow(message: InboxMessage): InboxRow {
  return {
    messageId: message.messageId,
    consumerName: message.consumerName,
    payloadHash: message.payloadHash,
    receivedAt: copyDate(message.receivedAt),
    processedAt: copyOptionalDate(message.processedAt),
  };
}

export function inboxFromRow(row: InboxRow): InboxMessage {
  return InboxMessage.rehydrate({
    ...row,
    receivedAt: copyDate(row.receivedAt),
    processedAt: copyOptionalDate(row.processedAt),
  });
}

/** The payload goes through a JSON round trip, as it would through a `jsonb` column. */
export function outboxToRow(message: OutboxMessage): OutboxRow {
  const state = message.toState();
  return {
    ...state,
    payload: jsonRoundTrip(state.payload),
    occurredAt: copyDate(state.occurredAt),
    nextAttemptAt: copyOptionalDate(state.nextAttemptAt),
    publishedAt: copyOptionalDate(state.publishedAt),
  };
}

export function outboxFromRow(row: OutboxRow): OutboxMessage {
  return OutboxMessage.rehydrate({
    ...row,
    occurredAt: copyDate(row.occurredAt),
    nextAttemptAt: copyOptionalDate(row.nextAttemptAt),
    publishedAt: copyOptionalDate(row.publishedAt),
  });
}

export function reconciliationToRow(report: ReconciliationReport): ReconciliationRow {
  return { ...report, issues: Object.freeze([...report.issues]), checkedAt: copyDate(report.checkedAt) };
}

export function reconciliationFromRow(row: ReconciliationRow): ReconciliationReport {
  return { ...row, issues: [...row.issues], checkedAt: copyDate(row.checkedAt) };
}

function jsonRoundTrip(payload: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(JSON.stringify(payload));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('outbox payloads must serialize to a JSON object');
  }
  return deepFreeze(parsed as Record<string, unknown>);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
