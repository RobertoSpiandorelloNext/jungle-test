import { afterAll, describe, expect, test } from 'bun:test';
import { Money } from '../../../src/domain/money/money';
import { WAGER_CONSUMER_NAME } from '../../../src/interfaces/messaging/wager-message-parser';
import { canonicalHash } from '../../../src/shared/canonical-json';
import { currentLogContext, type LogContext } from '../../../src/shared/log-context';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  queueDepth,
  type TestQueueOptions,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';
import { type ConsumerHarness, createConsumer, processedResult, StubSubmitter, waitUntil } from './fixtures';

const createdQueues: TestQueues[] = [];
const harnesses: ConsumerHarness[] = [];

async function newQueues(prefix: string, options?: TestQueueOptions): Promise<TestQueues> {
  const queues = await createTestQueues(`ack-${prefix}`, options);
  createdQueues.push(queues);
  return queues;
}

function track(harness: ConsumerHarness): ConsumerHarness {
  harnesses.push(harness);
  return harness;
}

async function expectEmpty(queues: TestQueues): Promise<void> {
  await waitUntil(async () => {
    const depth = await queueDepth(queues.wagerQueue.url);
    return depth.visible === 0 && depth.inFlight === 0;
  }, 'the wager queue to be empty');
}

function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error('expected exactly one item');
  return item;
}

afterAll(async () => {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await deleteTestQueues(...createdQueues);
}, 30_000);

describe('WagerTransactionConsumer acknowledgements', () => {
  test('maps the envelope to the shared submit command and deletes the message after the use case', async () => {
    const queues = await newQueues('map');
    const contexts: Array<Readonly<LogContext> | undefined> = [];
    const submitter = new StubSubmitter(async (command) => {
      contexts.push(currentLogContext());
      return processedResult(command);
    });
    const harness = track(createConsumer(queues, submitter));
    const data = wagerMessageData({
      kind: 'WIN',
      referenceExternalTransactionId: 'tx-bet-1',
      money: { amount: '12.34', currency: 'BRL' },
    });
    const envelope = buildWagerEnvelope({ data, correlationId: 'corr-123' });
    await queues.sendWagerMessage(envelope);

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 1, 'the message to be acknowledged');
    await expectEmpty(queues);

    const { command } = only(submitter.calls);
    expect(command).toMatchObject({
      providerId: data['providerId'],
      externalTransactionId: data['externalTransactionId'],
      idempotencyKey: data['idempotencyKey'],
      playerId: data['playerId'],
      walletId: data['walletId'],
      roundId: data['roundId'],
      gameId: data['gameId'],
      kind: 'WIN',
      referenceExternalTransactionId: 'tx-bet-1',
      channel: 'sqs',
      correlationId: 'corr-123',
      causationId: envelope['messageId'],
      inbox: {
        consumerName: WAGER_CONSUMER_NAME,
        messageId: envelope['messageId'],
        payloadHash: canonicalHash({ type: envelope['type'], data: envelope['data'] }),
      },
    });
    expect(command.money).toBeInstanceOf(Money);
    expect(command.money.toJSON()).toEqual({ amount: '12.34', currency: 'BRL' });
    expect(harness.faults.hits).toEqual(['consumer:crash-after-commit']);
    expect(contexts).toEqual([
      {
        messageId: envelope['messageId'] as string,
        correlationId: 'corr-123',
        providerId: data['providerId'] as string,
        walletId: data['walletId'] as string,
      },
    ]);
  }, 30_000);

  test('acknowledges business rejections and falls back to the message id as correlation id', async () => {
    const queues = await newQueues('rejected');
    const submitter = new StubSubmitter(async (command) => processedResult(command, 'rejected'));
    const harness = track(createConsumer(queues, submitter));
    const envelope = buildWagerEnvelope({ data: wagerMessageData() });
    await queues.sendWagerMessage(envelope);

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 1, 'the rejected transaction to be acknowledged');
    await expectEmpty(queues);

    const { command } = only(submitter.calls);
    expect(command.correlationId).toBe(envelope['messageId'] as string);
    expect(command.causationId).toBe(envelope['messageId'] as string);
    expect(harness.metrics.count('dlq')).toBe(0);
    expect(harness.metrics.count('retry')).toBe(0);
  }, 30_000);

  test('acknowledges deliveries the inbox reports as duplicates', async () => {
    const queues = await newQueues('duplicate');
    const submitter = new StubSubmitter(async () => ({ type: 'duplicate-message', transaction: null }));
    const harness = track(createConsumer(queues, submitter));
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('duplicate') === 1, 'the duplicate to be acknowledged');
    await expectEmpty(queues);
    expect(harness.metrics.count('ack')).toBe(0);
    expect(harness.faults.hits).toEqual(['consumer:crash-after-commit']);
  }, 30_000);

  test('treats a stale receipt handle as settled when the message was redelivered meanwhile', async () => {
    // Processing outlives the 1 s visibility timeout: the message is redelivered while
    // the first attempt still runs, so the first DeleteMessage uses a stale handle.
    const queues = await newQueues('stale', { visibilityTimeoutSeconds: 1 });
    const submitter = new StubSubmitter(async (command, attempt) => {
      if (attempt === 1) {
        // Long enough for the redelivery (~1 s), short enough for the second attempt
        // to settle before its own visibility timeout expires (~2 s).
        await Bun.sleep(1_500);
        return processedResult(command);
      }
      return { type: 'duplicate-message', transaction: null };
    });
    const harness = track(createConsumer(queues, submitter));
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('duplicate') === 1, 'the redelivery to be acknowledged');
    await expectEmpty(queues);

    expect(submitter.calls.map((call) => call.attempt)).toEqual([1, 2]);
    // Same group: the redelivery waited for the first attempt instead of running beside it.
    const [first, second] = submitter.calls;
    expect(second?.startedAt ?? 0).toBeGreaterThanOrEqual(first?.finishedAt ?? Number.POSITIVE_INFINITY);
    expect(harness.logger.withMessage('receipt handle is stale')).toHaveLength(1);
    expect(harness.metrics.count('ack')).toBe(1);
  }, 30_000);
});
