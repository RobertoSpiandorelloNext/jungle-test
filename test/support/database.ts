import { createHash } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQL } from 'bun';
import { loadConfig } from '../../src/config/app-config';
import { createOrmConfig } from '../../src/infrastructure/persistence/mikro-orm.config';
import {
  MikroOrmUnitOfWork,
  type UnitOfWorkSettings,
} from '../../src/infrastructure/persistence/mikro-orm-unit-of-work';
import { SchemaMigrator } from '../../src/infrastructure/persistence/schema-migrator';

/*
 * Shared helpers for every test that talks to the real PostgreSQL.
 *
 * Tests never touch the development database: they use `wagering_test` on the
 * server of DATABASE_URL (the compose default when unset), or TEST_DATABASE_URL
 * when given. It is created and migrated on first use by `ensureTestDatabase()`.
 * Rows are never deleted between tests (the ledger is append-only by design):
 * isolate tests with fresh ids instead.
 *
 * Direct SQL (`withAdminSql`) uses Bun's built-in client, connected as the
 * compose superuser, so it bypasses the application entirely.
 */

export const TEST_DATABASE_NAME = 'wagering_test';
const DEVELOPMENT_DATABASE_NAME = 'wagering';
const MAINTENANCE_DATABASE = 'postgres';
const DATABASE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** URL of the integration-test database. */
export function testDatabaseUrl(): string {
  const explicit = process.env.TEST_DATABASE_URL;
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const server = new URL(loadConfig({ DATABASE_URL: process.env.DATABASE_URL }).database.url);
  server.pathname = `/${TEST_DATABASE_NAME}`;
  return server.toString();
}

/** Same server and credentials as the test database, with another database name. */
export function databaseUrl(name: string): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${requireDatabaseName(name)}`;
  return url.toString();
}

export function databaseName(url: string): string {
  return requireDatabaseName(decodeURIComponent(new URL(url).pathname.replace(/^\//, '')));
}

// ---- provisioning ---------------------------------------------------------

let testDatabaseReady: Promise<void> | undefined;

/**
 * Creates `wagering_test` when missing and applies the pending migrations.
 * Idempotent, memoized per process, and safe with concurrent test processes
 * (database creation tolerates races; migrations are serialized by an advisory lock).
 */
export function ensureTestDatabase(): Promise<void> {
  testDatabaseReady ??= (async () => {
    const url = testDatabaseUrl();
    await createDatabaseIfMissing(url);
    await withSchemaMigrator(url, (migrator) => migrator.up());
  })().catch((error: unknown) => {
    testDatabaseReady = undefined;
    throw error;
  });
  return testDatabaseReady;
}

export async function createDatabaseIfMissing(url: string): Promise<void> {
  const name = databaseName(url);
  await withServerSql(url, async (sql) => {
    const existing = await sql<{ present: number }[]>`SELECT 1 AS present FROM pg_database WHERE datname = ${name}`;
    if (existing.length > 0) return;
    try {
      await sql.unsafe(`CREATE DATABASE ${quoteIdentifier(name)}`);
    } catch (error) {
      // Another process created it first: 42P04 duplicate_database (or the catalog unique index).
      if (sqlState(error) !== '42P04' && sqlState(error) !== '23505') throw error;
    }
  });
}

/** Drops (terminating its sessions) and creates the database: for scratch databases only. */
export async function recreateDatabase(url: string): Promise<void> {
  await dropDatabase(url);
  await withServerSql(url, (sql) => sql.unsafe(`CREATE DATABASE ${quoteIdentifier(databaseName(url))}`));
}

export async function dropDatabase(url: string): Promise<void> {
  const name = databaseName(url);
  const shared = new Set([databaseName(testDatabaseUrl()), TEST_DATABASE_NAME, DEVELOPMENT_DATABASE_NAME, MAINTENANCE_DATABASE]);
  if (shared.has(name)) throw new Error(`Refusing to drop the shared database ${name}`);
  await withServerSql(url, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`));
}

