import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  queueDepth,
  receiveAll,
  type TestQueueOptions,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';
import { type ConsumerHarness, createConsumer, deferred, processedResult, StubSubmitter, waitUntil } from './fixtures';

const createdQueues: TestQueues[] = [];
const harnesses: ConsumerHarness[] = [];

async function newQueues(prefix: string, options?: TestQueueOptions): Promise<TestQueues> {
  const queues = await createTestQueues(`stop-${prefix}`, options);
  createdQueues.push(queues);
  return queues;
}

afterAll(async () => {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await deleteTestQueues(...createdQueues);
}, 30_000);

describe('WagerTransactionConsumer graceful shutdown', () => {
  test('finishes the in-flight message and hands back the received messages that did not start', async () => {
    // A 3 s long poll is open when stop() aborts it. The broker may keep serving the
    // abandoned request until its wait time ends and hand it any message that becomes
    // visible meanwhile; the released messages must not be swallowed that way.
    const queues = await newQueues('drain', { visibilityTimeoutSeconds: 30, waitTimeSeconds: 3 });
    const gate = deferred<void>();
    const submitter = new StubSubmitter(async (command) => {
      if (command.externalTransactionId === 'first') await gate.promise;
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    const polls = spyOn(harness.clients.consumer, 'send');
    const walletId = randomUUID();
    for (const externalTransactionId of ['first', 'second', 'third']) {
      const data = wagerMessageData({ walletId, externalTransactionId });
      await queues.sendWagerMessage(buildWagerEnvelope({ data }));
    }

    harness.consumer.start();
    await waitUntil(() => submitter.calls.length === 1, 'the first message to start');
    await waitUntil(() => polls.mock.calls.length >= 2, 'the next long poll to be sent');
    // Let the request reach the broker (signing and connecting take a few ms).
    await Bun.sleep(300);
    let stopped = false;
    const stoppedAt = performance.now();
    const stopping = harness.consumer.stop().then(() => {
      stopped = true;
    });
    // stop() waits for the running message.
    await Bun.sleep(200);
    expect(stopped).toBe(false);
    // The running message completes (its group is free again) while the aborted
    // poll could still take whatever becomes visible.
    gate.resolve();
    await stopping;
    polls.mockRestore();
    // Bounded by the rest of the aborted poll's wait time, far below the grace period.
    expect(performance.now() - stoppedAt).toBeLessThan(queues.sqs.waitTimeSeconds * 1_000 + 1_500);

    expect(submitter.calls.map((call) => call.command.externalTransactionId)).toEqual(['first']);
    expect(harness.metrics.count('ack')).toBe(1);
    expect(harness.metrics.count('released')).toBe(2);
    // Handed back for real: no request of the stopped consumer can take them any more
    // (an abandoned poll would within ~100 ms), although their 30 s visibility
    // timeout is far from expiring...
    await Bun.sleep(1_000);
    expect(await queueDepth(queues.wagerQueue.url)).toEqual({ visible: 2, inFlight: 0, delayed: 0 });
    // ...and the next consumer gets them in order.
    const redelivered = await receiveAll(queues.wagerQueue.url, { expected: 2, waitMs: 3_000 });
    expect(redelivered.map((message) => JSON.parse(message.Body ?? '{}').data?.externalTransactionId)).toEqual([
      'second',
      'third',
    ]);
    expect(redelivered.map((message) => message.Attributes?.ApproximateReceiveCount)).toEqual(['2', '2']);
  }, 30_000);

  test('hands back the unstarted messages at once when no long poll was open', async () => {
    // One group slot: while the first message runs, the consumer does not poll.
    const queues = await newQueues('no-poll', { visibilityTimeoutSeconds: 30, waitTimeSeconds: 5 });
    const gate = deferred<void>();
    const submitter = new StubSubmitter(async (command) => {
      if (command.externalTransactionId === 'first') await gate.promise;
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter, { concurrency: 1 });
    harnesses.push(harness);
    const polls = spyOn(harness.clients.consumer, 'send');
    const walletId = randomUUID();
    for (const externalTransactionId of ['first', 'second', 'third']) {
      const data = wagerMessageData({ walletId, externalTransactionId });
      await queues.sendWagerMessage(buildWagerEnvelope({ data }));
    }

    harness.consumer.start();
    await waitUntil(() => submitter.calls.length === 1, 'the first message to start');
    const stopping = harness.consumer.stop();
    // Released while the first message still runs (they stay blocked behind it).
    await waitUntil(() => harness.metrics.count('released') === 2, 'the unstarted messages to be handed back', 2_000);
    expect(polls.mock.calls).toHaveLength(1);
    polls.mockRestore();
    gate.resolve();
    await stopping;

    expect(harness.metrics.count('ack')).toBe(1);
    expect(await queueDepth(queues.wagerQueue.url)).toEqual({ visible: 2, inFlight: 0, delayed: 0 });
  }, 30_000);

  test('resolves after the grace period when a message is still running', async () => {
    const queues = await newQueues('grace');
    const gate = deferred<void>();
    const submitter = new StubSubmitter(async (command) => {
      await gate.promise;
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter, { shutdownGraceMs: 500 });
    harnesses.push(harness);
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));

    harness.consumer.start();
    await waitUntil(() => submitter.calls.length === 1, 'the message to start');
    const stoppedAt = performance.now();
    await harness.consumer.stop();
    const elapsedMs = performance.now() - stoppedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(450);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(harness.logger.withMessage('stopped with messages still in flight')).toHaveLength(1);
    // The late handler still settles its message once it completes.
    gate.resolve();
    await waitUntil(() => harness.metrics.count('ack') === 1, 'the late message to be acknowledged');
  }, 30_000);

  test('aborts an idle long poll at once and is idempotent', async () => {
    const queues = await newQueues('idle', { waitTimeSeconds: 10 });
    const harness = createConsumer(queues, new StubSubmitter());
    harnesses.push(harness);

    harness.consumer.start();
    await Bun.sleep(300);
    const stoppedAt = performance.now();
    const first = harness.consumer.stop();
    expect(harness.consumer.stop()).toBe(first);
    await first;
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);

    const neverStarted = createConsumer(queues, new StubSubmitter());
    harnesses.push(neverStarted);
    await neverStarted.consumer.stop();
    neverStarted.consumer.start();
    expect(neverStarted.logger.withMessage('consumer started')).toHaveLength(0);
  }, 30_000);
});
