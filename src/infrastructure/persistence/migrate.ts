import { MikroORM } from '@mikro-orm/postgresql';
import { loadConfig } from '../../config/app-config';
import { createOrmConfig } from './mikro-orm.config';
import { SchemaMigrator } from './schema-migrator';

/*
 * Schema migration CLI (package scripts `migration:up|down|status`):
 *
 *   bun run src/infrastructure/persistence/migrate.ts up            apply all pending migrations
 *   bun run src/infrastructure/persistence/migrate.ts down          revert the last migration
 *   bun run src/infrastructure/persistence/migrate.ts down --all    revert every migration
 *   bun run src/infrastructure/persistence/migrate.ts status        list executed and pending migrations
 *
 * The database comes from DATABASE_URL. Runs are serialized across processes
 * with an advisory lock and each one is a single transaction.
 */

const USAGE = 'usage: migrate.ts <up | down [--all] | status>';

export type MigrationCommand =
  | { readonly name: 'up' }
  | { readonly name: 'down'; readonly all: boolean }
  | { readonly name: 'status' };

export function parseMigrationCommand(args: readonly string[]): MigrationCommand | null {
  const [command, ...flags] = args;
  if (command === 'up' && flags.length === 0) return { name: 'up' };
  if (command === 'status' && flags.length === 0) return { name: 'status' };
  if (command === 'down' && flags.every((flag) => flag === '--all') && flags.length <= 1) {
    return { name: 'down', all: flags.length === 1 };
  }
  return null;
}

async function execute(command: MigrationCommand, migrator: SchemaMigrator): Promise<string[]> {
  switch (command.name) {
    case 'up': {
      const applied = await migrator.up();
      return applied.length === 0
        ? ['schema is up to date']
        : [`applied ${applied.length} migration(s):`, ...applied.map((name) => `  + ${name}`)];
    }
    case 'down': {
      const reverted = await migrator.down({ all: command.all });
      return reverted.length === 0
        ? ['nothing to revert']
        : [`reverted ${reverted.length} migration(s):`, ...reverted.map((name) => `  - ${name}`)];
    }
    case 'status': {
      const { executed, pending } = await migrator.status();
      return [
        `executed (${executed.length}):`,
        ...executed.map((name) => `  * ${name}`),
        `pending (${pending.length}):`,
        ...pending.map((name) => `  . ${name}`),
      ];
    }
  }
}

export async function runMigrationCli(args: readonly string[]): Promise<number> {
  const command = parseMigrationCommand(args);
  if (command === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { database } = loadConfig();
  const orm = await MikroORM.init(
    createOrmConfig({ url: database.url, poolMax: 3, applicationName: 'schema-migrations' }),
  );
  try {
    const lines = await execute(command, new SchemaMigrator(orm));
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`migration ${command.name} failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await orm.close();
  }
}

if (import.meta.main) {
  runMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`migration failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