/** Runs `fn` with a SchemaMigrator bound to a short-lived ORM for `url`. */
export async function withSchemaMigrator<T>(url: string, fn: (migrator: SchemaMigrator) => Promise<T>): Promise<T> {
  const orm = await MikroORM.init(createOrmConfig({ url, poolMax: 3, applicationName: 'test-migrations' }));
  try {
    return await fn(new SchemaMigrator(orm));
  } finally {
    await orm.close();
  }
}

// ---- application-side access ----------------------------------------------

export interface TestOrmOptions {
  readonly poolMax?: number;
  /** Visible in pg_stat_activity; lets tests find the sessions of this ORM. */
  readonly applicationName?: string;
  readonly debug?: boolean;
}

/** MikroORM bound to the (migrated) test database. Close it in `afterAll`. */
export async function createTestOrm(options: TestOrmOptions = {}): Promise<MikroORM> {
  await ensureTestDatabase();
  return MikroORM.init(
    createOrmConfig({
      url: testDatabaseUrl(),
      poolMax: options.poolMax ?? 10,
      applicationName: options.applicationName ?? 'integration-tests',
      debug: options.debug ?? false,
    }),
  );
}

export const TEST_UNIT_OF_WORK_SETTINGS: UnitOfWorkSettings = Object.freeze({
  statementTimeoutMs: 15_000,
  defaultLockTimeoutMs: 5_000,
});

export function createTestUnitOfWork(orm: MikroORM, settings: Partial<UnitOfWorkSettings> = {}): MikroOrmUnitOfWork {
  return new MikroOrmUnitOfWork(orm, { ...TEST_UNIT_OF_WORK_SETTINGS, ...settings });
}

// ---- direct SQL -----------------------------------------------------------

/**
 * Runs `fn` with a direct superuser connection pool to the test database (or
 * to `url`), closed afterwards. The pool has a few connections, so `fn` may
 * keep a transaction open while issuing other statements.
 */
export async function withAdminSql<T>(fn: (sql: SQL) => Promise<T>, url: string = testDatabaseUrl()): Promise<T> {
  // An explicit `database` wins over PGDATABASE, which Bun would otherwise prefer to the URL.
  const sql = new SQL(url, { database: databaseName(url), max: 5, idleTimeout: 5, connectionTimeout: 10 });
  try {
    return await fn(sql);
  } finally {
    await sql.close({ timeout: 5 });
  }
}

/** Alias kept for callers that prefer the "client" wording. */
export const withAdminClient = withAdminSql;

/** SQLSTATE of an error raised through Bun's SQL client (`errno`) or through `pg` (`code`). */
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  if (typeof errno === 'string') return errno;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function violatedConstraint(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { constraint } = error as { constraint?: unknown };
  return typeof constraint === 'string' ? constraint : undefined;
}

// ---- fixtures -------------------------------------------------------------

export interface WalletRowOptions {
  readonly playerId?: string;
  readonly currency?: string;
  /** Decimal string with two places; a positive value is booked as an OPENING credit. */
  readonly initialBalance?: string;
}

export interface WalletRow {
  readonly walletId: string;
  readonly playerId: string;
  readonly currency: string;
  /** OPENING transaction id, when the wallet opened with a positive balance. */
  readonly openingTransactionId: string | null;
}

/**
 * Inserts a consistent wallet directly (wallet row + OPENING transaction +
 * version-1 CREDIT entry when the balance is positive), exactly like the
 * application does, but without going through it.
 */
