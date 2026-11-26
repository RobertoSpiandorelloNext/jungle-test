import { InboxMessage } from '../../domain/messaging/inbox-message';
import { Money } from '../../domain/money/money';
import { type SubmittableKind, WagerTransaction } from '../../domain/wagering/wager-transaction';
import { type Clock } from '../../shared/clock';
import { type IdGenerator } from '../../shared/ids';
import {
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  TransientInfrastructureError,
  UniqueViolationError,
  WalletNotFoundError,
} from '../errors';
import { type AppLogger } from '../ports/logger';
import { type Channel, type LockConflictReason, type WalletMetrics } from '../ports/metrics';
import { type TransactionScope, type UnitOfWork } from '../ports/unit-of-work';
import { wagerPayloadHash } from './payload-hash';
import { TransactionProcessor } from './transaction-processor';

export interface InboxContext {
  readonly consumerName: string;
  readonly messageId: string;
  /** Hash of the whole message body; same id + different body = conflict. */
  readonly payloadHash: string;
}

export interface SubmitWagerTransactionCommand {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: SubmittableKind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;
  readonly channel: Channel;
  readonly correlationId: string;
  readonly causationId?: string;
  /** Present when the command comes from a queue: de-duplicated by the persistent inbox. */
  readonly inbox?: InboxContext;
}

export type SubmitWagerTransactionResult =
  | { readonly type: 'completed'; readonly transaction: WagerTransaction; readonly idempotentReplay: boolean }
  /** The inbox already holds this message: its effects are committed, just acknowledge it. */
  | { readonly type: 'duplicate-message'; readonly transaction: WagerTransaction | null };

export interface SubmitWagerTransactionOptions {
  readonly lockTimeoutMs: number;
  /** Attempts for races resolved by re-reading (unique violations) and for deadlocks. */
  readonly maxAttempts: number;
}

const IDENTITY_CONSTRAINTS = new Set(['uq_wager_tx_provider_idempotency', 'uq_wager_tx_provider_external']);
const RETRYABLE_TRANSIENT = new Set(['DEADLOCK', 'SERIALIZATION_FAILURE', 'CONCURRENCY_CONFLICT']);
const LOCK_CONFLICT_REASONS: Partial<Record<string, LockConflictReason>> = {
  LOCK_TIMEOUT: 'lock_timeout',
  DEADLOCK: 'deadlock',
  SERIALIZATION_FAILURE: 'serialization',
  CONCURRENCY_CONFLICT: 'version_mismatch',
};

/**
 * Single entry point for provider operations, shared by the HTTP API and the SQS
 * consumer.
 *
 * Idempotency is persistent: the (providerId, idempotencyKey) unique constraint
 * is the source of truth. Concurrency is controlled per wallet with a row lock
 * (`SELECT ... FOR UPDATE`), so operations on the same wallet are serialized
 * across all instances while different wallets proceed in parallel.
 */
