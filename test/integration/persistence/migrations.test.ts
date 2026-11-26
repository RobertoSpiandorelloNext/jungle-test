import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SCHEMA_MIGRATIONS } from '../../../src/infrastructure/persistence/schema-migrations';
import { databaseUrl, dropDatabase, recreateDatabase, withAdminSql, withSchemaMigrator } from '../../support/database';

/*
 * Runs the real migrations against a scratch database that this file recreates
 * and drops, so the shared test database is never rolled back.
 */

const SCRATCH_URL = databaseUrl('wagering_migrations_test');
const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');
const MIGRATION_NAMES = SCHEMA_MIGRATIONS.map((Migration) => Migration.name);

const TABLES = [
  'inbox_messages',
  'outbox_messages',
  'wager_transactions',
  'wallet_ledger_entries',
  'wallet_reconciliations',
  'wallets',
];

const CONSTRAINTS = [
  'ck_wallets_currency',
  'ck_wallets_balance_non_negative',
  'ck_wallets_version',
  'uq_wallets_player_currency',
  'uq_wallets_id_currency',
  'ck_wager_tx_payload_hash',
  'fk_wager_tx_wallet',
  'ck_wager_tx_kind',
  'ck_wager_tx_currency',
  'fk_wager_tx_reference',
  'ck_wager_tx_status',
  'ck_wager_tx_reference_attempts',
  'uq_wager_tx_provider_external',
  'uq_wager_tx_provider_idempotency',
  'uq_wager_tx_ledger_target',
  'ck_wager_tx_amount',
  'ck_wager_tx_reference_required',
  'ck_wager_tx_reference_forbidden',
  'ck_wager_tx_processed_reversal_resolved',
  'ck_wager_tx_failure_code',
  'ck_wager_tx_processed_at',
  'ck_wager_tx_pending_schedule',
  'ck_wager_tx_no_self_reference',
  'ck_wager_tx_result_balance',
  'ck_ledger_direction',
  'ck_ledger_amount_positive',
  'ck_ledger_balance_before_non_negative',
  'ck_ledger_balance_after_non_negative',
  'ck_ledger_wallet_version',
  'ck_ledger_balanced',
  'uq_ledger_transaction',
  'uq_ledger_wallet_version',
  'fk_ledger_wallet_currency',
  'fk_ledger_transaction',
  'pk_inbox_messages',
  'ck_outbox_attempts',
  'ck_outbox_schedule',
  'uq_outbox_seq',
  'fk_reconciliation_wallet',
  'ck_reconciliation_difference',
];

const INDEXES = [
  'uq_wager_tx_opening_per_wallet',
  'uq_wager_tx_single_reversal',
  'ix_wager_tx_pending_due',
  'ix_wager_tx_pending_by_reference',
  'ix_wager_tx_reference',
  'ix_wager_tx_wallet_created',
  'ix_outbox_due',
  'ix_outbox_due_seq',
  'ix_reconciliation_wallet_checked',
];

const TRIGGERS = [
  'trg_ledger_append_only',
  'trg_ledger_append_only_truncate',
  'trg_wager_tx_guard',
  'trg_wager_tx_no_delete',
  'trg_wager_tx_no_truncate',
  'trg_wallets_identity_guard',
  'trg_wallets_no_delete',
  'trg_wallets_no_truncate',
  'trg_ledger_entry_integrity',
  'trg_ledger_entry_direction',
  'trg_wallet_ledger_consistency',
  'trg_outbox_guard',
  'trg_outbox_no_truncate',
  'trg_reconciliation_append_only',
  'trg_reconciliation_append_only_truncate',
];

const FUNCTIONS = [
  'ledger_entry_direction_check',
  'ledger_entry_integrity_check',
  'outbox_guard',
  'reject_destructive_change',
  'wager_tx_state_guard',
  'wallet_ledger_consistency_check',
  'wallets_identity_guard',
];

interface SchemaObjects {
  readonly tables: string[];
  readonly constraints: string[];
  readonly indexes: string[];
  readonly triggers: string[];
  readonly functions: string[];
}

async function readSchema(): Promise<SchemaObjects> {
  return withAdminSql(async (sql) => {
    const names = (rows: readonly { name: string }[]): string[] => rows.map((row) => row.name).sort();
    return {
      tables: names(
        await sql`SELECT table_name AS name FROM information_schema.tables
                   WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'mikro_orm_migrations'`,
      ),
      constraints: names(
        await sql`SELECT conname AS name FROM pg_constraint
                   WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'u', 'f', 'c')
                     AND conrelid <> 'mikro_orm_migrations'::regclass`,
      ),
      indexes: names(
        await sql`SELECT indexname AS name FROM pg_indexes
                   WHERE schemaname = 'public' AND tablename <> 'mikro_orm_migrations'`,
      ),
      triggers: names(
        await sql`SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace`,
      ),
      functions: names(await sql`SELECT proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace`),
    };
  }, SCRATCH_URL);
}

