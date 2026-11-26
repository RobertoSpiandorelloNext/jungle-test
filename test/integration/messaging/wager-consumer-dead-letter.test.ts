import { afterAll, describe, expect, test } from 'bun:test';
import { type Message } from '@aws-sdk/client-sqs';
import {
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  PermanentInfrastructureError,
  WalletNotFoundError,
} from '../../../src/application/errors';
import { InvalidWagerTransactionError } from '../../../src/domain/wagering/wager-transaction';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  queueDepth,
  type SentMessage,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';
import { type ConsumerHarness, createConsumer, processedResult, StubSubmitter, waitUntil } from './fixtures';

const createdQueues: TestQueues[] = [];
const harnesses: ConsumerHarness[] = [];

async function newQueues(prefix: string): Promise<TestQueues> {
  const queues = await createTestQueues(`dlq-${prefix}`);
  createdQueues.push(queues);
  return queues;
}

async function expectEmpty(queues: TestQueues): Promise<void> {
  await waitUntil(async () => {
    const depth = await queueDepth(queues.wagerQueue.url);
    return depth.visible === 0 && depth.inFlight === 0;
  }, 'the wager queue to be empty');
}

function deadLetterFor(deadLetters: readonly Message[], original: SentMessage): Message {
  const copy = deadLetters.find((message) => messageAttribute(message, 'originalMessageId') === original.sqsMessageId);
  if (copy === undefined) throw new Error(`no dead-letter copy of ${original.sqsMessageId}`);
  return copy;
}

function expectDeadLetterCopy(
  copy: Message,
  original: SentMessage,
  queues: TestQueues,
  expected: { readonly failureReason: string; readonly failureCode: string },
): void {
  expect(copy.Body).toBe(original.body);
  expect(copy.Attributes?.MessageGroupId).toBe(original.groupId);
  expect(copy.Attributes?.MessageDeduplicationId).toBe(original.sqsMessageId);
  expect(messageAttribute(copy, 'failureReason')).toBe(expected.failureReason);
  expect(messageAttribute(copy, 'failureCode')).toBe(expected.failureCode);
  expect(messageAttribute(copy, 'receiveCount')).toBe('1');
  expect(messageAttribute(copy, 'sourceQueue')).toBe(queues.wagerQueue.name);
  const failedAt = messageAttribute(copy, 'failedAt') ?? '';
  expect(new Date(failedAt).toISOString()).toBe(failedAt);
}

afterAll(async () => {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await deleteTestQueues(...createdQueues);
}, 30_000);

