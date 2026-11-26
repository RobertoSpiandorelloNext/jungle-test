import { type AppLogger } from '../../application/ports/logger';
import { type WalletMetrics } from '../../application/ports/metrics';
import { type RelayOutboxUseCase } from '../../application/outbox/relay-outbox';
import { type ProcessPendingReferencesUseCase } from '../../application/wagering/process-pending-references';
import { describeError } from '../../infrastructure/messaging/sqs-errors';
import { type SqsQueueDepthReader } from '../../infrastructure/messaging/sqs-queue-depth';
import { PollingWorker } from './polling-worker';

export interface MetricsSamplerWorkerOptions {
  readonly sampleIntervalMs: number;
  /** Dead-letter queue whose depth feeds the `dlqDepth` gauge. */
  readonly deadLetterQueueName: string;
  readonly stopTimeoutMs: number;
}

/**
 * Periodically refreshes the backlog gauges: unpublished outbox messages and their
 * lag, transactions waiting for a reference, and messages in the dead-letter queue.
 * Runs on every instance (role `always`) so `/metrics` of any instance reports them.
 * The samples are independent: one failing source does not hide the others.
 */
export class MetricsSamplerWorker extends PollingWorker {
  override readonly name = 'metrics-sampler';
  override readonly role = 'always';

  constructor(
    private readonly outbox: Pick<RelayOutboxUseCase, 'sampleBacklog'>,
    private readonly pendingReferences: Pick<ProcessPendingReferencesUseCase, 'sampleBacklog'>,
    private readonly queueDepth: Pick<SqsQueueDepthReader, 'approximateDepth'>,
    private readonly metrics: WalletMetrics,
    logger: AppLogger,
    private readonly options: MetricsSamplerWorkerOptions,
  ) {
    super(logger, { intervalMs: options.sampleIntervalMs, stopTimeoutMs: options.stopTimeoutMs });
  }

  protected override async runIteration(): Promise<boolean> {
    const samples: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ['outbox_backlog', () => this.outbox.sampleBacklog()],
      ['pending_reference_backlog', () => this.pendingReferences.sampleBacklog()],
      ['dead_letter_queue_depth', () => this.sampleDeadLetterQueue()],
    ];
    const results = await Promise.allSettled(samples.map(([, sample]) => sample()));
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.warn(
          { worker: this.name, sample: samples[index]?.[0], error: describeError(result.reason) },
          'metrics sample failed',
        );
      }
    });
    return false;
  }

  private async sampleDeadLetterQueue(): Promise<void> {
    const depth = await this.queueDepth.approximateDepth(this.options.deadLetterQueueName);
    this.metrics.dlqDepth(this.options.deadLetterQueueName, depth);
  }
}
