import { PermanentInfrastructureError } from '../../../../src/application/errors';
import { type TransactionOptions, type TransactionScope } from '../../../../src/application/ports/unit-of-work';
import { WagerTransactionStatus } from '../../../../src/domain/wagering/wager-transaction';
import { trigger } from './constraints';
import { type InMemoryDatabase } from './in-memory-database';
import { InMemoryInboxRepository } from './in-memory-inbox-repository';
import { InMemoryLedgerRepository } from './in-memory-ledger-repository';
import { InMemoryOutboxRepository } from './in-memory-outbox-repository';
import { InMemoryReconciliationRepository } from './in-memory-reconciliation-repository';
import { InMemoryWagerTransactionRepository } from './in-memory-wager-transaction-repository';
import { InMemoryWalletRepository } from './in-memory-wallet-repository';
import { type InterceptionPoint, type InterceptorQueue } from './interceptors';
import {
  type InboxRow,
  type LedgerRow,
  type OutboxRow,
  type ReconciliationRow,
  type TransactionRow,
  type WalletRow,
} from './rows';
import { type Table, TableView } from './table';

export interface RecordedOperation {
  readonly operation: InterceptionPoint;
  /** Row or key locks taken by the operation (FOR UPDATE, SKIP LOCKED, inbox key insert). */
  readonly locking: boolean;
}

export interface TransactionTables {
  readonly wallets: TableView<WalletRow>;
  readonly transactions: TableView<TransactionRow>;
  readonly ledger: TableView<LedgerRow>;
  readonly inbox: TableView<InboxRow>;
  readonly outbox: TableView<OutboxRow>;
  readonly reconciliations: TableView<ReconciliationRow>;
}

/** One queued invocation of a deferred constraint trigger (DEFERRABLE INITIALLY DEFERRED). */
type DeferredCheck =
  /** `trg_ledger_entry_integrity`, queued by every ledger INSERT. */
  | { readonly trigger: 'ledger_chain_integrity'; readonly entryId: string }
  /** `trg_wallet_ledger_consistency`, queued by every wallet INSERT or UPDATE. */
  | { readonly trigger: 'wallet_ledger_consistency'; readonly walletId: string };

/**
 * One SQL transaction: private writes over the committed tables, the repository
 * scope bound to it, and the deferred integrity triggers checked at commit.
 */
export class InMemoryTransaction {
  readonly tables: TransactionTables;
  readonly scope: TransactionScope;
  private readonly readOnly: boolean;
  private readonly deferred: DeferredCheck[] = [];
  private closed = false;

  constructor(
    db: InMemoryDatabase,
    options: TransactionOptions,
    private readonly interceptors: InterceptorQueue,
    private readonly operations: RecordedOperation[],
  ) {
    const snapshot = options.isolation === 'repeatable-read';
    this.readOnly = options.readOnly === true;
    const view = <Row>(table: Table<Row>): TableView<Row> =>
      new TableView(table, snapshot ? table.snapshot() : table.live(), this.readOnly);
    this.tables = {
      wallets: view(db.wallets),
      transactions: view(db.transactions),
      ledger: view(db.ledger),
      inbox: view(db.inbox),
      outbox: view(db.outbox),
      reconciliations: view(db.reconciliations),
    };
    this.scope = Object.freeze({
      wallets: new InMemoryWalletRepository(this),
      transactions: new InMemoryWagerTransactionRepository(this),
      ledger: new InMemoryLedgerRepository(this),
      inbox: new InMemoryInboxRepository(this),
      outbox: new InMemoryOutboxRepository(this),
      reconciliations: new InMemoryReconciliationRepository(this),
    });
  }

  /**
   * Called first by every repository method: records the operation and runs its
   * interceptor. Like PostgreSQL, a read-only transaction refuses row locks
   * (`SELECT ... FOR UPDATE`), not only writes.
   */
  async enter(operation: InterceptionPoint, locking = false): Promise<void> {
    if (this.closed) {
      throw new Error(`${operation} was called on a transaction scope whose unit of work already ended`);
    }
    this.operations.push({ operation, locking });
    await this.interceptors.fire(operation);
    if (locking && this.readOnly) {
      throw new PermanentInfrastructureError(`cannot execute ${operation} with a row lock in a read-only transaction`);
    }
  }

