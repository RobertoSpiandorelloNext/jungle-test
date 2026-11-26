import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { type ApiResponse, envelopeOf, openWallet, openWallets, submit, wager } from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertReconciled,
  assertWalletInvariants,
  clusterMetric,
  countUnsettled,
  transactionsOf,
  waitForEmptyQueue,
  waitUntil,
  walletOf,
  walletsOf,
} from './support/inspect';
import { holdWalletLocks, lockWaitersByInstance, waitForLockWaiters } from './support/locks';
import { planMixedOperations, WalletScript } from './support/scripts';

/*
 * Challenge §13 "Concorrência" #3: distinct wallets are processed in parallel by
 * every instance, and the unit of concurrency is the wallet: there is no lock
 * shared by all wallets (§5.6), so a wallet held by a long transaction delays
 * nobody else. Waiting for a busy wallet is bounded: past the lock timeout the
 * request is refused as transient (503 + Retry-After) without any partial effect.
 */

const WALLETS = 30;
const OPERATIONS_PER_WALLET = 20;
let environment: ConcurrencyEnvironment;
let instances: AppInstance[];

beforeAll(async () => {
  environment = await createEnvironment('parallel-wallets');
  instances = await environment.start(3, 'node');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

describe('distinct wallets in parallel', () => {
  test('30 wallets x 20 mixed operations at the same time on 3 instances: every balance exact and consistent', async () => {
    const wallets = await openWallets(instances, WALLETS, '1000.00');
    const scripts = wallets.map((wallet, index) => {
      const script = new WalletScript(wallet, '1000.00');
      planMixedOperations(script, OPERATIONS_PER_WALLET, index);
      return script;
    });

    // Every wallet runs its operations in order; all wallets run at the same time and
    // each operation goes to the next instance, so all processes serve every wallet.
    const answers = await Promise.all(
      scripts.map(async (script, walletIndex) => {
        const responses: ApiResponse[] = [];
        for (const [index, operation] of script.operations.entries()) {
          responses.push(await submit(environment.pick(walletIndex + index), operation.wager));
        }
        return responses;
      }),
    );

    answers.forEach((responses, walletIndex) => {
      const script = scripts[walletIndex] as WalletScript;
      responses.forEach((response, index) => {
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          status: 'PROCESSED',
          idempotentReplay: false,
          balance: { amount: script.balanceAfter(index + 1), currency: 'BRL' },
        });
      });
      expect(new Set(responses.map((response) => response.instanceId)).size).toBe(3);
    });
    const balances = await walletsOf(wallets.map((wallet) => wallet.walletId));
    for (const script of scripts) {
      expect(balances.get(script.wallet.walletId)?.balance).toBe(script.expectedBalance());
    }
    const transactions = await transactionsOf(wallets.map((wallet) => wallet.walletId));
    expect(transactions).toHaveLength(WALLETS * OPERATIONS_PER_WALLET);
    expect(transactions.filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);

    const walletIds = wallets.map((wallet) => wallet.walletId);
    await assertWalletInvariants(walletIds);
    await assertReconciled(instances, walletIds);
    await assertLedgerConsistency(walletIds);
  }, 180_000);

  test('no global lock: while wallet A is locked, other wallets complete on every instance and A resumes after release', async () => {
    const [blocked, freeOverHttp, freeOverSqs] = await Promise.all([
      openWallet(instances[0] as AppInstance, '500.00'),
      openWallet(instances[1] as AppInstance, '500.00'),
      openWallet(instances[2] as AppInstance, '500.00'),
    ]);
    const onBlocked = Array.from({ length: 6 }, () => wager(blocked, 'BET', '10.00'));
    const onBlockedViaSqs = wager(blocked, 'BET', '10.00');
    const onFreeOverHttp = Array.from({ length: 9 }, () => wager(freeOverHttp, 'BET', '5.00'));
    const onFreeOverSqs = Array.from({ length: 5 }, () => wager(freeOverSqs, 'BET', '7.00'));

    const locks = await holdWalletLocks([blocked.walletId]);
    let resolvedWhileLocked = 0;
    let blockedAnswers: Promise<ApiResponse[]> | undefined;
    try {
      // A long transaction holds wallet A (as a slow operation would).
      blockedAnswers = Promise.all(
        onBlocked.map((operation, index) =>
          submit(environment.pick(index), operation).then((response) => {
            resolvedWhileLocked += 1;
            return response;
          }),
        ),
      );
      await environment.queues.sendWagerMessage(envelopeOf(onBlockedViaSqs));
      const waiting = await waitForLockWaiters(instances, onBlocked.length + 1);
      expect(waiting.size).toBe(3);

      // Other wallets, over HTTP on every instance and over SQS, are not delayed by A.
      await Promise.all(onFreeOverSqs.map((operation) => environment.queues.sendWagerMessage(envelopeOf(operation))));
      const freeAnswers = await Promise.all(
        onFreeOverHttp.map((operation, index) => submit(environment.pick(index), operation)),
      );
      expect(freeAnswers.map((response) => response.status)).toEqual(Array(onFreeOverHttp.length).fill(200));
      await waitUntil(
        async () =>
          (await transactionsOf([freeOverSqs.walletId])).filter((tx) => tx.status === 'PROCESSED').length ===
          onFreeOverSqs.length,
        'the SQS operations of another wallet processed',
      );

      expect(await walletOf(freeOverHttp.walletId)).toMatchObject({ balance: '455.00', version: 10 });
      expect(await walletOf(freeOverSqs.walletId)).toMatchObject({ balance: '465.00', version: 6 });
      // Meanwhile A has not moved: its operations are still waiting for the row lock.
      expect(resolvedWhileLocked).toBe(0);
      expect(await walletOf(blocked.walletId)).toMatchObject({ balance: '500.00', version: 1 });
      const stillWaiting = [...(await lockWaitersByInstance(instances)).values()].reduce((sum, count) => sum + count, 0);
      expect(stillWaiting).toBeGreaterThanOrEqual(onBlocked.length + 1);
    } finally {
      await locks.release();
    }

    // Released: A's operations resume and complete.
    const resumed = await (blockedAnswers ?? Promise.resolve([]));
    expect(resumed.map((response) => response.status)).toEqual(Array(onBlocked.length).fill(200));
    await waitForEmptyQueue(environment.queues.wagerQueue.url);
    await waitUntil(async () => (await countUnsettled([blocked.walletId])) === 0, 'operations on A settled');
    expect(await walletOf(blocked.walletId)).toMatchObject({ balance: '430.00', version: 8 });
    const all = [blocked, freeOverHttp, freeOverSqs].map((wallet) => wallet.walletId);
    expect((await transactionsOf(all)).filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);
    await assertWalletInvariants(all);
    await assertReconciled(instances, all);
    await assertLedgerConsistency(all);
  }, 120_000);

  test('a wallet busy beyond the lock timeout: 503 LOCK_TIMEOUT + Retry-After, nothing applied; the retry applies once', async () => {
    // Two more processes that give up waiting for a wallet row lock after 300 ms.
    const impatient = await environment.start(2, 'impatient', () => ({ APP_ROLES: 'api', DB_LOCK_TIMEOUT_MS: '300' }));
    const wallet = await openWallet(impatient[0] as AppInstance, '100.00');
    const bets = Array.from({ length: 6 }, () => wager(wallet, 'BET', '10.00'));

    const locks = await holdWalletLocks([wallet.walletId]);
    let answers: ApiResponse[];
    try {
      answers = await Promise.all(bets.map((bet, index) => submit(impatient[index % 2] as AppInstance, bet)));
    } finally {
      await locks.release();
    }
    for (const answer of answers) {
      expect(answer.status).toBe(503);
      expect(answer.headers.get('retry-after')).toBe('1');
      expect(answer.body).toMatchObject({ code: 'LOCK_TIMEOUT', retryable: true });
    }
    // A timed-out attempt leaves nothing behind, and every timeout is counted.
    expect(await transactionsOf([wallet.walletId])).toEqual([]);
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '100.00', version: 1 });
    expect(await clusterMetric(impatient, 'wallet_lock_conflicts_total', { reason: 'lock_timeout' })).toBe(bets.length);

    // The provider retries the very same requests once the wallet is free.
    const retried = await Promise.all(bets.map((bet, index) => submit(environment.pick(index), bet)));
    expect(retried.map((answer) => [answer.status, answer.body.status, answer.body.idempotentReplay])).toEqual(
      Array(bets.length).fill([200, 'PROCESSED', false]),
    );
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '40.00', version: 7 });
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
    await Promise.all(impatient.map((instance) => instance.stop()));
  }, 120_000);
});

