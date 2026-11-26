import { type MikroORM } from '@mikro-orm/postgresql';

/**
 * Serializes migration runs across processes (compose `migrate` service, test
 * runners, operators): concurrent runners queue on one advisory lock instead
 * of racing on DDL. The lock is held by a dedicated transaction for the whole
 * run, including the migrator's own bookkeeping, and is released at its end
 * (or when the session dies).
 */
const MIGRATION_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('wagering-processor:schema-migrations', 0))`;

export interface MigrationStatus {
  readonly executed: readonly string[];
  readonly pending: readonly string[];
}

/**
 * Programmatic access to the schema migrations, used by the migration CLI and
 * by the tests. Each run applies (or reverts) all its migrations in a single
 * transaction: a failure leaves the schema untouched.
 */
export class SchemaMigrator {
  constructor(private readonly orm: MikroORM) {}

  /** Applies every pending migration; returns their names. */
  up(): Promise<string[]> {
    return this.exclusively(async () => names(await this.orm.migrator.up()));
  }

  /** Reverts the last executed migration, or all of them with `{ all: true }`. */
  down(options: { readonly all?: boolean } = {}): Promise<string[]> {
    return this.exclusively(async () =>
      names(await this.orm.migrator.down(options.all === true ? { to: 0 } : undefined)),
    );
  }

  status(): Promise<MigrationStatus> {
    return this.exclusively(async () => {
      const executed = await this.orm.migrator.getExecuted();
      const pending = await this.orm.migrator.getPending();
      return { executed: names(executed), pending: names(pending) };
    });
  }

  private exclusively<T>(operation: () => Promise<T>): Promise<T> {
    const connection = this.orm.em.getConnection();
    return connection.transactional(async (lock) => {
      await connection.execute(MIGRATION_LOCK_SQL, [], 'run', lock);
      return operation();
    });
  }
}

function names(migrations: readonly { readonly name: string }[]): string[] {
  return migrations.map((migration) => migration.name);
}
