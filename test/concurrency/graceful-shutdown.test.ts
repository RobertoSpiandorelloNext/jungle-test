import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { queueDepth } from '../support/sqs';
import { type ApiResponse, envelopeOf, openWallet, submit, type Wager, wager } from './support/api';
import { API_ONLY, type ConcurrencyEnvironment, createEnvironment, logEntries } from './support/environment';
import { assertWalletInvariants, transactionsOf, waitForEmptyQueue, waitUntil, walletOf } from './support/inspect';
import { holdWalletLocks, waitForLockWaiters } from './support/locks';

/*
 * Challenge §10 ("em SIGTERM, concluir mensagens em andamento ou devolver a
 * visibilidade"): one instance is stopped gracefully (IPC, the cross-platform
 * equivalent of SIGTERM handled by src/main.ts) while it holds messages. The
 * message it is processing completes and is acknowledged, the messages it
 * received but had not started are handed back at once (long before their
 * visibility timeout), and the other instances finish the work. Nothing is lost
 * or applied twice.
 */

const VISIBILITY_TIMEOUT_SECONDS = 30;
let environment: ConcurrencyEnvironment;
let producer: AppInstance;

beforeAll(async () => {
  environment = await createEnvironment('graceful-shutdown', {
    queues: { visibilityTimeoutSeconds: VISIBILITY_TIMEOUT_SECONDS },
    env: { SHUTDOWN_GRACE_MS: '20000', DB_LOCK_TIMEOUT_MS: '20000' },
  });
  // HTTP only: opens the wallets without consuming anything.
  producer = await environment.add('producer', { APP_ROLES: API_ONLY });
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

function handledTransactionIds(instance: AppInstance): Set<unknown> {
  return new Set(
    logEntries(instance)
      .filter((entry) => entry.msg === 'wager transaction handled' && entry.idempotentReplay === false)
      .map((entry) => entry.transactionId),
  );
}

async function transactionIdOf(operation: Wager): Promise<string> {
  const match = (await transactionsOf([operation.walletId])).find(
    (tx) => tx.external_transaction_id === operation.externalTransactionId,
  );
  if (match === undefined) throw new Error(`${operation.externalTransactionId} not found`);
  return match.id;
}

describe('graceful shutdown of one instance while it holds messages', () => {
  test('in-flight work completes, unstarted messages are released, the other instances finish the work', async () => {
    const [blocked, free] = await Promise.all([openWallet(producer, '100.00'), openWallet(producer, '100.00')]);
    const onBlocked = [1, 2, 3].map(() => wager(blocked, 'BET', '10.00'));
    const onFree = [1, 2, 3].map(() => wager(free, 'BET', '20.00'));
    const httpInFlight = wager(blocked, 'BET', '5.00');

    // Six messages in two groups (one per wallet), queued before any consumer runs.
    for (const [index, operation] of onBlocked.entries()) {
      await environment.queues.sendWagerMessage(envelopeOf(operation));
      await environment.queues.sendWagerMessage(envelopeOf(onFree[index] as Wager));
    }

    const locks = await holdWalletLocks([blocked.walletId]);
    let stopping: AppInstance | undefined;
    let stopped: Promise<number> | undefined;
    let httpAnswer: Promise<ApiResponse> | undefined;
    let stopStartedAt = 0;
    try {
      // The instance to be stopped handles one message group at a time: it receives
      // all six messages, runs the first BET of the blocked wallet (which waits for the
      // row lock inside its SQL transaction) and keeps the other five in memory.
      stopping = await environment.add('stopping', { SQS_CONSUMER_CONCURRENCY: '1' });
      await waitUntil(
        async () => (await queueDepth(environment.queues.wagerQueue.url)).inFlight === 6,
        'the instance to receive every message',
      );
      httpAnswer = submit(stopping, httpInFlight);
      await waitForLockWaiters([stopping], 2);

      const others = await environment.start(2, 'other');
      stopStartedAt = performance.now();
      stopped = stopping.stop(60_000);

      // Handed back right away: the other instances process the free wallet's messages
      // while the stopping one still waits for its in-flight message.
      await waitUntil(
        async () =>
          (await transactionsOf([free.walletId])).filter((tx) => tx.status === 'PROCESSED').length === onFree.length,
        'the released messages processed by the other instances',
        15_000,
      );
      expect(stopping.isRunning()).toBe(true);
      expect(await walletOf(blocked.walletId)).toMatchObject({ balance: '100.00', version: 1 });
      expect(others.every((other) => other.isRunning())).toBe(true);
    } finally {
      await locks.release();
    }
    if (stopping === undefined) throw new Error('the instance to stop did not start');

    // The in-flight message and the in-flight HTTP request complete; the process exits cleanly.
    expect(await stopped).toBe(0);
    expect((await httpAnswer)?.status).toBe(200);
    await waitForEmptyQueue(environment.queues.wagerQueue.url, 20_000);
    // Long before the 30 s visibility timeout would have returned the held messages.
    expect(performance.now() - stopStartedAt).toBeLessThan(VISIBILITY_TIMEOUT_SECONDS * 1_000);

    const logs = logEntries(stopping);
    const messages = logs.map((entry) => entry.msg);
    expect(messages).toContain('graceful shutdown started');
    expect(messages).toContain('SQS wager consumer stopped');
    expect(messages).toContain('graceful shutdown complete');
    expect(logs.filter((entry) => entry.msg === 'messages handed back to the queue')).toEqual([
      expect.objectContaining({ reason: 'shutdown', released: 5 }),
    ]);

    // Who did what: the stopping instance finished only the work it had started.
    const byStopping = handledTransactionIds(stopping);
    expect(byStopping.has(await transactionIdOf(onBlocked[0] as Wager))).toBe(true);
    expect(byStopping.has(await transactionIdOf(httpInFlight))).toBe(true);
    for (const operation of [...onBlocked.slice(1), ...onFree]) {
      expect(byStopping.has(await transactionIdOf(operation))).toBe(false);
    }

    const walletIds = [blocked.walletId, free.walletId];
    expect((await transactionsOf(walletIds)).map((tx) => tx.status)).toEqual(Array(7).fill('PROCESSED'));
    expect(await walletOf(blocked.walletId)).toMatchObject({ balance: '65.00', version: 5 });
    expect(await walletOf(free.walletId)).toMatchObject({ balance: '40.00', version: 4 });
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 120_000);
});
