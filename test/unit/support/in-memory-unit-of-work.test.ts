import { describe, expect, test } from 'bun:test';
import {
  PermanentInfrastructureError,
  TransientInfrastructureError,
  UniqueViolationError,
  WalletAlreadyExistsError,
} from '../../../src/application/errors';
import { type TransactionScope } from '../../../src/application/ports/unit-of-work';
import { WalletOpened } from '../../../src/domain/events/wallet-events';
import { InboxMessage } from '../../../src/domain/messaging/inbox-message';
import { OutboxMessage, type OutboxMessageState } from '../../../src/domain/messaging/outbox-message';
import { type CreateWagerTransactionProps, WagerTransaction, WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { LedgerDirection, type LedgerEntryState, WalletLedgerEntry } from '../../../src/domain/wallet/wallet-ledger-entry';
import {
  aWagerTransaction,
  brl,
  ConstraintViolationError,
  instant,
  InMemoryDatabase,
  InMemoryUnitOfWork,
  OTHER_WALLET_ID,
  PLAYER_ID,
  PROVIDER_ID,
  rejectionOf,
  SAMPLE_PAYLOAD_HASH,
  UNKNOWN_ID,
  WALLET_ID,
} from '../../support/fakes';

const AT = instant('2026-07-29T15:00:00.000Z');
const LATER = instant('2026-07-29T15:00:01.000Z');
const MALFORMED_ID = 'not-a-uuid';

function zeroWallet(id = WALLET_ID, playerId = PLAYER_ID): Wallet {
  return Wallet.open({ id, playerId, initialBalance: brl('0.00'), openedAt: AT }).wallet;
}

function processedBet(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const tx = aWagerTransaction({ id: '0192f298-0000-7000-8000-000000000001', externalTransactionId: 'bet-1', ...overrides });
  tx.markProcessed(undefined, AT, brl('0.00'));
  return tx;
}

function processed(overrides: Partial<CreateWagerTransactionProps>): WagerTransaction {
  const tx = aWagerTransaction(overrides);
  tx.markProcessed(undefined, AT, brl('0.00'));
  return tx;
}

/** Ledger row as stored (rehydrated, so nothing is validated): a 100.00 opening CREDIT unless overridden. */
function entry(overrides: Partial<LedgerEntryState> & Pick<LedgerEntryState, 'id' | 'transactionId'>): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    walletId: WALLET_ID,
    direction: LedgerDirection.Credit,
    money: brl('100.00'),
    balanceBefore: brl('0.00'),
    balanceAfter: brl('100.00'),
    walletVersion: 1,
    createdAt: AT,
    ...overrides,
  });
}

