import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TransientInfrastructureError } from '../../../src/application/errors';
import { QueueUrlResolver } from '../../../src/infrastructure/messaging/queue-url-resolver';
import { SqsClients } from '../../../src/infrastructure/messaging/sqs-clients';
import { SqsQueueDepthReader } from '../../../src/infrastructure/messaging/sqs-queue-depth';
import { MetricsSamplerWorker } from '../../../src/interfaces/workers/metrics-sampler.worker';
import { OutboxRelayWorker } from '../../../src/interfaces/workers/outbox-relay.worker';
import { PendingReferenceWorker } from '../../../src/interfaces/workers/pending-reference.worker';
import { type BackgroundWorker } from '../../../src/shared/lifecycle';
import { createTestQueues, deleteTestQueues, sendMessage, type TestQueues } from '../../support/sqs';
import { deferred, RecordingLogger, RecordingMetrics, waitUntil } from './fixtures';

/** Long enough that a test would time out if the worker paused where it must not. */
const NEVER_MS = 60_000;

/** Run-once stub answering from a script (the last answer repeats). */
class ScriptedRun {
  readonly calls: number[] = [];

  constructor(private readonly script: ReadonlyArray<() => Promise<number>>) {}

  readonly runOnce = async (): Promise<number> => {
    this.calls.push(performance.now());
    const step = this.script[Math.min(this.calls.length, this.script.length) - 1];
    if (step === undefined) throw new Error('empty script');
    return step();
  };
}

const returns = (value: number) => async (): Promise<number> => value;
const fails = (error: Error) => async (): Promise<number> => {
  throw error;
};

describe('background workers', () => {
  const started: BackgroundWorker[] = [];

  function track<T extends BackgroundWorker>(worker: T): T {
    started.push(worker);
    return worker;
  }

  afterAll(async () => {
    await Promise.all(started.map((worker) => worker.stop()));
  }, 30_000);

  test('the outbox relay runs again at once after a full batch and pauses after a partial one', async () => {
    const relay = new ScriptedRun([returns(10), returns(10), returns(10), returns(3)]);
    const logger = new RecordingLogger();
    const worker = track(
      new OutboxRelayWorker(relay, new RecordingMetrics().port, logger, {
        pollIntervalMs: NEVER_MS,
        batchSize: 10,
        stopTimeoutMs: 5_000,
      }),
    );
    expect([worker.name, worker.role]).toEqual(['outbox-relay', 'outbox-relay']);

    worker.start();
    await waitUntil(() => relay.calls.length === 4, 'three full batches and a partial one');
    await Bun.sleep(200);
    expect(relay.calls).toHaveLength(4);

    // The pause is interrupted: stop does not wait for the poll interval.
    const stoppedAt = performance.now();
    await worker.stop();
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    expect(logger.withMessage('background worker stopped')).toHaveLength(1);
  }, 30_000);

  test('a failing iteration is logged, counted and retried with backoff without stopping the loop', async () => {
    const error = new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection refused');
    const relay = new ScriptedRun([fails(error), fails(error), returns(0)]);
    const metrics = new RecordingMetrics();
    const logger = new RecordingLogger();
    const worker = track(
      new OutboxRelayWorker(relay, metrics.port, logger, { pollIntervalMs: 100, batchSize: 10, stopTimeoutMs: 5_000 }),
    );

    worker.start();
    await waitUntil(() => relay.calls.length >= 3, 'the third attempt');
    await worker.stop();

    const [first = 0, second = 0, third = 0] = relay.calls;
    expect(second - first).toBeGreaterThanOrEqual(90);
    expect(third - second).toBeGreaterThanOrEqual(190);
    expect(metrics.retries.slice(0, 2)).toEqual([
      { component: 'outbox', reason: 'DATABASE_UNAVAILABLE' },
      { component: 'outbox', reason: 'DATABASE_UNAVAILABLE' },
    ]);
    const failures = logger.withMessage('background worker iteration failed').slice(0, 2);
    expect(failures.map((entry) => [entry.fields['consecutiveFailures'], entry.fields['retryInMs']])).toEqual([
      [1, 100],
      [2, 200],
    ]);
  }, 30_000);

  test('stop lets the running iteration finish and starts no new one', async () => {
    const gate = deferred<number>();
    const pending = new ScriptedRun([() => gate.promise]);
    const metrics = new RecordingMetrics();
    const worker = track(
      new PendingReferenceWorker(pending, metrics.port, new RecordingLogger(), {
        pollIntervalMs: 10,
        batchSize: 50,
        stopTimeoutMs: 5_000,
      }),
    );
    expect([worker.name, worker.role]).toEqual(['pending-reference-worker', 'pending-worker']);

    worker.start();
    await waitUntil(() => pending.calls.length === 1, 'the first iteration to start');
    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(100);
    expect(stopped).toBe(false);

    gate.resolve(50);
    await stopping;
    await Bun.sleep(50);
    expect(pending.calls).toHaveLength(1);
  }, 30_000);

  test('the pending-reference worker counts its failures under its own component', async () => {
    const pending = new ScriptedRun([fails(new Error('boom')), returns(0)]);
    const metrics = new RecordingMetrics();
    const worker = track(
      new PendingReferenceWorker(pending, metrics.port, new RecordingLogger(), {
        pollIntervalMs: 50,
        batchSize: 50,
        stopTimeoutMs: 5_000,
      }),
    );

    worker.start();
    await waitUntil(() => pending.calls.length >= 2, 'the retry after the failure');
    await worker.stop();

    expect(metrics.retries[0]).toEqual({ component: 'pending_reference', reason: 'UNEXPECTED_ERROR' });
  }, 30_000);

  describe('metrics sampler', () => {
    let queues: TestQueues;
    let clients: SqsClients;

    beforeAll(async () => {
      queues = await createTestQueues('sampler');
      clients = SqsClients.create(queues.sqs);
      for (const index of [1, 2, 3]) {
        await sendMessage(queues.deadLetterQueue.url, `{"dead":${index}}`, { groupId: `group-${index}` });
      }
    }, 30_000);

    afterAll(async () => {
      clients.destroy();
      await deleteTestQueues(queues);
    }, 30_000);

    test('samples the outbox and pending backlogs and the dead-letter queue depth, each independently', async () => {
      const samples: string[] = [];
      const metrics = new RecordingMetrics();
      const logger = new RecordingLogger();
      const worker = track(
        new MetricsSamplerWorker(
          {
            sampleBacklog: async () => {
              samples.push('outbox');
              throw new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection refused');
            },
          },
          {
            sampleBacklog: async () => {
              samples.push('pending');
              return 0;
            },
          },
          new SqsQueueDepthReader(clients.publisher, new QueueUrlResolver(clients.publisher)),
          metrics.port,
          logger,
          { sampleIntervalMs: NEVER_MS, deadLetterQueueName: queues.deadLetterQueue.name, stopTimeoutMs: 5_000 },
        ),
      );
      expect([worker.name, worker.role]).toEqual(['metrics-sampler', 'always']);

      worker.start();
      await waitUntil(() => metrics.dlqDepths.length === 1, 'the dead-letter queue depth sample');
      await waitUntil(() => logger.withMessage('metrics sample failed').length === 1, 'the failed sample log');
      await worker.stop();

      expect(metrics.dlqDepths).toEqual([{ queue: queues.deadLetterQueue.name, messages: 3 }]);
      expect(samples.sort()).toEqual(['outbox', 'pending']);
      expect(logger.withMessage('metrics sample failed')[0]?.fields['sample']).toBe('outbox_backlog');
    }, 30_000);
  });
});