export async function createWalletRow(sql: SQL, options: WalletRowOptions = {}): Promise<WalletRow> {
  const walletId = Bun.randomUUIDv7();
  const playerId = options.playerId ?? Bun.randomUUIDv7();
  const currency = options.currency ?? 'BRL';
  const initialBalance = options.initialBalance ?? '0.00';
  const positive = toMinorUnits(initialBalance) > 0n;
  const openingTransactionId = positive ? Bun.randomUUIDv7() : null;

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
      VALUES (${walletId}, ${playerId}, ${currency}, ${initialBalance}, 1, now(), now())`;
    if (openingTransactionId === null) return;
    const externalId = `opening:${walletId}`;
    await tx`
      INSERT INTO wager_transactions (
        id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
        round_id, game_id, kind, amount, currency, status, result_balance_amount, result_balance_currency,
        created_at, updated_at, processed_at)
      VALUES (
        ${openingTransactionId}, '__internal__', ${externalId}, ${externalId}, ${fixtureHash(externalId)},
        ${walletId}, ${playerId}, 'opening', 'wallet-opening', 'OPENING', ${initialBalance}, ${currency},
        'PROCESSED', ${initialBalance}, ${currency}, now(), now(), now())`;
    await tx`
      INSERT INTO wallet_ledger_entries (
        id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after,
        wallet_version, created_at)
      VALUES (
        ${Bun.randomUUIDv7()}, ${walletId}, ${openingTransactionId}, 'CREDIT', ${initialBalance}, ${currency},
        '0.00', ${initialBalance}, 1, now())`;
  });
  return { walletId, playerId, currency, openingTransactionId };
}

/** Deterministic 64-char lowercase hex digest, valid for `payload_hash` columns. */
export function fixtureHash(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

// ---- assertions -----------------------------------------------------------

interface LedgerTotalsRow {
  readonly id: string;
  readonly balance: string;
  readonly version: number;
  readonly credits: string;
  readonly debits: string;
  readonly entries: number;
  readonly last_version: number | null;
  readonly last_balance_after: string | null;
}

interface ChainAnomalyRow {
  readonly wallet_id: string;
  readonly wallet_version: number;
  readonly balance_before: string;
  readonly previous_balance_after: string | null;
  readonly previous_version: number | null;
}

/**
 * The final invariant of every test: for each wallet, the materialized balance
 * equals the balance rebuilt from its ledger.
 *
 * - balance == SUM(credits) - SUM(debits) == balance_after of the last entry
 *   (0.00 at version 1 when there are no entries);
 * - version == wallet_version of the last entry;
 * - the chain is continuous: each entry starts from the previous balance, with
 *   no missing versions.
 *
 * Throws one error listing every divergence found.
 */
export async function assertLedgerConsistency(walletIds: readonly string[]): Promise<void> {
  const ids = [...new Set(walletIds)];
  if (ids.length === 0) return;
  const problems = await withAdminSql(async (sql) => {
    const totals = await sql<LedgerTotalsRow[]>`
      SELECT w.id::text AS id,
             w.balance::text AS balance,
             w.version,
             coalesce(sum(l.amount) FILTER (WHERE l.direction = 'CREDIT'), 0)::numeric(38, 2)::text AS credits,
             coalesce(sum(l.amount) FILTER (WHERE l.direction = 'DEBIT'), 0)::numeric(38, 2)::text AS debits,
             count(l.id)::int AS entries,
             max(l.wallet_version) AS last_version,
             (array_agg(l.balance_after::text ORDER BY l.wallet_version DESC))[1] AS last_balance_after
        FROM wallets w
        LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
       WHERE w.id = ANY(${sql.array(ids, 'UUID')})
       GROUP BY w.id`;
    const anomalies = await sql<ChainAnomalyRow[]>`
      SELECT wallet_id::text AS wallet_id, wallet_version, balance_before::text AS balance_before,
             previous_balance_after::text AS previous_balance_after, previous_version
        FROM (
              SELECT wallet_id, wallet_version, balance_before,
                     lag(balance_after) OVER (PARTITION BY wallet_id ORDER BY wallet_version) AS previous_balance_after,
                     lag(wallet_version) OVER (PARTITION BY wallet_id ORDER BY wallet_version) AS previous_version
                FROM wallet_ledger_entries
               WHERE wallet_id = ANY(${sql.array(ids, 'UUID')})
             ) chain
       WHERE balance_before <> coalesce(previous_balance_after, 0)
          OR (previous_version IS NULL AND wallet_version NOT IN (1, 2))
          OR (previous_version IS NOT NULL AND wallet_version <> previous_version + 1)
       ORDER BY wallet_id, wallet_version`;
    return describeLedgerProblems(ids, totals, anomalies);
  });
  if (problems.length > 0) {
    throw new Error(`Ledger inconsistency detected:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
}

