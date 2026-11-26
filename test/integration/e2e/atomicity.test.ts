import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import { createTestQueues, deleteTestQueues, queueDepth, type TestQueues } from '../../support/sqs';
import {
  holdOutboxInsertLock,
  holdWalletRowLock,
  inboxCount,
  ledgerOf,
  outboxCausedBy,
  outboxOfWallets,
  releaseAllLocks,
  transactionsByIdempotencyKey,
  waitForBlockedWriter,
  walletState,
} from './support/db';
import { E2eService, stopAllServices } from './support/e2e-service';
import {
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  submitWager,
  type WagerOperation,
  wagerEnvelope,
  wagerOperation,
} from './support/http';

/*
 * All or nothing: the inbox registration, the wager transaction, the wallet
 * balance, the ledger entry and the outbox events of one operation commit in a
 * single SQL transaction.
 *
 * Each test makes the application's own transaction fail at a chosen statement by
 * holding a lock from outside (superuser session) longer than DB_LOCK_TIMEOUT_MS,
 * proves from pg_locks which writes that transaction had already executed, checks
 * that none of them was committed, then releases the lock and lets the redelivery
 * (or the client retry) apply the operation exactly once.
 */

const LOCK_TIMEOUT_MS = 600;
/** Tables a BET writes before its outbox events, in statement order. */
const WRITES_BEFORE_OUTBOX = ['inbox_messages', 'wager_transactions', 'wallets', 'wallet_ledger_entries'];

let queues: TestQueues;
let service: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-atomicity', {
    maxReceiveCount: 6,
    visibilityTimeoutSeconds: 10,
    retryBaseSeconds: 1,
    retryMaxSeconds: 2,
  });
  service = await E2eService.start({
    name: 'atomicity',
    queues,
    roles: ['api', 'consumer'],
    env: { DB_LOCK_TIMEOUT_MS: String(LOCK_TIMEOUT_MS) },
  });
}, 60_000);

