import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency, waitForCondition, waitForLockWaiters } from '../../support/database';
import { createTestQueues, deleteTestQueues, queueDepth, type TestQueues } from '../../support/sqs';
import {
  holdWalletRowLock,
  inboxCount,
  ledgerOf,
  outboxOfWallets,
  releaseAllLocks,
  transactionsByExternalId,
  transactionsByIdempotencyKey,
} from './support/db';
import { ALL_ROLES, E2eService, stopAllServices } from './support/e2e-service';
import { EventCollector } from './support/events';
import { sumSamples } from './support/metrics';
import {
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  sendWagerBatch,
  submitWager,
  type WagerOperation,
  wagerEnvelope,
  wagerOperation,
} from './support/http';

/*
 * Recovery after a restart. A first instance runs without the outbox relay and
 * without the pending-reference worker: it commits work over HTTP and SQS (its
 * events stay in the outbox), accepts a reversal whose reference has not arrived,
 * and is shut down gracefully while a message is in flight and others wait in the
 * queue. More messages arrive while no instance runs. A second instance with every
 * role must then publish the backlog, consume the queue and resolve the pending
 * reference, without duplicating anything.
 */

let queues: TestQueues;

beforeAll(async () => {
  queues = await createTestQueues('e2e-restart', { maxReceiveCount: 5, visibilityTimeoutSeconds: 5 });
}, 60_000);

