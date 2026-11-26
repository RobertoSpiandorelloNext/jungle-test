import { type FilterQuery } from '@mikro-orm/core';
import { type EntityManager } from '@mikro-orm/postgresql';
import { type LedgerPage, type LedgerRepository, type LedgerSummary } from '../../../application/ports/repositories';
import { WalletLedgerEntry } from '../../../domain/wallet/wallet-ledger-entry';
import { isUuid } from '../../../shared/ids';
import { toLedgerEntry, toLedgerEntryRecord } from '../mappers/ledger-entry-mapper';
import { LedgerEntryRecord } from '../records/ledger-entry-record';
import { requirePositiveInteger } from './arguments';

/**
 * Rebuilds the wallet balance from its ledger in one statement. Sums are exact
 * numeric values rendered as text; the chain is checked with `lag()` in
 * `wallet_version` order:
 * - a chain break is an entry whose balance_before differs from the previous
 *   entry's balance_after (the first entry must start from zero);
 * - a version gap counts missing versions between consecutive entries (the
 *   first entry is version 1, or 2 when the wallet opened with a zero balance).
 */
const SUMMARY_SQL = `
  WITH chain AS (
         SELECT direction,
                amount,
                balance_before,
                wallet_version,
                lag(balance_after) OVER (ORDER BY wallet_version) AS previous_balance_after,
                lag(wallet_version) OVER (ORDER BY wallet_version) AS previous_version
           FROM wallet_ledger_entries
          WHERE wallet_id = ?
       ),
       totals AS (
         SELECT count(*)::int AS entries,
                coalesce(sum(amount) FILTER (WHERE direction = 'CREDIT'), 0)::numeric(38, 2)::text AS total_credits,
                coalesce(sum(amount) FILTER (WHERE direction = 'DEBIT'), 0)::numeric(38, 2)::text AS total_debits,
                count(*) FILTER (WHERE balance_before <> coalesce(previous_balance_after, 0))::int AS chain_breaks,
                coalesce(
                  sum(wallet_version - coalesce(previous_version, CASE WHEN wallet_version = 1 THEN 0 ELSE 1 END) - 1),
                  0
                )::int AS version_gaps
           FROM chain
       ),
       last_entry AS (
         SELECT wallet_version, balance_after::text AS balance_after
           FROM wallet_ledger_entries
          WHERE wallet_id = ?
          ORDER BY wallet_version DESC
          LIMIT 1
       )
  SELECT totals.entries,
         totals.total_credits,
         totals.total_debits,
         totals.chain_breaks,
         totals.version_gaps,
         last_entry.wallet_version AS last_version,
         last_entry.balance_after AS last_balance_after
    FROM totals
    LEFT JOIN last_entry ON true`;

interface SummaryRow {
  readonly entries: number;
  readonly total_credits: string;
  readonly total_debits: string;
  readonly chain_breaks: number;
  readonly version_gaps: number;
  readonly last_version: number | null;
  readonly last_balance_after: string | null;
}

const EMPTY_SUMMARY: LedgerSummary = Object.freeze({
  entries: 0,
  totalCredits: '0.00',
  totalDebits: '0.00',
  lastVersion: null,
  lastBalanceAfter: null,
  chainBreaks: 0,
  versionGaps: 0,
});

/** Append-only ledger of one SQL transaction: entries are inserted, never updated. */
export class MikroOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(toLedgerEntryRecord(entry));
  }

  async findByTransactionId(transactionId: string): Promise<WalletLedgerEntry | null> {
    if (!isUuid(transactionId)) return null;
    const record = await this.em.findOne(LedgerEntryRecord, { transactionId }, { disableIdentityMap: true });
    return record === null ? null : toLedgerEntry(record);
  }

  async listByWallet(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]> {
    if (!isUuid(walletId)) return [];
    const where: FilterQuery<LedgerEntryRecord> =
      page.beforeVersion === undefined ? { walletId } : { walletId, walletVersion: { $lt: page.beforeVersion } };
    const records = await this.em.find(LedgerEntryRecord, where, {
      orderBy: { walletVersion: 'desc' },
      limit: requirePositiveInteger(page.limit, 'limit'),
      disableIdentityMap: true,
    });
    return records.map(toLedgerEntry);
  }

  async summarize(walletId: string): Promise<LedgerSummary> {
    if (!isUuid(walletId)) return EMPTY_SUMMARY;
    const [row] = await this.em.execute<SummaryRow[]>(SUMMARY_SQL, [walletId, walletId]);
    if (row === undefined) return EMPTY_SUMMARY;
    return {
      entries: row.entries,
      totalCredits: row.total_credits,
      totalDebits: row.total_debits,
      lastVersion: row.last_version,
      lastBalanceAfter: row.last_balance_after,
      chainBreaks: row.chain_breaks,
      versionGaps: row.version_gaps,
    };
  }
}
