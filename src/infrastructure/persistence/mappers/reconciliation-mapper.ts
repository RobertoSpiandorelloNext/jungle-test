import { PermanentInfrastructureError } from '../../../application/errors';
import { type ReconciliationReport } from '../../../application/ports/repositories';
import { WalletReconciliationRecord } from '../records/wallet-reconciliation-record';
import { moneyFromColumn, signedMoneyFromColumn } from './column-values';

/**
 * The calculated balance and the difference can be negative when the ledger and
 * the wallet diverge, so they are written with `Money.toString()` (which keeps
 * the sign) and read back from minor units, never through `Money.from`.
 */
export function toReconciliationRecord(report: ReconciliationReport): WalletReconciliationRecord {
  return WalletReconciliationRecord.of({
    id: report.id,
    walletId: report.walletId,
    currency: report.storedBalance.currency,
    storedBalance: report.storedBalance.toString(),
    calculatedBalance: report.calculatedBalance.toString(),
    difference: report.difference.toString(),
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
    walletVersion: report.walletVersion,
    issues: [...report.issues],
    checkedAt: report.checkedAt,
  });
}

export function toReconciliationReport(record: WalletReconciliationRecord): ReconciliationReport {
  const { currency } = record;
  return {
    id: record.id,
    walletId: record.walletId,
    storedBalance: moneyFromColumn(record.storedBalance, currency, 'wallet_reconciliations.stored_balance'),
    calculatedBalance: signedMoneyFromColumn(
      record.calculatedBalance,
      currency,
      'wallet_reconciliations.calculated_balance',
    ),
    difference: signedMoneyFromColumn(record.difference, currency, 'wallet_reconciliations.difference'),
    consistent: record.consistent,
    checkedEntries: record.checkedEntries,
    walletVersion: record.walletVersion,
    issues: issuesFromColumn(record.issues),
    checkedAt: record.checkedAt,
  };
}

function issuesFromColumn(value: unknown): string[] {
  if (Array.isArray(value) && value.every((issue): issue is string => typeof issue === 'string')) {
    return value;
  }
  throw new PermanentInfrastructureError('Column wallet_reconciliations.issues is not a list of issue codes');
}
