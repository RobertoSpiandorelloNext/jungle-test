import { ApplicationError } from '../../application/errors';
import { type AppLogger } from '../../application/ports/logger';
import { type WalletMetrics } from '../../application/ports/metrics';
import { type ProcessPendingReferencesUseCase } from '../../application/wagering/process-pending-references';
import { PollingWorker } from './polling-worker';

export interface PendingReferenceWorkerOptions {
  readonly pollIntervalMs: number;
  /** Claim size of one run; a full claim means more transactions are probably due. */
  readonly batchSize: number;
  readonly stopTimeoutMs: number;
}

/**
 * Scheduled resolution of PENDING_REFERENCE transactions (references that arrived
 * out of order). Runs on every instance with the `pending-worker` role; claims use
 * `FOR UPDATE SKIP LOCKED` plus a lease, so workers never process the same
 * transaction at the same time.
 */
export class PendingReferenceWorker extends PollingWorker {
  override readonly name = 'pending-reference-worker';
  override readonly role = 'pending-worker';

  constructor(
    private readonly pendingReferences: Pick<ProcessPendingReferencesUseCase, 'runOnce'>,
    private readonly metrics: WalletMetrics,
    logger: AppLogger,
    private readonly options: PendingReferenceWorkerOptions,
  ) {
    super(logger, { intervalMs: options.pollIntervalMs, stopTimeoutMs: options.stopTimeoutMs });
  }

  protected override async runIteration(): Promise<boolean> {
    const claimed = await this.pendingReferences.runOnce();
    return claimed >= this.options.batchSize;
  }

  protected override onIterationFailed(error: unknown, consecutiveFailures: number, retryInMs: number): void {
    this.metrics.retry({
      component: 'pending_reference',
      reason: error instanceof ApplicationError ? error.code : 'UNEXPECTED_ERROR',
    });
    super.onIterationFailed(error, consecutiveFailures, retryInMs);
  }
}
