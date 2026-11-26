import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  TransientInfrastructureError,
  UniqueViolationError,
  WalletAlreadyExistsError,
} from '../../../src/application/errors';
import { type PendingReferenceClaim } from '../../../src/application/ports/repositories';
import { type TransactionScope } from '../../../src/application/ports/unit-of-work';
import { WalletOpened } from '../../../src/domain/events/wallet-events';
import { InboxMessage } from '../../../src/domain/messaging/inbox-message';
import { OutboxMessage } from '../../../src/domain/messaging/outbox-message';
import { Money } from '../../../src/domain/money/money';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { WagerTransactionKind, WagerTransactionStatus } from '../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { assertLedgerConsistency, fixtureHash, waitForLockWaiters, withAdminSql } from '../../support/database';
import { createPersistenceFixture, type PersistenceFixture, uniquePastInstant } from './fixtures';

/*
 * UnitOfWork + repositories against the real database: row locks, lock
 * timeouts, version guard, inbox races, SKIP LOCKED claims and atomicity.
 * Concurrency is real (separate connections); waits are detected through
 * pg_stat_activity instead of sleeps.
 */

let fixture: PersistenceFixture;
const walletsToCheck: string[] = [];

beforeAll(async () => {
  fixture = await createPersistenceFixture('uow-tests');
}, 60_000);

afterAll(async () => {
  await assertLedgerConsistency(walletsToCheck);
  await fixture.close();
}, 60_000);

async function openWallet(initialBalance = '100.00'): Promise<Wallet> {
  const wallet = await fixture.openWallet(initialBalance);
  walletsToCheck.push(wallet.id);
  return wallet;
}

/** Holds the row lock of `walletId` (after running `beforeHold`, if any) until `release()`. */
function holdWalletLock(walletId: string, beforeHold?: (scope: TransactionScope, wallet: Wallet) => Promise<void>) {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = fixture.uow.run(async (scope) => {
    const wallet = await scope.wallets.lockById(walletId);
    if (wallet === null) throw new Error(`wallet ${walletId} not found`);
    if (beforeHold !== undefined) {
      await beforeHold(scope, wallet);
    }
    locked.resolve();
    await release.promise;
  });
  done.catch(() => locked.resolve());
  return { locked: locked.promise, release: () => release.resolve(), done };
}

function inboxMessage(messageId: string, payloadHash: string): InboxMessage {
  const now = fixture.clock.now();
  const message = InboxMessage.receive({ messageId, consumerName: 'uow-tests', payloadHash, receivedAt: now });
  message.markProcessed(now);
  return message;
}

