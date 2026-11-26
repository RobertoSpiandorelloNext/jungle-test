export type RepositoryOperation =
  | 'wallets.findById'
  | 'wallets.lockById'
  | 'wallets.insert'
  | 'wallets.saveBalance'
  | 'transactions.findById'
  | 'transactions.findByIdempotencyKey'
  | 'transactions.findByExternalId'
  | 'transactions.hasProcessedReversal'
  | 'transactions.insert'
  | 'transactions.update'
  | 'transactions.claimDuePendingReferences'
  | 'transactions.wakeDependents'
  | 'transactions.countPendingReferences'
  | 'ledger.append'
  | 'ledger.findByTransactionId'
  | 'ledger.listByWallet'
  | 'ledger.summarize'
  | 'inbox.tryInsert'
  | 'inbox.find'
  | 'outbox.add'
  | 'outbox.lockDueBatch'
  | 'outbox.saveDeliveryState'
  | 'outbox.stats'
  | 'reconciliations.save';

/** Every repository operation, plus the commit of the unit of work. */
export type InterceptionPoint = RepositoryOperation | 'commit';

/**
 * Runs right before the intercepted operation. Throwing fails that operation
 * (and therefore the unit of work); side effects, such as committing writes of
 * another instance, happen at that exact point of the transaction.
 */
export type Interceptor = () => void | Promise<void>;

interface PendingInterception {
  readonly point: InterceptionPoint;
  readonly interceptor: Interceptor;
  remaining: number;
}

/** FIFO of one-shot (or n-shot) interceptors per interception point. */
export class InterceptorQueue {
  private readonly pending: PendingInterception[] = [];

  add(point: InterceptionPoint, interceptor: Interceptor, times: number): void {
    if (!Number.isSafeInteger(times) || times < 1) {
      throw new RangeError('An interceptor must fire at least once');
    }
    this.pending.push({ point, interceptor, remaining: times });
  }

  /** Consumes the oldest interceptor of `point` (before running it, so it cannot re-enter itself). */
  async fire(point: InterceptionPoint): Promise<void> {
    const entry = this.pending.find((candidate) => candidate.point === point);
    if (entry === undefined) return;
    entry.remaining -= 1;
    if (entry.remaining === 0) this.pending.splice(this.pending.indexOf(entry), 1);
    await entry.interceptor();
  }

  get size(): number {
    return this.pending.length;
  }
}
