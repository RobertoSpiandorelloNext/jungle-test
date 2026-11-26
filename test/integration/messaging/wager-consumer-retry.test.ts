import { afterAll, describe, expect, test } from 'bun:test';
import { TransientInfrastructureError } from '../../../src/application/errors';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  queueDepth,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';
import { type ConsumerHarness, createConsumer, processedResult, StubSubmitter, waitUntil } from './fixtures';

const createdQueues: TestQueues[] = [];
const harnesses: ConsumerHarness[] = [];

/** maxReceiveCount 3, retry backoff 1 s then 2 s (cap). */
async function newQueues(prefix: string): Promise<TestQueues> {
  const queues = await createTestQueues(`retry-${prefix}`, {
    maxReceiveCount: 3,
    visibilityTimeoutSeconds: 5,
    retryBaseSeconds: 1,
    retryMaxSeconds: 2,
  });
  createdQueues.push(queues);
  return queues;
}

function gapMs(previousFinishedAt: number | undefined, nextStartedAt: number | undefined): number {
  return (nextStartedAt ?? 0) - (previousFinishedAt ?? Number.POSITIVE_INFINITY);
}

afterAll(async () => {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await deleteTestQueues(...createdQueues);
}, 30_000);

describe('WagerTransactionConsumer retries', () => {
  test('retries transient failures with growing backoff and dead-letters them at the attempt limit', async () => {
    const queues = await newQueues('exhausted');
    const submitter = new StubSubmitter(async () => {
      throw new TransientInfrastructureError('LOCK_TIMEOUT', 'lock timeout on wallet row');
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    const original = await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('dlq') === 1, 'the message to reach the DLQ', 20_000);

    expect(submitter.calls.map((call) => call.attempt)).toEqual([1, 2, 3]);
    const [first, second, third] = submitter.calls;
    // Redelivered only after the visibility backoff (1 s, then 2 s), never earlier.
    expect(gapMs(first?.finishedAt, second?.startedAt)).toBeGreaterThanOrEqual(900);
    expect(gapMs(second?.finishedAt, third?.startedAt)).toBeGreaterThanOrEqual(1_900);

    const retries = harness.logger.withMessage('transient failure; message will be retried');
    expect(retries.map((entry) => [entry.fields['receiveCount'], entry.fields['retryInSeconds']])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(harness.metrics.sqsResults).toEqual(['retry', 'retry', 'dlq']);
    expect(harness.metrics.retries).toEqual([
      { component: 'consumer', reason: 'LOCK_TIMEOUT' },
      { component: 'consumer', reason: 'LOCK_TIMEOUT' },
    ]);

    const [copy] = await drainQueue(queues.deadLetterQueue.url, { expected: 1, waitMs: 3_000 });
    expect(copy?.Body).toBe(original.body);
    expect(copy === undefined ? undefined : messageAttribute(copy, 'failureReason')).toBe('RETRIES_EXHAUSTED');
    expect(copy === undefined ? undefined : messageAttribute(copy, 'failureCode')).toBe('LOCK_TIMEOUT');
    expect(copy === undefined ? undefined : messageAttribute(copy, 'receiveCount')).toBe('3');
    const depth = await queueDepth(queues.wagerQueue.url);
    expect(depth.visible + depth.inFlight).toBe(0);
  }, 30_000);

  test('treats unexpected errors as transient and acknowledges the message once a retry succeeds', async () => {
    const queues = await newQueues('recovered');
    const submitter = new StubSubmitter(async (command, attempt) => {
      if (attempt === 1) throw new Error('connection reset by peer');
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 1, 'the retried message to be acknowledged');

    expect(submitter.calls.map((call) => call.attempt)).toEqual([1, 2]);
    expect(harness.metrics.sqsResults).toEqual(['retry', 'ack']);
    expect(harness.metrics.retries).toEqual([{ component: 'consumer', reason: 'UNEXPECTED_ERROR' }]);
  }, 30_000);

  test('keeps a message whose DLQ copy cannot be written, leaving the redrive policy as the backstop', async () => {
    const queues = await newQueues('backstop');
    const submitter = new StubSubmitter(async () => {
      throw new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection refused');
    });
    const harness = createConsumer(queues, submitter, {
      deadLetterQueueName: `${queues.deadLetterQueue.name}-missing`,
    });
    harnesses.push(harness);
    const original = await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    // Third receive: attempt limit reached, but the (misconfigured) DLQ does not
    // exist, so the message stays; on the fourth receive SQS redrives it.
    const [redriven] = await drainQueue(queues.deadLetterQueue.url, { expected: 1, waitMs: 15_000 });
    expect(redriven?.Body).toBe(original.body);
    expect(redriven?.Attributes?.DeadLetterQueueSourceArn).toBe(queues.wagerQueue.arn);
    expect(redriven === undefined ? 'missing' : messageAttribute(redriven, 'failureReason')).toBeUndefined();
    expect(submitter.calls.map((call) => call.attempt)).toEqual([1, 2, 3]);
    expect(harness.logger.withMessage('could not move the message to the dead-letter queue')).toHaveLength(1);
    expect(harness.metrics.retries.at(-1)).toEqual({ component: 'consumer', reason: 'DEAD_LETTER_QUEUE_UNAVAILABLE' });
  }, 40_000);

  test('pauses receiving during a database outage so queued messages keep their attempts', async () => {
    const queues = await newQueues('outage');
    let databaseUp = false;
    const submitter = new StubSubmitter(async (command) => {
      if (!databaseUp) throw new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection refused');
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter, { retryBaseSeconds: 3, retryMaxSeconds: 5 });
    harnesses.push(harness);
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData({ externalTransactionId: 'first' }) }));

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('retry') === 1, 'the failure during the outage');
    const failedAt = submitter.calls[0]?.finishedAt ?? Number.POSITIVE_INFINITY;
    databaseUp = true;
    // Sent after any poll that was already open ended (1 s wait time): only the
    // 3 s pause can keep it from being received right away.
    await Bun.sleep(1_500);
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData({ externalTransactionId: 'second' }) }));
    await waitUntil(() => harness.metrics.count('ack') === 2, 'both messages to be acknowledged');

    const second = submitter.callsFor('second')[0];
    expect((second?.startedAt ?? 0) - failedAt).toBeGreaterThanOrEqual(2_900);
    expect(second?.attempt).toBe(1);
    expect(harness.logger.withMessage('dependency unavailable; receiving paused')).toHaveLength(1);
  }, 30_000);

  test('backs off when receiving fails and stops promptly while backing off', async () => {
    const queues = await newQueues('receive');
    const submitter = new StubSubmitter();
    const harness = createConsumer(queues, submitter, { queueName: `${queues.wagerQueue.name}-missing` });
    harnesses.push(harness);

    harness.consumer.start();
    await waitUntil(
      () => harness.logger.withMessage('receiving from SQS failed').length >= 2,
      'two failed receives to be logged',
    );
    const failures = harness.logger.withMessage('receiving from SQS failed').slice(0, 2);
    expect(failures.map((entry) => [entry.fields['consecutiveFailures'], entry.fields['retryInMs']])).toEqual([
      [1, 500],
      [2, 1_000],
    ]);
    expect(harness.metrics.retries[0]).toEqual({ component: 'consumer', reason: 'RECEIVE_FAILED' });

    const stoppedAt = performance.now();
    await harness.consumer.stop();
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    expect(submitter.calls).toHaveLength(0);
  }, 30_000);
});