describe('row locks', () => {
  test('lockById makes a concurrent locker wait until the holder commits, then sees the committed state', async () => {
    const wallet = await openWallet('100.00');
    const holder = holdWalletLock(wallet.id, async (scope, locked) => {
      await fixture.applyIn(scope, locked, { kind: WagerTransactionKind.Win, amount: '5.00' });
    });
    await holder.locked;
    let contenderFinished = false;
    const contender = fixture.uow
      .run((scope) => scope.wallets.lockById(wallet.id))
      .finally(() => {
        contenderFinished = true;
      });
    await waitForLockWaiters(fixture.applicationName);
    expect(contenderFinished).toBe(false);

    holder.release();
    await holder.done;
    const seen = await contender;
    expect(seen?.version).toBe(2);
    expect(seen?.balance.toString()).toBe('105.00');
  });

  test('waiting longer than lockTimeoutMs fails with a transient LOCK_TIMEOUT', async () => {
    const wallet = await openWallet('10.00');
    const gate = holdWalletLock(wallet.id);
    await gate.locked;
    const startedAt = performance.now();
    const failure = await fixture.uow
      .run((scope) => scope.wallets.lockById(wallet.id), { lockTimeoutMs: 150 })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    gate.release();
    await gate.done;

    expect(failure).toBeInstanceOf(TransientInfrastructureError);
    expect(failure).toMatchObject({ reason: 'LOCK_TIMEOUT', retryable: true });
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  test('saveBalance with a stale version is a CONCURRENCY_CONFLICT and nothing is lost', async () => {
    const wallet = await openWallet('50.00');
    const outcome = await fixture.uow
      .run(async (scope) => {
        const stale = await scope.wallets.findById(wallet.id);
        if (stale === null) throw new Error('wallet not found');
        // Another transaction commits a movement after this one read version 1 without a lock.
        await fixture.apply(wallet.id, { kind: WagerTransactionKind.Win, amount: '7.00' });
        stale.credit({ entryId: fixture.ids.next(), transactionId: fixture.ids.next(), money: money('1.00'), at: new Date() });
        await scope.wallets.saveBalance(stale, 1);
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(outcome).toBeInstanceOf(TransientInfrastructureError);
    expect(outcome).toMatchObject({ reason: 'CONCURRENCY_CONFLICT' });
    const current = await fixture.uow.run((scope) => scope.wallets.findById(wallet.id), { readOnly: true });
    expect({ balance: current?.balance.toString(), version: current?.version }).toEqual({ balance: '57.00', version: 2 });
  });
});

describe('inbox', () => {
  test('a concurrent insert of the same key waits for the first transaction, then returns the stored message', async () => {
    const messageId = `msg-${fixture.ids.next()}`;
    const inserted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = fixture.uow.run(async (scope) => {
      const result = await scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('first')));
      inserted.resolve();
      await release.promise;
      return result;
    });
    await inserted.promise;

    let contenderFinished = false;
    const contender = fixture.uow
      .run((scope) => scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('second'))))
      .finally(() => {
        contenderFinished = true;
      });
    await waitForLockWaiters(fixture.applicationName);
    expect(contenderFinished).toBe(false);

    release.resolve();
    expect(await holder).toBeNull();
    const stored = await contender;
    expect(stored).not.toBeNull();
    expect(stored?.payloadHash).toBe(fixtureHash('first'));
    expect(stored?.matchesPayload(fixtureHash('second'))).toBe(false);
    expect(stored?.isProcessed()).toBe(true);
  });

  test('when the first inserter rolls back, the waiting insert wins', async () => {
    const messageId = `msg-${fixture.ids.next()}`;
    const inserted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = fixture.uow.run(async (scope) => {
      await scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('rolled back')));
      inserted.resolve();
      await release.promise;
      throw new Error('abort the first consumer');
    });
    await inserted.promise;
    const contender = fixture.uow.run((scope) => scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('winner'))));
    await waitForLockWaiters(fixture.applicationName);
    release.resolve();

    await expect(holder).rejects.toThrow('abort the first consumer');
    expect(await contender).toBeNull();
    const stored = await fixture.uow.run((scope) => scope.inbox.find('uow-tests', messageId), { readOnly: true });
    expect(stored?.payloadHash).toBe(fixtureHash('winner'));
  });

  test('inserting a key already stored by the same transaction returns it', async () => {
    const messageId = `msg-${fixture.ids.next()}`;
    const [first, second] = await fixture.uow.run(async (scope) => [
      await scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('one'))),
      await scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash('two'))),
    ]);
    expect(first).toBeNull();
    expect(second?.payloadHash).toBe(fixtureHash('one'));
  });
});

