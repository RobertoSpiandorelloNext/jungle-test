import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency, waitForCondition, waitForLockWaiters } from '../../support/database';
import {
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  queueDepth,
  receiveAll,
  type TestQueues,
} from '../../support/sqs';
import {
  holdWalletRowLock,
  inboxCount,
  ledgerOf,
  outboxCausedBy,
  releaseAllLocks,
  transactionsByIdempotencyKey,
  waitForBlockedWriter,
  walletState,
} from './support/db';
import { E2eService, stopAllServices } from './support/e2e-service';
import { scrapeMetrics, sumSamples } from './support/metrics';
import {
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  type WagerOperation,
  wagerEnvelope,
  wagerOperation,
} from './support/http';

/*
 * At-least-once delivery against the persistent inbox, through the real consumer
 * and the real database: duplicate sends, concurrent duplicates, a redelivery
 * after the visibility timeout and a reused message id with another body. Every
 * duplicate is acknowledged without a second effect and shows up in /metrics.
 */

const createdQueues: TestQueues[] = [];
let queues: TestQueues;
let service: E2eService;

async function newQueues(prefix: string, visibilityTimeoutSeconds = 5): Promise<TestQueues> {
  const created = await createTestQueues(prefix, {
    maxReceiveCount: 5,
    visibilityTimeoutSeconds,
    retryBaseSeconds: 1,
    retryMaxSeconds: 2,
  });
  createdQueues.push(created);
  return created;
}

beforeAll(async () => {
  queues = await newQueues('e2e-inbox');
  service = await E2eService.start({ name: 'inbox', queues, roles: ['api', 'consumer'] });
}, 60_000);

afterAll(async () => {
  await releaseAllLocks();
  await stopAllServices();
  await deleteTestQueues(...createdQueues);
}, 60_000);

interface ConsumerCounters {
  readonly inboxDuplicates: number;
  readonly duplicateMessages: number;
  readonly acks: number;
  readonly inboxConflicts: number;
}

async function counters(target: E2eService): Promise<ConsumerCounters> {
  const samples = await scrapeMetrics(target.url);
  return {
    inboxDuplicates: sumSamples(samples, 'wallet_duplicates_detected_total', { layer: 'inbox', channel: 'sqs' }),
    duplicateMessages: sumSamples(samples, 'wallet_sqs_messages_total', { result: 'duplicate' }),
    acks: sumSamples(samples, 'wallet_sqs_messages_total', { result: 'ack' }),
    inboxConflicts: sumSamples(samples, 'wallet_idempotency_conflicts_total', { type: 'inbox', channel: 'sqs' }),
  };
}

async function waitForCounters(
  target: E2eService,
  done: (current: ConsumerCounters) => boolean,
  description: string,
): Promise<ConsumerCounters> {
  let current = await counters(target);
  await waitForCondition(
    async () => {
      current = await counters(target);
      return done(current);
    },
    description,
    { timeoutMs: 20_000 },
  );
  return current;
}

async function waitUntilQueueEmpty(target: TestQueues): Promise<void> {
  await waitForCondition(
    async () => {
      const depth = await queueDepth(target.wagerQueue.url);
      return depth.visible + depth.inFlight + depth.delayed === 0;
    },
    'the wager queue to be empty',
    { timeoutMs: 20_000 },
  );
}

/** One BET of 10.00 on a 100.00 wallet: one transaction, one debit, two events, one inbox row. */
async function expectSingleEffect(walletId: string, operation: WagerOperation, messageId: string): Promise<void> {
  const rows = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
  expect(rows.map((row) => [row.kind, row.status, row.resultBalance])).toEqual([['BET', 'PROCESSED', '90.00']]);
  expect((await ledgerOf(walletId)).map((entry) => [entry.direction, entry.amount])).toEqual([
    ['CREDIT', '100.00'],
    ['DEBIT', '10.00'],
  ]);
  expect(await walletState(walletId)).toEqual({ balance: '90.00', version: 2 });
  expect(await inboxCount(messageId)).toBe(1);
  expect((await outboxCausedBy(messageId)).map((row) => row.eventType)).toEqual([
    'WagerTransactionProcessed',
    'WalletBalanceChanged',
  ]);
}