function describeLedgerProblems(
  ids: readonly string[],
  totals: readonly LedgerTotalsRow[],
  anomalies: readonly ChainAnomalyRow[],
): string[] {
  const problems: string[] = [];
  const byId = new Map(totals.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) {
      problems.push(`wallet ${id} does not exist`);
      continue;
    }
    const rebuilt = toMinorUnits(row.credits) - toMinorUnits(row.debits);
    const balance = toMinorUnits(row.balance);
    if (balance !== rebuilt) {
      problems.push(
        `wallet ${id}: balance ${row.balance} != credits ${row.credits} - debits ${row.debits} = ${fromMinorUnits(rebuilt)}`,
      );
    }
    if (row.entries === 0) {
      if (balance !== 0n || row.version !== 1) {
        problems.push(`wallet ${id}: no ledger entries but balance ${row.balance} at version ${row.version}`);
      }
      continue;
    }
    if (row.last_balance_after === null || toMinorUnits(row.last_balance_after) !== balance) {
      problems.push(`wallet ${id}: balance ${row.balance} != last entry balance_after ${String(row.last_balance_after)}`);
    }
    if (row.last_version !== row.version) {
      problems.push(`wallet ${id}: version ${row.version} != last entry wallet_version ${String(row.last_version)}`);
    }
  }
  for (const anomaly of anomalies) {
    const previous =
      anomaly.previous_version === null
        ? 'there is no previous entry (expected version 1 or 2 starting from 0.00)'
        : `v${anomaly.previous_version} ended at ${String(anomaly.previous_balance_after)}`;
    problems.push(
      `wallet ${anomaly.wallet_id}: entry v${anomaly.wallet_version} starts from ${anomaly.balance_before}, ${previous}`,
    );
  }
  return problems;
}

// ---- waiting ----------------------------------------------------------------

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
}

/** Polls `condition` until it returns true or the deadline passes (then throws `description`). */
export async function waitForCondition(
  condition: () => Promise<boolean> | boolean,
  description: string,
  options: WaitOptions = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(options.intervalMs ?? 25);
  }
}

/** Resolves once `count` sessions of `applicationName` are blocked waiting for a lock. */
export async function waitForLockWaiters(applicationName: string, count = 1, options: WaitOptions = {}): Promise<void> {
  await withAdminSql((sql) =>
    waitForCondition(
      async () => {
        const [row] = await sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting
            FROM pg_stat_activity
           WHERE application_name = ${applicationName}
             AND wait_event_type = 'Lock'`;
        return (row?.waiting ?? 0) >= count;
      },
      `${count} session(s) of ${applicationName} waiting for a lock`,
      options,
    ),
  );
}

// ---- money helpers ------------------------------------------------------------

/** Exact conversion of a decimal string with two places ("-12.30") to minor units. */
export function toMinorUnits(amount: string): bigint {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(amount);
  if (match === null) throw new Error(`Not a two-decimal amount: ${amount}`);
  const [, sign = '', units = '0', cents = '00'] = match;
  const value = BigInt(units) * 100n + BigInt(cents);
  return sign === '-' ? -value : value;
}

export function fromMinorUnits(minor: bigint): string {
  const negative = minor < 0n;
  const magnitude = negative ? -minor : minor;
  return `${negative ? '-' : ''}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, '0')}`;
}

// ---- internals --------------------------------------------------------------

async function withServerSql<T>(url: string, fn: (sql: SQL) => Promise<T>): Promise<T> {
  const maintenance = new URL(url);
  maintenance.pathname = `/${MAINTENANCE_DATABASE}`;
  return withAdminSql(fn, maintenance.toString());
}

function requireDatabaseName(name: string): string {
  if (!DATABASE_NAME_PATTERN.test(name)) throw new Error(`Unsupported database name: ${name}`);
  return name;
}

function quoteIdentifier(name: string): string {
  return `"${requireDatabaseName(name)}"`;
}
