import {
  type LedgerPage,
  type LedgerRepository,
  type LedgerSummary,
} from '../../../../src/application/ports/repositories';
import { LedgerDirection, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { isUuid } from '../../../../src/shared/ids';
import { requirePositiveInteger } from './arguments';
import { assertLedgerRow, foreignKey } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { type LedgerRow, ledgerEntryFromRow, ledgerEntryToRow } from './rows';

const TABLE = 'wallet_ledger_entries';

/** Append-only: the port has no update or delete, like the table (guarded by trigger). */
export class InMemoryLedgerRepository implements LedgerRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.transaction.enter('ledger.append');
    const row = ledgerEntryToRow(entry);
    assertLedgerRow(row);
    const { tables } = this.transaction;
    const wallet = tables.wallets.get(row.walletId);
    foreignKey(TABLE, 'fk_ledger_wallet_currency', wallet?.currency === row.money.currency);
    const target = tables.transactions.get(row.transactionId);
    foreignKey(
      TABLE,
      'fk_ledger_transaction',
      target?.walletId === row.walletId && target.money.equals(row.money),
    );
    tables.ledger.insert(row);
    this.transaction.deferLedgerEntryCheck(row.id);
  }

  /** Like the real repository, a malformed id is simply not found. */
  async findByTransactionId(transactionId: string): Promise<WalletLedgerEntry | null> {
    await this.transaction.enter('ledger.findByTransactionId');
    if (!isUuid(transactionId)) return null;
    const row = this.transaction.tables.ledger.rows().find((candidate) => candidate.transactionId === transactionId);
    return row === undefined ? null : ledgerEntryFromRow(row);
  }

  async listByWallet(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]> {
    await this.transaction.enter('ledger.listByWallet');
    if (!isUuid(walletId)) return [];
    const limit = requirePositiveInteger(page.limit, 'limit');
    const { beforeVersion } = page;
    return this.entriesOf(walletId)
      .filter((row) => beforeVersion === undefined || row.walletVersion < beforeVersion)
      .sort((a, b) => b.walletVersion - a.walletVersion)
      .slice(0, limit)
      .map(ledgerEntryFromRow);
  }

  async summarize(walletId: string): Promise<LedgerSummary> {
    await this.transaction.enter('ledger.summarize');
    return summarizeLedger(isUuid(walletId) ? this.entriesOf(walletId) : []);
  }

  private entriesOf(walletId: string): LedgerRow[] {
    return this.transaction.tables.ledger.rows().filter((row) => row.walletId === walletId);
  }
}

/**
 * What the reconciliation query computes in SQL: separate sums of credits and
 * debits, the last entry, chain breaks (`balance_before <> coalesce(lag(balance_after), 0)`
 * in version order, so the first entry must start from zero) and the number of
 * missing versions (the first entry may be version 1, or 2 for a wallet opened
 * with a zero balance).
 */
export function summarizeLedger(entries: readonly LedgerRow[]): LedgerSummary {
  const ordered = [...entries].sort((a, b) => a.walletVersion - b.walletVersion);
  let credits = 0n;
  let debits = 0n;
  let chainBreaks = 0;
  let versionGaps = 0;
  ordered.forEach((entry, index) => {
    if (entry.direction === LedgerDirection.Credit) credits += entry.money.minorUnits;
    else debits += entry.money.minorUnits;
    const previous = ordered[index - 1];
    const previousBalanceAfter = previous?.balanceAfter.minorUnits ?? 0n;
    if (entry.balanceBefore.minorUnits !== previousBalanceAfter) chainBreaks += 1;
    const previousVersion = previous?.walletVersion ?? (entry.walletVersion === 1 ? 0 : 1);
    versionGaps += Math.max(entry.walletVersion - previousVersion - 1, 0);
  });
  const last = ordered.at(-1);
  return {
    entries: ordered.length,
    totalCredits: formatMinorUnits(credits),
    totalDebits: formatMinorUnits(debits),
    lastVersion: last?.walletVersion ?? null,
    lastBalanceAfter: last?.balanceAfter.toString() ?? null,
    chainBreaks,
    versionGaps,
  };
}

function formatMinorUnits(minor: bigint): string {
  return `${(minor / 100n).toString()}.${(minor % 100n).toString().padStart(2, '0')}`;
}
