import { type FilterQuery, LockMode } from '@mikro-orm/core';
import { type EntityManager } from '@mikro-orm/postgresql';
import { PermanentInfrastructureError } from '../../../application/errors';
import {
  type FindTransactionOptions,
  type PendingReferenceClaim,
  type WagerTransactionRepository,
} from '../../../application/ports/repositories';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../domain/wagering/wager-transaction';
import { isUuid } from '../../../shared/ids';
import {
  toWagerTransaction,
  toWagerTransactionChanges,
  toWagerTransactionRecord,
} from '../mappers/wager-transaction-mapper';
import { WagerTransactionRecord } from '../records/wager-transaction-record';
import { requireNonNegativeInteger, requirePositiveInteger } from './arguments';

const REVERSAL_KINDS = [WagerTransactionKind.Refund, WagerTransactionKind.Rollback];

/**
 * One statement: lock the due rows nobody else is working on (SKIP LOCKED) and
 * push their schedule by the lease, so concurrent workers claim disjoint sets.
 * The row locks last until the claiming transaction commits.
 */
const CLAIM_DUE_PENDING_REFERENCES_SQL = `
  UPDATE wager_transactions
     SET next_reference_attempt_at = ?::timestamptz
   WHERE id IN (
           SELECT id
             FROM wager_transactions
            WHERE status = 'PENDING_REFERENCE'
              AND next_reference_attempt_at <= ?::timestamptz
            ORDER BY next_reference_attempt_at
            LIMIT ?
              FOR UPDATE SKIP LOCKED
         )
  RETURNING id, wallet_id`;

interface ClaimRow {
  readonly id: string;
  readonly wallet_id: string;
}

/** Wager transactions of one SQL transaction (see MikroOrmWalletRepository for the read/write strategy). */
export class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string, options?: FindTransactionOptions): Promise<WagerTransaction | null> {
    if (!isUuid(id)) return null;
    return this.findOne({ id }, options);
  }

  findByIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null> {
    return this.findOne({ providerId, idempotencyKey }, options);
  }

  findByExternalId(
    providerId: string,
    externalTransactionId: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null> {
    return this.findOne({ providerId, externalTransactionId }, options);
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    if (!isUuid(referenceTransactionId)) return false;
    const reversals = await this.em.count(WagerTransactionRecord, {
      referenceTransactionId,
      kind: { $in: REVERSAL_KINDS },
      status: WagerTransactionStatus.Processed,
    });
    return reversals > 0;
  }

  async insert(tx: WagerTransaction): Promise<void> {
    await this.em.insert(toWagerTransactionRecord(tx));
  }

  async update(tx: WagerTransaction): Promise<void> {
    const updated = await this.em.nativeUpdate(WagerTransactionRecord, { id: tx.id }, toWagerTransactionChanges(tx));
    if (updated !== 1) {
      throw new PermanentInfrastructureError(`Wager transaction ${tx.id} cannot be updated: it does not exist`);
    }
  }

  async claimDuePendingReferences(now: Date, limit: number, leaseMs: number): Promise<PendingReferenceClaim[]> {
    const leaseUntil = new Date(now.getTime() + requireNonNegativeInteger(leaseMs, 'leaseMs'));
    const rows = await this.em.execute<ClaimRow[]>(CLAIM_DUE_PENDING_REFERENCES_SQL, [
      leaseUntil,
      now,
      requirePositiveInteger(limit, 'limit'),
    ]);
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<number> {
    return this.em.nativeUpdate(
      WagerTransactionRecord,
      {
        status: WagerTransactionStatus.PendingReference,
        providerId,
        referenceExternalTransactionId: externalTransactionId,
        nextReferenceAttemptAt: { $gt: now },
      },
      { nextReferenceAttemptAt: now },
    );
  }

  countPendingReferences(): Promise<number> {
    return this.em.count(WagerTransactionRecord, { status: WagerTransactionStatus.PendingReference });
  }

  private async findOne(
    where: FilterQuery<WagerTransactionRecord>,
    options: FindTransactionOptions | undefined,
  ): Promise<WagerTransaction | null> {
    const lockMode = options?.forUpdate === true ? LockMode.PESSIMISTIC_WRITE : LockMode.NONE;
    const record = await this.em.findOne(WagerTransactionRecord, where, { lockMode, disableIdentityMap: true });
    return record === null ? null : toWagerTransaction(record);
  }
}
