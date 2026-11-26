import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type TransactionOptions,
  type TransactionScope,
  type UnitOfWork,
} from '../../../../src/application/ports/unit-of-work';
import { requireNonNegativeInteger } from './arguments';
import { InMemoryDatabase } from './in-memory-database';
import { InMemoryTransaction, type RecordedOperation } from './in-memory-transaction';
import { type InterceptionPoint, type Interceptor, InterceptorQueue } from './interceptors';

export type RunOutcome = 'running' | 'committed' | 'rolled-back';

export interface RecordedRun {
  readonly options: Readonly<TransactionOptions>;
  /** Repository operations in call order, ending with `commit` when the work resolved. */
  readonly operations: readonly RecordedOperation[];
  readonly outcome: RunOutcome;
  /** Why the run rolled back, if it did. */
  readonly error: unknown;
}

interface MutableRun {
  readonly options: Readonly<TransactionOptions>;
  readonly operations: RecordedOperation[];
  outcome: RunOutcome;
  error: unknown;
}

export interface InMemoryUnitOfWorkOptions {
  /**
   * `true` (default): runs are serialized through the database lock, emulating
   * the wallet row lock. `false`: the unit of work of ANOTHER application
   * instance that commits independently, used inside interceptors to make a
   * concurrent writer commit at a precise point of a running transaction.
   */
  readonly serialized?: boolean;
}

/**
 * UnitOfWork double with real transactional semantics:
 * - the work runs on private writes that are committed only if it resolves,
 *   after the unique indexes and the deferred integrity triggers pass, and are
 *   discarded when it throws;
 * - READ COMMITTED views see rows committed meanwhile, REPEATABLE READ views a
 *   snapshot; `readOnly` transactions refuse writes and row locks;
 * - schema constraints of DESIGN §5 are enforced with the real constraint names,
 *   and the repositories follow the real adapters (a malformed id is "not found",
 *   updates only write the mutable columns).
 * `lockTimeoutMs` is validated like the real one but not emulated: use
 * `failNext(...)` to simulate a lock timeout.
 */
export class InMemoryUnitOfWork implements UnitOfWork {
  private readonly interceptors = new InterceptorQueue();
  private readonly activeRun = new AsyncLocalStorage<true>();
  private readonly recorded: MutableRun[] = [];
  private readonly serialized: boolean;

  constructor(
    readonly db: InMemoryDatabase = new InMemoryDatabase(),
    options: InMemoryUnitOfWorkOptions = {},
  ) {
    this.serialized = options.serialized ?? true;
  }

  get runs(): readonly RecordedRun[] {
    return this.recorded;
  }

  get lastRun(): RecordedRun | undefined {
    return this.recorded.at(-1);
  }

  /** Runs `interceptor` right before the next `times` occurrences of `point`. */
  intercept(point: InterceptionPoint, interceptor: Interceptor, times = 1): void {
    this.interceptors.add(point, interceptor, times);
  }

  /** Makes the next `times` occurrences of `point` fail with `error`. */
  failNext(point: InterceptionPoint, error: Error | (() => Error), times = 1): void {
    this.intercept(
      point,
      () => {
        throw typeof error === 'function' ? error() : error;
      },
      times,
    );
  }

  /** Interceptors registered but not fired yet. */
  get pendingInterceptors(): number {
    return this.interceptors.size;
  }

  async run<T>(work: (scope: TransactionScope) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    if (this.activeRun.getStore() === true) {
      throw new Error('InMemoryUnitOfWork does not support nested run() calls');
    }
    // The real unit of work inlines it in `SET LOCAL lock_timeout`, so it must be whole milliseconds.
    if (options.lockTimeoutMs !== undefined) requireNonNegativeInteger(options.lockTimeoutMs, 'lockTimeoutMs');
    const release = this.serialized ? await this.db.lock.acquire() : () => undefined;
    const record: MutableRun = { options: { ...options }, operations: [], outcome: 'running', error: undefined };
    this.recorded.push(record);
    const transaction = new InMemoryTransaction(this.db, options, this.interceptors, record.operations);
    try {
      // Commit interceptors run inside the run's context too, so re-entering this
      // unit of work from one of them is refused instead of waiting for its own lock.
      const result = await this.activeRun.run(true, async () => {
        const value = await work(transaction.scope);
        await transaction.enter('commit');
        return value;
      });
      transaction.commit();
      record.outcome = 'committed';
      return result;
    } catch (error) {
      transaction.rollback();
      record.outcome = 'rolled-back';
      record.error = error;
      throw error;
    } finally {
      release();
    }
  }
}
