import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import { createTestQueues, deleteTestQueues, type TestQueues } from '../../support/sqs';
import { holdWalletRowLock, ledgerOf, releaseAllLocks, transactionsByIdempotencyKey } from './support/db';
import { E2eService, stopAllServices } from './support/e2e-service';
import { openWallet, PROVIDER_ID, submitWager, type WagerOperation, wagerOperation } from './support/http';

/*
 * The pending-reference worker against the real database. Reversals are accepted
 * by an API-only instance (nobody resolves them) and their references applied;
 * worker instances started afterwards must resolve them: after transient failures
 * (a busy wallet) without spending the reference window, and with several workers
 * claiming the same backlog without applying anything twice.
 */

let queues: TestQueues;
let frontend: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-pending');
  frontend = await E2eService.start({ name: 'pending-frontend', queues, roles: ['api'] });
}, 60_000);

afterAll(async () => {
  await releaseAllLocks();
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

/** A REFUND accepted before its BET, then the BET: the refund is due, waiting for a worker. */
async function dueRefund(amount: string): Promise<{ walletId: string; bet: WagerOperation; refund: WagerOperation }> {
  const wallet = await openWallet(frontend.url, '100.00');
  const bet = wagerOperation(wallet, { kind: 'BET', amount });
  const refund = wagerOperation(wallet, { kind: 'REFUND', amount, reference: bet.externalTransactionId });
  expect((await submitWager(frontend.url, refund)).status).toBe(202);
  expect((await submitWager(frontend.url, bet)).status).toBe(200);
  return { walletId: wallet.id, bet, refund };
}

async function refundState(refund: WagerOperation): Promise<{ status?: string; referenceAttempts?: number }> {
  const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, refund.idempotencyKey);
  return { status: row?.status, referenceAttempts: row?.referenceAttempts };
}

describe('pending-reference workers', () => {
  test('a provider resend resolves a pending reversal at once, without waiting for any worker', async () => {
    const { walletId, refund } = await dueRefund('30.00');
    expect(await refundState(refund)).toEqual({ status: 'PENDING_REFERENCE', referenceAttempts: 0 });

    // No instance runs the worker: the resend itself finds the reference and applies it.
    const resent = await submitWager(frontend.url, refund);
    expect(resent.status).toBe(200);
    expect(resent.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true });
    expect(await refundState(refund)).toEqual({ status: 'PROCESSED', referenceAttempts: 0 });
    expect((await ledgerOf(walletId)).map((entry) => [entry.direction, entry.balanceAfter])).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '70.00'],
      ['CREDIT', '100.00'],
    ]);
    await assertLedgerConsistency([walletId]);
  }, 60_000);

  test('an attempt that times out on a busy wallet is retried after its lease without spending the reference window', async () => {
    const { walletId, refund } = await dueRefund('30.00');
    const lock = await holdWalletRowLock(walletId);
    // Two attempts allowed: a lock timeout must not count as one.
    const worker = await E2eService.start({
      name: 'pending-busy',
      queues,
      roles: ['pending-worker'],
      env: { DB_LOCK_TIMEOUT_MS: '300', PENDING_REFERENCE_LEASE_MS: '1000', PENDING_REFERENCE_MAX_ATTEMPTS: '2' },
    });
    const lockTimeouts = () =>
      worker.metric('wallet_retries_total', { component: 'pending_reference', reason: 'LOCK_TIMEOUT' });

    const failedAt: number[] = [];
    await waitForCondition(
      async () => {
        const failures = await lockTimeouts();
        while (failedAt.length < failures) failedAt.push(performance.now());
        return failures >= 3;
      },
      'three attempts to time out on the wallet lock',
      { timeoutMs: 20_000, intervalMs: 10 },
    );
    // Each claim hides the transaction for the lease (1 s) before it is retried.
    const [first = 0, second = 0, third = 0] = failedAt;
    expect(second - first).toBeGreaterThanOrEqual(900);
    expect(third - second).toBeGreaterThanOrEqual(900);
    expect(await refundState(refund)).toEqual({ status: 'PENDING_REFERENCE', referenceAttempts: 0 });

    await lock.release();
    await waitForCondition(async () => (await refundState(refund)).status === 'PROCESSED', 'the refund', {
      timeoutMs: 15_000,
    });
    expect(await refundState(refund)).toEqual({ status: 'PROCESSED', referenceAttempts: 0 });
    expect((await ledgerOf(walletId)).map((entry) => [entry.direction, entry.balanceAfter])).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '70.00'],
      ['CREDIT', '100.00'],
    ]);
    await worker.stop();
    await assertLedgerConsistency([walletId]);
  }, 60_000);

  test('two workers claiming the same backlog resolve every pending reversal exactly once', async () => {
    const pending = await Promise.all(Array.from({ length: 10 }, () => dueRefund('25.00')));
    const workers = await Promise.all(
      [1, 2].map((index) =>
        E2eService.start({
          name: `pending-${index}`,
          queues,
          roles: ['pending-worker'],
          env: { PENDING_REFERENCE_BATCH_SIZE: '2' },
        }),
      ),
    );

    await waitForCondition(
      async () => {
        const states = await Promise.all(pending.map(({ refund }) => refundState(refund)));
        return states.every((state) => state.status === 'PROCESSED');
      },
      'every refund to be resolved',
      { timeoutMs: 20_000 },
    );
    await Promise.all(workers.map((worker) => worker.stop()));

    for (const { walletId, refund } of pending) {
      expect(await refundState(refund)).toEqual({ status: 'PROCESSED', referenceAttempts: 0 });
      expect((await ledgerOf(walletId)).map((entry) => [entry.direction, entry.amount])).toEqual([
        ['CREDIT', '100.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '25.00'],
      ]);
    }
    const resolved = await Promise.all(
      workers.map((worker) => worker.metric('wallet_pending_reference_resolutions_total', { outcome: 'processed' })),
    );
    expect(resolved.reduce((total, count) => total + count, 0)).toBeGreaterThanOrEqual(pending.length);
    await assertLedgerConsistency(pending.map(({ walletId }) => walletId));
  }, 60_000);
});
