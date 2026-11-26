import {
  TransientInfrastructureError,
  UniqueViolationError,
  WalletAlreadyExistsError,
} from '../../../../src/application/errors';
import { type WalletRepository } from '../../../../src/application/ports/repositories';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { isUuid } from '../../../../src/shared/ids';
import { assertWalletRow, assertWalletUpdate, uuidValue } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { copyDate, walletFromRow, type WalletRow, walletToRow } from './rows';

export class InMemoryWalletRepository implements WalletRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  async findById(walletId: string): Promise<Wallet | null> {
    await this.transaction.enter('wallets.findById');
    return this.read(walletId);
  }

  /** The unit of work already serializes transactions, which subsumes the row lock. */
  async lockById(walletId: string): Promise<Wallet | null> {
    await this.transaction.enter('wallets.lockById', true);
    return this.read(walletId);
  }

  async insert(wallet: Wallet): Promise<void> {
    await this.transaction.enter('wallets.insert');
    const row = walletToRow(wallet);
    assertWalletRow(row);
    try {
      this.transaction.tables.wallets.insert(row);
    } catch (error) {
      if (error instanceof UniqueViolationError && error.constraint === 'uq_wallets_player_currency') {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
    this.transaction.deferWalletCheck(row.id);
  }

  /** `UPDATE wallets SET balance, version, updated_at WHERE id = ? AND version = ?`, guarded by its trigger. */
  async saveBalance(wallet: Wallet, expectedVersion: number): Promise<void> {
    await this.transaction.enter('wallets.saveBalance');
    uuidValue('wallets', 'id', wallet.id);
    const current = this.transaction.tables.wallets.get(wallet.id);
    if (current?.version !== expectedVersion) {
      throw new TransientInfrastructureError(
        'CONCURRENCY_CONFLICT',
        `Wallet ${wallet.id} is no longer at version ${expectedVersion}`,
      );
    }
    const row: WalletRow = {
      ...current,
      balance: wallet.balance,
      version: wallet.version,
      updatedAt: copyDate(wallet.updatedAt),
    };
    assertWalletUpdate(current, row);
    assertWalletRow(row);
    this.transaction.tables.wallets.update(row);
    this.transaction.deferWalletCheck(row.id);
  }

  /** Like the real repository: a malformed id cannot exist, so it is not found (no failing cast). */
  private read(walletId: string): Wallet | null {
    if (!isUuid(walletId)) return null;
    const row = this.transaction.tables.wallets.get(walletId);
    return row === undefined ? null : walletFromRow(row);
  }
}
