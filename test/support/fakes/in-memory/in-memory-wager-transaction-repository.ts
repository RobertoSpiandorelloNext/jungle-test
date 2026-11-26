import { PermanentInfrastructureError } from '../../../../src/application/errors';
import {
  type FindTransactionOptions,
  type PendingReferenceClaim,
  type WagerTransactionRepository,
} from '../../../../src/application/ports/repositories';
import { WagerTransaction, WagerTransactionStatus } from '../../../../src/domain/wagering/wager-transaction';
import { isUuid } from '../../../../src/shared/ids';
import { requireNonNegativeInteger, requirePositiveInteger } from './arguments';
import { assertTransactionRow, assertTransactionUpdate, foreignKey, uuidValue } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { copyDate, isProcessedReversal, type TransactionRow, transactionFromRow, transactionToRow } from './rows';
import { type TableView } from './table';

const TABLE = 'wager_transactions';

export class InMemoryWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  /** Like the real repository, a malformed id is simply not found. */
  async findById(id: string, options?: FindTransactionOptions): Promise<WagerTransaction | null> {
    await this.transaction.enter('transactions.findById', options?.forUpdate === true);
    if (!isUuid(id)) return null;
    return toDomain(this.table.get(id));
  }

  async findByIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null> {
    await this.transaction.enter('transactions.findByIdempotencyKey', options?.forUpdate === true);
    return toDomain(this.rows().find((row) => row.providerId === providerId && row.idempotencyKey === idempotencyKey));
  }

  async findByExternalId(
    providerId: string,
    externalTransactionId: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null> {
    await this.transaction.enter('transactions.findByExternalId', options?.forUpdate === true);
    return toDomain(
      this.rows().find((row) => row.providerId === providerId && row.externalTransactionId === externalTransactionId),
    );
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    await this.transaction.enter('transactions.hasProcessedReversal');
    if (!isUuid(referenceTransactionId)) return false;
    return this.rows().some((row) => isProcessedReversal(row) && row.referenceTransactionId === referenceTransactionId);
  }

  async insert(tx: WagerTransaction): Promise<void> {
    await this.transaction.enter('transactions.insert');
    const row = transactionToRow(tx);
    assertTransactionRow(row);
    this.assertForeignKeys(row);
    this.table.insert(row);
  }

  /**
   * Like the real `UPDATE`, only the mutable columns are written (status,
   * reference, failure, result balance, attempts, schedule, timestamps); the
   * business columns keep their stored values. The state guard trigger runs
   * before the CHECK constraints, as in PostgreSQL.
   */
  async update(tx: WagerTransaction): Promise<void> {
    await this.transaction.enter('transactions.update');
    uuidValue(TABLE, 'id', tx.id);
    const current = this.table.get(tx.id);
    if (current === undefined) {
      throw new PermanentInfrastructureError(`Wager transaction ${tx.id} does not exist`);
    }
    const changes = transactionToRow(tx);
    const next: TransactionRow = {
      ...current,
      status: changes.status,
      referenceTransactionId: changes.referenceTransactionId,
      failureCode: changes.failureCode,
      processedAt: changes.processedAt,
      resultBalance: changes.resultBalance,
      referenceAttempts: changes.referenceAttempts,
      nextReferenceAttemptAt: changes.nextReferenceAttemptAt,
      updatedAt: changes.updatedAt,
    };
    assertTransactionUpdate(current, next);
    assertTransactionRow(next);
    this.assertForeignKeys(next);
    this.table.update(next);
  }

  async claimDuePendingReferences(now: Date, limit: number, leaseMs: number): Promise<PendingReferenceClaim[]> {
    await this.transaction.enter('transactions.claimDuePendingReferences', true);
    const leaseUntil = now.getTime() + requireNonNegativeInteger(leaseMs, 'leaseMs');
    const due = this.rows()
      .filter(
        (row) =>
          row.status === WagerTransactionStatus.PendingReference &&
          row.nextReferenceAttemptAt !== undefined &&
          row.nextReferenceAttemptAt.getTime() <= now.getTime(),
      )
      .sort((a, b) => scheduleOf(a) - scheduleOf(b) || a.id.localeCompare(b.id))
      .slice(0, requirePositiveInteger(limit, 'limit'));
    for (const row of due) {
      this.table.update({ ...row, nextReferenceAttemptAt: new Date(leaseUntil) });
    }
    return due.map((row) => ({ id: row.id, walletId: row.walletId }));
  }

  /** Brings forward dependents scheduled after `now`; those already due are left as they are. */
  async wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<number> {
    await this.transaction.enter('transactions.wakeDependents');
    const dependents = this.rows().filter(
      (row) =>
        row.status === WagerTransactionStatus.PendingReference &&
        row.providerId === providerId &&
        row.referenceExternalTransactionId === externalTransactionId &&
        scheduleOf(row) > now.getTime(),
    );
    for (const row of dependents) {
      this.table.update({ ...row, nextReferenceAttemptAt: copyDate(now) });
    }
    return dependents.length;
  }

  async countPendingReferences(): Promise<number> {
    await this.transaction.enter('transactions.countPendingReferences');
    return this.rows().filter((row) => row.status === WagerTransactionStatus.PendingReference).length;
  }

  private get table(): TableView<TransactionRow> {
    return this.transaction.tables.transactions;
  }

  private rows(): TransactionRow[] {
    return this.table.rows();
  }

  private assertForeignKeys(row: TransactionRow): void {
    foreignKey(TABLE, 'fk_wager_tx_wallet', this.transaction.tables.wallets.get(row.walletId) !== undefined);
    if (row.referenceTransactionId !== undefined) {
      foreignKey(TABLE, 'fk_wager_tx_reference', this.table.get(row.referenceTransactionId) !== undefined);
    }
  }
}

function toDomain(row: TransactionRow | undefined): WagerTransaction | null {
  return row === undefined ? null : transactionFromRow(row);
}

function scheduleOf(row: TransactionRow): number {
  return row.nextReferenceAttemptAt?.getTime() ?? Number.POSITIVE_INFINITY;
}