/** A wallet opened with 100.00: its OPENING transaction and the CREDIT entry of version 1, committed. */
async function walletWithOpening(uow: InMemoryUnitOfWork): Promise<Wallet> {
  const opening = { transactionId: '0192f298-0000-7000-8000-0000000000a1', entryId: '0192f298-0000-7000-8000-0000000000e1' };
  const { wallet, openingEntry } = Wallet.open({
    id: WALLET_ID,
    playerId: PLAYER_ID,
    initialBalance: brl('100.00'),
    openedAt: AT,
    opening,
  });
  const openingTx = WagerTransaction.opening({
    id: opening.transactionId,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    money: brl('100.00'),
    payloadHash: SAMPLE_PAYLOAD_HASH,
    at: AT,
  });
  await uow.run(async (scope) => {
    await scope.wallets.insert(wallet);
    await scope.transactions.insert(openingTx);
    if (openingEntry !== null) await scope.ledger.append(openingEntry);
  });
  return wallet;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

describe('InMemoryUnitOfWork', () => {
  describe('transactions', () => {
    test('commits the writes when the work resolves and returns its result', async () => {
      const uow = new InMemoryUnitOfWork();

      const result = await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        return 'done';
      });

      expect(result).toBe('done');
      expect(uow.db.wallet(WALLET_ID)?.balance.toString()).toBe('0.00');
      expect(uow.lastRun?.outcome).toBe('committed');
    });

    test('rolls every write back when the work throws', async () => {
      const uow = new InMemoryUnitOfWork();

      await rejectionOf(
        uow.run(async (scope) => {
          await scope.wallets.insert(zeroWallet());
          throw new Error('boom');
        }),
        Error,
      );

      expect(uow.db.wallet(WALLET_ID)).toBeUndefined();
      expect(uow.lastRun?.outcome).toBe('rolled-back');
    });

    test('a failure injected at the commit rolls every write back', async () => {
      const uow = new InMemoryUnitOfWork();
      uow.failNext('commit', new TransientInfrastructureError('SERIALIZATION_FAILURE', 'could not serialize access'));

      await rejectionOf(uow.run((scope) => scope.wallets.insert(zeroWallet())), TransientInfrastructureError);

      expect(uow.db.wallet(WALLET_ID)).toBeUndefined();
      expect(uow.lastRun?.outcome).toBe('rolled-back');
      expect(uow.lastRun?.operations.map((op) => op.operation)).toEqual(['wallets.insert', 'commit']);
    });

    test('keeps writes invisible to others until the commit', async () => {
      const db = new InMemoryDatabase();
      const uow = new InMemoryUnitOfWork(db);
      const other = new InMemoryUnitOfWork(db, { serialized: false });
      let seenByOther: Wallet | null = zeroWallet();

      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        seenByOther = await other.run((otherScope) => otherScope.wallets.findById(WALLET_ID));
      });

      expect(seenByOther).toBeNull();
      expect(db.wallet(WALLET_ID)).toBeDefined();
    });

    test('serializes runs, emulating the wallet row lock', async () => {
      const uow = new InMemoryUnitOfWork();
      const gate = deferred();
      const order: string[] = [];

      const first = uow.run(async () => {
        order.push('first started');
        await gate.promise;
        order.push('first finished');
      });
      const second = uow.run(async () => {
        order.push('second started');
      });
      await Bun.sleep(5);
      expect(order).toEqual(['first started']);

      gate.resolve();
      await Promise.all([first, second]);

      expect(order).toEqual(['first started', 'first finished', 'second started']);
    });

    test('refuses nested runs instead of deadlocking', async () => {
      const uow = new InMemoryUnitOfWork();

      const error = await rejectionOf(
        uow.run(() => uow.run(async () => 'inner')),
        Error,
      );

      expect(error.message).toContain('nested');
    });

    test('refuses re-entering the unit of work from a commit interceptor instead of deadlocking', async () => {
      const uow = new InMemoryUnitOfWork();
      uow.intercept('commit', async () => {
        await uow.run(async () => 'inner');
      });

      const error = await rejectionOf(uow.run(async () => 'outer'), Error);

      expect(error.message).toContain('nested');
      expect(uow.runs.map((run) => run.outcome)).toEqual(['rolled-back']);
    }, 5_000);

    test('a scope cannot be used after its unit of work ended', async () => {
      const uow = new InMemoryUnitOfWork();
      let leaked: TransactionScope | undefined;

      await uow.run(async (scope) => {
        leaked = scope;
      });

      const error = await rejectionOf(() => leaked?.wallets.findById(WALLET_ID) ?? Promise.resolve(null), Error);
      expect(error.message).toContain('already ended');
    });

    test('read-only transactions refuse writes', async () => {
      const uow = new InMemoryUnitOfWork();

      await rejectionOf(
        uow.run((scope) => scope.wallets.insert(zeroWallet()), { readOnly: true }),
        PermanentInfrastructureError,
      );
    });

    test('read-only transactions refuse row locks too, as PostgreSQL does', async () => {
      const uow = new InMemoryUnitOfWork();

      await rejectionOf(
        uow.run((scope) => scope.wallets.lockById(WALLET_ID), { readOnly: true }),
        PermanentInfrastructureError,
      );
      await rejectionOf(
        uow.run((scope) => scope.transactions.findById(UNKNOWN_ID, { forUpdate: true }), { readOnly: true }),
        PermanentInfrastructureError,
      );
      await rejectionOf(uow.run((scope) => scope.outbox.lockDueBatch(AT, 10), { readOnly: true }), PermanentInfrastructureError);
      expect(await uow.run((scope) => scope.wallets.findById(WALLET_ID), { readOnly: true })).toBeNull();
    });

    test.each([[-1], [1.5], [Number.NaN]])(
      'refuses the lock timeout %p before starting, like the real unit of work',
      async (lockTimeoutMs) => {
        const uow = new InMemoryUnitOfWork();

        const error = await rejectionOf(uow.run(async () => 'never', { lockTimeoutMs }), RangeError);

        expect(error.message).toContain('lockTimeoutMs must be a non-negative integer');
        expect(uow.runs).toHaveLength(0);
      },
    );

    test('READ COMMITTED sees rows committed meanwhile; REPEATABLE READ keeps its snapshot', async () => {
      const db = new InMemoryDatabase();
      const uow = new InMemoryUnitOfWork(db);
      const other = new InMemoryUnitOfWork(db, { serialized: false });
      const insertElsewhere = () => other.run((scope) => scope.wallets.insert(zeroWallet()));

      const repeatable = await uow.run(
        async (scope) => {
          await insertElsewhere();
          return scope.wallets.findById(WALLET_ID);
        },
        { isolation: 'repeatable-read', readOnly: true },
      );
      const committed = await uow.run((scope) => scope.wallets.findById(WALLET_ID));

      expect(repeatable).toBeNull();
      expect(committed?.id).toBe(WALLET_ID);
    });

    test('records the options and the operations of every run', async () => {
      const uow = new InMemoryUnitOfWork();

      await uow.run((scope) => scope.wallets.lockById(WALLET_ID), { lockTimeoutMs: 250 });

      expect(uow.lastRun?.options).toEqual({ lockTimeoutMs: 250 });
      expect(uow.lastRun?.operations).toEqual([
        { operation: 'wallets.lockById', locking: true },
        { operation: 'commit', locking: false },
      ]);
    });

    test('failNext makes the intercepted operation fail once', async () => {
      const uow = new InMemoryUnitOfWork();
      uow.failNext('wallets.lockById', () => new TransientInfrastructureError('LOCK_TIMEOUT', 'lock timeout'));

      await rejectionOf(uow.run((scope) => scope.wallets.lockById(WALLET_ID)), TransientInfrastructureError);
      expect(await uow.run((scope) => scope.wallets.lockById(WALLET_ID))).toBeNull();
      expect(uow.pendingInterceptors).toBe(0);
    });
  });

  describe('repositories keep their own copy of the state', () => {
    test('changing a loaded aggregate persists nothing until it is saved', async () => {
      const uow = new InMemoryUnitOfWork();
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
      });

      await uow.run(async (scope) => {
        const wallet = await scope.wallets.findById(WALLET_ID);
        wallet?.credit({ entryId: UNKNOWN_ID, transactionId: UNKNOWN_ID, money: brl('5.00'), at: AT });
      });

      expect(uow.db.wallet(WALLET_ID)?.balance.toString()).toBe('0.00');
    });
  });

  describe('repositories follow the real adapters', () => {
    test('reads by a malformed id find nothing instead of failing the cast', async () => {
      const uow = new InMemoryUnitOfWork();

      const results = await uow.run(async (scope) => ({
        wallet: await scope.wallets.findById(MALFORMED_ID),
        locked: await scope.wallets.lockById(MALFORMED_ID),
        transaction: await scope.transactions.findById(MALFORMED_ID),
        reversed: await scope.transactions.hasProcessedReversal(MALFORMED_ID),
        entry: await scope.ledger.findByTransactionId(MALFORMED_ID),
        page: await scope.ledger.listByWallet(MALFORMED_ID, { limit: 10 }),
        summary: await scope.ledger.summarize(MALFORMED_ID),
      }));

      expect(results).toEqual({
        wallet: null,
        locked: null,
        transaction: null,
        reversed: false,
        entry: null,
        page: [],
        summary: {
          entries: 0,
          totalCredits: '0.00',
          totalDebits: '0.00',
          lastVersion: null,
          lastBalanceAfter: null,
          chainBreaks: 0,
          versionGaps: 0,
        },
      });
    });

    test('writes refuse a malformed uuid, as PostgreSQL does', async () => {
      const uow = new InMemoryUnitOfWork();

      await rejectionOf(uow.run((scope) => scope.wallets.insert(zeroWallet(MALFORMED_ID))), PermanentInfrastructureError);
      await rejectionOf(
        uow.run((scope) => scope.wallets.saveBalance(zeroWallet(MALFORMED_ID), 1)),
        PermanentInfrastructureError,
      );

      expect(uow.db.allWallets()).toEqual([]);
    });

    test.each([[0], [-1], [2.5], [Number.NaN]])(
      'refuses the page or batch size %p, like the real repositories',
      async (limit) => {
        const uow = new InMemoryUnitOfWork();
        await uow.run((scope) => scope.wallets.insert(zeroWallet()));

        await rejectionOf(uow.run((scope) => scope.ledger.listByWallet(WALLET_ID, { limit })), RangeError);
        await rejectionOf(uow.run((scope) => scope.outbox.lockDueBatch(AT, limit)), RangeError);
        await rejectionOf(uow.run((scope) => scope.transactions.claimDuePendingReferences(AT, limit, 1_000)), RangeError);
      },
    );

    test('a transaction update writes only the mutable columns, like the real UPDATE', async () => {
      const uow = new InMemoryUnitOfWork();
      const refund = aWagerTransaction({
        id: '0192f298-0000-7000-8000-000000000005',
        kind: WagerTransactionKind.Refund,
        externalTransactionId: 'refund-1',
        referenceExternalTransactionId: 'bet-404',
      });
      refund.markPendingReference(LATER, brl('0.00'), AT);
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(refund);
      });
      const changed = WagerTransaction.rehydrate({ ...refund.toState(), roundId: 'round-other', referenceAttempts: 1 });

      await uow.run((scope) => scope.transactions.update(changed));

      const stored = uow.db.requireTransaction(PROVIDER_ID, 'refund-1');
      expect(stored.roundId).toBe(refund.roundId);
      expect(stored.referenceAttempts).toBe(1);
    });

    test('saveDeliveryState writes only the delivery state of an outbox message', async () => {
      const uow = new InMemoryUnitOfWork();
      const message = OutboxMessage.enqueue(
        WalletOpened.from(zeroWallet(), { eventId: '0192f2a0-0000-7000-8000-000000000001', correlationId: 'c', occurredAt: AT }),
      );
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.outbox.add([message]);
      });
      const changed = OutboxMessage.rehydrate({ ...message.toState(), eventType: 'Tampered', attempts: 1, nextAttemptAt: LATER });

      await uow.run((scope) => scope.outbox.saveDeliveryState([changed]));

      const [stored] = uow.db.outboxMessages();
      expect(stored?.eventType).toBe('WalletOpened');
      expect(stored?.attempts).toBe(1);
      expect(stored?.nextAttemptAt).toEqual(LATER);
    });
  });

  describe('schema constraints', () => {
    test('a duplicate (player, currency) wallet is WalletAlreadyExistsError', async () => {
      const uow = new InMemoryUnitOfWork();
      await uow.run((scope) => scope.wallets.insert(zeroWallet()));

      const error = await rejectionOf(
        uow.run((scope) => scope.wallets.insert(zeroWallet(OTHER_WALLET_ID))),
        WalletAlreadyExistsError,
      );

      expect(error.code).toBe('WALLET_ALREADY_EXISTS');
    });

    test('saveBalance with a stale version is a transient CONCURRENCY_CONFLICT', async () => {
      const uow = new InMemoryUnitOfWork();
      await uow.run((scope) => scope.wallets.insert(zeroWallet()));

      const error = await rejectionOf(
        uow.run(async (scope) => {
          const wallet = await scope.wallets.lockById(WALLET_ID);
          if (wallet !== null) await scope.wallets.saveBalance(wallet, 7);
        }),
        TransientInfrastructureError,
      );

      expect(error.reason).toBe('CONCURRENCY_CONFLICT');
      expect(error.retryable).toBe(true);
    });

    test('a wallet version never decreases (wallets_identity_guard)', async () => {
      const uow = new InMemoryUnitOfWork();
      uow.db.seedWallet(Wallet.rehydrate({ ...zeroWallet().toState(), version: 3 }));
      const behind = Wallet.rehydrate({ ...zeroWallet().toState(), version: 2 });

      const error = await rejectionOf(uow.run((scope) => scope.wallets.saveBalance(behind, 3)), ConstraintViolationError);

      expect(error.constraint).toBe('wallets_identity_guard');
      expect(uow.db.requireWallet(WALLET_ID).version).toBe(3);
    });

    test.each([
      ['uq_wager_tx_provider_idempotency', { externalTransactionId: 'bet-2', idempotencyKey: 'provider-a:bet-1' }],
      ['uq_wager_tx_provider_external', { externalTransactionId: 'bet-1', idempotencyKey: 'provider-a:other-key' }],
    ])('a second transaction with the same identity violates %s', async (constraint, identity) => {
      const uow = new InMemoryUnitOfWork();
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(processedBet());
      });
      const duplicate = processedBet({ id: '0192f298-0000-7000-8000-000000000002', ...identity });

      const error = await rejectionOf(
        uow.run((scope) => scope.transactions.insert(duplicate)),
        UniqueViolationError,
      );

      expect(error.constraint).toBe(constraint);
    });

    test('an insert that lost the race against a concurrent commit fails at its own commit', async () => {
      const db = new InMemoryDatabase();
      const uow = new InMemoryUnitOfWork(db);
      const other = new InMemoryUnitOfWork(db, { serialized: false });
      await uow.run((scope) => scope.wallets.insert(zeroWallet()));
      uow.intercept('commit', async () => {
        const rival = processedBet({
          id: '0192f298-0000-7000-8000-000000000002',
          externalTransactionId: 'bet-2',
          idempotencyKey: 'provider-a:shared',
        });
        await other.run((scope) => scope.transactions.insert(rival));
      });

      const error = await rejectionOf(
        uow.run((scope) => scope.transactions.insert(processedBet({ idempotencyKey: 'provider-a:shared' }))),
        UniqueViolationError,
      );

      expect(error.constraint).toBe('uq_wager_tx_provider_idempotency');
      expect(db.allTransactions().map((tx) => tx.externalTransactionId)).toEqual(['bet-2']);
    });

    test('a reference is reversed at most once, by REFUND and ROLLBACK combined (uq_wager_tx_single_reversal)', async () => {
      const uow = new InMemoryUnitOfWork();
      const bet = processedBet();
      const reversal = (id: string, kind: WagerTransactionKind, externalTransactionId: string): WagerTransaction => {
        const tx = aWagerTransaction({ id, kind, externalTransactionId, referenceExternalTransactionId: 'bet-1' });
        tx.markProcessed(bet.id, AT, brl('25.00'));
        return tx;
      };
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(bet);
        await scope.transactions.insert(reversal('0192f298-0000-7000-8000-000000000003', WagerTransactionKind.Refund, 'refund-1'));
      });

      const error = await rejectionOf(
        uow.run((scope) =>
          scope.transactions.insert(reversal('0192f298-0000-7000-8000-000000000004', WagerTransactionKind.Rollback, 'rollback-1')),
        ),
        UniqueViolationError,
      );

      expect(error.constraint).toBe('uq_wager_tx_single_reversal');
    });

    test('a transaction has at most one ledger entry (uq_ledger_transaction)', async () => {
      const uow = new InMemoryUnitOfWork();
      await walletWithOpening(uow);

      const error = await rejectionOf(
        uow.run((scope) =>
          scope.ledger.append(
            entry({
              id: '0192f298-0000-7000-8000-0000000000e2',
              transactionId: '0192f298-0000-7000-8000-0000000000a1',
              balanceBefore: brl('100.00'),
              balanceAfter: brl('200.00'),
              walletVersion: 2,
            }),
          ),
        ),
        UniqueViolationError,
      );

      expect(error.constraint).toBe('uq_ledger_transaction');
    });

    test('wallet versions are unique in the ledger (uq_ledger_wallet_version)', async () => {
      const uow = new InMemoryUnitOfWork();
      await walletWithOpening(uow);
      const win = processed({
        id: '0192f298-0000-7000-8000-0000000000a2',
        kind: WagerTransactionKind.Win,
        externalTransactionId: 'win-1',
        money: brl('5.00'),
      });

      const error = await rejectionOf(
        uow.run(async (scope) => {
          await scope.transactions.insert(win);
          await scope.ledger.append(
            entry({ id: '0192f298-0000-7000-8000-0000000000e2', transactionId: win.id, money: brl('5.00'), balanceAfter: brl('5.00') }),
          );
        }),
        UniqueViolationError,
      );

      expect(error.constraint).toBe('uq_ledger_wallet_version');
    });

    test('a transaction must belong to an existing wallet', async () => {
      const uow = new InMemoryUnitOfWork();

      const error = await rejectionOf(
        uow.run((scope) => scope.transactions.insert(processedBet())),
        ConstraintViolationError,
      );

      expect(error.constraint).toBe('fk_wager_tx_wallet');
    });

    test('a terminal transaction row is immutable', async () => {
      const uow = new InMemoryUnitOfWork();
      const tx = processedBet();
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(tx);
      });

      const error = await rejectionOf(
        uow.run((scope) => scope.transactions.update(tx)),
        ConstraintViolationError,
      );

      expect(error.constraint).toBe('wager_tx_state_guard');
    });

    test('reference attempts never decrease (wager_tx_state_guard)', async () => {
      const uow = new InMemoryUnitOfWork();
      const refund = aWagerTransaction({
        id: '0192f298-0000-7000-8000-000000000005',
        kind: WagerTransactionKind.Refund,
        externalTransactionId: 'refund-1',
        referenceExternalTransactionId: 'bet-404',
      });
      refund.markPendingReference(LATER, brl('0.00'), AT);
      const retried = WagerTransaction.rehydrate(refund.toState());
      retried.registerReferenceAttempt(LATER, new Date(LATER.getTime() + 2_000));
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(retried);
      });

      const error = await rejectionOf(uow.run((scope) => scope.transactions.update(refund)), ConstraintViolationError);

      expect(error.constraint).toBe('wager_tx_state_guard');
      expect(uow.db.requireTransaction(PROVIDER_ID, 'refund-1').referenceAttempts).toBe(1);
    });

    test('outbox messages keep their event, are published once and never lose attempts (outbox_immutable)', async () => {
      const uow = new InMemoryUnitOfWork();
      const message = OutboxMessage.enqueue(
        WalletOpened.from(zeroWallet(), { eventId: '0192f2a0-0000-7000-8000-000000000001', correlationId: 'c', occurredAt: AT }),
      );
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.outbox.add([message]);
      });
      const save = (changes: Partial<OutboxMessageState>) =>
        uow.run((scope) => scope.outbox.saveDeliveryState([OutboxMessage.rehydrate({ ...message.toState(), ...changes })]));
      const constraintOf = async (changes: Partial<OutboxMessageState>) =>
        (await rejectionOf(save(changes), ConstraintViolationError)).constraint;

      await save({ attempts: 2, nextAttemptAt: LATER, lastError: 'broker down' });
      const fewerAttempts = await constraintOf({ attempts: 1, nextAttemptAt: LATER });
      await save({ attempts: 2, nextAttemptAt: undefined, publishedAt: LATER });
      const publishedAgain = await constraintOf({ attempts: 2, nextAttemptAt: undefined, publishedAt: new Date(LATER.getTime() + 1) });
      const unpublished = await constraintOf({ attempts: 2, nextAttemptAt: LATER, publishedAt: undefined });

      expect([fewerAttempts, publishedAgain, unpublished]).toEqual(['outbox_immutable', 'outbox_immutable', 'outbox_immutable']);
      expect(uow.db.outboxMessages()[0]?.publishedAt).toEqual(LATER);
    });

    test('a balance change without its ledger entry fails at commit (deferred consistency trigger)', async () => {
      const uow = new InMemoryUnitOfWork();
      await uow.run((scope) => scope.wallets.insert(zeroWallet()));

      const error = await rejectionOf(
        uow.run(async (scope) => {
          const wallet = await scope.wallets.lockById(WALLET_ID);
          if (wallet === null) return;
          wallet.credit({ entryId: UNKNOWN_ID, transactionId: UNKNOWN_ID, money: brl('5.00'), at: AT });
          await scope.wallets.saveBalance(wallet, 1);
        }),
        ConstraintViolationError,
      );

      expect(error.constraint).toBe('wallet_ledger_consistency');
      expect(uow.db.wallet(WALLET_ID)?.balance.toString()).toBe('0.00');
    });

    test('deferred triggers fire in the order their rows were written, as in PostgreSQL', async () => {
      const uow = new InMemoryUnitOfWork();
      const opened = await walletWithOpening(uow);
      const bet = processed({ id: '0192f298-0000-7000-8000-0000000000a2', externalTransactionId: 'bet-1', money: brl('10.00') });
      const debit = entry({
        id: '0192f298-0000-7000-8000-0000000000e2',
        transactionId: bet.id,
        direction: LedgerDirection.Debit,
        money: brl('10.00'),
        balanceBefore: brl('100.00'),
        balanceAfter: brl('90.00'),
        walletVersion: 2,
      });
      // The wallet row disagrees with its entry (85.00 instead of 90.00).
      const disagreeing = Wallet.rehydrate({ ...opened.toState(), balance: brl('85.00'), version: 2 });
      const reported = async (walletFirst: boolean) => {
        const error = await rejectionOf(
          uow.run(async (scope) => {
            await scope.transactions.insert(bet);
            if (walletFirst) await scope.wallets.saveBalance(disagreeing, 1);
            await scope.ledger.append(debit);
            if (!walletFirst) await scope.wallets.saveBalance(disagreeing, 1);
          }),
          ConstraintViolationError,
        );
        return error.constraint;
      };

      expect(await reported(true)).toBe('wallet_ledger_consistency');
      expect(await reported(false)).toBe('ledger_chain_integrity');
      expect(uow.db.ledgerEntries(WALLET_ID)).toHaveLength(1);
    });

    test('a ledger entry must end where the next version starts (ledger_chain_integrity)', async () => {
      const uow = new InMemoryUnitOfWork();
      const openingTx = WagerTransaction.opening({
        id: '0192f298-0000-7000-8000-0000000000a1',
        walletId: WALLET_ID,
        playerId: PLAYER_ID,
        money: brl('100.00'),
        payloadHash: SAMPLE_PAYLOAD_HASH,
        at: AT,
      });
      const bet = processed({ id: '0192f298-0000-7000-8000-0000000000a3', externalTransactionId: 'bet-1', money: brl('30.00') });
      uow.db.seedWallet(Wallet.rehydrate({ ...zeroWallet().toState(), balance: brl('70.00'), version: 3 }));
      uow.db.seedTransaction(openingTx);
      uow.db.seedTransaction(bet);
      uow.db.seedLedgerEntry(entry({ id: '0192f298-0000-7000-8000-0000000000e1', transactionId: openingTx.id }));
      uow.db.seedLedgerEntry(
        entry({
          id: '0192f298-0000-7000-8000-0000000000e3',
          transactionId: bet.id,
          direction: LedgerDirection.Debit,
          money: brl('30.00'),
          balanceBefore: brl('100.00'),
          balanceAfter: brl('70.00'),
          walletVersion: 3,
        }),
      );
      const win = processed({
        id: '0192f298-0000-7000-8000-0000000000a2',
        kind: WagerTransactionKind.Win,
        externalTransactionId: 'win-1',
        money: brl('5.00'),
      });

      // Version 2 continues version 1, but version 3 does not start where it ends.
      const error = await rejectionOf(
        uow.run(async (scope) => {
          await scope.transactions.insert(win);
          await scope.ledger.append(
            entry({
              id: '0192f298-0000-7000-8000-0000000000e2',
              transactionId: win.id,
              money: brl('5.00'),
              balanceBefore: brl('100.00'),
              balanceAfter: brl('105.00'),
              walletVersion: 2,
            }),
          );
        }),
        ConstraintViolationError,
      );

      expect(error.constraint).toBe('ledger_chain_integrity');
      expect(error.message).toContain('next version');
    });

    test('a ledger entry needs its transaction with the same wallet and amount', async () => {
      const uow = new InMemoryUnitOfWork();
      await uow.run((scope) => scope.wallets.insert(zeroWallet()));

      const error = await rejectionOf(
        uow.run(async (scope) => {
          const wallet = await scope.wallets.lockById(WALLET_ID);
          if (wallet === null) return;
          const credit = wallet.credit({ entryId: UNKNOWN_ID, transactionId: UNKNOWN_ID, money: brl('5.00'), at: AT });
          await scope.ledger.append(credit);
        }),
        ConstraintViolationError,
      );

      expect(error.constraint).toBe('fk_ledger_transaction');
    });

    test('inbox tryInsert returns null when inserted and the stored message on conflict', async () => {
      const uow = new InMemoryUnitOfWork();
      const message = (hash: string) =>
        InboxMessage.receive({ messageId: 'msg-1', consumerName: 'consumer', payloadHash: hash, receivedAt: AT });

      const first = await uow.run((scope) => scope.inbox.tryInsert(message(SAMPLE_PAYLOAD_HASH)));
      const second = await uow.run((scope) => scope.inbox.tryInsert(message('b'.repeat(64))));

      expect(first).toBeNull();
      expect(second?.payloadHash).toBe(SAMPLE_PAYLOAD_HASH);
      expect(uow.db.inboxMessages()).toHaveLength(1);
    });

    test('OPENING transactions are unique per wallet', async () => {
      const uow = new InMemoryUnitOfWork();
      const opening = (id: string, money = brl('10.00')) =>
        WagerTransaction.opening({ id, walletId: WALLET_ID, playerId: PLAYER_ID, money, payloadHash: SAMPLE_PAYLOAD_HASH, at: AT });
      await uow.run(async (scope) => {
        await scope.wallets.insert(zeroWallet());
        await scope.transactions.insert(opening('0192f298-0000-7000-8000-000000000010'));
      });

      const error = await rejectionOf(
        uow.run((scope) =>
          scope.transactions.insert(
            WagerTransaction.rehydrate({
              ...opening('0192f298-0000-7000-8000-000000000011').toState(),
              externalTransactionId: 'opening-again',
              idempotencyKey: 'opening-again',
              kind: WagerTransactionKind.Opening,
            }),
          ),
        ),
        UniqueViolationError,
      );

      expect(error.constraint).toBe('uq_wager_tx_opening_per_wallet');
    });
  });
});