async function runCli(...args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, 'run', 'src/infrastructure/persistence/migrate.ts', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: SCRATCH_URL },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe('schema migrations', () => {
  beforeAll(() => recreateDatabase(SCRATCH_URL), 60_000);
  afterAll(() => dropDatabase(SCRATCH_URL), 60_000);

  test('every migration declares a stable name equal to its class name', () => {
    for (const Migration of SCHEMA_MIGRATIONS) {
      expect(Migration.name).toMatch(/^Migration\d{14}_[a-z_]+$/);
    }
    expect(MIGRATION_NAMES).toEqual([...MIGRATION_NAMES].sort());
  });

  test('up creates every table, constraint, index, trigger and function', async () => {
    const applied = await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up());
    expect(applied).toEqual(MIGRATION_NAMES);

    const schema = await readSchema();
    expect(schema.tables).toEqual([...TABLES].sort());
    expect(schema.constraints).toEqual(expect.arrayContaining(CONSTRAINTS));
    expect(schema.indexes).toEqual(expect.arrayContaining(INDEXES));
    expect(schema.triggers).toEqual([...TRIGGERS].sort());
    expect(schema.functions).toEqual(FUNCTIONS);
  });

  test('the cross-table consistency checks are deferred constraint triggers', async () => {
    const rows = await withAdminSql(
      (sql) => sql<{ name: string; deferrable: boolean; deferred: boolean }[]>`
        SELECT tgname AS name, tgdeferrable AS deferrable, tginitdeferred AS deferred
          FROM pg_trigger
         WHERE tgname IN ('trg_ledger_entry_integrity', 'trg_wallet_ledger_consistency')
         ORDER BY tgname`,
      SCRATCH_URL,
    );
    expect([...rows]).toEqual([
      { name: 'trg_ledger_entry_integrity', deferrable: true, deferred: true },
      { name: 'trg_wallet_ledger_consistency', deferrable: true, deferred: true },
    ]);
  });

  test('foreign keys are checked immediately (not deferrable)', async () => {
    const rows = await withAdminSql(
      (sql) => sql<{ name: string; deferrable: boolean }[]>`
        SELECT conname AS name, condeferrable AS deferrable FROM pg_constraint
         WHERE connamespace = 'public'::regnamespace AND contype = 'f'`,
      SCRATCH_URL,
    );
    expect(rows.length).toBe(5);
    expect(rows.every((row) => !row.deferrable)).toBe(true);
  });

  test('applies the column amendments: wallets.version defaults to 1, outbox schedule is nullable', async () => {
    const rows = await withAdminSql(
      (sql) => sql<{ table: string; column: string; nullable: string; default: string | null }[]>`
        SELECT table_name AS table, column_name AS column, is_nullable AS nullable, column_default AS default
          FROM information_schema.columns
         WHERE (table_name, column_name) IN (('wallets', 'version'), ('outbox_messages', 'next_attempt_at'))
         ORDER BY table_name`,
      SCRATCH_URL,
    );
    expect([...rows]).toEqual([
      { table: 'outbox_messages', column: 'next_attempt_at', nullable: 'YES', default: null },
      { table: 'wallets', column: 'version', nullable: 'NO', default: '1' },
    ]);
  });

  test('status lists every migration as executed and up is idempotent', async () => {
    const status = await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.status());
    expect(status).toEqual({ executed: MIGRATION_NAMES, pending: [] });
    expect(await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up())).toEqual([]);
  });

  test('down reverts only the last migration', async () => {
    const reverted = await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.down());
    expect(reverted).toEqual(MIGRATION_NAMES.slice(-1));
    const schema = await readSchema();
    expect(schema.indexes).not.toContain('ix_outbox_due_seq');
    expect(schema.constraints).not.toContain('uq_outbox_seq');
    expect(schema.indexes).toContain('ix_outbox_due');
    expect(schema.triggers).toContain('trg_ledger_entry_direction');
    expect(await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up())).toEqual(MIGRATION_NAMES.slice(-1));
  });

  test('down --all leaves a clean schema', async () => {
    const reverted = await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.down({ all: true }));
    expect(reverted).toEqual([...MIGRATION_NAMES].reverse());

    const schema = await readSchema();
    expect(schema).toEqual({ tables: [], constraints: [], indexes: [], triggers: [], functions: [] });
    const status = await withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.status());
    expect(status).toEqual({ executed: [], pending: MIGRATION_NAMES });
  });

  test('concurrent runners are serialized: the schema is created exactly once', async () => {
    const results = await Promise.all([
      withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up()),
      withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up()),
      withSchemaMigrator(SCRATCH_URL, (migrator) => migrator.up()),
    ]);
    expect(results.map((applied) => applied.length).sort()).toEqual([0, 0, MIGRATION_NAMES.length]);
    expect((await readSchema()).triggers).toEqual([...TRIGGERS].sort());
  }, 60_000);

  test('the CLI prints the status and validates its arguments', async () => {
    const status = await runCli('status');
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain(`executed (${MIGRATION_NAMES.length}):`);
    expect(status.stdout).toContain('pending (0):');

    const invalid = await runCli('sideways');
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toContain('usage: migrate.ts');
  }, 60_000);

  test('the CLI reverts and re-applies everything', async () => {
    const down = await runCli('down', '--all');
    expect(down.exitCode).toBe(0);
    expect(down.stdout).toContain(`reverted ${MIGRATION_NAMES.length} migration(s)`);

    const up = await runCli('up');
    expect(up.exitCode).toBe(0);
    expect(up.stdout).toContain(`applied ${MIGRATION_NAMES.length} migration(s)`);
    expect((await readSchema()).tables).toEqual([...TABLES].sort());
  }, 60_000);
});
