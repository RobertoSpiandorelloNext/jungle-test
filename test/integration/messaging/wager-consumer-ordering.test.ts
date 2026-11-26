import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { TransientInfrastructureError } from '../../../src/application/errors';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  queueDepth,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';
import {
  type ConsumerHarness,
  createConsumer,
  processedResult,
  StubSubmitter,
  type SubmitCall,
  waitUntil,
} from './fixtures';

const createdQueues: TestQueues[] = [];
const harnesses: ConsumerHarness[] = [];

async function newQueues(prefix: string): Promise<TestQueues> {
  const queues = await createTestQueues(`order-${prefix}`, { consumerConcurrency: 4, retryBaseSeconds: 1 });
  createdQueues.push(queues);
  return queues;
}

/** Sends `count` messages for one wallet (= one message group), externalTransactionId `<label>-<n>`. */
async function sendGroup(queues: TestQueues, label: string, count: number): Promise<string> {
  const walletId = randomUUID();
  for (let index = 1; index <= count; index += 1) {
    const data = wagerMessageData({ walletId, externalTransactionId: `${label}-${index}` });
    await queues.sendWagerMessage(buildWagerEnvelope({ data }));
  }
  return walletId;
}

function callsOfWallet(calls: readonly SubmitCall[], walletId: string): SubmitCall[] {
  return calls.filter((call) => call.command.walletId === walletId);
}

function expectSequential(calls: readonly SubmitCall[]): void {
  for (let index = 1; index < calls.length; index += 1) {
    const previous = calls[index - 1];
    const current = calls[index];
    expect(current?.startedAt ?? 0).toBeGreaterThanOrEqual(previous?.finishedAt ?? Number.POSITIVE_INFINITY);
  }
}

afterAll(async () => {
  await Promise.all(harnesses.map((harness) => harness.close()));
  await deleteTestQueues(...createdQueues);
}, 30_000);

describe('WagerTransactionConsumer ordering', () => {
  test('processes one message group sequentially in order while different groups run in parallel', async () => {
    const queues = await newQueues('groups');
    const submitter = new StubSubmitter(async (command) => {
      await Bun.sleep(150);
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    const wallets = [
      await sendGroup(queues, 'alpha', 4),
      await sendGroup(queues, 'beta', 4),
      await sendGroup(queues, 'gamma', 4),
    ];

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 12, 'all twelve messages to be acknowledged');

    for (const [index, label] of ['alpha', 'beta', 'gamma'].entries()) {
      const calls = callsOfWallet(submitter.calls, wallets[index] ?? '');
      expect(calls.map((call) => call.command.externalTransactionId)).toEqual(
        [1, 2, 3, 4].map((n) => `${label}-${n}`),
      );
      expectSequential(calls);
    }
    expect(submitter.maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(submitter.maxConcurrent).toBeLessThanOrEqual(4);
    const depth = await queueDepth(queues.wagerQueue.url);
    expect(depth.visible + depth.inFlight).toBe(0);
  }, 30_000);

  test('hands back the rest of a group after a retry so the group is redelivered in order', async () => {
    const queues = await newQueues('halt');
    const submitter = new StubSubmitter(async (command, attempt) => {
      if (command.externalTransactionId === 'alpha-2' && attempt === 1) {
        throw new TransientInfrastructureError('DEADLOCK', 'deadlock detected');
      }
      await Bun.sleep(20);
      return processedResult(command);
    });
    const harness = createConsumer(queues, submitter);
    harnesses.push(harness);
    const alpha = await sendGroup(queues, 'alpha', 4);
    const beta = await sendGroup(queues, 'beta', 2);

    harness.consumer.start();
    await waitUntil(() => harness.metrics.count('ack') === 6, 'all six messages to be acknowledged');

    const alphaCalls = callsOfWallet(submitter.calls, alpha);
    expect(alphaCalls.map((call) => `${call.command.externalTransactionId}#${call.attempt}`)).toEqual([
      'alpha-1#1',
      'alpha-2#1',
      'alpha-2#2',
      'alpha-3#1',
      'alpha-4#1',
    ]);
    expectSequential(alphaCalls);
    // alpha-3 and alpha-4 were received with alpha-2 and handed back untouched.
    expect(harness.metrics.count('released')).toBe(2);
    // The other group did not wait for alpha's retry delay.
    const betaCalls = callsOfWallet(submitter.calls, beta);
    const alphaRetry = alphaCalls[2];
    expect(betaCalls.every((call) => (call.finishedAt ?? Infinity) < (alphaRetry?.startedAt ?? 0))).toBe(true);
  }, 30_000);
});
