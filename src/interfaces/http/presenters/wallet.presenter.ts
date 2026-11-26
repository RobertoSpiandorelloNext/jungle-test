import type { ReconciliationReport } from '../../../application/ports/repositories';
import type { LedgerPageResult } from '../../../application/wallets/wallet-queries';
import type { MoneyProps } from '../../../domain/money/money';
import type { Wallet } from '../../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../../domain/wallet/wallet-ledger-entry';

export interface CreatedWalletBody {
  readonly id: string;
  readonly playerId: string;
  readonly balance: MoneyProps;
  readonly version: number;
}

export interface WalletBody extends CreatedWalletBody {
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LedgerEntryBody {
  readonly id: string;
  readonly transactionId: string;
  readonly direction: string;
  readonly money: MoneyProps;
  readonly balanceBefore: MoneyProps;
  readonly balanceAfter: MoneyProps;
  readonly walletVersion: number;
  readonly createdAt: string;
}

export interface LedgerPageBody {
  readonly items: readonly LedgerEntryBody[];
  /** Opaque cursor of the next (older) page; null on the last page. */
  readonly nextCursor: string | null;
}

export interface ReconciliationBody {
  readonly walletId: string;
  readonly storedBalance: MoneyProps;
  readonly calculatedBalance: MoneyProps;
  readonly difference: MoneyProps;
  readonly consistent: boolean;
  readonly checkedEntries: number;
  readonly reconciliationId: string;
  readonly walletVersion: number;
  readonly issues: readonly string[];
  readonly checkedAt: string;
}

export function presentCreatedWallet(wallet: Wallet): CreatedWalletBody {
  return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
}

export function presentWallet(wallet: Wallet): WalletBody {
  return {
    ...presentCreatedWallet(wallet),
    createdAt: wallet.createdAt.toISOString(),
    updatedAt: wallet.updatedAt.toISOString(),
  };
}

export function presentLedgerPage(page: LedgerPageResult): LedgerPageBody {
  return { items: page.items.map(presentLedgerEntry), nextCursor: page.nextCursor };
}

function presentLedgerEntry(entry: WalletLedgerEntry): LedgerEntryBody {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    direction: entry.direction,
    money: entry.money.toJSON(),
    balanceBefore: entry.balanceBefore.toJSON(),
    balanceAfter: entry.balanceAfter.toJSON(),
    walletVersion: entry.walletVersion,
    createdAt: entry.createdAt.toISOString(),
  };
}

export function presentReconciliation(report: ReconciliationReport): ReconciliationBody {
  return {
    walletId: report.walletId,
    storedBalance: report.storedBalance.toJSON(),
    calculatedBalance: report.calculatedBalance.toJSON(),
    difference: report.difference.toJSON(),
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
    reconciliationId: report.id,
    walletVersion: report.walletVersion,
    issues: [...report.issues],
    checkedAt: report.checkedAt.toISOString(),
  };
}
