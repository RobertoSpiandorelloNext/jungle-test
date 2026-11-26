import { type MikroORM } from '@mikro-orm/postgresql';
import { NOOP_LOGGER } from '../../../src/application/ports/logger';
import { type TransactionScope } from '../../../src/application/ports/unit-of-work';
import { wagerPayloadHash } from '../../../src/application/wagering/payload-hash';
import { TransactionProcessor } from '../../../src/application/wagering/transaction-processor';
import { CreateWalletUseCase } from '../../../src/application/wallets/create-wallet';
import { Money } from '../../../src/domain/money/money';
import { ReferenceRetryPolicy } from '../../../src/domain/wagering/reference-retry-policy';
import { type SubmittableKind, WagerTransaction } from '../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { type MikroOrmUnitOfWork } from '../../../src/infrastructure/persistence/mikro-orm-unit-of-work';
import { SystemClock } from '../../../src/shared/clock';
import { UuidV7Generator } from '../../../src/shared/ids';
import { createTestOrm, createTestUnitOfWork } from '../../support/database';

/** Real ORM + UnitOfWork + application services wired the way the application module does it. */
export interface PersistenceFixture {
  readonly orm: MikroORM;
  readonly uow: MikroOrmUnitOfWork;
  readonly ids: UuidV7Generator;
  readonly clock: SystemClock;
  readonly processor: TransactionProcessor;
  /** pg_stat_activity.application_name of every session of this fixture. */
  readonly applicationName: string;
  /** Unique per fixture, so idempotency keys and external ids never collide across runs. */
  readonly providerId: string;
  openWallet(initialBalance?: string, currency?: string): Promise<Wallet>;
  newTransaction(wallet: Wallet, operation: Operation): WagerTransaction;
  /** Applies `operation` in its own transaction under the wallet lock, like the submit use case. */
  apply(walletId: string, operation: Operation): Promise<WagerTransaction>;
  /** Applies `operation` inside an already open scope that holds the wallet lock. */
  applyIn(scope: TransactionScope, wallet: Wallet, operation: Operation): Promise<WagerTransaction>;
  close(): Promise<void>;
}

export interface Operation {
  readonly kind: SubmittableKind;
  readonly amount: string;
  readonly reference?: string;
  readonly externalId?: string;
  readonly playerId?: string;
}

export const FAST_REFERENCE_RETRIES = ReferenceRetryPolicy.create({ maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 100 });

export async function createPersistenceFixture(name: string): Promise<PersistenceFixture> {
  const applicationName = `${name}-${process.pid}`;
  const orm = await createTestOrm({ applicationName });
  const uow = createTestUnitOfWork(orm);
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const processor = new TransactionProcessor(ids, FAST_REFERENCE_RETRIES);
  const providerId = `${name}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const createWallet = new CreateWalletUseCase(uow, clock, ids, NOOP_LOGGER);

  const newTransaction = (wallet: Wallet, operation: Operation): WagerTransaction => {
    const id = ids.next();
    const externalId = operation.externalId ?? `${operation.kind.toLowerCase()}-${id}`;
    const money = Money.from({ amount: operation.amount, currency: wallet.currency });
    const playerId = operation.playerId ?? wallet.playerId;
    const fields = {
      providerId,
      externalTransactionId: externalId,
      playerId,
      walletId: wallet.id,
      roundId: 'round-1',
      gameId: 'game-1',
      kind: operation.kind,
      money: money.toJSON(),
      referenceExternalTransactionId: operation.reference,
    };
    return WagerTransaction.create({
      ...fields,
      id,
      idempotencyKey: `${providerId}:${externalId}`,
      payloadHash: wagerPayloadHash(fields),
      money,
      correlationId: `corr-${id}`,
      createdAt: clock.now(),
    });
  };

  const applyIn = async (scope: TransactionScope, wallet: Wallet, operation: Operation): Promise<WagerTransaction> => {
    const tx = newTransaction(wallet, operation);
    await processor.process(scope, tx, wallet, 'new', { now: clock.now(), correlationId: `corr-${tx.id}` });
    return tx;
  };

  return {
    orm,
    uow,
    ids,
    clock,
    processor,
    applicationName,
    providerId,
    openWallet: (initialBalance = '100.00', currency = 'BRL') =>
      createWallet.execute({
        playerId: ids.next(),
        initialBalance: Money.from({ amount: initialBalance, currency }),
        correlationId: `corr-${ids.next()}`,
      }),
    newTransaction,
    applyIn,
    apply: (walletId, operation) =>
      uow.run(async (scope) => {
        const wallet = await scope.wallets.lockById(walletId);
        if (wallet === null) throw new Error(`wallet ${walletId} not found`);
        return applyIn(scope, wallet, operation);
      }),
    close: () => orm.close(),
  };
}

/** A unique instant in the past (2001-2004), so time-based queries only see rows created by this run. */
export function uniquePastInstant(): Date {
  return new Date(Date.UTC(2001, 0, 1) + (Date.now() % 100_000_000_000));
}
