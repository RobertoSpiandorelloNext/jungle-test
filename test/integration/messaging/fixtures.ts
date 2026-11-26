import { randomUUID } from 'node:crypto';
import { type AppLogger } from '../../../src/application/ports/logger';
import { NOOP_METRICS, type SqsResult, type WalletMetrics } from '../../../src/application/ports/metrics';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionResult,
} from '../../../src/application/wagering/submit-wager-transaction';
import { Money } from '../../../src/domain/money/money';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { WagerTransaction } from '../../../src/domain/wagering/wager-transaction';
import { QueueUrlResolver } from '../../../src/infrastructure/messaging/queue-url-resolver';
import { SqsClients } from '../../../src/infrastructure/messaging/sqs-clients';
import {
  WagerTransactionConsumer,
  type WagerTransactionConsumerOptions,
  wagerConsumerOptions,
} from '../../../src/interfaces/messaging/wager-transaction.consumer';
import { SystemClock } from '../../../src/shared/clock';
import { type FaultInjector, type FaultPoint } from '../../../src/shared/fault-injection';
import { currentLogContext, type LogContext } from '../../../src/shared/log-context';
import { type TestQueues } from '../../support/sqs';

/*
 * Test doubles for the messaging integration tests. SQS is always the real
 * MiniStack queue; only the use case behind the consumer is stubbed (the
 * persistence-backed end-to-end flow is covered by the database test suites).
 */

export interface RecordedRetry {
  readonly component: string;
  readonly reason: string;
}

export class RecordingMetrics {
  readonly sqsResults: SqsResult[] = [];
  readonly retries: RecordedRetry[] = [];
  readonly dlqDepths: Array<{ readonly queue: string; readonly messages: number }> = [];

  readonly port: WalletMetrics = {
    ...NOOP_METRICS,
    sqsMessage: ({ result }) => {
      this.sqsResults.push(result);
    },
    retry: (labels) => {
      this.retries.push(labels);
    },
    dlqDepth: (queue, messages) => {
      this.dlqDepths.push({ queue, messages });
    },
  };

  count(result: SqsResult): number {
    return this.sqsResults.filter((recorded) => recorded === result).length;
  }
}

export interface LogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: Record<string, unknown>;
  readonly message: string;
  /** Log context (AsyncLocalStorage) active when the entry was written. */
  readonly context: Readonly<LogContext> | undefined;
}

export class RecordingLogger implements AppLogger {
  readonly entries: LogEntry[] = [];

  debug(fields: Record<string, unknown>, message: string): void {
    this.record('debug', fields, message);
  }

  info(fields: Record<string, unknown>, message: string): void {
    this.record('info', fields, message);
  }

  warn(fields: Record<string, unknown>, message: string): void {
    this.record('warn', fields, message);
  }

  error(fields: Record<string, unknown>, message: string): void {
    this.record('error', fields, message);
  }

  withMessage(fragment: string): LogEntry[] {
    return this.entries.filter((entry) => entry.message.includes(fragment));
  }

  private record(level: LogEntry['level'], fields: Record<string, unknown>, message: string): void {
    const context = currentLogContext();
    this.entries.push({ level, fields, message, context: context === undefined ? undefined : { ...context } });
  }
}

/** Records the crash points instead of killing the process. */
export class RecordingFaults implements FaultInjector {
  readonly hits: FaultPoint[] = [];

  hit(point: FaultPoint): void {
    this.hits.push(point);
  }
}

export interface SubmitCall {
  readonly command: SubmitWagerTransactionCommand;
  /** 1 for the first delivery of a message id, 2 for its first redelivery... */
  readonly attempt: number;
  readonly startedAt: number;
  finishedAt: number | undefined;
}

export type SubmitBehavior = (
  command: SubmitWagerTransactionCommand,
  attempt: number,
) => Promise<SubmitWagerTransactionResult>;

/** Stands in for SubmitWagerTransactionUseCase and records every call. */
export class StubSubmitter {
  readonly calls: SubmitCall[] = [];
  maxConcurrent = 0;
  private running = 0;
  private readonly attempts = new Map<string, number>();

  constructor(private readonly behavior: SubmitBehavior = async (command) => processedResult(command)) {}

  async execute(command: SubmitWagerTransactionCommand): Promise<SubmitWagerTransactionResult> {
    const key = command.inbox?.messageId ?? command.idempotencyKey;
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempt);
    const call: SubmitCall = { command, attempt, startedAt: performance.now(), finishedAt: undefined };
    this.calls.push(call);
    this.running += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.running);
    try {
      return await this.behavior(command, attempt);
    } finally {
      this.running -= 1;
      call.finishedAt = performance.now();
    }
  }

  callsFor(externalTransactionId: string): SubmitCall[] {
    return this.calls.filter((call) => call.command.externalTransactionId === externalTransactionId);
  }
}

/** A transaction built from the command, already PROCESSED (or REJECTED). */
export function processedResult(
  command: SubmitWagerTransactionCommand,
  outcome: 'processed' | 'rejected' = 'processed',
): SubmitWagerTransactionResult {
  const now = new Date();
  const transaction = WagerTransaction.create({
    id: randomUUID(),
    providerId: command.providerId,
    externalTransactionId: command.externalTransactionId,
    idempotencyKey: command.idempotencyKey,
    payloadHash: 'a'.repeat(64),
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
  const balance = Money.from({ amount: '100.00', currency: command.money.currency });
  if (outcome === 'processed') {
    transaction.markProcessed(undefined, now, balance);
  } else {
    transaction.reject(FailureCode.InsufficientFunds, now, balance);
  }
  return { type: 'completed', transaction, idempotentReplay: false };
}

export interface ConsumerHarness {
  readonly consumer: WagerTransactionConsumer;
  /** The consumer's own clients (e.g. to observe its long polls). */
  readonly clients: SqsClients;
  readonly metrics: RecordingMetrics;
  readonly logger: RecordingLogger;
  readonly faults: RecordingFaults;
  /** Stops the consumer and closes its SQS clients. */
  close(): Promise<void>;
}

/** Consumer on the test queues, built without Nest. Not started. */
export function createConsumer(
  queues: TestQueues,
  submitter: StubSubmitter,
  overrides: Partial<WagerTransactionConsumerOptions> = {},
): ConsumerHarness {
  const clients = SqsClients.create(queues.sqs);
  const metrics = new RecordingMetrics();
  const logger = new RecordingLogger();
  const faults = new RecordingFaults();
  const consumer = new WagerTransactionConsumer(
    {
      submitter,
      clients,
      queues: new QueueUrlResolver(clients.publisher),
      faults,
      clock: new SystemClock(),
      metrics: metrics.port,
      logger,
    },
    { ...wagerConsumerOptions({ sqs: queues.sqs, shutdownGraceMs: 5_000 }), ...overrides },
  );
  return {
    consumer,
    clients,
    metrics,
    logger,
    faults,
    close: async () => {
      await consumer.stop();
      clients.destroy();
    },
  };
}

/** Polls `condition` until it holds; fails with `description` after `timeoutMs`. */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${description}`);
    await Bun.sleep(intervalMs);
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let settle: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value) => settle?.(value) };
}
