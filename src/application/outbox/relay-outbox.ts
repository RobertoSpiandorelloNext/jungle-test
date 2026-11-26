import { type OutboxBackoff } from '../../domain/messaging/outbox-message';
import { type Clock } from '../../shared/clock';
import { type FaultInjector } from '../../shared/fault-injection';
import { type EventPublisher, type PublishOutcome } from '../ports/event-publisher';
import { type AppLogger } from '../ports/logger';
import { type WalletMetrics } from '../ports/metrics';
import { type UnitOfWork } from '../ports/unit-of-work';

export interface RelayOutboxOptions {
  readonly batchSize: number;
  readonly backoff: OutboxBackoff;
}

/**
 * Transactional-outbox relay. Each run locks a batch of due messages with
 * `FOR UPDATE SKIP LOCKED` (so concurrent relays on other instances take
 * disjoint batches), publishes them, and records the delivery state in the same
 * transaction. If the process dies after publishing but before committing, the
 * locks are released, the rows stay unpublished and another relay re-publishes
 * them with the same eventId: delivery is at-least-once and duplicates are
 * recognizable by consumers.
 */
export class RelayOutboxUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly faults: FaultInjector,
    private readonly metrics: WalletMetrics,
    private readonly logger: AppLogger,
    private readonly options: RelayOutboxOptions,
  ) {}

  /** Publishes one batch; returns how many messages were handled. */
  async runOnce(): Promise<number> {
    return this.uow.run(async (scope) => {
      const batch = await scope.outbox.lockDueBatch(this.clock.now(), this.options.batchSize);
      if (batch.length === 0) return 0;

      let outcomes: PublishOutcome[];
      try {
        outcomes = await this.publisher.publish(batch);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outcomes = batch.map((item) => ({ id: item.id, published: false, error: message }));
      }
      this.faults.hit('outbox:crash-after-publish');

      const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
      const at = this.clock.now();
      let failed = 0;
      for (const message of batch) {
        const outcome = byId.get(message.id);
        if (outcome?.published === true) {
          message.markPublished(at);
        } else {
          failed += 1;
          message.scheduleRetry(at, outcome?.error ?? 'no publish outcome', this.options.backoff);
        }
      }
      await scope.outbox.saveDeliveryState(batch);

      this.metrics.outboxPublished(batch.length - failed);
      if (failed > 0) {
        this.metrics.outboxPublishFailed(failed);
        this.metrics.retry({ component: 'outbox', reason: 'publish_failed' });
        this.logger.warn({ failed, batch: batch.length }, 'outbox publish failed for some messages; rescheduled');
      }
      return batch.length;
    });
  }

  async sampleBacklog(): Promise<void> {
    const stats = await this.uow.run((scope) => scope.outbox.stats(this.clock.now()), { readOnly: true });
    this.metrics.outboxBacklog(stats.pending, stats.oldestPendingAgeSeconds);
  }
}
