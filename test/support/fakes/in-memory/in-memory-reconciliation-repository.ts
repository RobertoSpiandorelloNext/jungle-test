import {
  type ReconciliationReport,
  type ReconciliationRepository,
} from '../../../../src/application/ports/repositories';
import { assertReconciliationRow, foreignKey } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { reconciliationToRow } from './rows';

export class InMemoryReconciliationRepository implements ReconciliationRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  async save(report: ReconciliationReport): Promise<void> {
    await this.transaction.enter('reconciliations.save');
    const row = reconciliationToRow(report);
    assertReconciliationRow(row);
    foreignKey(
      'wallet_reconciliations',
      'fk_reconciliation_wallet',
      this.transaction.tables.wallets.get(row.walletId) !== undefined,
    );
    this.transaction.tables.reconciliations.insert(row);
  }
}
