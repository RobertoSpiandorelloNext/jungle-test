import { Money } from '../../domain/money/money';
import { InvariantViolationError } from '../../domain/shared/domain-error';
import { Wallet } from '../../domain/wallet/wallet';
import { type Clock } from '../../shared/clock';
import { type IdGenerator } from '../../shared/ids';
import { WalletNotFoundError } from '../errors';
import { type AppLogger } from '../ports/logger';
import { type WalletMetrics } from '../ports/metrics';
import { type LedgerSummary, type ReconciliationReport } from '../ports/repositories';
import { type UnitOfWork } from '../ports/unit-of-work';

export type ReconciliationIssue =
  | 'BALANCE_MISMATCH'
  | 'LEDGER_CHAIN_BROKEN'
  | 'LEDGER_VERSION_GAP'
  | 'WALLET_VERSION_MISMATCH'
  | 'LAST_ENTRY_BALANCE_MISMATCH';

/**
 * Rebuilds the balance from the ledger and compares it with the materialized
 * balance. Both are read from the same REPEATABLE READ snapshot, so concurrent
 * movements cannot produce false positives. Divergences are never corrected:
 * they are logged, counted in a metric, persisted and returned.
 */
export class ReconcileWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: WalletMetrics,
    private readonly logger: AppLogger,
  ) {}

  async execute(walletId: string): Promise<ReconciliationReport> {
    const { wallet, summary } = await this.uow.run(
      async (scope) => {
        const found = await scope.wallets.findById(walletId);
        if (found === null) throw new WalletNotFoundError(walletId);
        return { wallet: found, summary: await scope.ledger.summarize(walletId) };
      },
      { isolation: 'repeatable-read', readOnly: true },
    );

    // Lifetime sums are not bounded by numeric(20,2): subtract them as integers of
    // minor units; the resulting balance fits Money whenever the wallet is sane.
    const calculatedBalance = Money.fromMinorUnits(
      decimalToMinorUnits(summary.totalCredits) - decimalToMinorUnits(summary.totalDebits),
      wallet.currency,
    );
    const difference = wallet.balance.subtract(calculatedBalance);
    const issues = detectIssues(wallet, summary, difference);

    const report: ReconciliationReport = {
      id: this.ids.next(),
      walletId,
      storedBalance: wallet.balance,
      calculatedBalance,
      difference,
      consistent: issues.length === 0,
      checkedEntries: summary.entries,
      walletVersion: wallet.version,
      issues,
      checkedAt: this.clock.now(),
    };
    await this.uow.run((scope) => scope.reconciliations.save(report));

    this.metrics.reconciliation({ consistent: report.consistent });
    if (report.consistent) {
      this.logger.info({ walletId, reconciliationId: report.id, checkedEntries: report.checkedEntries }, 'wallet reconciled');
    } else {
      this.logger.error(
        { walletId, reconciliationId: report.id, issues, checkedEntries: report.checkedEntries },
        'wallet reconciliation found divergences',
      );
    }
    return report;
  }
}

/** "1234.50" → 123450n. Sums of numeric(20,2) columns always carry two decimals. */
function decimalToMinorUnits(amount: string): bigint {
  const match = /^(\d+)\.(\d{2})$/.exec(amount);
  if (match === null) throw new InvariantViolationError(`unexpected ledger sum format: ${amount}`);
  const [, units = '0', cents = '00'] = match;
  return BigInt(units) * 100n + BigInt(cents);
}

function detectIssues(wallet: Wallet, summary: LedgerSummary, difference: Money): ReconciliationIssue[] {
  const issues: ReconciliationIssue[] = [];
  if (!difference.isZero()) issues.push('BALANCE_MISMATCH');
  if (summary.chainBreaks > 0) issues.push('LEDGER_CHAIN_BROKEN');
  if (summary.versionGaps > 0) issues.push('LEDGER_VERSION_GAP');
  if (summary.lastVersion === null) {
    if (wallet.version !== 1 || !wallet.balance.isZero()) issues.push('WALLET_VERSION_MISMATCH');
    return issues;
  }
  if (summary.lastVersion !== wallet.version) issues.push('WALLET_VERSION_MISMATCH');
  if (summary.lastBalanceAfter !== wallet.balance.toString()) issues.push('LAST_ENTRY_BALANCE_MISMATCH');
  return issues;
}