afterAll(async () => {
  await releaseAllLocks();
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

function lockTimeouts(): Promise<number> {
  return service.metric('wallet_lock_conflicts_total', { reason: 'lock_timeout' });
}

async function waitForLockTimeoutAfter(previous: number): Promise<void> {
  await waitForCondition(async () => (await lockTimeouts()) > previous, 'the application transaction to time out');
}

async function waitUntilApplied(operation: WagerOperation): Promise<void> {
  await waitForCondition(
    async () => {
      const rows = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
      return rows.length === 1 && rows[0]?.status === 'PROCESSED';
    },
    `${operation.externalTransactionId} to be applied`,
    { timeoutMs: 20_000 },
  );
}

async function waitUntilQueueEmpty(): Promise<void> {
  await waitForCondition(
    async () => {
      const depth = await queueDepth(queues.wagerQueue.url);
      return depth.visible + depth.inFlight + depth.delayed === 0;
    },
    'the wager queue to be empty',
    { timeoutMs: 20_000 },
  );
}

/** Nothing of the operation is visible: no transaction, the opening entry only, the opening events only. */
async function expectNoTrace(walletId: string, operation: WagerOperation): Promise<void> {
  expect(await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey)).toEqual([]);
  expect((await ledgerOf(walletId)).map((entry) => entry.walletVersion)).toEqual([1]);
  expect((await outboxOfWallets([walletId])).map((row) => row.eventType)).toEqual([
    'WalletOpened',
    'WagerTransactionProcessed',
    'WalletBalanceChanged',
  ]);
  expect(await walletState(walletId)).toEqual({ balance: '100.00', version: 1 });
}

/** The BET of 30.00 is applied exactly once on a 100.00 wallet. */
async function expectAppliedOnce(walletId: string, operation: WagerOperation): Promise<string> {
  const rows = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
  expect(rows).toHaveLength(1);
  const [transaction] = rows;
  expect(transaction).toMatchObject({ kind: 'BET', status: 'PROCESSED', amount: '30.00', resultBalance: '70.00' });
  const ledger = await ledgerOf(walletId);
  expect(ledger.map((entry) => [entry.walletVersion, entry.direction, entry.amount, entry.balanceAfter])).toEqual([
    [1, 'CREDIT', '100.00', '100.00'],
    [2, 'DEBIT', '30.00', '70.00'],
  ]);
  expect(ledger[1]?.transactionId).toBe(transaction?.id ?? 'missing');
  expect(await walletState(walletId)).toEqual({ balance: '70.00', version: 2 });
  return transaction?.id ?? 'missing';
}

describe('atomicity of wallet, transaction, ledger, inbox and outbox writes', () => {
  test('an SQS message whose transaction fails right after the inbox insert leaves no trace and is applied once on redelivery', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '30.00' });
    const envelope = wagerEnvelope(operation);
    const messageId = messageIdOf(envelope);
    const timeoutsBefore = await lockTimeouts();
    const lock = await holdWalletRowLock(wallet.id);

    await queues.sendWagerMessage(envelope);
    // The consumer's transaction has inserted the inbox row and now waits for the wallet row.
    const locks = await waitForBlockedWriter(service.instanceId, ['inbox_messages']);
    const wroteTransaction = locks.some(
      (held) => held.relation === 'wager_transactions' && held.mode === 'RowExclusiveLock',
    );
    expect(wroteTransaction).toBe(false);
    await waitForLockTimeoutAfter(timeoutsBefore);

    // Rolled back as a whole: not even the inbox row survived.
    expect(await inboxCount(messageId)).toBe(0);
    expect(await outboxCausedBy(messageId)).toEqual([]);
    await expectNoTrace(wallet.id, operation);

    await lock.release();
    await waitUntilApplied(operation);
    await waitUntilQueueEmpty();

    const transactionId = await expectAppliedOnce(wallet.id, operation);
    expect(await inboxCount(messageId)).toBe(1);
    const events = await outboxCausedBy(messageId);
    expect(events.map((row) => [row.eventType, row.aggregateId])).toEqual([
      ['WagerTransactionProcessed', transactionId],
      ['WalletBalanceChanged', wallet.id],
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('an SQS message whose transaction fails at its last write (outbox) rolls back the inbox, transaction, balance and ledger writes', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '30.00' });
    const envelope = wagerEnvelope(operation);
    const messageId = messageIdOf(envelope);
    const timeoutsBefore = await lockTimeouts();
    const lock = await holdOutboxInsertLock();

    await queues.sendWagerMessage(envelope);
    // Every other write of the operation has run in the open transaction, which now
    // waits to insert the outbox events.
    const locks = await waitForBlockedWriter(service.instanceId, WRITES_BEFORE_OUTBOX);
    expect(locks).toContainEqual({ relation: 'outbox_messages', mode: 'RowExclusiveLock', granted: false });
    await waitForLockTimeoutAfter(timeoutsBefore);

    expect(await inboxCount(messageId)).toBe(0);
    expect(await outboxCausedBy(messageId)).toEqual([]);
    await expectNoTrace(wallet.id, operation);

    await lock.release();
    await waitUntilApplied(operation);
    await waitUntilQueueEmpty();

    const transactionId = await expectAppliedOnce(wallet.id, operation);
    expect(await inboxCount(messageId)).toBe(1);
    expect((await outboxCausedBy(messageId)).map((row) => [row.eventType, row.aggregateId])).toEqual([
      ['WagerTransactionProcessed', transactionId],
      ['WalletBalanceChanged', wallet.id],
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('an HTTP submission that fails at its last write answers 503, leaves no trace and is applied once when retried', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '30.00' });
    const timeoutsBefore = await lockTimeouts();
    const lock = await holdOutboxInsertLock();

    const pending = submitWager(service.url, operation);
    const locks = await waitForBlockedWriter(service.instanceId, [
      'wager_transactions',
      'wallets',
      'wallet_ledger_entries',
    ]);
    expect(locks).toContainEqual({ relation: 'outbox_messages', mode: 'RowExclusiveLock', granted: false });
    const failed = await pending;

    expect(failed.status).toBe(503);
    expect(failed.headers.get('retry-after')).toBe('1');
    expect(failed.body).toMatchObject({ code: 'LOCK_TIMEOUT', retryable: true });
    expect(await lockTimeouts()).toBe(timeoutsBefore + 1);
    await expectNoTrace(wallet.id, operation);

    await lock.release();
    const retried = await submitWager(service.url, operation);
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '70.00', currency: 'BRL' },
      idempotentReplay: false,
    });
    const replay = await submitWager(service.url, operation);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...retried.body, idempotentReplay: true });

    const transactionId = await expectAppliedOnce(wallet.id, operation);
    expect(retried.body.transactionId).toBe(transactionId);
    expect((await outboxOfWallets([wallet.id])).map((row) => row.eventType)).toEqual([
      'WalletOpened',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
