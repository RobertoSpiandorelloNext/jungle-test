import { Migrator } from '@mikro-orm/migrations';
import { defineConfig, type Options } from '@mikro-orm/postgresql';
import { loadConfig } from '../../config/app-config';
import { PERSISTENCE_SCHEMAS } from './records';
import { SCHEMA_MIGRATIONS } from './schema-migrations';

/** Where `migration:create` writes new files (they must also be added to SCHEMA_MIGRATIONS). */
export const MIGRATIONS_PATH = './src/infrastructure/persistence/migrations';
export const MIGRATIONS_TABLE = 'mikro_orm_migrations';

export interface OrmConnectionSettings {
  readonly url: string;
  readonly poolMax: number;
  /** Logs SQL statements with `?` placeholders (never bound values: they may hold amounts). */
  readonly debug?: boolean;
  /** Shown in `pg_stat_activity.application_name`, e.g. the instance id. */
  readonly applicationName?: string;
  /** Upper bound to obtain a connection, either from the pool or by opening a new one. */
  readonly connectTimeoutMs?: number;
  /** Server-side guard: sessions idle inside an open transaction longer than this are terminated. */
  readonly idleInTransactionTimeoutMs?: number;
  /**
   * Client-side guard (`pg` query_timeout): a query without an answer after this
   * fails with "Query read timeout" (classified as DATABASE_UNAVAILABLE). Covers a
   * frozen or partitioned server, which cannot enforce statement_timeout itself.
   */
  readonly queryTimeoutMs?: number;
  /** Destination of the ORM's own log lines (driver warnings, debug output). Defaults to stderr. */
  readonly logger?: (message: string) => void;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

/**
 * MikroORM configuration shared by the application, the migration CLI and the
 * tests. The schema is owned by the hand-written migrations: entity mappings
 * are never used to generate or synchronize DDL, and there is no snapshot.
 */
export function createOrmConfig(settings: OrmConnectionSettings): Options {
  return defineConfig({
    clientUrl: settings.url,
    entities: [...PERSISTENCE_SCHEMAS],
    extensions: [Migrator],
    pool: { min: 0, max: settings.poolMax, idleTimeoutMillis: 30_000 },
    driverOptions: driverOptions(settings),
    // Databases are provisioned explicitly (compose, migration CLI, test support), never on connect.
    ensureDatabase: false,
    forceUtcTimezone: true,
    debug: settings.debug === true ? ['query', 'info'] : false,
    colors: false,
    logger: settings.logger ?? ((message: string) => process.stderr.write(`${message}\n`)),
    migrations: {
      tableName: MIGRATIONS_TABLE,
      path: MIGRATIONS_PATH,
      pathTs: MIGRATIONS_PATH,
      migrationsList: [...SCHEMA_MIGRATIONS],
      transactional: true,
      allOrNothing: true,
      disableForeignKeys: false,
      snapshot: false,
      emit: 'ts',
      silent: true,
    },
  });
}

function driverOptions(settings: OrmConnectionSettings): Record<string, unknown> {
  const options: Record<string, unknown> = {
    connectionTimeoutMillis: settings.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    keepAlive: true,
  };
  if (settings.applicationName !== undefined) options.application_name = settings.applicationName;
  if (settings.idleInTransactionTimeoutMs !== undefined) {
    options.idle_in_transaction_session_timeout = settings.idleInTransactionTimeoutMs;
  }
  if (settings.queryTimeoutMs !== undefined) options.query_timeout = settings.queryTimeoutMs;
  return options;
}

/**
 * Configuration for the MikroORM CLI (`bunx --bun mikro-orm ...`), resolved
 * lazily from DATABASE_URL so importing this module has no side effects.
 */
export default function cliConfig(): Options {
  const { database } = loadConfig();
  return createOrmConfig({ url: database.url, poolMax: 2, applicationName: 'mikro-orm-cli' });
}