describe('inbox de-duplication and redelivery', () => {
  test('the same envelope sent twice with different deduplication ids has a single effect', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(operation);
    const before = await counters(service);

    const [first, second] = await Promise.all([queues.sendWagerMessage(envelope), queues.sendWagerMessage(envelope)]);
    expect(first.dedupId).not.toBe(second.dedupId);
    expect(first.sqsMessageId).not.toBe(second.sqsMessageId);

    const after = await waitForCounters(
      service,
      (current) => current.acks === before.acks + 1 && current.duplicateMessages === before.duplicateMessages + 1,
      'one acknowledged message and one duplicate',
    );
    expect(after.inboxDuplicates).toBe(before.inboxDuplicates + 1);
    await waitUntilQueueEmpty(queues);
    await expectSingleEffect(wallet.id, operation, messageIdOf(envelope));
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('two copies processed at the same time (different message groups) are serialized by the inbox key', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(operation);
    const before = await counters(service);
    const lock = await holdWalletRowLock(wallet.id);

    // Different groups: the consumer runs both copies concurrently.
    await Promise.all([
      queues.sendWagerMessage(envelope, { groupId: `copy-a-${randomUUID()}` }),
      queues.sendWagerMessage(envelope, { groupId: `copy-b-${randomUUID()}` }),
    ]);
    // One copy inserted the inbox row and waits for the wallet row; the other one
    // waits on that uncommitted inbox key.
    await waitForLockWaiters(service.instanceId, 2);
    await lock.release();

    await waitForCounters(
      service,
      (current) => current.acks === before.acks + 1 && current.duplicateMessages === before.duplicateMessages + 1,
      'one acknowledged message and one duplicate',
    );
    await waitUntilQueueEmpty(queues);
    await expectSingleEffect(wallet.id, operation, messageIdOf(envelope));
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('a message id reused with another body goes to the DLQ as a conflict and leaves the first effect untouched', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const original = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(original);
    const messageId = messageIdOf(envelope);
    await queues.sendWagerMessage(envelope);
    await waitForCondition(async () => (await inboxCount(messageId)) === 1, 'the original message to be consumed');
    const before = await counters(service);

    const impostor = wagerOperation(wallet, { kind: 'BET', amount: '20.00' });
    const sent = await queues.sendWagerMessage(wagerEnvelope(impostor, { messageId }));

    const [copy] = await drainQueue(queues.deadLetterQueue.url, { expected: 1, waitMs: 15_000 });
    expect(copy?.Body).toBe(sent.body);
    expect(copy === undefined ? undefined : messageAttribute(copy, 'failureReason')).toBe('CONFLICT');
    expect(copy === undefined ? undefined : messageAttribute(copy, 'failureCode')).toBe('INBOX_MESSAGE_CONFLICT');
    expect(copy === undefined ? undefined : messageAttribute(copy, 'originalMessageId')).toBe(sent.sqsMessageId);
    expect((await counters(service)).inboxConflicts).toBe(before.inboxConflicts + 1);

    expect(await transactionsByIdempotencyKey(PROVIDER_ID, impostor.idempotencyKey)).toEqual([]);
    await waitUntilQueueEmpty(queues);
    await expectSingleEffect(wallet.id, original, messageId);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('a redelivery after the visibility timeout of an already consumed message is acknowledged without effect', async () => {
    const redeliveryQueues = await newQueues('e2e-redelivery');
    const firstInstance = await E2eService.start({
      name: 'redelivery-1',
      queues: redeliveryQueues,
      roles: ['api', 'consumer'],
    });
    const wallet = await openWallet(firstInstance.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(operation);
    await redeliveryQueues.sendWagerMessage(envelope);
    await waitForCondition(async () => (await inboxCount(messageIdOf(envelope))) === 1, 'the first delivery');
    await waitUntilQueueEmpty(redeliveryQueues);
    await firstInstance.stop();

    // The message comes again; the instance that receives it dies before acknowledging.
    const resent = await redeliveryQueues.sendWagerMessage(envelope);
    const [taken] = await receiveAll(redeliveryQueues.wagerQueue.url, {
      expected: 1,
      visibilityTimeoutSeconds: 2,
      waitMs: 5_000,
    });
    const takenAt = Date.now();
    expect(taken?.MessageId).toBe(resent.sqsMessageId);
    expect(taken?.Attributes?.ApproximateReceiveCount).toBe('1');

    const secondInstance = await E2eService.start({
      name: 'redelivery-2',
      queues: redeliveryQueues,
      roles: ['api', 'consumer'],
    });
    const after = await waitForCounters(
      secondInstance,
      (current) => current.duplicateMessages === 1,
      'the redelivered message to be recognized as a duplicate',
    );
    // Invisible until its visibility timeout expired, then redelivered.
    expect(Date.now() - takenAt).toBeGreaterThanOrEqual(1_900);
    expect(after).toEqual({ inboxDuplicates: 1, duplicateMessages: 1, acks: 0, inboxConflicts: 0 });

    await waitUntilQueueEmpty(redeliveryQueues);
    await expectSingleEffect(wallet.id, operation, messageIdOf(envelope));
    await secondInstance.stop();
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('a visibility timeout that expires during a slow first delivery hands the message to another instance with a single effect', async () => {
    const takeoverQueues = await newQueues('e2e-takeover', 2);
    // Lock waits and the shutdown grace outlast the 2 s visibility timeout.
    const env = { DB_LOCK_TIMEOUT_MS: '15000', SHUTDOWN_GRACE_MS: '20000' };
    const startInstance = (name: string) =>
      E2eService.start({ name, queues: takeoverQueues, roles: ['api', 'consumer'], env });
    const slow = await startInstance('takeover-1');
    const wallet = await openWallet(slow.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(operation);
    const lock = await holdWalletRowLock(wallet.id);

    await takeoverQueues.sendWagerMessage(envelope);
    // First delivery: inbox row inserted, waiting for the wallet row.
    await waitForLockWaiters(slow.instanceId, 1);
    // The instance shuts down: it stops receiving but finishes the message it holds.
    const stopping = slow.stop();
    const other = await startInstance('takeover-2');
    // The visibility timeout expires: the other instance receives the same message and
    // its transaction waits on the inbox key the first delivery has not committed yet.
    await waitForBlockedWriter(other.instanceId, ['inbox_messages'], 15_000);
    await lock.release();
    await stopping;

    await waitForCounters(other, (current) => current.duplicateMessages === 1, 'the takeover to be a duplicate');
    await waitUntilQueueEmpty(takeoverQueues);
    await expectSingleEffect(wallet.id, operation, messageIdOf(envelope));
    await other.stop();
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
