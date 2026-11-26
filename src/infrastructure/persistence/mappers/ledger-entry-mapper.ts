import { LedgerDirection, WalletLedgerEntry } from '../../../domain/wallet/wallet-ledger-entry';
import { LedgerEntryRecord } from '../records/ledger-entry-record';
import { enumFromColumn, moneyFromColumn } from './column-values';

const DIRECTIONS = Object.values(LedgerDirection);

export function toLedgerEntryRecord(entry: WalletLedgerEntry): LedgerEntryRecord {
  return LedgerEntryRecord.of({
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    direction: entry.direction,
    amount: entry.money.toString(),
    currency: entry.money.currency,
    balanceBefore: entry.balanceBefore.toString(),
    balanceAfter: entry.balanceAfter.toString(),
    walletVersion: entry.walletVersion,
    createdAt: entry.createdAt,
  });
}

export function toLedgerEntry(record: LedgerEntryRecord): WalletLedgerEntry {
  const { currency } = record;
  return WalletLedgerEntry.rehydrate({
    id: record.id,
    walletId: record.walletId,
    transactionId: record.transactionId,
    direction: enumFromColumn(DIRECTIONS, record.direction, 'wallet_ledger_entries.direction'),
    money: moneyFromColumn(record.amount, currency, 'wallet_ledger_entries.amount'),
    balanceBefore: moneyFromColumn(record.balanceBefore, currency, 'wallet_ledger_entries.balance_before'),
    balanceAfter: moneyFromColumn(record.balanceAfter, currency, 'wallet_ledger_entries.balance_after'),
    walletVersion: record.walletVersion,
    createdAt: record.createdAt,
  });
}
