import { type EntityManager } from '@mikro-orm/postgresql';
import { type ReconciliationReport, type ReconciliationRepository } from '../../../application/ports/repositories';
import { isUuid } from '../../../shared/ids';
import { toReconciliationRecord, toReconciliationReport } from '../mappers/reconciliation-mapper';
import { WalletReconciliationRecord } from '../records/wallet-reconciliation-record';

/** Audit trail of reconciliation runs (append-only). */
export class MikroOrmReconciliationRepository implements ReconciliationRepository {
  constructor(private readonly em: EntityManager) {}

  async save(report: ReconciliationReport): Promise<void> {
    await this.em.insert(toReconciliationRecord(report));
  }

  async findById(id: string): Promise<ReconciliationReport | null> {
    if (!isUuid(id)) return null;
    const record = await this.em.findOne(WalletReconciliationRecord, { id }, { disableIdentityMap: true });
    return record === null ? null : toReconciliationReport(record);
  }
}
