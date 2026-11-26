import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DriverException, UniqueConstraintViolationException } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  PermanentInfrastructureError,
  TransientInfrastructureError,
  UniqueViolationError,
  WalletNotFoundError,
} from '../../../src/application/errors';
import { InvalidMoneyError, Money } from '../../../src/domain/money/money';
import { WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../../../src/domain/wallet/wallet-ledger-entry';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { DatabaseHealthCheck } from '../../../src/infrastructure/persistence/database-health-check';
import { translateDatabaseError } from '../../../src/infrastructure/persistence/database-errors';
import { createOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config';
import { MikroOrmUnitOfWork } from '../../../src/infrastructure/persistence/mikro-orm-unit-of-work';
import { assertLedgerConsistency, createTestUnitOfWork, testDatabaseUrl } from '../../support/database';
import { createPersistenceFixture, type PersistenceFixture } from './fixtures';

function serverError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, severity: 'ERROR', ...extra });
}

describe('translateDatabaseError', () => {
  test('unique violations keep the constraint name', () => {
    const translated = translateDatabaseError(
      new UniqueConstraintViolationException(
        serverError('23505', 'duplicate key value violates unique constraint', { constraint: 'uq_wager_tx_provider_idempotency' }),
      ),
    );
    expect(translated).toBeInstanceOf(UniqueViolationError);
    expect(translated).toMatchObject({ constraint: 'uq_wager_tx_provider_idempotency', retryable: false });
  });

  test.each([
    ['40P01', 'DEADLOCK'],
    ['40001', 'SERIALIZATION_FAILURE'],
    ['55P03', 'LOCK_TIMEOUT'],
    ['57014', 'DATABASE_UNAVAILABLE'],
    ['57P01', 'DATABASE_UNAVAILABLE'],
    ['57P03', 'DATABASE_UNAVAILABLE'],
    ['08006', 'DATABASE_UNAVAILABLE'],
    ['08001', 'DATABASE_UNAVAILABLE'],
    ['53300', 'DATABASE_UNAVAILABLE'],
  ])('SQLSTATE %s is transient (%s), both raw and wrapped', (code, reason) => {
    for (const error of [serverError(code, 'server error'), new DriverException(serverError(code, 'server error'))]) {
      const translated = translateDatabaseError(error);
      expect(translated).toBeInstanceOf(TransientInfrastructureError);
      expect(translated).toMatchObject({ reason, retryable: true, cause: error });
    }
  });

  test.each([
    ['23514', 'ledger_chain_integrity'],
    ['23503', 'fk_ledger_transaction'],
    ['23001', 'wager_tx_state_guard'],
    ['23502', 'wallets_balance_not_null'],
    ['42P01', undefined],
  ])('SQLSTATE %s is permanent and names the constraint without leaking values', (code, constraint) => {
    const error = serverError(code, 'violation - detail: Key (amount)=(80.00) is not present', { constraint, table: 't' });
    const translated = translateDatabaseError(error);
    expect(translated).toBeInstanceOf(PermanentInfrastructureError);
    const message = (translated as Error).message;
    expect(message).toContain(`SQLSTATE ${code}`);
    if (constraint !== undefined) expect(message).toContain(constraint);
    expect(message).not.toContain('80.00');
    expect((translated as Error).cause).toBe(error);
  });

  test('connection failures without a SQLSTATE are DATABASE_UNAVAILABLE', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const failures = [
      refused,
      new DriverException(refused),
      new AggregateError([refused], ''),
      new Error('timeout exceeded when trying to connect'),
      new Error('Connection terminated unexpectedly'),
      new Error('wrapper', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }),
    ];
    for (const failure of failures) {
      expect(translateDatabaseError(failure)).toMatchObject({ reason: 'DATABASE_UNAVAILABLE', retryable: true });
    }
  });

  test('application, domain and non-database errors pass through untouched', () => {
    const passthrough = [
      new WalletNotFoundError('w-1'),
      new InvalidMoneyError('bad'),
      new Error('boom'),
      Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' }),
      Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
      'not even an error',
    ];
    for (const error of passthrough) {
      expect(translateDatabaseError(error)).toBe(error);
    }
  });
});

