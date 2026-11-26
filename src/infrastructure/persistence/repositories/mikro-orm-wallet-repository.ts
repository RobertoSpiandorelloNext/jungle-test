import { LockMode } from '@mikro-orm/core';
import { type EntityManager } from '@mikro-orm/postgresql';
import { TransientInfrastructureError, WalletAlreadyExistsError } from '../../../application/errors';
import { type WalletRepository } from '../../../application/ports/repositories';
import { Wallet } from '../../../domain/wallet/wallet';
import { isUuid } from '../../../shared/ids';
import { violatedUniqueConstraint } from '../database-errors';
import { toWallet, toWalletRecord } from '../mappers/wallet-mapper';
import { WalletRecord } from '../records/wallet-record';

const PLAYER_CURRENCY_CONSTRAINT = 'uq_wallets_player_currency';

/**
 * Wallet rows of one SQL transaction.
 *
 * Reads bypass the identity map (`disableIdentityMap`), so no managed copy can
 * go stale after the conditional balance update, and every write is a native
 * statement executed immediately: constraint violations surface from the call
 * that caused them.
 */
export class MikroOrmWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  findById(walletId: string): Promise<Wallet | null> {
    return this.load(walletId, LockMode.NONE);
  }

  /** `SELECT ... FOR UPDATE`: other writers of this wallet wait until this transaction ends. */
  lockById(walletId: string): Promise<Wallet | null> {
    return this.load(walletId, LockMode.PESSIMISTIC_WRITE);
  }

  async insert(wallet: Wallet): Promise<void> {
    try {
      await this.em.insert(toWalletRecord(wallet));
    } catch (error) {
      if (violatedUniqueConstraint(error) === PLAYER_CURRENCY_CONSTRAINT) {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
  }

  /**
   * Version-guarded update (`... WHERE id = ? AND version = ?`). Under the row
   * lock it always matches; it is the last line of defence against a lost
   * update if a caller ever forgets the lock.
   */
  async saveBalance(wallet: Wallet, expectedVersion: number): Promise<void> {
    const updated = await this.em.nativeUpdate(
      WalletRecord,
      { id: wallet.id, version: expectedVersion },
      { balance: wallet.balance.toString(), version: wallet.version, updatedAt: wallet.updatedAt },
    );
    if (updated === 0) {
      throw new TransientInfrastructureError(
        'CONCURRENCY_CONFLICT',
        `Wallet ${wallet.id} is no longer at version ${expectedVersion}`,
      );
    }
  }

  private async load(walletId: string, lockMode: LockMode): Promise<Wallet | null> {
    // Not a UUID: it cannot exist, and the cast would fail on the server.
    if (!isUuid(walletId)) return null;
    const record = await this.em.findOne(WalletRecord, { id: walletId }, { lockMode, disableIdentityMap: true });
    return record === null ? null : toWallet(record);
  }
}
