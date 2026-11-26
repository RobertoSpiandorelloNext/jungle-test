import { type BeforeApplicationShutdown, Inject, Module } from '@nestjs/common';
import { RelayOutboxUseCase } from '../application/outbox/relay-outbox';
import { APP_LOGGER, type AppLogger } from '../application/ports/logger';
import { WALLET_METRICS, type WalletMetrics } from '../application/ports/metrics';
import { ProcessPendingReferencesUseCase } from '../application/wagering/process-pending-references';
import { SubmitWagerTransactionUseCase } from '../application/wagering/submit-wager-transaction';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { QueueUrlResolver } from '../infrastructure/messaging/queue-url-resolver';
import { SqsClients } from '../infrastructure/messaging/sqs-clients';
import { SqsQueueDepthReader } from '../infrastructure/messaging/sqs-queue-depth';
import { WagerTransactionConsumer, wagerConsumerOptions } from '../interfaces/messaging/wager-transaction.consumer';
import { MetricsSamplerWorker } from '../interfaces/workers/metrics-sampler.worker';
import { OutboxRelayWorker } from '../interfaces/workers/outbox-relay.worker';
import { PendingReferenceWorker } from '../interfaces/workers/pending-reference.worker';
import { CLOCK, type Clock } from '../shared/clock';
import { FAULT_INJECTOR, type FaultInjector } from '../shared/fault-injection';
import { BACKGROUND_WORKERS, type BackgroundWorker } from '../shared/lifecycle';
import { ApplicationModule } from './application.module';

/**
 * Background loops: the SQS wager consumer, the outbox relay, the pending-reference
 * worker and the metrics sampler. Nothing starts on module init: the bootstrap
 * starts the workers whose role is enabled (BACKGROUND_WORKERS) and stops them
 * before closing the application.
 */
@Module({
  imports: [ApplicationModule],
  providers: [
    {
      provide: WagerTransactionConsumer,
      inject: [
        SubmitWagerTransactionUseCase,
        SqsClients,
        QueueUrlResolver,
        FAULT_INJECTOR,
        CLOCK,
        WALLET_METRICS,
        APP_LOGGER,
        APP_CONFIG,
      ],
      useFactory: (
        submitter: SubmitWagerTransactionUseCase,
        clients: SqsClients,
        queues: QueueUrlResolver,
        faults: FaultInjector,
        clock: Clock,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new WagerTransactionConsumer(
          { submitter, clients, queues, faults, clock, metrics, logger },
          wagerConsumerOptions(config),
        ),
    },
    {
      provide: OutboxRelayWorker,
      inject: [RelayOutboxUseCase, WALLET_METRICS, APP_LOGGER, APP_CONFIG],
      useFactory: (relay: RelayOutboxUseCase, metrics: WalletMetrics, logger: AppLogger, config: AppConfig) =>
        new OutboxRelayWorker(relay, metrics, logger, {
          pollIntervalMs: config.outbox.pollIntervalMs,
          batchSize: config.outbox.batchSize,
          stopTimeoutMs: config.shutdownGraceMs,
        }),
    },
    {
      provide: PendingReferenceWorker,
      inject: [ProcessPendingReferencesUseCase, WALLET_METRICS, APP_LOGGER, APP_CONFIG],
      useFactory: (
        pendingReferences: ProcessPendingReferencesUseCase,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new PendingReferenceWorker(pendingReferences, metrics, logger, {
          pollIntervalMs: config.pendingReference.pollIntervalMs,
          batchSize: config.pendingReference.batchSize,
          stopTimeoutMs: config.shutdownGraceMs,
        }),
    },
    {
      provide: MetricsSamplerWorker,
      inject: [
        RelayOutboxUseCase,
        ProcessPendingReferencesUseCase,
        SqsQueueDepthReader,
        WALLET_METRICS,
        APP_LOGGER,
        APP_CONFIG,
      ],
      useFactory: (
        relay: RelayOutboxUseCase,
        pendingReferences: ProcessPendingReferencesUseCase,
        queueDepth: SqsQueueDepthReader,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new MetricsSamplerWorker(relay, pendingReferences, queueDepth, metrics, logger, {
          sampleIntervalMs: config.metricsSampleIntervalMs,
          deadLetterQueueName: config.sqs.wagerDlqName,
          stopTimeoutMs: config.shutdownGraceMs,
        }),
    },
    {
      provide: BACKGROUND_WORKERS,
      inject: [WagerTransactionConsumer, OutboxRelayWorker, PendingReferenceWorker, MetricsSamplerWorker],
      useFactory: (...workers: BackgroundWorker[]): readonly BackgroundWorker[] => workers,
    },
  ],
  exports: [BACKGROUND_WORKERS],
})
export class MessagingModule implements BeforeApplicationShutdown {
  constructor(@Inject(BACKGROUND_WORKERS) private readonly workers: readonly BackgroundWorker[]) {}

  /**
   * Safety net for an application closed without the bootstrap shutdown sequence
   * (e.g. in tests): `stop()` is idempotent, so a regular shutdown is unaffected.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((worker) => worker.stop()));
  }
}
