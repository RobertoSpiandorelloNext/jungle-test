import { WagerTransactionFailed } from '../../domain/events/wagering-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { FailureCode } from '../../domain/wagering/failure-code';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { type Clock } from '../../shared/clock';
import { type IdGenerator } from '../../shared/ids';
import { enrichLogContext, runWithLogContext } from '../../shared/log-context';
import { ApplicationError } from '../errors';
import { type AppLogger } from '../ports/logger';
import { type WalletMetrics } from '../ports/metrics';
import { type PendingReferenceClaim } from '../ports/repositories';
import { type UnitOfWork } from '../ports/unit-of-work';
import { TransactionProcessor } from './transaction-processor';

export interface ProcessPendingReferencesOptions {
  readonly batchSize: number;
  /** How long a claimed transaction is hidden from other workers. */
  readonly leaseMs: number;
  readonly lockTimeoutMs: number;
}

/**
 * Scheduled resolution of PENDING_REFERENCE transactions (references that
 * arrived out of order). Safe with many concurrent workers: claims use
 * `FOR UPDATE SKIP LOCKED` plus a short lease, and each attempt re-checks the
 * status under the wallet lock before acting.
 */
export class ProcessPendingReferencesUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly processor: TransactionProcessor,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: WalletMetrics,
    private readonly logger: AppLogger,
    private readonly options: ProcessPendingReferencesOptions,
  ) {}

  /** Processes one batch; returns how many transactions were claimed. */
  async runOnce(): Promise<number> {
    const claims = await this.uow.run((scope) =>
      scope.transactions.claimDuePendingReferences(this.clock.now(), this.options.batchSize, this.options.leaseMs),
    );
    for (const claim of claims) {
      await this.processClaim(claim);
    }
    return claims.length;
  }

  async sampleBacklog(): Promise<number> {
    const count = await this.uow.run((scope) => scope.transactions.countPendingReferences(), { readOnly: true });
    this.metrics.pendingReferenceBacklog(count);
    return count;
  }

  private processClaim(claim: PendingReferenceClaim): Promise<void> {
    // Every log line of the attempt carries the transaction's ids (see log-context).
    return runWithLogContext({ transactionId: claim.id, walletId: claim.walletId }, async () => {
      try {
        const outcome = await this.uow.run(
          async (scope) => {
            const wallet = await scope.wallets.lockById(claim.walletId);
            const tx = await scope.transactions.findById(claim.id, { forUpdate: true });
            if (wallet === null || tx === null || !tx.isPendingReference()) return null;
            enrichLogContext({ correlationId: tx.correlationId, providerId: tx.providerId });
            await this.processor.process(scope, tx, wallet, 'scheduled-attempt', {
              now: this.clock.now(),
              correlationId: tx.correlationId ?? tx.id,
              causationId: tx.id,
            });
            return { status: tx.status, kind: tx.kind };
          },
          { lockTimeoutMs: this.options.lockTimeoutMs },
        );
        if (outcome !== null) this.recordAttempt(claim, outcome.status, outcome.kind);
      } catch (error) {
        await this.handleFailure(claim, error);
      }
    });
  }

  private recordAttempt(claim: PendingReferenceClaim, status: WagerTransactionStatus, kind: string): void {
    const stillPending = status === WagerTransactionStatus.PendingReference;
    this.metrics.pendingReferenceResolution({ outcome: stillPending ? 'still_pending' : status.toLowerCase() });
    if (!stillPending) {
      // Outcomes decided asynchronously count in "transactions by status" too.
      this.metrics.transactionCompleted({ kind, status, channel: 'worker', replay: false });
    }
    this.logger.info({ transactionId: claim.id, walletId: claim.walletId, status }, 'pending reference attempt');
  }

  /**
   * Transient errors are left to the lease: the claim becomes due again later.
   * Anything else cannot be fixed by retrying, so the transaction is marked
   * FAILED (terminal, auditable) instead of being retried forever.
   */
  private async handleFailure(claim: PendingReferenceClaim, error: unknown): Promise<void> {
    const reason = error instanceof ApplicationError ? error.code : 'UNEXPECTED';
    this.metrics.retry({ component: 'pending_reference', reason });
    if (error instanceof ApplicationError && error.retryable) {
      this.logger.warn({ transactionId: claim.id, walletId: claim.walletId, reason }, 'pending reference attempt failed; will retry');
      return;
    }
    this.logger.error(
      { transactionId: claim.id, walletId: claim.walletId, reason, error: describeError(error) },
      'pending reference attempt failed permanently',
    );
    try {
      const failedKind = await this.uow.run(async (scope) => {
        await scope.wallets.lockById(claim.walletId);
        const tx = await scope.transactions.findById(claim.id, { forUpdate: true });
        if (tx === null || !tx.isPendingReference()) return null;
        const now = this.clock.now();
        tx.fail(FailureCode.ProcessingFailed, now);
        await scope.transactions.update(tx);
        const event = WagerTransactionFailed.from(tx, {
          eventId: this.ids.next(),
          correlationId: tx.correlationId ?? tx.id,
          causationId: tx.id,
          occurredAt: now,
        });
        await scope.outbox.add([OutboxMessage.enqueue(event)]);
        return tx.kind;
      });
      if (failedKind !== null) {
        this.metrics.pendingReferenceResolution({ outcome: 'failed' });
        this.metrics.transactionCompleted({
          kind: failedKind,
          status: WagerTransactionStatus.Failed,
          channel: 'worker',
          replay: false,
        });
      }
    } catch (markError) {
      this.logger.error(
        { transactionId: claim.id, error: describeError(markError) },
        'could not mark pending reference as failed; it will be retried',
      );
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
