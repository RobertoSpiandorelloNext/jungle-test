import { Module } from '@nestjs/common';
import { RelayOutboxUseCase } from '../application/outbox/relay-outbox';
import { EVENT_PUBLISHER, type EventPublisher } from '../application/ports/event-publisher';
import { APP_LOGGER, type AppLogger } from '../application/ports/logger';
import { WALLET_METRICS, type WalletMetrics } from '../application/ports/metrics';
import { UNIT_OF_WORK, type UnitOfWork } from '../application/ports/unit-of-work';
import { ProcessPendingReferencesUseCase } from '../application/wagering/process-pending-references';
import { SubmitWagerTransactionUseCase } from '../application/wagering/submit-wager-transaction';
import { TransactionProcessor } from '../application/wagering/transaction-processor';
import { GetWagerTransactionQuery } from '../application/wagering/wager-transaction-queries';
import { CreateWalletUseCase } from '../application/wallets/create-wallet';
import { ReconcileWalletUseCase } from '../application/wallets/reconcile-wallet';
import { GetWalletQuery, ListLedgerEntriesQuery } from '../application/wallets/wallet-queries';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { ReferenceRetryPolicy } from '../domain/wagering/reference-retry-policy';
import { CLOCK, type Clock } from '../shared/clock';
import { FAULT_INJECTOR, type FaultInjector } from '../shared/fault-injection';
import { ID_GENERATOR, type IdGenerator } from '../shared/ids';

/** Attempts for races resolved by re-reading (unique violations) and for deadlocks. */
const SUBMIT_MAX_ATTEMPTS = 3;

/**
 * Wires the framework-free application layer. Use cases are plain classes; this
 * module builds them with factories so neither domain nor application code
 * depends on NestJS decorators. The class itself is the injection token.
 */
@Module({
  providers: [
    {
      provide: ReferenceRetryPolicy,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        ReferenceRetryPolicy.create({
          maxAttempts: config.pendingReference.maxAttempts,
          baseDelayMs: config.pendingReference.baseDelayMs,
          maxDelayMs: config.pendingReference.maxDelayMs,
        }),
    },
    {
      provide: TransactionProcessor,
      inject: [ID_GENERATOR, ReferenceRetryPolicy],
      useFactory: (ids: IdGenerator, policy: ReferenceRetryPolicy) => new TransactionProcessor(ids, policy),
    },
    {
      provide: SubmitWagerTransactionUseCase,
      inject: [UNIT_OF_WORK, TransactionProcessor, CLOCK, ID_GENERATOR, WALLET_METRICS, APP_LOGGER, APP_CONFIG],
      useFactory: (
        uow: UnitOfWork,
        processor: TransactionProcessor,
        clock: Clock,
        ids: IdGenerator,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new SubmitWagerTransactionUseCase(uow, processor, clock, ids, metrics, logger, {
          lockTimeoutMs: config.database.lockTimeoutMs,
          maxAttempts: SUBMIT_MAX_ATTEMPTS,
        }),
    },
    {
      provide: CreateWalletUseCase,
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR, APP_LOGGER],
      useFactory: (uow: UnitOfWork, clock: Clock, ids: IdGenerator, logger: AppLogger) =>
        new CreateWalletUseCase(uow, clock, ids, logger),
    },
    {
      provide: GetWalletQuery,
      inject: [UNIT_OF_WORK],
      useFactory: (uow: UnitOfWork) => new GetWalletQuery(uow),
    },
    {
      provide: ListLedgerEntriesQuery,
      inject: [UNIT_OF_WORK],
      useFactory: (uow: UnitOfWork) => new ListLedgerEntriesQuery(uow),
    },
    {
      provide: GetWagerTransactionQuery,
      inject: [UNIT_OF_WORK],
      useFactory: (uow: UnitOfWork) => new GetWagerTransactionQuery(uow),
    },
    {
      provide: ReconcileWalletUseCase,
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR, WALLET_METRICS, APP_LOGGER],
      useFactory: (uow: UnitOfWork, clock: Clock, ids: IdGenerator, metrics: WalletMetrics, logger: AppLogger) =>
        new ReconcileWalletUseCase(uow, clock, ids, metrics, logger),
    },
    {
      provide: ProcessPendingReferencesUseCase,
      inject: [UNIT_OF_WORK, TransactionProcessor, CLOCK, ID_GENERATOR, WALLET_METRICS, APP_LOGGER, APP_CONFIG],
      useFactory: (
        uow: UnitOfWork,
        processor: TransactionProcessor,
        clock: Clock,
        ids: IdGenerator,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new ProcessPendingReferencesUseCase(uow, processor, clock, ids, metrics, logger, {
          batchSize: config.pendingReference.batchSize,
          leaseMs: config.pendingReference.leaseMs,
          lockTimeoutMs: config.database.lockTimeoutMs,
        }),
    },
    {
      provide: RelayOutboxUseCase,
      inject: [UNIT_OF_WORK, EVENT_PUBLISHER, CLOCK, FAULT_INJECTOR, WALLET_METRICS, APP_LOGGER, APP_CONFIG],
      useFactory: (
        uow: UnitOfWork,
        publisher: EventPublisher,
        clock: Clock,
        faults: FaultInjector,
        metrics: WalletMetrics,
        logger: AppLogger,
        config: AppConfig,
      ) =>
        new RelayOutboxUseCase(uow, publisher, clock, faults, metrics, logger, {
          batchSize: config.outbox.batchSize,
          backoff: { baseDelayMs: config.outbox.retryBaseMs, maxDelayMs: config.outbox.retryMaxMs },
        }),
    },
  ],
  exports: [
    SubmitWagerTransactionUseCase,
    CreateWalletUseCase,
    GetWalletQuery,
    ListLedgerEntriesQuery,
    GetWagerTransactionQuery,
    ReconcileWalletUseCase,
    ProcessPendingReferencesUseCase,
    RelayOutboxUseCase,
  ],
})
export class ApplicationModule {}