  /** Queues `trg_ledger_entry_integrity` for an inserted entry (checked at commit). */
  deferLedgerEntryCheck(entryId: string): void {
    this.deferred.push({ trigger: 'ledger_chain_integrity', entryId });
  }

  /** Queues `trg_wallet_ledger_consistency` for an inserted or updated wallet row (checked at commit). */
  deferWalletCheck(walletId: string): void {
    this.deferred.push({ trigger: 'wallet_ledger_consistency', walletId });
  }

  /**
   * Validates every pending write, then runs the deferred triggers in the order
   * their rows were written (as PostgreSQL does, so the first failing one is the
   * one reported), and only then publishes the writes atomically.
   */
  commit(): void {
    this.closed = true;
    const views = Object.values(this.tables) as TableView<unknown>[];
    for (const view of views) view.verifyCommit();
    for (const check of this.deferred) {
      if (check.trigger === 'ledger_chain_integrity') this.verifyLedgerEntry(check.entryId);
      else this.verifyWalletLedgerConsistency(check.walletId);
    }
    for (const view of views) view.apply();
  }

  rollback(): void {
    this.closed = true;
  }

  /** `trg_ledger_entry_integrity`: the entry belongs to a PROCESSED transaction and continues the wallet's chain. */
  private verifyLedgerEntry(entryId: string): void {
    const constraint = 'ledger_chain_integrity';
    const entry = this.tables.ledger.get(entryId);
    if (entry === undefined) return;
    const label = `entry v${entry.walletVersion} of wallet ${entry.walletId}`;
    const tx = this.tables.transactions.get(entry.transactionId);
    trigger(constraint, tx?.status === WagerTransactionStatus.Processed, `${label} must reference a PROCESSED transaction`);

    if (entry.walletVersion === 1) {
      trigger(constraint, entry.balanceBefore.isZero(), `${label} must start from a zero balance`);
    } else {
      const previous = this.findEntry(entry.walletId, entry.walletVersion - 1);
      if (previous === undefined) {
        trigger(
          constraint,
          entry.walletVersion === 2 && entry.balanceBefore.isZero(),
          `${label} has no previous entry`,
        );
      } else {
        trigger(
          constraint,
          previous.balanceAfter.equals(entry.balanceBefore),
          `${label} does not start at the previous balanceAfter`,
        );
      }
    }
    const next = this.findEntry(entry.walletId, entry.walletVersion + 1);
    if (next !== undefined) {
      trigger(constraint, next.balanceBefore.equals(entry.balanceAfter), `${label} does not end where the next version starts`);
    }

    const wallet = this.tables.wallets.get(entry.walletId);
    trigger(
      constraint,
      wallet !== undefined && wallet.version >= entry.walletVersion,
      `${label} is ahead of the wallet version`,
    );
    if (wallet !== undefined && wallet.version === entry.walletVersion) {
      trigger(constraint, wallet.balance.equals(entry.balanceAfter), `${label} disagrees with the wallet balance`);
    }
  }

  /** `trg_wallet_ledger_consistency`: the wallet row being committed matches its ledger. */
  private verifyWalletLedgerConsistency(walletId: string): void {
    const constraint = 'wallet_ledger_consistency';
    const wallet = this.tables.wallets.get(walletId);
    if (wallet === undefined) return;
    const current = this.findEntry(wallet.id, wallet.version);
    if (current === undefined) {
      trigger(
        constraint,
        wallet.version === 1 && wallet.balance.isZero(),
        `wallet ${wallet.id} at version ${wallet.version} has no ledger entry for that version`,
      );
    } else {
      trigger(
        constraint,
        current.balanceAfter.equals(wallet.balance),
        `wallet ${wallet.id} balance differs from the entry of version ${wallet.version}`,
      );
    }
    const ahead = this.tables.ledger
      .rows()
      .some((entry) => entry.walletId === wallet.id && entry.walletVersion > wallet.version);
    trigger(constraint, !ahead, `wallet ${wallet.id} has ledger entries beyond version ${wallet.version}`);
  }

  private findEntry(walletId: string, version: number): LedgerRow | undefined {
    return this.tables.ledger.rows().find((entry) => entry.walletId === walletId && entry.walletVersion === version);
  }
}