describe('SKIP LOCKED claims', () => {
  test('two concurrent claimDuePendingReferences calls return disjoint sets and lease what they claim', async () => {
    const wallet = await openWallet('10.00');
    const dueAt = uniquePastInstant();
    const mine = await fixture.uow.run(async (scope) => {
      const ids: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        const tx = fixture.newTransaction(wallet, {
          kind: WagerTransactionKind.Refund,
          amount: '1.00',
          reference: `missing-${fixture.ids.next()}`,
        });
        tx.markPendingReference(dueAt, wallet.balance, dueAt);
        await scope.transactions.insert(tx);
        ids.push(tx.id);
      }
      return ids;
    });
    const now = new Date(dueAt.getTime() + 1_000);
    const leaseMs = 60_000;

    const claimedFirst = Promise.withResolvers<PendingReferenceClaim[]>();
    const release = Promise.withResolvers<void>();
    const first = fixture.uow.run(async (scope) => {
      claimedFirst.resolve(await scope.transactions.claimDuePendingReferences(now, 3, leaseMs));
      await release.promise;
    });
    const a = await claimedFirst.promise;
    // Must not wait for the first claimer: its rows are skipped, not waited for.
    const b = await fixture.uow.run((scope) => scope.transactions.claimDuePendingReferences(now, 100, leaseMs));
    release.resolve();
    await first;

    const aIds = a.map((claim) => claim.id);
    const bIds = b.map((claim) => claim.id);
    expect(a).toHaveLength(3);
    expect(aIds.filter((id) => bIds.includes(id))).toEqual([]);
    expect(mine.every((id) => aIds.includes(id) || bIds.includes(id))).toBe(true);
    expect([...a, ...b].filter((claim) => mine.includes(claim.id)).every((claim) => claim.walletId === wallet.id)).toBe(true);

    // Leased: not due anymore.
    const again = await fixture.uow.run((scope) => scope.transactions.claimDuePendingReferences(now, 100, leaseMs));
    expect(again.filter((claim) => mine.includes(claim.id))).toEqual([]);

    // Settle everything that was claimed, so later runs start clean.
    await fixture.uow.run(async (scope) => {
      for (const claim of [...a, ...b]) {
        const tx = await scope.transactions.findById(claim.id, { forUpdate: true });
        if (tx?.isPendingReference() !== true) continue;
        tx.reject(FailureCode.ReferenceNotFound, now, tx.resultBalance);
        await scope.transactions.update(tx);
      }
    });
  });

  test('concurrent outbox batches are disjoint and never share a wallet; the delivery state is recorded', async () => {
    // Wallet p has three events, q and r two each, interleaved in time: p0 q0 r0 p1 q1 r1 p2.
    const [p, q, r] = [await openWallet('0.00'), await openWallet('0.00'), await openWallet('0.00')];
    const base = uniquePastInstant();
    const event = (wallet: Wallet, offset: number): OutboxMessage =>
      OutboxMessage.enqueue(
        WalletOpened.from(wallet, {
          eventId: fixture.ids.next(),
          correlationId: 'outbox-test',
          occurredAt: new Date(base.getTime() + offset),
        }),
      );
    const [p0, q0, r0, p1, q1, r1, p2] = [
      event(p, 0),
      event(q, 1),
      event(r, 2),
      event(p, 3),
      event(q, 4),
      event(r, 5),
      event(p, 6),
    ];
    const messages = [p0, q0, r0, p1, q1, r1, p2];
    const mine = messages.map((message) => message.id);
    const ids = (batch: readonly OutboxMessage[]): string[] => batch.map((message) => message.id).filter((id) => mine.includes(id));
    await fixture.uow.run((scope) => scope.outbox.add(messages));
    const now = new Date(base.getTime() + 1_000);

    // Relay A fills its batch from as few wallets as possible: the two oldest events
    // of p, the wallet with the oldest pending event. It keeps its transaction open.
    const lockedFirst = Promise.withResolvers<OutboxMessage[]>();
    const release = Promise.withResolvers<void>();
    const first = fixture.uow.run(async (scope) => {
      const batch = await scope.outbox.lockDueBatch(now, 2);
      lockedFirst.resolve(batch);
      await release.promise;
      for (const message of batch) message.markPublished(now);
      await scope.outbox.saveDeliveryState(batch);
      return batch;
    });
    try {
      const a = await lockedFirst.promise;
      expect(ids(a)).toEqual([p0.id, p1.id]);

      // Relay B, at the same time: skips p entirely (even p2, which A did not take), so two
      // relays never publish one wallet concurrently, and gets q's and r's events in order.
      const b = await fixture.uow.run(async (scope) => {
        const batch = await scope.outbox.lockDueBatch(now, 100);
        for (const message of batch) message.scheduleRetry(now, 'broker unavailable');
        await scope.outbox.saveDeliveryState(batch);
        return batch;
      });
      expect(ids(b)).toEqual([q0.id, r0.id, q1.id, r1.id]);
      expect(b.find((message) => message.id === q0.id)?.payload).toMatchObject({ eventType: 'WalletOpened' });
    } finally {
      release.resolve();
      await first;
    }

    // Once A committed, p is free again and the next claim continues it in order.
    const c = await fixture.uow.run(async (scope) => {
      const batch = await scope.outbox.lockDueBatch(now, 100);
      for (const message of batch) message.markPublished(now);
      await scope.outbox.saveDeliveryState(batch);
      return batch;
    });
    expect(ids(c)).toEqual([p2.id]);

    const rows = await withAdminSql(
      (sql) => sql<{ id: string; attempts: number; published: boolean; scheduled: boolean; last_error: string | null }[]>`
        SELECT id::text AS id, attempts, published_at IS NOT NULL AS published, next_attempt_at IS NOT NULL AS scheduled, last_error
          FROM outbox_messages WHERE id = ANY(${sql.array(mine, 'UUID')})`,
    );
    expect(rows).toHaveLength(messages.length);
    const rescheduled = [q0.id, r0.id, q1.id, r1.id];
    for (const row of rows) {
      if (rescheduled.includes(row.id)) {
        expect(row).toMatchObject({ attempts: 1, published: false, scheduled: true, last_error: 'broker unavailable' });
      } else {
        expect(row).toMatchObject({ attempts: 0, published: true, scheduled: false, last_error: null });
      }
    }

    // Rescheduled messages are not due at `now`; they are again later. Publish them to leave no backlog.
    const stats = await fixture.uow.run((scope) => scope.outbox.stats(now), { readOnly: true });
    expect(stats.pending).toBeGreaterThan(0);
    expect(ids(await fixture.uow.run((scope) => scope.outbox.lockDueBatch(now, 100)))).toEqual([]);
    const later = new Date(now.getTime() + 60_000);
    await fixture.uow.run(async (scope) => {
      const batch = await scope.outbox.lockDueBatch(later, 100);
      for (const message of batch) message.markPublished(later);
      await scope.outbox.saveDeliveryState(batch);
    });
  });
});