describe('errors raised by a real PostgreSQL', () => {
  let fixture: PersistenceFixture;
  const walletIds: string[] = [];

  beforeAll(async () => {
    fixture = await createPersistenceFixture('error-tests');
  }, 60_000);

  afterAll(async () => {
    await assertLedgerConsistency(walletIds);
    await fixture.close();
  }, 60_000);

  async function openWallet(initialBalance = '100.00'): Promise<Wallet> {
    const wallet = await fixture.openWallet(initialBalance);
    walletIds.push(wallet.id);
    return wallet;
  }

  async function failureOf(operation: Promise<unknown>): Promise<unknown> {
    return operation.then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  test('a deadlock is detected and reported as transient DEADLOCK to exactly one side', async () => {
    const [first, second] = [await openWallet(), await openWallet()];
    const arrived: Array<() => void> = [];
    const bothHoldTheirFirstLock = new Promise<void>((resolve) => {
      let count = 0;
      const arrive = () => {
        count += 1;
        if (count === 2) resolve();
      };
      arrived.push(arrive, arrive);
    });
    const lockInOrder = (a: string, b: string, arrive: () => void) =>
      fixture.uow.run(async (scope) => {
        await scope.wallets.lockById(a);
        arrive();
        await bothHoldTheirFirstLock;
        await scope.wallets.lockById(b);
      });
    const [arriveA, arriveB] = arrived;
    if (arriveA === undefined || arriveB === undefined) throw new Error('barrier not initialized');
    const results = await Promise.allSettled([lockInOrder(first.id, second.id, arriveA), lockInOrder(second.id, first.id, arriveB)]);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(TransientInfrastructureError);
    expect(rejected[0]?.reason).toMatchObject({ reason: 'DEADLOCK' });
  }, 30_000);

  test('a concurrent update under REPEATABLE READ is a transient SERIALIZATION_FAILURE', async () => {
    const wallet = await openWallet('20.00');
    const failure = await failureOf(
      fixture.uow.run(
        async (scope) => {
          const snapshot = await scope.wallets.findById(wallet.id);
          if (snapshot === null) throw new Error('wallet not found');
          await fixture.apply(wallet.id, { kind: WagerTransactionKind.Win, amount: '1.00' });
          const expectedVersion = snapshot.version;
          snapshot.credit({ entryId: fixture.ids.next(), transactionId: fixture.ids.next(), money: brl('2.00'), at: new Date() });
          await scope.wallets.saveBalance(snapshot, expectedVersion);
        },
        { isolation: 'repeatable-read' },
      ),
    );
    expect(failure).toBeInstanceOf(TransientInfrastructureError);
    expect(failure).toMatchObject({ reason: 'SERIALIZATION_FAILURE' });
  });

  test('statement_timeout applies to every transaction and is reported as DATABASE_UNAVAILABLE', async () => {
    const wallet = await openWallet('5.00');
    const impatient = createTestUnitOfWork(fixture.orm, { statementTimeoutMs: 200 });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = fixture.uow.run(async (scope) => {
      await scope.wallets.lockById(wallet.id);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    // lock_timeout disabled: only the statement timeout can end the wait.
    const failure = await failureOf(impatient.run((scope) => scope.wallets.lockById(wallet.id), { lockTimeoutMs: 0 }));
    release.resolve();
    await holder;
    expect(failure).toBeInstanceOf(TransientInfrastructureError);
    expect(failure).toMatchObject({ reason: 'DATABASE_UNAVAILABLE' });
    expect((failure as Error).message).toContain('57014');
  });

  test('timeouts are transaction-scoped and never leak to the next user of a pooled connection', async () => {
    // A single pooled connection: whatever runs next necessarily reuses the session of the unit of work.
    const orm = await MikroORM.init(createOrmConfig({ url: testDatabaseUrl(), poolMax: 1 }));
    try {
      const uow = new MikroOrmUnitOfWork(orm, { statementTimeoutMs: 1_234, defaultLockTimeoutMs: 4_321 });
      await uow.run((scope) => scope.transactions.countPendingReferences(), { lockTimeoutMs: 50 });
      await uow.run((scope) => scope.transactions.countPendingReferences());
      const [session] = await orm.em
        .fork()
        .execute<{ lock_timeout: string; statement_timeout: string }[]>(
          `SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`,
        );
      expect(session).toEqual({ lock_timeout: '0', statement_timeout: '0' });
    } finally {
      await orm.close();
    }
  });

  test('a deferred trigger failing at COMMIT becomes a PermanentInfrastructureError naming the check', async () => {
    const wallet = await openWallet('100.00');
    const failure = await failureOf(
      fixture.uow.run(async (scope) => {
        const win = fixture.newTransaction(wallet, { kind: WagerTransactionKind.Win, amount: '10.00' });
        win.markProcessed(undefined, new Date(), brl('110.00'));
        await scope.transactions.insert(win);
        // The entry is never matched by a wallet update: only COMMIT can notice.
        await scope.ledger.append(
          WalletLedgerEntry.create({
            id: fixture.ids.next(),
            walletId: wallet.id,
            transactionId: win.id,
            direction: LedgerDirection.Credit,
            money: brl('10.00'),
            balanceBefore: brl('100.00'),
            balanceAfter: brl('110.00'),
            walletVersion: 2,
            createdAt: new Date(),
          }),
        );
      }),
    );
    expect(failure).toBeInstanceOf(PermanentInfrastructureError);
    expect((failure as Error).message).toContain('SQLSTATE 23514');
    expect((failure as Error).message).toContain('ledger_chain_integrity');
  });

  test('the health check reports a reachable database', async () => {
    const status = await new DatabaseHealthCheck(fixture.orm).check();
    expect(status.up).toBe(true);
    expect(status.latencyMs).toBeGreaterThanOrEqual(0);
    expect(status.error).toBeUndefined();
  });
});

describe('unreachable database', () => {
  test('the unit of work reports DATABASE_UNAVAILABLE and the health check answers quickly without throwing', async () => {
    const orm = await MikroORM.init(
      createOrmConfig({ url: testDatabaseOnLocalPort(1), poolMax: 1, connectTimeoutMs: 1_000 }),
    );
    try {
      const uow = new MikroOrmUnitOfWork(orm, { statementTimeoutMs: 1_000, defaultLockTimeoutMs: 1_000 });
      const failure = await uow.run((scope) => scope.wallets.findById(Bun.randomUUIDv7())).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(TransientInfrastructureError);
      expect(failure).toMatchObject({ reason: 'DATABASE_UNAVAILABLE' });

      const startedAt = performance.now();
      const status = await new DatabaseHealthCheck(orm).check();
      expect(status.up).toBe(false);
      expect(status.error).toBeString();
      expect(performance.now() - startedAt).toBeLessThan(3_000);
    } finally {
      await orm.close(true);
    }
  }, 30_000);

  test('the health check gives up after its timeout when the server never answers', async () => {
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
    const orm = await MikroORM.init(
      createOrmConfig({
        url: testDatabaseOnLocalPort(silent.port),
        poolMax: 1,
        connectTimeoutMs: 5_000,
      }),
    );
    try {
      const startedAt = performance.now();
      const status = await new DatabaseHealthCheck(orm, 300).check();
      const elapsed = performance.now() - startedAt;
      expect(status).toMatchObject({ up: false, error: 'no answer within 300 ms' });
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      silent.stop(true);
      await orm.close(true);
    }
  }, 30_000);
});

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

/** The test database URL pointed at another local port (nothing listening, or a silent server). */
function testDatabaseOnLocalPort(port: number): string {
  const url = new URL(testDatabaseUrl());
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return url.toString();
}
