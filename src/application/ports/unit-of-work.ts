import {
  type InboxRepository,
  type LedgerRepository,
  type OutboxRepository,
  type ReconciliationRepository,
  type WagerTransactionRepository,
  type WalletRepository,
} from './repositories';

export const UNIT_OF_WORK = Symbol('UnitOfWork');

export interface TransactionOptions {
  /** `SET LOCAL lock_timeout` for this transaction (row-lock waits). */
  readonly lockTimeoutMs?: number;
  /** Defaults to READ COMMITTED. */
  readonly isolation?: 'read-committed' | 'repeatable-read';
  readonly readOnly?: boolean;
}

/** Repositories bound to one SQL transaction. */
export interface TransactionScope {
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly ledger: LedgerRepository;
  readonly inbox: InboxRepository;
  readonly outbox: OutboxRepository;
  readonly reconciliations: ReconciliationRepository;
}

/**
 * Transaction boundary. `work` runs inside a single SQL transaction: it commits
 * when the promise resolves and rolls back when it rejects. Driver errors are
 * translated into ApplicationErrors (transient vs. permanent, unique violations).
 */
export interface UnitOfWork {
  run<T>(work: (scope: TransactionScope) => Promise<T>, options?: TransactionOptions): Promise<T>;
}