describe('atomicity and error surfacing', () => {
  test('an error after the writes rolls back wallet, transaction, ledger, inbox and outbox together', async () => {
    const wallet = await openWallet('100.00');
    const messageId = `msg-${fixture.ids.next()}`;
    let transactionId: string | undefined;

    const failure = await fixture.uow
      .run(async (scope) => {
        await scope.inbox.tryInsert(inboxMessage(messageId, fixtureHash(messageId)));
        const locked = await scope.wallets.lockById(wallet.id);
        if (locked === null) throw new Error('wallet not found');
        const tx = await fixture.applyIn(scope, locked, { kind: WagerTransactionKind.Bet, amount: '40.00' });
        transactionId = tx.id;
        expect(tx.status).toBe(WagerTransactionStatus.Processed);
        throw new Error('crash after every write');
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('crash after every write');
    if (transactionId === undefined) throw new Error('the transaction was never created');
    const id = transactionId;

    const state = await fixture.uow.run(
      async (scope) => ({
        wallet: await scope.wallets.findById(wallet.id),
        transaction: await scope.transactions.findById(id),
        entry: await scope.ledger.findByTransactionId(id),
        inbox: await scope.inbox.find('uow-tests', messageId),
      }),
      { readOnly: true },
    );
    expect(state.wallet?.balance.toString()).toBe('100.00');
    expect(state.wallet?.version).toBe(1);
    expect(state.transaction).toBeNull();
    expect(state.entry).toBeNull();
    expect(state.inbox).toBeNull();
    const [outbox] = await withAdminSql(
      (sql) => sql<{ events: number }[]>`
        SELECT count(*)::int AS events FROM outbox_messages WHERE payload -> 'data' ->> 'transactionId' = ${id}`,
    );
    expect(outbox?.events).toBe(0);
  });

  test('a unique violation surfaces as UniqueViolationError naming the constraint', async () => {
    const wallet = await openWallet('10.00');
    const original = await fixture.apply(wallet.id, { kind: WagerTransactionKind.Loss, amount: '0.00' });
    const duplicate = fixture.newTransaction(wallet, {
      kind: WagerTransactionKind.Loss,
      amount: '0.00',
      externalId: original.externalTransactionId,
    });

    const failure = await fixture.uow.run((scope) => scope.transactions.insert(duplicate)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(UniqueViolationError);
    expect((failure as UniqueViolationError).constraint).toBe('uq_wager_tx_provider_external');
  });

  test('a second wallet for the same player and currency is a WalletAlreadyExistsError', async () => {
    const wallet = await openWallet('0.00');
    const twin = Wallet.open({
      id: fixture.ids.next(),
      playerId: wallet.playerId,
      initialBalance: Money.zero('BRL'),
      openedAt: new Date(),
    }).wallet;
    const failure = await fixture.uow.run((scope) => scope.wallets.insert(twin)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(WalletAlreadyExistsError);
    expect(failure).toMatchObject({ playerId: wallet.playerId, currency: 'BRL' });
  });

  test('read-only runs reject writes', async () => {
    const wallet = await openWallet('0.00');
    const failure = await fixture.uow
      .run(async (scope) => {
        const loaded = await scope.wallets.findById(wallet.id);
        if (loaded === null) throw new Error('wallet not found');
        await scope.wallets.saveBalance(loaded, loaded.version);
      }, { readOnly: true })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toMatchObject({ code: 'PERMANENT_INFRASTRUCTURE_ERROR' });
    expect((failure as Error).message).toContain('25006');
  });
});

function money(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}
