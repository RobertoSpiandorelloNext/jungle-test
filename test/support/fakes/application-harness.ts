import { RelayOutboxUseCase, type RelayOutboxOptions } from '../../../src/application/outbox/relay-outbox';
import {
  type ProcessPendingReferencesOptions,
  ProcessPendingReferencesUseCase,
} from '../../../src/application/wagering/process-pending-references';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionOptions,
  SubmitWagerTransactionUseCase,
} from '../../../src/application/wagering/submit-wager-transaction';
import { TransactionProcessor } from '../../../src/application/wagering/transaction-processor';
import { GetWagerTransactionQuery } from '../../../src/application/wagering/wager-transaction-queries';
import { CreateWalletUseCase } from '../../../src/application/wallets/create-wallet';
import { ReconcileWalletUseCase } from '../../../src/application/wallets/reconcile-wallet';
import { GetWalletQuery, ListLedgerEntriesQuery } from '../../../src/application/wallets/wallet-queries';
import { Money } from '../../../src/domain/money/money';
import { ReferenceRetryPolicy, type ReferenceRetryPolicyProps } from '../../../src/domain/wagering/reference-retry-policy';
import { type SubmittableKind, WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { WAGER_TRANSACTION_REQUESTED } from '../../../src/interfaces/contracts/wager-transaction-request';
import { canonicalHash } from '../../../src/shared/canonical-json';
import { GAME_ID, PLAYER_ID, PROVIDER_ID, ROUND_ID } from './builders';
import { FakeEventPublisher } from './fake-event-publisher';
import { FixedClock } from './fixed-clock';
import { InMemoryDatabase } from './in-memory/in-memory-database';
import { InMemoryUnitOfWork } from './in-memory/in-memory-unit-of-work';
import { RecordingLogger } from './recording-logger';
import { RecordingMetrics } from './recording-metrics';
import { ScriptedFaultInjector } from './scripted-fault-injector';
import { SequentialIdGenerator } from './sequential-id-generator';

export const WAGER_CONSUMER_NAME = 'wager-transactions-consumer';

export interface ApplicationHarnessOptions {
  readonly startAt?: Date | string;
  readonly referenceRetry?: ReferenceRetryPolicyProps;
  readonly submit?: Partial<SubmitWagerTransactionOptions>;
  readonly pendingReferences?: Partial<ProcessPendingReferencesOptions>;
  readonly relay?: Partial<RelayOutboxOptions>;
}

interface ResolvedOptions {
  readonly submit: SubmitWagerTransactionOptions;
  readonly pendingReferences: ProcessPendingReferencesOptions;
  readonly relay: RelayOutboxOptions;
}

/** Mirrors the production wiring of src/modules/application.module.ts with test-friendly settings. */
export const HARNESS_DEFAULTS: ResolvedOptions = Object.freeze({
  submit: { lockTimeoutMs: 1_000, maxAttempts: 3 },
  pendingReferences: { batchSize: 50, leaseMs: 30_000, lockTimeoutMs: 1_000 },
  relay: { batchSize: 50, backoff: { baseDelayMs: 500, maxDelayMs: 60_000 } },
});

/** The application layer of one instance, wired to an in-memory unit of work. */
export interface ApplicationInstance {
  readonly uow: InMemoryUnitOfWork;
  readonly metrics: RecordingMetrics;
  readonly logger: RecordingLogger;
  readonly processor: TransactionProcessor;
  readonly submitWagerTransaction: SubmitWagerTransactionUseCase;
  readonly createWallet: CreateWalletUseCase;
  readonly getWallet: GetWalletQuery;
  readonly listLedgerEntries: ListLedgerEntriesQuery;
  readonly getWagerTransaction: GetWagerTransactionQuery;
  readonly reconcileWallet: ReconcileWalletUseCase;
  readonly processPendingReferences: ProcessPendingReferencesUseCase;
  readonly relayOutbox: RelayOutboxUseCase;
}

interface SharedDependencies {
  readonly clock: FixedClock;
  readonly ids: SequentialIdGenerator;
  readonly publisher: FakeEventPublisher;
  readonly faults: ScriptedFaultInjector;
  readonly referenceRetryPolicy: ReferenceRetryPolicy;
  readonly options: ResolvedOptions;
}

function wireInstance(
  uow: InMemoryUnitOfWork,
  shared: SharedDependencies,
  metrics: RecordingMetrics,
  logger: RecordingLogger,
): ApplicationInstance {
  const { clock, ids, publisher, faults, options } = shared;
  const processor = new TransactionProcessor(ids, shared.referenceRetryPolicy);
  return {
    uow,
    metrics,
    logger,
    processor,
    submitWagerTransaction: new SubmitWagerTransactionUseCase(uow, processor, clock, ids, metrics, logger, options.submit),
    createWallet: new CreateWalletUseCase(uow, clock, ids, logger),
    getWallet: new GetWalletQuery(uow),
    listLedgerEntries: new ListLedgerEntriesQuery(uow),
    getWagerTransaction: new GetWagerTransactionQuery(uow),
    reconcileWallet: new ReconcileWalletUseCase(uow, clock, ids, metrics, logger),
    processPendingReferences: new ProcessPendingReferencesUseCase(
      uow,
      processor,
      clock,
      ids,
      metrics,
      logger,
      options.pendingReferences,
    ),
    relayOutbox: new RelayOutboxUseCase(uow, publisher, clock, faults, metrics, logger, options.relay),
  };
}

/**
 * Composition root for application tests: every use case wired to the
 * in-memory database, a fixed clock, sequential ids and recording doubles.
 */
export class ApplicationHarness implements ApplicationInstance {
  readonly db = new InMemoryDatabase();
  readonly ids = new SequentialIdGenerator();
  readonly publisher = new FakeEventPublisher();
  readonly faults = new ScriptedFaultInjector();
  readonly metrics = new RecordingMetrics();
  readonly logger = new RecordingLogger();
  readonly clock: FixedClock;
  readonly referenceRetryPolicy: ReferenceRetryPolicy;
  readonly uow: InMemoryUnitOfWork;
  readonly processor: TransactionProcessor;
  readonly submitWagerTransaction: SubmitWagerTransactionUseCase;
  readonly createWallet: CreateWalletUseCase;
  readonly getWallet: GetWalletQuery;
  readonly listLedgerEntries: ListLedgerEntriesQuery;
  readonly getWagerTransaction: GetWagerTransactionQuery;
  readonly reconcileWallet: ReconcileWalletUseCase;
  readonly processPendingReferences: ProcessPendingReferencesUseCase;
  readonly relayOutbox: RelayOutboxUseCase;
  private readonly shared: SharedDependencies;

  constructor(options: ApplicationHarnessOptions = {}) {
    this.clock = new FixedClock(options.startAt);
    this.referenceRetryPolicy = ReferenceRetryPolicy.create(options.referenceRetry ?? ReferenceRetryPolicy.DEFAULTS);
    this.uow = new InMemoryUnitOfWork(this.db);
    this.shared = {
      clock: this.clock,
      ids: this.ids,
      publisher: this.publisher,
      faults: this.faults,
      referenceRetryPolicy: this.referenceRetryPolicy,
      options: {
        submit: { ...HARNESS_DEFAULTS.submit, ...options.submit },
        pendingReferences: { ...HARNESS_DEFAULTS.pendingReferences, ...options.pendingReferences },
        relay: { ...HARNESS_DEFAULTS.relay, ...options.relay },
      },
    };
    const instance = wireInstance(this.uow, this.shared, this.metrics, this.logger);
    this.processor = instance.processor;
    this.submitWagerTransaction = instance.submitWagerTransaction;
    this.createWallet = instance.createWallet;
    this.getWallet = instance.getWallet;
    this.listLedgerEntries = instance.listLedgerEntries;
    this.getWagerTransaction = instance.getWagerTransaction;
    this.reconcileWallet = instance.reconcileWallet;
    this.processPendingReferences = instance.processPendingReferences;
    this.relayOutbox = instance.relayOutbox;
  }

  /**
   * The application layer of ANOTHER instance on the same database. Its unit of
   * work bypasses the in-process lock emulation, so calling it from inside an
   * interceptor commits its writes in the middle of a running transaction of
   * this instance (a race the real row locks normally prevent).
   */
  anotherInstance(): ApplicationInstance {
    return wireInstance(
      new InMemoryUnitOfWork(this.db, { serialized: false }),
      this.shared,
      new RecordingMetrics(),
      new RecordingLogger(),
    );
  }

  openWallet(
    initialBalance = '1000.00',
    options: { readonly playerId?: string; readonly currency?: string } = {},
  ): Promise<Wallet> {
    return this.createWallet.execute({
      playerId: options.playerId ?? PLAYER_ID,
      initialBalance: Money.from({ amount: initialBalance, currency: options.currency ?? 'BRL' }),
      correlationId: 'corr-open-wallet',
    });
  }
}

export interface WagerCommandInput {
  readonly walletId: string;
  readonly kind?: SubmittableKind;
  /** Amount in BRL unless `currency` or `money` is given. */
  readonly amount?: string;
  readonly currency?: string;
  readonly money?: Money;
  readonly providerId?: string;
  readonly externalTransactionId?: string;
  readonly idempotencyKey?: string;
  readonly playerId?: string;
  readonly roundId?: string;
  readonly gameId?: string;
  readonly referenceExternalTransactionId?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
}

/**
 * Command as the HTTP controller builds it: the idempotency key comes from the
 * `Idempotency-Key` header (default `{providerId}:{externalTransactionId}`).
 */
export function httpCommand(input: WagerCommandInput): SubmitWagerTransactionCommand {
  const providerId = input.providerId ?? PROVIDER_ID;
  const externalTransactionId = input.externalTransactionId ?? 'transaction-123';
  return {
    providerId,
    externalTransactionId,
    idempotencyKey: input.idempotencyKey ?? `${providerId}:${externalTransactionId}`,
    playerId: input.playerId ?? PLAYER_ID,
    walletId: input.walletId,
    roundId: input.roundId ?? ROUND_ID,
    gameId: input.gameId ?? GAME_ID,
    kind: input.kind ?? WagerTransactionKind.Bet,
    money: input.money ?? Money.from({ amount: input.amount ?? '25.00', currency: input.currency ?? 'BRL' }),
    referenceExternalTransactionId: input.referenceExternalTransactionId,
    channel: 'http',
    correlationId: input.correlationId ?? `corr-${externalTransactionId}`,
    causationId: input.causationId,
  };
}

export interface SqsCommandInput extends WagerCommandInput {
  readonly messageId: string;
  /** Defaults to the hash of the message body (`type` + `data`). */
  readonly inboxPayloadHash?: string;
}

/**
 * Command as the SQS consumer builds it: de-duplicated by the persistent inbox
 * per (consumer, messageId), correlated and caused by the message.
 */
export function sqsCommand(input: SqsCommandInput): SubmitWagerTransactionCommand {
  const base = httpCommand(input);
  const data = {
    providerId: base.providerId,
    externalTransactionId: base.externalTransactionId,
    idempotencyKey: base.idempotencyKey,
    playerId: base.playerId,
    walletId: base.walletId,
    roundId: base.roundId,
    gameId: base.gameId,
    kind: base.kind,
    money: base.money.toJSON(),
    referenceExternalTransactionId: base.referenceExternalTransactionId,
  };
  return {
    ...base,
    channel: 'sqs',
    correlationId: input.correlationId ?? input.messageId,
    causationId: input.causationId ?? input.messageId,
    inbox: {
      consumerName: WAGER_CONSUMER_NAME,
      messageId: input.messageId,
      payloadHash: input.inboxPayloadHash ?? canonicalHash({ type: WAGER_TRANSACTION_REQUESTED, data }),
    },
  };
}
