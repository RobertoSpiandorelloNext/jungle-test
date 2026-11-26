import type { SQL, TransactionSQL } from 'bun';
import { WAGER_CONSUMER_NAME } from '../../../../src/interfaces/messaging/wager-message-parser';
import { waitForCondition, withAdminSql } from '../../../support/database';

/*
 * Direct (superuser) reads of the committed state, used to assert what the
 * application persisted without going through it, plus the lock holders that
 * make the application's own SQL transactions wait and time out.
 */

export interface WalletState {
  readonly balance: string;
  readonly version: number;
}

export async function walletState(walletId: string): Promise<WalletState | undefined> {
  const [row] = await withAdminSql(
    (sql) => sql<WalletState[]>`SELECT balance::text AS balance, version FROM wallets WHERE id = ${walletId}`,
  );
  return row;
}

export interface TransactionRow {
  readonly id: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly status: string;
  readonly failureCode: string | null;
  readonly amount: string;
  readonly resultBalance: string | null;
  readonly referenceTransactionId: string | null;
  readonly referenceAttempts: number;
  readonly correlationId: string | null;
}

const TRANSACTION_COLUMNS = `
  id::text AS "id", external_transaction_id AS "externalTransactionId", idempotency_key AS "idempotencyKey",
  kind, status, failure_code AS "failureCode", amount::text AS amount,
  result_balance_amount::text AS "resultBalance", reference_transaction_id::text AS "referenceTransactionId",
  reference_attempts AS "referenceAttempts", correlation_id AS "correlationId"`;

export function transactionsByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<TransactionRow[]> {
  return withAdminSql((sql) =>
    sql.unsafe<TransactionRow[]>(
      `SELECT ${TRANSACTION_COLUMNS} FROM wager_transactions WHERE provider_id = $1 AND idempotency_key = $2`,
      [providerId, idempotencyKey],
    ),
  );
}

export function transactionsByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionRow[]> {
  return withAdminSql((sql) =>
    sql.unsafe<TransactionRow[]>(
      `SELECT ${TRANSACTION_COLUMNS} FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2`,
      [providerId, externalTransactionId],
    ),
  );
}

/** Every transaction of the wallet (OPENING included), oldest first. */
export function transactionsOfWallet(walletId: string): Promise<TransactionRow[]> {
  return withAdminSql((sql) =>
    sql.unsafe<TransactionRow[]>(
      `SELECT ${TRANSACTION_COLUMNS} FROM wager_transactions WHERE wallet_id = $1 ORDER BY created_at, id`,
      [walletId],
    ),
  );
}

export interface LedgerRow {
  readonly id: string;
  readonly transactionId: string;
  readonly direction: string;
  readonly amount: string;
  readonly balanceBefore: string;
  readonly balanceAfter: string;
  readonly walletVersion: number;
}

/** Ledger entries of the wallet in version order. */
export function ledgerOf(walletId: string): Promise<LedgerRow[]> {
  return withAdminSql(
    (sql) => sql<LedgerRow[]>`
      SELECT id::text AS "id", transaction_id::text AS "transactionId", direction, amount::text AS amount,
             balance_before::text AS "balanceBefore", balance_after::text AS "balanceAfter",
             wallet_version AS "walletVersion"
        FROM wallet_ledger_entries
       WHERE wallet_id = ${walletId}
       ORDER BY wallet_version`,
  );
}

/** Inbox rows of the wager consumer for this envelope messageId (0 or 1). */
export async function inboxCount(messageId: string): Promise<number> {
  const [row] = await withAdminSql(
    (sql) => sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM inbox_messages
       WHERE consumer_name = ${WAGER_CONSUMER_NAME} AND message_id = ${messageId}`,
  );
  return row?.count ?? 0;
}

export interface OutboxRow {
  readonly id: string;
  readonly eventType: string;
  readonly aggregateId: string;
  readonly partitionKey: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly published: boolean;
  readonly lastError: string | null;
}

interface RawOutboxRow extends Omit<OutboxRow, 'payload'> {
  readonly payloadText: string;
}

const OUTBOX_QUERY = `
  SELECT id::text AS "id", event_type AS "eventType", aggregate_id AS "aggregateId",
         partition_key AS "partitionKey", payload::text AS "payloadText", attempts,
         published_at IS NOT NULL AS published, last_error AS "lastError"
    FROM outbox_messages`;

function toOutboxRows(rows: readonly RawOutboxRow[]): OutboxRow[] {
  return rows.map(({ payloadText, ...row }) => ({
    ...row,
    payload: JSON.parse(payloadText) as Record<string, unknown>,
  }));
}

/** Outbox rows of every event of the wallet (they all use the wallet id as partition key), oldest first. */
export async function outboxOfWallets(walletIds: readonly string[]): Promise<OutboxRow[]> {
  const rows = await withAdminSql((sql) =>
    sql.unsafe<RawOutboxRow[]>(`${OUTBOX_QUERY} WHERE partition_key = ANY($1::text[]) ORDER BY occurred_at, id`, [
      [...walletIds],
    ]),
  );
  return toOutboxRows(rows);
}

/** Outbox rows (of any suite) marked published at or after `since`. */
export async function countPublishedSince(since: Date): Promise<number> {
  const [row] = await withAdminSql(
    (sql) => sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM outbox_messages WHERE published_at >= ${since}`,
  );
  return row?.count ?? 0;
}

