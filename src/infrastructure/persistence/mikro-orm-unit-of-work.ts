import { IsolationLevel } from '@mikro-orm/core';
import { type EntityManager, type MikroORM } from '@mikro-orm/postgresql';
import {
  type TransactionOptions,
  type TransactionScope,
  type UnitOfWork,
} from '../../application/ports/unit-of-work';
import { translateDatabaseError } from './database-errors';
import { requireNonNegativeInteger } from './repositories/arguments';
import { createTransactionScope } from './repositories/transaction-scope';

export interface UnitOfWorkSettings {
  /** `SET LOCAL statement_timeout` of every transaction. */
  readonly statementTimeoutMs: number;
  /** `SET LOCAL lock_timeout` when a run does not ask for its own (0 waits forever). */
  readonly defaultLockTimeoutMs: number;
}

/** Both settings are transaction-scoped (`is_local = true`), so nothing leaks into the pooled connection. */
const SESSION_SETTINGS_SQL = `SELECT set_config('statement_timeout', ?, true), set_config('lock_timeout', ?, true)`;

/**
 * UnitOfWork over MikroORM: every `run` gets a fresh EntityManager fork and its
 * own SQL transaction (READ COMMITTED unless REPEATABLE READ is requested).
 * The repositories of the scope are bound to that fork; they write immediately
 * and keep nothing in the identity map, so the commit-time flush has nothing
 * left to do and the database sees exactly the statements issued, in order.
 *
 * Failures, including those raised by COMMIT itself (deferred constraint
 * triggers, serialization failures), go through the single error translator.
 * Nothing is retried here: retry policies belong to the callers.
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  private readonly statementTimeout: string;
  private readonly defaultLockTimeout: string;

  constructor(
    private readonly orm: MikroORM,
    settings: UnitOfWorkSettings,
  ) {
    this.statementTimeout = milliseconds(settings.statementTimeoutMs, 'statementTimeoutMs');
    this.defaultLockTimeout = milliseconds(settings.defaultLockTimeoutMs, 'defaultLockTimeoutMs');
  }

  async run<T>(work: (scope: TransactionScope) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    const lockTimeout =
      options.lockTimeoutMs === undefined ? this.defaultLockTimeout : milliseconds(options.lockTimeoutMs, 'lockTimeoutMs');
    try {
      return await this.orm.em.fork().transactional(
        async (em: EntityManager) => {
          await em.execute(SESSION_SETTINGS_SQL, [this.statementTimeout, lockTimeout]);
          return work(createTransactionScope(em));
        },
        {
          isolationLevel:
            options.isolation === 'repeatable-read' ? IsolationLevel.REPEATABLE_READ : IsolationLevel.READ_COMMITTED,
          readOnly: options.readOnly === true,
        },
      );
    } catch (error) {
      throw translateDatabaseError(error);
    }
  }
}

function milliseconds(value: number, name: string): string {
  return `${requireNonNegativeInteger(value, name)}ms`;
}
