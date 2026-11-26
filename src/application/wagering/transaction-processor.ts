import { type EventMetadata, IntegrationEvent } from '../../domain/events/integration-event';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from '../../domain/events/wagering-events';
import { WalletBalanceChanged } from '../../domain/events/wallet-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { FailureCode } from '../../domain/wagering/failure-code';
import { ReferenceRetryPolicy } from '../../domain/wagering/reference-retry-policy';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import {
  type AwaitReason,
  type ReferenceLookup,
  type WageringDecision,
  evaluateWagerTransaction,
} from '../../domain/wagering/wagering-policy';
import { Wallet } from '../../domain/wallet/wallet';
import { type IdGenerator } from '../../shared/ids';
import { type TransactionScope } from '../ports/unit-of-work';

/**
 * - `new`: first evaluation of a freshly created transaction (INSERT).
 * - `provider-retry`: the provider resent a PENDING_REFERENCE transaction; try to
 *   resolve it again without consuming a scheduled attempt.
 * - `scheduled-attempt`: the pending-reference worker's attempt (consumes one).
 */
export type ProcessingMode = 'new' | 'provider-retry' | 'scheduled-attempt';

export interface ProcessingContext {
  readonly now: Date;
  readonly correlationId: string;
  readonly causationId?: string;
}

/**
 * Applies the WageringPolicy decision for one transaction inside the caller's SQL
 * transaction, which must already hold the wallet row lock. Everything it writes
 * (transaction row, wallet balance, ledger entry, outbox events) commits or rolls
 * back together.
 */
export class TransactionProcessor {
  constructor(
    private readonly ids: IdGenerator,
    private readonly referenceRetryPolicy: ReferenceRetryPolicy,
  ) {}

  async process(
    scope: TransactionScope,
    tx: WagerTransaction,
    wallet: Wallet,
    mode: ProcessingMode,
    context: ProcessingContext,
  ): Promise<void> {
    const reference = tx.hasReference() ? await this.lookupReference(scope, tx) : undefined;
    const decision = evaluateWagerTransaction(tx, wallet, reference);
    const events = await this.applyDecision(scope, tx, wallet, decision, mode, context);

    if (tx.isTerminal() && tx.canBeReferenced()) {
      await scope.transactions.wakeDependents(tx.providerId, tx.externalTransactionId, context.now);
    }
    if (events.length > 0) {
      await scope.outbox.add(events.map((event) => OutboxMessage.enqueue(event)));
    }
  }

  private async applyDecision(
    scope: TransactionScope,
    tx: WagerTransaction,
    wallet: Wallet,
    decision: WageringDecision,
    mode: ProcessingMode,
    context: ProcessingContext,
  ): Promise<IntegrationEvent<unknown>[]> {
    const { now } = context;
    switch (decision.type) {
      case 'apply': {
        const expectedVersion = wallet.version;
        const entry = wallet.apply(decision.direction, {
          entryId: this.ids.next(),
          transactionId: tx.id,
          money: tx.money,
          at: now,
        });
        tx.markProcessed(decision.referenceTransactionId, now, wallet.balance);
        await this.persist(scope, tx, mode);
        await scope.wallets.saveBalance(wallet, expectedVersion);
        await scope.ledger.append(entry);
        return [
          WagerTransactionProcessed.from(tx, this.metadata(tx, context)),
          WalletBalanceChanged.from(wallet, entry, this.metadata(tx, context)),
        ];
      }
      case 'record':
        tx.markProcessed(decision.referenceTransactionId, now, wallet.balance);
        await this.persist(scope, tx, mode);
        return [WagerTransactionProcessed.from(tx, this.metadata(tx, context))];
      case 'reject':
        tx.reject(decision.code, now, wallet.balance);
        await this.persist(scope, tx, mode);
        return [WagerTransactionRejected.from(tx, this.metadata(tx, context))];
      case 'await-reference':
        return this.awaitReference(scope, tx, wallet, decision.reason, mode, context);
    }
  }

  private async awaitReference(
    scope: TransactionScope,
    tx: WagerTransaction,
    wallet: Wallet,
    reason: AwaitReason,
    mode: ProcessingMode,
    context: ProcessingContext,
  ): Promise<IntegrationEvent<unknown>[]> {
    const { now } = context;
    switch (mode) {
      case 'new':
        tx.markPendingReference(this.referenceRetryPolicy.nextAttemptAt(0, now), wallet.balance, now);
        await scope.transactions.insert(tx);
        return [WagerTransactionPendingReference.from(tx, this.metadata(tx, context))];
      case 'provider-retry':
        return [];
      case 'scheduled-attempt': {
        const attempts = tx.referenceAttempts + 1;
        if (this.referenceRetryPolicy.isExhausted(attempts)) {
          const code = reason === 'missing' ? FailureCode.ReferenceNotFound : FailureCode.ReferenceNotProcessed;
          tx.reject(code, now, wallet.balance);
          await scope.transactions.update(tx);
          return [WagerTransactionRejected.from(tx, this.metadata(tx, context))];
        }
        tx.registerReferenceAttempt(now, this.referenceRetryPolicy.nextAttemptAt(attempts, now));
        await scope.transactions.update(tx);
        return [];
      }
    }
  }

  private async lookupReference(scope: TransactionScope, tx: WagerTransaction): Promise<ReferenceLookup> {
    const externalId = tx.referenceExternalTransactionId;
    if (externalId === undefined) return { found: false };
    const referenced = await scope.transactions.findByExternalId(tx.providerId, externalId);
    if (referenced === null) return { found: false };
    // Needed for every kind: a reversal cannot repeat, and a WIN or LOSS cannot settle a cancelled BET.
    const alreadyReversed = await scope.transactions.hasProcessedReversal(referenced.id);
    return { found: true, transaction: referenced, alreadyReversed };
  }

  private async persist(scope: TransactionScope, tx: WagerTransaction, mode: ProcessingMode): Promise<void> {
    if (mode === 'new') {
      await scope.transactions.insert(tx);
    } else {
      await scope.transactions.update(tx);
    }
  }

  private metadata(tx: WagerTransaction, context: ProcessingContext): EventMetadata {
    return {
      eventId: this.ids.next(),
      correlationId: tx.correlationId ?? context.correlationId,
      causationId: context.causationId,
      occurredAt: context.now,
    };
  }
}
