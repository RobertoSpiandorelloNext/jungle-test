import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Global, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { EVENT_PUBLISHER, type EventPublisher } from '../../../src/application/ports/event-publisher';
import { BROKER_HEALTH_CHECK, type DependencyHealthCheck } from '../../../src/application/ports/health-check';
import { APP_LOGGER, NOOP_LOGGER } from '../../../src/application/ports/logger';
import { NOOP_METRICS, WALLET_METRICS } from '../../../src/application/ports/metrics';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../src/application/ports/unit-of-work';
import { loadConfig } from '../../../src/config/app-config';
import { SqsEventPublisher } from '../../../src/infrastructure/messaging/sqs-event-publisher';
import { WagerTransactionConsumer } from '../../../src/interfaces/messaging/wager-transaction.consumer';
import { MetricsSamplerWorker } from '../../../src/interfaces/workers/metrics-sampler.worker';
import { OutboxRelayWorker } from '../../../src/interfaces/workers/outbox-relay.worker';
import { PendingReferenceWorker } from '../../../src/interfaces/workers/pending-reference.worker';
import { ApplicationModule } from '../../../src/modules/application.module';
import { BrokerModule } from '../../../src/modules/broker.module';
import { CoreModule } from '../../../src/modules/core.module';
import { MessagingModule } from '../../../src/modules/messaging.module';
import { BACKGROUND_WORKERS, type BackgroundWorker } from '../../../src/shared/lifecycle';
import {
  buildWagerEnvelope,
  createTestQueues,
  deleteTestQueues,
  queueDepth,
  type TestQueues,
  wagerMessageData,
} from '../../support/sqs';

const NO_DATABASE: UnitOfWork = {
  run: () => Promise.reject(new Error('this test has no database')),
};

/** Stand-ins for the ports provided by the persistence and observability modules. */
@Global()
@Module({
  providers: [
    { provide: UNIT_OF_WORK, useValue: NO_DATABASE },
    { provide: WALLET_METRICS, useValue: NOOP_METRICS },
    { provide: APP_LOGGER, useValue: NOOP_LOGGER },
  ],
  exports: [UNIT_OF_WORK, WALLET_METRICS, APP_LOGGER],
})
class StubPortsModule {}

describe('broker and messaging modules', () => {
  let queues: TestQueues;
  let moduleRef: TestingModule;

  beforeAll(async () => {
    queues = await createTestQueues('wiring');
    // Sent before the modules start: it must still be waiting afterwards.
    await queues.sendWagerMessage(buildWagerEnvelope({ data: wagerMessageData() }));
    const config = loadConfig({ NODE_ENV: 'test', ...queues.env });
    moduleRef = await Test.createTestingModule({
      imports: [CoreModule.forRoot(config), StubPortsModule, BrokerModule, ApplicationModule, MessagingModule],
    }).compile();
    await moduleRef.init();
  }, 30_000);

  afterAll(async () => {
    await moduleRef.close();
    await deleteTestQueues(queues);
  }, 30_000);

  test('exposes the four background workers with their roles', () => {
    const workers = moduleRef.get<readonly BackgroundWorker[]>(BACKGROUND_WORKERS);

    expect(workers.map((worker) => [worker.constructor, worker.role])).toEqual([
      [WagerTransactionConsumer, 'consumer'],
      [OutboxRelayWorker, 'outbox-relay'],
      [PendingReferenceWorker, 'pending-worker'],
      [MetricsSamplerWorker, 'always'],
    ]);
  });

  test('provides the SQS event publisher and a working readiness probe', async () => {
    expect(moduleRef.get<EventPublisher>(EVENT_PUBLISHER)).toBeInstanceOf(SqsEventPublisher);
    const health = moduleRef.get<DependencyHealthCheck>(BROKER_HEALTH_CHECK);

    expect(health.name).toBe('sqs');
    expect((await health.check()).up).toBe(true);
  }, 30_000);

  test('starts nothing on module init', async () => {
    await Bun.sleep(1_200);
    expect(await queueDepth(queues.wagerQueue.url)).toEqual({ visible: 1, inFlight: 0, delayed: 0 });
  }, 30_000);
});