describe('WagerTransactionConsumer dead-letter handling', () => {
  test('moves messages that violate the contract to the DLQ without calling the use case', async () => {
    const queues = await newQueues('invalid');
    const submitter = new StubSubmitter();
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);

    const notJson = await queues.sendWagerMessage('{"messageId": "msg-1", "type": ', { groupId: 'group-a' });
    const wrongType = await queues.sendWagerMessage({
      ...buildWagerEnvelope({ data: wagerMessageData() }),
      type: 'WagerTransactionCancelled',
    });
    const badMoney = await queues.sendWagerMessage(
      buildWagerEnvelope({ data: wagerMessageData({ money: { amount: '10.5', currency: 'BRL' } }) }),
    );
    const unknownField = await queues.sendWagerMessage(
      buildWagerEnvelope({ data: { ...wagerMessageData(), bonus: 'yes' } }),
    );
    const openingKind = await queues.sendWagerMessage(
      buildWagerEnvelope({ data: wagerMessageData({ kind: 'OPENING' }) }),
    );

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('dlq') === 5, 'five messages to be dead-lettered');
    await expectEmpty(queues);
    const deadLetters = await drainQueue(queues.deadLetterQueue.url, { expected: 5, waitMs: 3_000 });

    expect(submitter.calls).toHaveLength(0);
    expect(deadLetters).toHaveLength(5);
    expectDeadLetterCopy(deadLetterFor(deadLetters, notJson), notJson, queues, {
      failureReason: 'INVALID_JSON',
      failureCode: 'INVALID_JSON',
    });
    for (const invalid of [wrongType, badMoney, unknownField, openingKind]) {
      expectDeadLetterCopy(deadLetterFor(deadLetters, invalid), invalid, queues, {
        failureReason: 'INVALID_MESSAGE',
        failureCode: 'VALIDATION_ERROR',
      });
    }
    expect(messageAttribute(deadLetterFor(deadLetters, badMoney), 'failureDetail')).toContain('data.money');
    expect(messageAttribute(deadLetterFor(deadLetters, unknownField), 'failureDetail')).toContain('bonus');
    // The detail names fields and rules, never the submitted values.
    expect(messageAttribute(deadLetterFor(deadLetters, badMoney), 'failureDetail')).not.toContain('10.5');
  }, 30_000);

  test('moves messages failing with permanent errors to the DLQ after a single attempt', async () => {
    const queues = await newQueues('permanent');
    const failures: Record<string, () => Error> = {
      'tx-idempotency': () => new IdempotencyConflictError('provider-a:tx-idempotency', 'tx-existing'),
      'tx-external': () => new ExternalTransactionConflictError('provider-a', 'tx-external', 'tx-existing'),
      'tx-inbox': () => new InboxConflictError('msg-reused'),
      'tx-wallet': () => new WalletNotFoundError('0192f291-27dd-7d3f-8071-5f8685deef37'),
      'tx-validation': () => new InvalidWagerTransactionError('REFERENCE_REQUIRED', 'REFUND requires a reference'),
      'tx-infrastructure': () => new PermanentInfrastructureError('payload cannot be stored'),
    };
    const submitter = new StubSubmitter(async (command) => {
      const failure = failures[command.externalTransactionId];
      if (failure !== undefined) throw failure();
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);

    const sent = new Map<string, SentMessage>();
    for (const externalTransactionId of Object.keys(failures)) {
      const envelope = buildWagerEnvelope({ data: wagerMessageData({ externalTransactionId }) });
      sent.set(externalTransactionId, await queues.sendWagerMessage(envelope));
    }

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('dlq') === 6, 'six messages to be dead-lettered');
    await expectEmpty(queues);
    const deadLetters = await drainQueue(queues.deadLetterQueue.url, { expected: 6, waitMs: 3_000 });

    expect(deadLetters).toHaveLength(6);
    expect(submitter.calls).toHaveLength(6);
    expect(harness.metrics.count('retry')).toBe(0);
    const expectations: Record<string, { failureReason: string; failureCode: string }> = {
      'tx-idempotency': { failureReason: 'CONFLICT', failureCode: 'IDEMPOTENCY_KEY_CONFLICT' },
      'tx-external': { failureReason: 'CONFLICT', failureCode: 'EXTERNAL_TRANSACTION_CONFLICT' },
      'tx-inbox': { failureReason: 'CONFLICT', failureCode: 'INBOX_MESSAGE_CONFLICT' },
      'tx-wallet': { failureReason: 'WALLET_NOT_FOUND', failureCode: 'WALLET_NOT_FOUND' },
      'tx-validation': { failureReason: 'INVALID_TRANSACTION', failureCode: 'REFERENCE_REQUIRED' },
      'tx-infrastructure': { failureReason: 'PERMANENT_FAILURE', failureCode: 'PERMANENT_INFRASTRUCTURE_ERROR' },
    };
    for (const [externalTransactionId, expected] of Object.entries(expectations)) {
      const original = sent.get(externalTransactionId);
      if (original === undefined) throw new Error(`message ${externalTransactionId} was not sent`);
      expectDeadLetterCopy(deadLetterFor(deadLetters, original), original, queues, expected);
    }
  }, 30_000);

  test('keeps processing a message group after one of its messages was dead-lettered', async () => {
    const queues = await newQueues('group');
    const submitter = new StubSubmitter(async (command) => {
      if (command.externalTransactionId === 'tx-first') {
        throw new IdempotencyConflictError('provider-a:tx-first', 'tx-existing');
      }
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    const walletId = '0192f291-27dd-7d3f-8071-5f8685deef37';
    for (const externalTransactionId of ['tx-first', 'tx-second']) {
      const data = wagerMessageData({ externalTransactionId, walletId });
      await queues.sendWagerMessage(buildWagerEnvelope({ data }));
    }

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 1, 'the second message to be acknowledged');
    await expectEmpty(queues);

    expect(submitter.calls.map((call) => call.command.externalTransactionId)).toEqual(['tx-first', 'tx-second']);
    expect(harness.metrics.sqsResults).toEqual(['dlq', 'ack']);
  }, 30_000);
});