/** Outbox rows (of any suite) that a relay would pick up right now. */
export async function countDueOutboxRows(): Promise<number> {
  const [row] = await withAdminSql(
    (sql) => sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM outbox_messages WHERE published_at IS NULL AND next_attempt_at <= now()`,
  );
  return row?.count ?? 0;
}

/** Outbox rows of the events caused by an SQS message (causationId = envelope messageId). */
export async function outboxCausedBy(messageId: string): Promise<OutboxRow[]> {
  const rows = await withAdminSql((sql) =>
    sql.unsafe<RawOutboxRow[]>(`${OUTBOX_QUERY} WHERE payload->>'causationId' = $1 ORDER BY occurred_at, id`, [
      messageId,
    ]),
  );
  return toOutboxRows(rows);
}

// ---- deliberate corruption --------------------------------------------------------

export interface WalletTampering {
  /** Signed decimal added to the balance, e.g. "1.00" or "-1.00". */
  readonly balance?: string;
  /** Added to the version (moves the wallet away from its ledger chain). */
  readonly version?: number;
}

/**
 * Changes a wallet row as superuser with triggers disabled
 * (`SET LOCAL session_replication_role = replica`), i.e. bypassing the ledger
 * consistency triggers: the only way to corrupt a wallet on purpose. Tests undo
 * it the same way, so later suites find consistent wallets.
 */
export async function tamperWithWallet(walletId: string, change: WalletTampering): Promise<void> {
  await withAdminSql((sql) =>
    sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE wallets
           SET balance = balance + ${change.balance ?? '0.00'}::numeric,
               version = version + ${change.version ?? 0}::integer
         WHERE id = ${walletId}`;
    }),
  );
}

// ---- locks held from outside the application ------------------------------------

export interface HeldLock {
  /** Ends the holding transaction (rolled back: it changes nothing). */
  release(): Promise<void>;
}

const heldLocks = new Set<HeldLock>();

class LockHolderReleased extends Error {}

/**
 * Opens a superuser transaction, runs `acquire` in it and keeps it open until
 * `release()`. Resolves once the lock is held.
 */
async function holdInTransaction(acquire: (tx: TransactionSQL) => Promise<unknown>): Promise<HeldLock> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired: () => void = () => undefined;
  const lockTaken = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const session = withAdminSql((sql: SQL) =>
    sql
      .begin(async (tx) => {
        await acquire(tx);
        acquired();
        await released;
        throw new LockHolderReleased();
      })
      .catch((error: unknown) => {
        if (!(error instanceof LockHolderReleased)) throw error;
      }),
  );
  await Promise.race([
    lockTaken,
    session.then(() => {
      throw new Error('the lock holder ended before taking its lock');
    }),
  ]);
  const handle: HeldLock = {
    release: async () => {
      heldLocks.delete(handle);
      release();
      await session;
    },
  };
  heldLocks.add(handle);
  return handle;
}

/** `SELECT ... FOR UPDATE` on the wallet row: every writer of this wallet waits. */
export function holdWalletRowLock(walletId: string): Promise<HeldLock> {
  return holdInTransaction((tx) => tx`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
}

/**
 * `LOCK TABLE outbox_messages IN SHARE MODE`: reads go on, but every INSERT into
 * the outbox waits. A wager transaction therefore runs all its other writes and
 * blocks on its very last statement.
 */
export function holdOutboxInsertLock(): Promise<HeldLock> {
  return holdInTransaction((tx) => tx`LOCK TABLE outbox_messages IN SHARE MODE`);
}

/** Releases every lock still held (afterAll safety net). */
export async function releaseAllLocks(): Promise<void> {
  await Promise.allSettled([...heldLocks].map((lock) => lock.release()));
}

export interface RelationLock {
  readonly relation: string;
  readonly mode: string;
  readonly granted: boolean;
}

/** Table-level locks of the sessions of `applicationName` that are currently waiting for a lock. */
export function locksOfWaitingSessions(applicationName: string): Promise<RelationLock[]> {
  return withAdminSql(
    (sql) => sql<RelationLock[]>`
      SELECT l.relation::regclass::text AS relation, l.mode, l.granted
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE a.application_name = ${applicationName}
         AND a.wait_event_type = 'Lock'
         AND l.locktype = 'relation'`,
  );
}

/**
 * Waits until a session of `applicationName` waits for a lock while holding
 * RowExclusiveLock on every table of `written` (i.e. it already wrote to them in
 * its open transaction); returns that session's table locks.
 */
export async function waitForBlockedWriter(
  applicationName: string,
  written: readonly string[],
  timeoutMs = 10_000,
): Promise<RelationLock[]> {
  let locks: RelationLock[] = [];
  await waitForCondition(
    async () => {
      locks = await locksOfWaitingSessions(applicationName);
      return written.every((table) =>
        locks.some((lock) => lock.relation === table && lock.mode === 'RowExclusiveLock' && lock.granted),
      );
    },
    `a session of ${applicationName} blocked after writing to ${written.join(', ')}`,
    { timeoutMs, intervalMs: 10 },
  );
  return locks;
}
