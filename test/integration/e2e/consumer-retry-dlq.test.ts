import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Message } from '@aws-sdk/client-sqs';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import {
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  queueDepth,
  type SentMessage,
  type TestQueues,
} from '../../support/sqs';
import {
  holdWalletRowLock,
  inboxCount,
  ledgerOf,
  outboxCausedBy,
  releaseAllLocks,
  transactionsByExternalId,
  transactionsByIdempotencyKey,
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
 * Retry and dead-letter behaviour of the real consumer over the real use case and
 * database: transient failures (lock timeouts provoked by holding the wallet row)
 * are retried with growing visibility backoff, permanent ones are dead-lettered on
 * the first attempt with diagnostic attributes, and transient failures that outlast
 * the attempt limit end in the DLQ as RETRIES_EXHAUSTED. Nothing that failed leaves
 * an effect.
 */

const LOCK_TIMEOUT_MS = 300;
let retryQueues: TestQueues;
let exhaustQueues: TestQueues;
let retrying: E2eService;
let exhausting: E2eService;

beforeAll(async () => {
  [retryQueues, exhaustQueues] = await Promise.all([
    createTestQueues('e2e-retry', { maxReceiveCount: 5, retryBaseSeconds: 1, retryMaxSeconds: 2 }),
    createTestQueues('e2e-exhaust', { maxReceiveCount: 2, retryBaseSeconds: 1, retryMaxSeconds: 1 }),
  ]);
  const env = { DB_LOCK_TIMEOUT_MS: String(LOCK_TIMEOUT_MS) };
  [retrying, exhausting] = await Promise.all([
    E2eService.start({ name: 'retry', queues: retryQueues, roles: ['api', 'consumer'], env }),
    E2eService.start({ name: 'exhaust', queues: exhaustQueues, roles: ['api', 'consumer'], env }),
  ]);
}, 60_000);

afterAll(async () => {
  await releaseAllLocks();
  await stopAllServices();
  await deleteTestQueues(retryQueues, exhaustQueues);
}, 60_000);

async function waitUntilQueueEmpty(queues: TestQueues): Promise<void> {
  await waitForCondition(
    async () => {
      const depth = await queueDepth(queues.wagerQueue.url);
      return depth.visible + depth.inFlight + depth.delayed === 0;
    },
    'the wager queue to be empty',
    { timeoutMs: 20_000 },
  );
}

function attribute(message: Message | undefined, name: string): string | undefined {
  return message === undefined ? undefined : messageAttribute(message, name);
}

async function expectNoEffect(walletId: string, balance: string, operation: WagerOperation, messageId: string) {
  expect(await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey)).toEqual([]);
  expect(await inboxCount(messageId)).toBe(0);
  expect(await outboxCausedBy(messageId)).toEqual([]);
  expect((await walletState(walletId))?.balance).toBe(balance);
}

