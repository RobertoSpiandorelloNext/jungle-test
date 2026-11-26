import { SQL } from 'bun';
import { databaseName, testDatabaseUrl, waitForCondition, withAdminSql } from '../../support/database';
import type { AppInstance } from '../../support/instances';

/*
 * Row locks held from outside the application, to make races deterministic:
 * while the test holds a wallet row lock, every application transaction that
 * needs that wallet waits inside PostgreSQL. Once the expected number of
 * sessions is waiting (pg_stat_activity), releasing the lock lets all of them
 * compete at the same instant.
 */

export interface HeldWalletLocks {
  /** Backend pid of the session holding the locks. */
  readonly pid: number;
  /** Commits the holding transaction (nothing was changed): waiters proceed. */
  release(): Promise<void>;
}

/** `SELECT ... FOR UPDATE` on the wallet rows in a dedicated transaction, held until release(). */
export async function holdWalletLocks(walletIds: readonly string[]): Promise<HeldWalletLocks> {
  const url = testDatabaseUrl();
  const sql = new SQL(url, { database: databaseName(url), max: 1, idleTimeout: 30, connectionTimeout: 10 });
  const locked = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const holder = sql
    .begin(async (tx) => {
      await tx`SELECT id FROM wallets WHERE id = ANY(${tx.array([...walletIds], 'UUID')}) ORDER BY id FOR UPDATE`;
      const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      locked.resolve(row?.pid ?? -1);
      await release.promise;
    })
    .catch((error: unknown) => {
      locked.reject(error);
      throw error;
    });
  const pid = await locked.promise;
  let released: Promise<void> | undefined;
  return {
    pid,
    release: () => {
      released ??= (async () => {
        release.resolve();
        try {
          await holder;
        } finally {
          await sql.close({ timeout: 5 });
        }
      })();
      return released;
    },
  };
}

/** Sessions of the given instances currently waiting for a lock, by instance name (application_name). */
export async function lockWaitersByInstance(instances: readonly AppInstance[]): Promise<Map<string, number>> {
  const names = instances.map((instance) => instance.name);
  const rows = await withAdminSql(
    (sql) => sql<{ application_name: string; waiting: number }[]>`
      SELECT application_name, count(*)::int AS waiting
        FROM pg_stat_activity
       WHERE application_name = ANY(${sql.array(names, 'TEXT')})
         AND wait_event_type = 'Lock'
       GROUP BY application_name`,
  );
  return new Map(rows.map((row) => [row.application_name, row.waiting]));
}

/**
 * Waits until PostgreSQL has no session left for a dead process (by instance
 * name). Once its backends are gone, every transaction it had started is either
 * committed or rolled back: what the database shows is final.
 */
export async function waitForSessionsToEnd(instanceName: string, timeoutMs = 20_000): Promise<void> {
  await waitForCondition(
    async () => {
      const [row] = await withAdminSql(
        (sql) => sql<{ sessions: number }[]>`
          SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE application_name = ${instanceName}`,
      );
      return (row?.sessions ?? 0) === 0;
    },
    `the sessions of ${instanceName} to end`,
    { timeoutMs, intervalMs: 50 },
  );
}

/** Waits until at least `count` sessions of `instances` wait for a lock; returns the waiters by instance. */
export async function waitForLockWaiters(
  instances: readonly AppInstance[],
  count: number,
  timeoutMs = 20_000,
): Promise<Map<string, number>> {
  let last = new Map<string, number>();
  await waitForCondition(
    async () => {
      last = await lockWaitersByInstance(instances);
      return [...last.values()].reduce((total, waiting) => total + waiting, 0) >= count;
    },
    `${count} application sessions waiting for a lock`,
    { timeoutMs, intervalMs: 50 },
  );
  return last;
}