export class SubmitWagerTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly processor: TransactionProcessor,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: WalletMetrics,
    private readonly logger: AppLogger,
    private readonly options: SubmitWagerTransactionOptions,
  ) {}

  async execute(command: SubmitWagerTransactionCommand): Promise<SubmitWagerTransactionResult> {
    const startedAt = performance.now();
    const payloadHash = wagerPayloadHash({ ...command, money: command.money.toJSON() });
    try {
      // Domain validation (kind, reference rules, amount) before touching the database.
      this.buildTransaction(command, payloadHash, this.clock.now());
      const result = await this.executeWithRetries(command, payloadHash);
      this.recordOutcome(command, result);
      this.metrics.processingDuration(
        { channel: command.channel, outcome: outcomeLabel(result) },
        (performance.now() - startedAt) / 1000,
      );
      return result;
    } catch (error) {
      this.recordFailure(command, error);
      this.metrics.processingDuration(
        { channel: command.channel, outcome: 'error' },
        (performance.now() - startedAt) / 1000,
      );
      throw error;
    }
  }

  private async executeWithRetries(
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
  ): Promise<SubmitWagerTransactionResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.attempt(command, payloadHash);
      } catch (error) {
        this.observeLockConflict(error);
        if (attempt >= this.options.maxAttempts || !this.isRetryable(error)) throw error;
        const reason = error instanceof UniqueViolationError ? error.constraint : (error as TransientInfrastructureError).reason;
        this.metrics.retry({ component: 'use_case', reason });
        if (error instanceof TransientInfrastructureError) {
          await sleep(5 + Math.floor(Math.random() * 20 * attempt));
        }
      }
    }
  }

  private observeLockConflict(error: unknown): void {
    if (!(error instanceof TransientInfrastructureError)) return;
    const reason = LOCK_CONFLICT_REASONS[error.reason];
    if (reason !== undefined) this.metrics.lockConflict({ reason });
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof UniqueViolationError) return IDENTITY_CONSTRAINTS.has(error.constraint);
    return error instanceof TransientInfrastructureError && RETRYABLE_TRANSIENT.has(error.reason);
  }

  private async attempt(
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
  ): Promise<SubmitWagerTransactionResult> {
    // Fast path: terminal outcomes are immutable, so a replay needs no wallet lock.
    const known = await this.uow.run(
      (scope) => scope.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey),
      { readOnly: true },
    );
    // payload_hash is immutable (wager_tx_state_guard), so the comparison needs no lock:
    // a reused key with another payload is a conflict whatever the original's status.
    if (known !== null) this.assertSamePayload(known, command, payloadHash);
    if (known?.isTerminal() === true) {
      if (command.inbox !== undefined) {
        const inbox = command.inbox;
        const duplicate = await this.uow.run((scope) => this.registerInbox(scope, inbox));
        if (duplicate) return { type: 'duplicate-message', transaction: known };
      }
      return { type: 'completed', transaction: known, idempotentReplay: true };
    }

    return this.uow.run((scope) => this.processLocked(scope, command, payloadHash), {
      lockTimeoutMs: this.options.lockTimeoutMs,
    });
  }

  private async processLocked(
    scope: TransactionScope,
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
  ): Promise<SubmitWagerTransactionResult> {
    // Lock order everywhere: inbox key -> wallet row -> transaction rows.
    if (command.inbox !== undefined && (await this.registerInbox(scope, command.inbox))) {
      const transaction = await scope.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey);
      return { type: 'duplicate-message', transaction };
    }

    const wallet = await scope.wallets.lockById(command.walletId);
    if (wallet === null) throw new WalletNotFoundError(command.walletId);

    const context = {
      now: this.clock.now(),
      correlationId: command.correlationId,
      causationId: command.causationId,
    };
    const existing = await scope.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey, {
      forUpdate: true,
    });
    if (existing !== null) {
      this.assertSamePayload(existing, command, payloadHash);
      if (existing.isPendingReference()) {
        await this.processor.process(scope, existing, wallet, 'provider-retry', context);
      }
      return { type: 'completed', transaction: existing, idempotentReplay: true };
    }

    const sameExternalId = await scope.transactions.findByExternalId(command.providerId, command.externalTransactionId);
    if (sameExternalId !== null) {
      throw new ExternalTransactionConflictError(command.providerId, command.externalTransactionId, sameExternalId.id);
    }

    // A fresh instance per attempt: a rolled-back attempt may have mutated the previous one.
    const transaction = this.buildTransaction(command, payloadHash, context.now);
    await this.processor.process(scope, transaction, wallet, 'new', context);
    return { type: 'completed', transaction, idempotentReplay: false };
  }

  private buildTransaction(command: SubmitWagerTransactionCommand, payloadHash: string, now: Date): WagerTransaction {
    return WagerTransaction.create({
      id: this.ids.next(),
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money: command.money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      correlationId: command.correlationId,
      createdAt: now,
    });
  }

  /** Returns true when the message was already consumed (duplicate delivery). */
  private async registerInbox(scope: TransactionScope, inbox: InboxContext): Promise<boolean> {
    const now = this.clock.now();
    const message = InboxMessage.receive({
      messageId: inbox.messageId,
      consumerName: inbox.consumerName,
      payloadHash: inbox.payloadHash,
      receivedAt: now,
    });
    message.markProcessed(now);
    const stored = await scope.inbox.tryInsert(message);
    if (stored === null) return false;
    if (!stored.matchesPayload(inbox.payloadHash)) throw new InboxConflictError(inbox.messageId);
    return true;
  }

  private assertSamePayload(
    existing: WagerTransaction,
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
  ): void {
    if (!existing.matchesPayload(payloadHash)) {
      throw new IdempotencyConflictError(command.idempotencyKey, existing.id);
    }
  }

  private recordOutcome(command: SubmitWagerTransactionCommand, result: SubmitWagerTransactionResult): void {
    if (result.type === 'duplicate-message') {
      this.metrics.duplicateDetected({ layer: 'inbox', channel: command.channel });
      this.logger.info(
        { providerId: command.providerId, walletId: command.walletId, transactionId: result.transaction?.id },
        'duplicate message ignored',
      );
      return;
    }
    const { transaction, idempotentReplay } = result;
    if (idempotentReplay) {
      this.metrics.duplicateDetected({ layer: 'idempotency', channel: command.channel });
    }
    this.metrics.transactionCompleted({
      kind: transaction.kind,
      status: transaction.status,
      channel: command.channel,
      replay: idempotentReplay,
    });
    this.logger.info(
      {
        providerId: transaction.providerId,
        walletId: transaction.walletId,
        transactionId: transaction.id,
        kind: transaction.kind,
        status: transaction.status,
        failureCode: transaction.failureCode,
        idempotentReplay,
      },
      'wager transaction handled',
    );
  }

  private recordFailure(command: SubmitWagerTransactionCommand, error: unknown): void {
    const fields = { providerId: command.providerId, walletId: command.walletId };
    if (error instanceof IdempotencyConflictError) {
      this.metrics.idempotencyConflict({ type: 'idempotency_key', channel: command.channel });
      this.logger.warn({ ...fields, transactionId: error.existingTransactionId }, 'idempotency key conflict');
    } else if (error instanceof ExternalTransactionConflictError) {
      this.metrics.idempotencyConflict({ type: 'external_id', channel: command.channel });
      this.logger.warn({ ...fields, transactionId: error.existingTransactionId }, 'external transaction id conflict');
    } else if (error instanceof InboxConflictError) {
      this.metrics.idempotencyConflict({ type: 'inbox', channel: command.channel });
      this.logger.warn(fields, 'inbox message conflict');
    } else if (error instanceof TransientInfrastructureError) {
      this.logger.warn({ ...fields, reason: error.reason }, 'transient failure while handling wager transaction');
    }
  }
}

function outcomeLabel(result: SubmitWagerTransactionResult): string {
  if (result.type === 'duplicate-message') return 'duplicate';
  return result.idempotentReplay ? 'replay' : result.transaction.status.toLowerCase();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