afterAll(async () => {
  await releaseAllLocks();
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

async function statusOf(operation: WagerOperation): Promise<string | undefined> {
  const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
  return row?.status;
}

describe('recovery after a restart', () => {
  test('the next instance publishes the backlog, consumes the waiting messages and resolves pending references exactly once', async () => {
    // ---- first instance: no relay, no pending-reference worker ------------------
    const first = await E2eService.start({ name: 'restart-1', queues, roles: ['api', 'consumer'] });
    const [walletA, walletB, walletC] = await Promise.all([
      openWallet(first.url, '100.00'),
      openWallet(first.url, '50.00'),
      openWallet(first.url, '100.00'),
    ]);
    const walletIds = [walletA.id, walletB.id, walletC.id];

    const betA = wagerOperation(walletA, { kind: 'BET', amount: '20.00' });
    expect((await submitWager(first.url, betA)).status).toBe(200);
    // A REFUND whose BET is still on its way: accepted, pending.
    const lateBetA = wagerOperation(walletA, { kind: 'BET', amount: '15.00' });
    const refundA = wagerOperation(walletA, {
      kind: 'REFUND',
      amount: '15.00',
      reference: lateBetA.externalTransactionId,
    });
    const pending = await submitWager(first.url, refundA);
    expect(pending.status).toBe(202);
    expect(pending.body.status).toBe('PENDING_REFERENCE');

    const betB = wagerOperation(walletB, { kind: 'BET', amount: '10.00' });
    const betBEnvelope = wagerEnvelope(betB);
    await queues.sendWagerMessage(betBEnvelope);
    await waitForCondition(async () => (await statusOf(betB)) === 'PROCESSED', 'the first consumed message');

    // Its sampled gauges expose the growing backlog: unpublished events, their lag, pending references.
    const committed = (await outboxOfWallets(walletIds)).length;
    await waitForCondition(
      async () => {
        const samples = await first.metrics();
        return (
          sumSamples(samples, 'wallet_outbox_pending_messages') >= committed &&
          sumSamples(samples, 'wallet_outbox_lag_seconds') > 0 &&
          sumSamples(samples, 'wallet_pending_reference_transactions') >= 1
        );
      },
      'the backlog gauges to be sampled',
      { timeoutMs: 10_000, intervalMs: 50 },
    );

    // Wallet C: ten BETs of one message group, received together; a row lock keeps the
    // first one in flight while the other nine wait behind it in the consumer.
    const streamC = Array.from({ length: 10 }, () => wagerOperation(walletC, { kind: 'BET', amount: '5.00' }));
    const streamEnvelopes = streamC.map((operation) => wagerEnvelope(operation));
    const lock = await holdWalletRowLock(walletC.id);
    await sendWagerBatch(queues.wagerQueue.url, walletC.id, streamEnvelopes);
    await waitForLockWaiters(first.instanceId, 1);

    // Graceful shutdown: the message in flight completes, the nine others are handed
    // back (visible again at once instead of after their visibility timeout).
    const stopping = first.stop();
    await lock.release();
    await stopping;
    const consumedByFirst = (await Promise.all(streamC.map(statusOf))).filter((status) => status === 'PROCESSED');
    expect(consumedByFirst).toHaveLength(1);
    expect(await first.metric('wallet_sqs_messages_total', { result: 'released' })).toBe(9);
    expect(await queueDepth(queues.wagerQueue.url)).toEqual({ visible: 9, inFlight: 0, delayed: 0 });

    // ---- while no instance runs -------------------------------------------------
    const winB = wagerOperation(walletB, { kind: 'WIN', amount: '25.00', reference: betB.externalTransactionId });
    const lossA = wagerOperation(walletA, { kind: 'LOSS', amount: '0.00' });
    const lateEnvelopes = [wagerEnvelope(lateBetA), wagerEnvelope(winB), wagerEnvelope(lossA)];
    for (const envelope of lateEnvelopes) await queues.sendWagerMessage(envelope);

    const backlog = await outboxOfWallets(walletIds);
    expect(backlog.filter((row) => row.published)).toEqual([]);
    expect(await statusOf(refundA)).toBe('PENDING_REFERENCE');
    expect(await statusOf(lateBetA)).toBeUndefined();
    const waiting = 9 + lateEnvelopes.length;
    expect(await queueDepth(queues.wagerQueue.url)).toEqual({ visible: waiting, inFlight: 0, delayed: 0 });

    // ---- second instance: every role --------------------------------------------
    const second = await E2eService.start({ name: 'restart-2', queues, roles: ALL_ROLES });
    const collector = new EventCollector(queues.eventsQueue.url);
    const everyOperation = [betA, lateBetA, refundA, betB, winB, lossA, ...streamC];
    await waitForCondition(
      async () => (await Promise.all(everyOperation.map(statusOf))).every((status) => status === 'PROCESSED'),
      'every operation to be processed',
      { timeoutMs: 30_000, intervalMs: 100 },
    );
    await waitForCondition(
      async () => {
        const depth = await queueDepth(queues.wagerQueue.url);
        return depth.visible + depth.inFlight + depth.delayed === 0;
      },
      'the wager queue to be consumed',
      { timeoutMs: 30_000 },
    );
    await waitForCondition(
      async () => (await outboxOfWallets(walletIds)).every((row) => row.published),
      'the outbox backlog to be published',
      { timeoutMs: 30_000, intervalMs: 100 },
    );
    const outbox = await outboxOfWallets(walletIds);
    await collector.waitForEventIds(
      outbox.map((row) => row.id),
      60_000,
    );
    await collector.drainFor(1_000);
    await second.stop();

    // Nothing duplicated: one transaction per operation, one entry per movement,
    // one inbox row per message, one published copy per event.
    for (const operation of everyOperation) {
      expect(await transactionsByExternalId(PROVIDER_ID, operation.externalTransactionId)).toHaveLength(1);
    }
    for (const envelope of [betBEnvelope, ...streamEnvelopes, ...lateEnvelopes]) {
      expect(await inboxCount(messageIdOf(envelope))).toBe(1);
    }
    const [refund] = await transactionsByIdempotencyKey(PROVIDER_ID, refundA.idempotencyKey);
    const [lateBet] = await transactionsByIdempotencyKey(PROVIDER_ID, lateBetA.idempotencyKey);
    expect(refund?.referenceTransactionId).toBe(lateBet?.id ?? 'missing');
    expect((await ledgerOf(walletA.id)).map((entry) => [entry.direction, entry.amount, entry.balanceAfter])).toEqual([
      ['CREDIT', '100.00', '100.00'],
      ['DEBIT', '20.00', '80.00'],
      ['DEBIT', '15.00', '65.00'],
      ['CREDIT', '15.00', '80.00'],
    ]);
    expect((await ledgerOf(walletB.id)).map((entry) => entry.balanceAfter)).toEqual(['50.00', '40.00', '65.00']);
    const ledgerC = await ledgerOf(walletC.id);
    expect(ledgerC).toHaveLength(11);
    expect(ledgerC.at(-1)?.balanceAfter).toBe('50.00');

    const received = collector.ofWallets(walletIds);
    expect(received.map((copy) => copy.event.eventId).sort()).toEqual(outbox.map((row) => row.id).sort());
    expect(new Set(received.map((copy) => copy.event.eventId)).size).toBe(received.length);
    await assertLedgerConsistency(walletIds);
  }, 120_000);

  test('a graceful shutdown lets an in-flight HTTP submission finish and commit before the pool closes', async () => {
    const instance = await E2eService.start({ name: 'restart-http', queues, roles: ['api'] });
    const wallet = await openWallet(instance.url, '100.00');
    const bet = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const lock = await holdWalletRowLock(wallet.id);

    const inFlight = submitWager(instance.url, bet);
    await waitForLockWaiters(instance.instanceId, 1);
    const stopping = instance.stop();
    // The shutdown is under way (readiness reports draining, or the server already
    // refuses new connections) while the request still waits for the wallet row.
    await waitForCondition(
      async () => {
        try {
          const ready = await fetch(`${instance.url}/health/ready`, { signal: AbortSignal.timeout(1_000) });
          return ready.status === 503;
        } catch {
          return true;
        }
      },
      'the instance to start draining',
    );
    await lock.release();

    const answer = await inFlight;
    await stopping;
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' }, idempotentReplay: false });
    expect(await statusOf(bet)).toBe('PROCESSED');
    expect((await ledgerOf(wallet.id)).map((entry) => entry.balanceAfter)).toEqual(['100.00', '90.00']);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