describe('consumer retries and dead-lettering', () => {
  test('a transient lock timeout is retried with growing visibility backoff and applied once after the lock is released', async () => {
    const wallet = await openWallet(retrying.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '25.00' });
    const envelope = wagerEnvelope(operation);
    const lockTimeouts = () => retrying.metric('wallet_lock_conflicts_total', { reason: 'lock_timeout' });
    const consumerRetries = () =>
      retrying.metric('wallet_retries_total', { component: 'consumer', reason: 'LOCK_TIMEOUT' });
    const retriesBefore = await consumerRetries();
    const acksBefore = await retrying.metric('wallet_sqs_messages_total', { result: 'ack' });
    const timeoutsBefore = await lockTimeouts();
    const lock = await holdWalletRowLock(wallet.id);

    await retryQueues.sendWagerMessage(envelope);
    // Moment of each failed attempt (lock wait of LOCK_TIMEOUT_MS, then retry delay 1 s, 2 s).
    const failedAt: number[] = [];
    await waitForCondition(
      async () => {
        const failures = (await lockTimeouts()) - timeoutsBefore;
        while (failedAt.length < failures) failedAt.push(performance.now());
        return failures >= 3;
      },
      'three failed attempts',
      { timeoutMs: 20_000, intervalMs: 10 },
    );
    await lock.release();

    const [first = 0, second = 0, third = 0] = failedAt;
    expect(second - first).toBeGreaterThanOrEqual(1_000 + LOCK_TIMEOUT_MS - 100);
    expect(third - second).toBeGreaterThanOrEqual(2_000 + LOCK_TIMEOUT_MS - 100);
    // Nothing was committed by the failed attempts.
    await expectNoEffect(wallet.id, '100.00', operation, messageIdOf(envelope));

    await waitForCondition(
      async () => (await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey)).length === 1,
      'the retried message to be applied',
      { timeoutMs: 20_000 },
    );
    await waitUntilQueueEmpty(retryQueues);
    const [applied] = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
    expect(applied).toMatchObject({ status: 'PROCESSED', resultBalance: '75.00' });
    expect((await ledgerOf(wallet.id)).map((entry) => entry.direction)).toEqual(['CREDIT', 'DEBIT']);
    expect(await inboxCount(messageIdOf(envelope))).toBe(1);
    expect(await consumerRetries()).toBe(retriesBefore + 3);
    expect(await retrying.metric('wallet_sqs_messages_total', { result: 'ack' })).toBe(acksBefore + 1);
    expect(await queueDepth(retryQueues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('permanent failures are dead-lettered on the first attempt with diagnostic attributes and no effect', async () => {
    const wallet = await openWallet(retrying.url, '100.00');
    const accepted = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    expect((await submitWager(retrying.url, accepted)).status).toBe(200);
    const dlqBefore = await retrying.metric('wallet_sqs_messages_total', { result: 'dlq' });
    const retriesBefore = await retrying.metric('wallet_retries_total', { component: 'consumer' });

    const unknownWallet = wagerOperation({ id: randomUUID(), playerId: randomUUID() }, { kind: 'BET', amount: '5.00' });
    const keyConflict: WagerOperation = {
      ...accepted,
      body: { ...accepted.body, money: { amount: '15.00', currency: 'BRL' } },
    };
    const externalIdConflict: WagerOperation = { ...accepted, idempotencyKey: `${accepted.idempotencyKey}:other` };
    const opening = wagerOperation(wallet, { kind: 'OPENING', amount: '5.00' });
    const refundWithoutReference = wagerOperation(wallet, { kind: 'REFUND', amount: '5.00' });
    const envelopes = {
      unknownWallet: wagerEnvelope(unknownWallet),
      keyConflict: wagerEnvelope(keyConflict),
      externalIdConflict: wagerEnvelope(externalIdConflict),
      opening: wagerEnvelope(opening),
      refundWithoutReference: wagerEnvelope(refundWithoutReference),
    };
    const expected: Record<string, readonly [reason: string, code: string]> = {
      unknownWallet: ['WALLET_NOT_FOUND', 'WALLET_NOT_FOUND'],
      keyConflict: ['CONFLICT', 'IDEMPOTENCY_KEY_CONFLICT'],
      externalIdConflict: ['CONFLICT', 'EXTERNAL_TRANSACTION_CONFLICT'],
      opening: ['INVALID_MESSAGE', 'VALIDATION_ERROR'],
      refundWithoutReference: ['INVALID_TRANSACTION', 'REFERENCE_REQUIRED'],
      malformedBody: ['INVALID_JSON', 'INVALID_JSON'],
    };

    // Each in its own message group, so they are all handled concurrently.
    const sent: Record<string, SentMessage> = {};
    await Promise.all([
      ...Object.entries(envelopes).map(async ([name, envelope]) => {
        sent[name] = await retryQueues.sendWagerMessage(envelope, { groupId: `${name}-${randomUUID()}` });
      }),
      (async () => {
        sent['malformedBody'] = await retryQueues.sendWagerMessage('{"messageId": "truncated', {
          groupId: `malformed-${randomUUID()}`,
        });
      })(),
    ]);

    // The sampled DLQ gauge sees them before anyone reads the dead-letter queue.
    const dlqDepth = () => retrying.metric('wallet_sqs_dlq_messages', { queue: retryQueues.deadLetterQueue.name });
    await waitForCondition(
      async () => (await dlqDepth()) === 6,
      'the DLQ depth gauge to report the six messages',
      { timeoutMs: 15_000, intervalMs: 50 },
    );
    const copies = await drainQueue(retryQueues.deadLetterQueue.url, { expected: 6, waitMs: 15_000 });
    expect(copies).toHaveLength(6);
    const copyOf = (name: string) =>
      copies.find((message) => attribute(message, 'originalMessageId') === sent[name]?.sqsMessageId);
    for (const [name, [reason, code]] of Object.entries(expected)) {
      const original = sent[name];
      const copy = copyOf(name);
      expect({ name, reason: attribute(copy, 'failureReason'), code: attribute(copy, 'failureCode') }).toEqual({
        name,
        reason,
        code,
      });
      expect(copy?.Body).toBe(original?.body);
      expect(copy?.Attributes?.MessageGroupId).toBe(original?.groupId);
      expect(attribute(copy, 'receiveCount')).toBe('1');
      expect(attribute(copy, 'sourceQueue')).toBe(retryQueues.wagerQueue.name);
      expect(Number.isNaN(Date.parse(attribute(copy, 'failedAt') ?? ''))).toBe(false);
      expect((attribute(copy, 'failureDetail') ?? '').length).toBeGreaterThan(0);
    }
    expect(attribute(copyOf('opening'), 'failureDetail')).toContain('data.kind');

    await waitUntilQueueEmpty(retryQueues);
    expect(await retrying.metric('wallet_sqs_messages_total', { result: 'dlq' })).toBe(dlqBefore + 6);
    expect(await retrying.metric('wallet_retries_total', { component: 'consumer' })).toBe(retriesBefore);

    // No effect: the only transaction is the one accepted over HTTP.
    for (const envelope of Object.values(envelopes)) expect(await inboxCount(messageIdOf(envelope))).toBe(0);
    expect(await transactionsByIdempotencyKey(PROVIDER_ID, unknownWallet.idempotencyKey)).toEqual([]);
    expect(await transactionsByIdempotencyKey(PROVIDER_ID, opening.idempotencyKey)).toEqual([]);
    expect(await transactionsByIdempotencyKey(PROVIDER_ID, refundWithoutReference.idempotencyKey)).toEqual([]);
    expect(await transactionsByIdempotencyKey(PROVIDER_ID, externalIdConflict.idempotencyKey)).toEqual([]);
    const stored = await transactionsByExternalId(PROVIDER_ID, accepted.externalTransactionId);
    expect(stored.map((row) => [row.idempotencyKey, row.amount, row.status])).toEqual([
      [accepted.idempotencyKey, '10.00', 'PROCESSED'],
    ]);
    expect(await walletState(wallet.id)).toEqual({ balance: '90.00', version: 2 });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('transient failures that outlast the attempt limit are dead-lettered as RETRIES_EXHAUSTED without effect', async () => {
    const wallet = await openWallet(exhausting.url, '100.00');
    const operation = wagerOperation(wallet, { kind: 'BET', amount: '25.00' });
    const envelope = wagerEnvelope(operation);
    const lockTimeouts = () => exhausting.metric('wallet_lock_conflicts_total', { reason: 'lock_timeout' });
    const timeoutsBefore = await lockTimeouts();
    const retriesBefore = await exhausting.metric('wallet_sqs_messages_total', { result: 'retry' });
    const dlqBefore = await exhausting.metric('wallet_sqs_messages_total', { result: 'dlq' });
    const lock = await holdWalletRowLock(wallet.id);

    const sent = await exhaustQueues.sendWagerMessage(envelope);
    const [copy] = await drainQueue(exhaustQueues.deadLetterQueue.url, { expected: 1, waitMs: 15_000 });
    await lock.release();

    expect(copy?.Body).toBe(sent.body);
    expect(attribute(copy, 'failureReason')).toBe('RETRIES_EXHAUSTED');
    expect(attribute(copy, 'failureCode')).toBe('LOCK_TIMEOUT');
    expect(attribute(copy, 'receiveCount')).toBe('2');
    expect(attribute(copy, 'originalMessageId')).toBe(sent.sqsMessageId);
    // Moved by the consumer at its attempt limit, not by the queue redrive policy.
    expect(copy?.Attributes?.DeadLetterQueueSourceArn).toBeUndefined();

    await waitUntilQueueEmpty(exhaustQueues);
    expect(await lockTimeouts()).toBe(timeoutsBefore + 2);
    expect(await exhausting.metric('wallet_sqs_messages_total', { result: 'retry' })).toBe(retriesBefore + 1);
    expect(await exhausting.metric('wallet_sqs_messages_total', { result: 'dlq' })).toBe(dlqBefore + 1);
    await expectNoEffect(wallet.id, '100.00', operation, messageIdOf(envelope));
    expect(await ledgerOf(wallet.id)).toHaveLength(1);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
