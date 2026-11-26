import { InboxMessage } from '../../domain/messaging/inbox-message';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';

/*
 * Repository ports. Implementations are bound to ONE SQL transaction (see
 * UnitOfWork) and must execute writes in call order, so a constraint violation
 * surfaces from the call that caused it.
 */

export interface WalletRepository {
  findById(walletId: string): Promise<Wallet | null>;
  /** `SELECT ... FOR UPDATE`: serializes writers of this wallet until commit. */
  lockById(walletId: string): Promise<Wallet | null>;
  /** Throws WalletAlreadyExistsError when (playerId, currency) is taken. */
  insert(wallet: Wallet): Promise<void>;
  /**
   * Conditional `UPDATE ... WHERE id = :id AND version = :expectedVersion`.
   * Throws TransientInfrastructureError('CONCURRENCY_CONFLICT') when no row matched.
   */
  saveBalance(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface FindTransactionOptions {
  /** Take a row lock (`FOR UPDATE`). Callers must already hold the wallet lock. */
  readonly forUpdate?: boolean;
}

export interface PendingReferenceClaim {
  readonly id: string;
  readonly walletId: string;
}

export interface WagerTransactionRepository {
  findById(id: string, options?: FindTransactionOptions): Promise<WagerTransaction | null>;
  findByIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null>;
  findByExternalId(
    providerId: string,
    externalTransactionId: string,
    options?: FindTransactionOptions,
  ): Promise<WagerTransaction | null>;
  /** True if a PROCESSED REFUND or ROLLBACK references `referenceTransactionId`. */
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  /**
   * Throws UniqueViolationError with the constraint name
   * (`uq_wager_tx_provider_idempotency` / `uq_wager_tx_provider_external`) on races.
   */
  insert(tx: WagerTransaction): Promise<void>;
  /** Persists the mutable part of the state (status, reference, failure, result balance, schedule). */
  update(tx: WagerTransaction): Promise<void>;
  /**
   * Claims due PENDING_REFERENCE transactions (`FOR UPDATE SKIP LOCKED`) and
   * pushes their schedule `leaseMs` into the future so other workers skip them.
   */
  claimDuePendingReferences(now: Date, limit: number, leaseMs: number): Promise<PendingReferenceClaim[]>;
  /** Makes PENDING_REFERENCE transactions that reference (providerId, externalTransactionId) due now. */
  wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<number>;
  countPendingReferences(): Promise<number>;
}

export interface LedgerPage {
  /** Return entries with walletVersion strictly lower than this value. */
  readonly beforeVersion?: number;
  readonly limit: number;
}

export interface LedgerSummary {
  readonly entries: number;
  /** Sum of CREDIT amounts as a decimal string ("0.00" when none). */
  readonly totalCredits: string;
  /** Sum of DEBIT amounts as a decimal string ("0.00" when none). */
  readonly totalDebits: string;
  readonly lastVersion: number | null;
  readonly lastBalanceAfter: string | null;
  /** Entries whose balanceBefore differs from the previous entry's balanceAfter. */
  readonly chainBreaks: number;
  /** Missing wallet versions between consecutive entries. */
  readonly versionGaps: number;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  findByTransactionId(transactionId: string): Promise<WalletLedgerEntry | null>;
  /** Ordered by walletVersion DESC (newest first). */
  listByWallet(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]>;
  summarize(walletId: string): Promise<LedgerSummary>;
}

export interface InboxRepository {
  /**
   * `INSERT ... ON CONFLICT DO NOTHING`. Returns `null` when the row was inserted
   * or the already stored message when the key exists. A concurrent in-flight
   * insert of the same key blocks until that transaction ends.
   */
  tryInsert(message: InboxMessage): Promise<InboxMessage | null>;
  find(consumerName: string, messageId: string): Promise<InboxMessage | null>;
}

export interface OutboxStats {
  readonly pending: number;
  /** Age in seconds of the oldest unpublished message (0 when none). */
  readonly oldestPendingAgeSeconds: number;
}

export interface OutboxRepository {
  add(messages: readonly OutboxMessage[]): Promise<void>;
  /** Due unpublished messages, oldest first, locked with `FOR UPDATE SKIP LOCKED`. */
  lockDueBatch(now: Date, limit: number): Promise<OutboxMessage[]>;
  saveDeliveryState(messages: readonly OutboxMessage[]): Promise<void>;
  stats(now: Date): Promise<OutboxStats>;
}

export interface ReconciliationReport {
  readonly id: string;
  readonly walletId: string;
  readonly storedBalance: Money;
  readonly calculatedBalance: Money;
  readonly difference: Money;
  readonly consistent: boolean;
  readonly checkedEntries: number;
  readonly walletVersion: number;
  readonly issues: readonly string[];
  readonly checkedAt: Date;
}

export interface ReconciliationRepository {
  save(report: ReconciliationReport): Promise<void>;
}
