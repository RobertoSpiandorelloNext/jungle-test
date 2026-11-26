import { ApplicationError } from '../../application/errors';
import { type AppLogger } from '../../application/ports/logger';
import { type WalletMetrics } from '../../application/ports/metrics';
import { type RelayOutboxUseCase } from '../../application/outbox/relay-outbox';
import { PollingWorker } from './polling-worker';

export interface OutboxRelayWorkerOptions {
  readonly pollIntervalMs: number;
  /** Size of the batches the relay locks; a full batch means more messages are probably due. */
  readonly batchSize: number;
  readonly stopTimeoutMs: number;
}

/**
 * Drives the transactional-outbox relay on every instance that has the
 * `outbox-relay` role. Concurrent relays are safe: each run locks a disjoint batch
 * (`FOR UPDATE SKIP LOCKED`). A full batch is followed by another run right away so
 * a backlog drains at broker speed; otherwise the worker polls every interval.
 */
export class OutboxRelayWorker extends PollingWorker {
  override readonly name = 'outbox-relay';
  override readonly role = 'outbox-relay';

  constructor(
    private readonly relay: Pick<RelayOutboxUseCase, 'runOnce'>,
    private readonly metrics: WalletMetrics,
    logger: AppLogger,
    private readonly options: OutboxRelayWorkerOptions,
  ) {
    super(logger, { intervalMs: options.pollIntervalMs, stopTimeoutMs: options.stopTimeoutMs });
  }

  protected override async runIteration(): Promise<boolean> {
    const handled = await this.relay.runOnce();
    return handled >= this.options.batchSize;
  }

  protected override onIterationFailed(error: unknown, consecutiveFailures: number, retryInMs: number): void {
    this.metrics.retry({
      component: 'outbox',
      reason: error instanceof ApplicationError ? error.code : 'UNEXPECTED_ERROR',
    });
    super.onIterationFailed(error, consecutiveFailures, retryInMs);
  }
}
