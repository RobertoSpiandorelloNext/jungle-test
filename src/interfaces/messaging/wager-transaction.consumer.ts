import { ReceiveMessageCommand, type ReceiveMessageCommandOutput } from '@aws-sdk/client-sqs';
import { type AppLogger } from '../../application/ports/logger';
import { type SqsResult, type WalletMetrics } from '../../application/ports/metrics';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionResult,
  type SubmitWagerTransactionUseCase,
} from '../../application/wagering/submit-wager-transaction';
import type { AppConfig } from '../../config/app-config';
import { type QueueUrlResolver } from '../../infrastructure/messaging/queue-url-resolver';
import { type SqsClients } from '../../infrastructure/messaging/sqs-clients';
import { describeError } from '../../infrastructure/messaging/sqs-errors';
import {
  type DeadLetterRecord,
  type ReceivedSqsMessage,
  SqsMessageActions,
  toReceivedSqsMessage,
} from '../../infrastructure/messaging/sqs-message-actions';
import { type Clock } from '../../shared/clock';
import { type FaultInjector } from '../../shared/fault-injection';
import { type BackgroundWorker } from '../../shared/lifecycle';
import { runWithLogContext } from '../../shared/log-context';
import { InterruptibleDelay, settlesWithin, sleep } from '../workers/interruptible-delay';
import { classifyConsumerError, type ConsumerFailure } from './consumer-failure';
import { GroupOrderedExecutor, type ItemResult } from './group-ordered-executor';
import { parseWagerMessage } from './wager-message-parser';

/** The consumer only needs the entry point shared with the HTTP API. */
export type WagerTransactionSubmitter = Pick<SubmitWagerTransactionUseCase, 'execute'>;

export interface WagerConsumerDependencies {
  readonly submitter: WagerTransactionSubmitter;
  /** `consumer` runs the long polls; `publisher` settles messages and feeds the DLQ. */
  readonly clients: SqsClients;
  readonly queues: QueueUrlResolver;
  readonly faults: FaultInjector;
  readonly clock: Clock;
  readonly metrics: WalletMetrics;
  readonly logger: AppLogger;
}

export interface WagerTransactionConsumerOptions {
  readonly queueName: string;
  readonly deadLetterQueueName: string;
  readonly waitTimeSeconds: number;
  readonly visibilityTimeoutSeconds: number;
  readonly maxMessages: number;
  /** Application-level attempt limit (ApproximateReceiveCount) for transient failures. */
  readonly maxReceiveCount: number;
  /** Message groups processed at the same time. */
  readonly concurrency: number;
  readonly retryBaseSeconds: number;
  readonly retryMaxSeconds: number;
  /** How long `stop()` waits for in-flight messages. */
  readonly shutdownGraceMs: number;
}

export function wagerConsumerOptions(
  config: Pick<AppConfig, 'sqs' | 'shutdownGraceMs'>,
): WagerTransactionConsumerOptions {
  const { sqs } = config;
  return {
    queueName: sqs.wagerQueueName,
    deadLetterQueueName: sqs.wagerDlqName,
    waitTimeSeconds: sqs.waitTimeSeconds,
    visibilityTimeoutSeconds: sqs.visibilityTimeoutSeconds,
    maxMessages: sqs.maxMessages,
    maxReceiveCount: sqs.maxReceiveCount,
    concurrency: sqs.consumerConcurrency,
    retryBaseSeconds: sqs.retryBaseSeconds,
    retryMaxSeconds: sqs.retryMaxSeconds,
    shutdownGraceMs: config.shutdownGraceMs,
  };
}

/** Visibility delay before retry number `receiveCount`: base * 2^(receiveCount - 1), capped. */
export function retryDelaySeconds(receiveCount: number, baseSeconds: number, maxSeconds: number): number {
  const exponent = Math.min(Math.max(receiveCount - 1, 0), 30);
  return Math.min(baseSeconds * 2 ** exponent, maxSeconds);
}

/** ReceiveMessage returns at most 10 messages and waits at most 20 s. */
const MAX_RECEIVE_BATCH = 10;
const MAX_WAIT_TIME_SECONDS = 20;
/** Added to the wait time of an aborted long poll before the broker is assumed to have dropped it. */
const ABANDONED_POLL_MARGIN_MS = 250;
const RECEIVE_RETRY_BASE_MS = 500;
const RECEIVE_RETRY_MAX_MS = 30_000;
/** Pause between empty receives when long polling is disabled (WaitTimeSeconds = 0). */
const SHORT_POLL_IDLE_MS = 1_000;
/**
 * Transient reasons that mean a dependency is down for every message, not only for
 * the one that failed: receiving pauses for the retry delay, so messages still
 * waiting in the queue do not spend their attempts during the outage.
 */
const OUTAGE_REASONS: ReadonlySet<string> = new Set(['DATABASE_UNAVAILABLE']);

type ReleaseReason = 'group-halted' | 'shutdown';

/**
 * Consumes `WagerTransactionRequested` messages from the wager FIFO queue and
 * submits them through the same use case as the HTTP API.
 *
 * Ordering: messages of one MessageGroupId (one wallet) are processed one at a time
 * in receive order; different groups run concurrently up to `concurrency`. When a
 * message stays in the queue (retry), the messages queued behind it in the same
 * group are handed back (visibility 0) so the group is redelivered in order.
 *
 * Settlement, never before the SQL transaction of the use case ended:
 * - ack (DeleteMessage): the use case returned (it committed), whatever the
 *   transaction status (business rejections are terminal outcomes), or reported a
 *   duplicate delivery;
 * - dead-letter queue: invalid messages and permanent errors (conflicts, unknown
 *   wallet, domain validation), or transient errors once ApproximateReceiveCount
 *   reaches the attempt limit; the queue RedrivePolicy is only the backstop for
 *   crash loops;
 * - retry: transient errors postpone the message with exponential backoff
 *   (ChangeMessageVisibility) and keep it in the queue. While the database is
 *   unavailable, receiving also pauses for the retry delay.
 * A crash between commit and ack causes a redelivery that the persistent inbox
 * reports as a duplicate, so effects are applied exactly once.
 *
 * Shutdown: `stop()` aborts the long poll, waits up to `shutdownGraceMs` for
 * in-flight messages, hands back the messages that were received but not started
 * and resolves. Aborting only closes the connection: the broker may keep serving
 * the abandoned poll for the rest of its wait time and give it any message that
 * becomes visible meanwhile, where nobody would process it until its visibility
 * timeout expires. The hand-back therefore waits until that window has passed
 * (within the grace period); a message of a group whose in-flight message just
 * finished would otherwise be swallowed right after being released. Messages that
 * other producers make visible inside the window can still be taken by it: they are
 * redelivered after their visibility timeout (a delay, never a loss or a duplicate
 * effect). Messages still running after the grace period return the same way.
 */
export class WagerTransactionConsumer implements BackgroundWorker {
  readonly name = 'wager-transactions-consumer';
  readonly role = 'consumer';

  private readonly actions: SqsMessageActions;
  private readonly executor: GroupOrderedExecutor<ReceivedSqsMessage>;
  private readonly delay = new InterruptibleDelay();
  private readonly abort = new AbortController();
  private readonly aborted: Promise<void>;
  private loop: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  /** `performance.now()` until which no new messages are received (dependency outage). */
  private receivePausedUntil = 0;
  /** `performance.now()` when the ReceiveMessage request in flight was sent. */
  private pollStartedAt: number | undefined;

  private readonly submitter: WagerTransactionSubmitter;
  private readonly clients: SqsClients;
  private readonly queues: QueueUrlResolver;
  private readonly faults: FaultInjector;
  private readonly clock: Clock;
  private readonly metrics: WalletMetrics;
  private readonly logger: AppLogger;

  constructor(
    dependencies: WagerConsumerDependencies,
    private readonly options: WagerTransactionConsumerOptions,
  ) {
    this.submitter = dependencies.submitter;
    this.clients = dependencies.clients;
    this.queues = dependencies.queues;
    this.faults = dependencies.faults;
    this.clock = dependencies.clock;
    this.metrics = dependencies.metrics;
    this.logger = dependencies.logger;
    this.actions = new SqsMessageActions(
      this.clients.publisher,
      this.queues,
      options.queueName,
      options.deadLetterQueueName,
    );
    this.executor = new GroupOrderedExecutor<ReceivedSqsMessage>(options.concurrency, {
      process: (message) => this.handle(message),
      onHalted: (messages) => this.release(messages, 'group-halted'),
      onError: (error) =>
        this.logger.error({ error: describeError(error) }, 'unexpected error while handling an SQS message'),
    });
    this.aborted = new Promise((resolve) => {
      this.abort.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  }

  start(): void {
    if (this.loop !== undefined || this.stopping !== undefined) return;
    this.logger.info(
      { queue: this.options.queueName, concurrency: this.options.concurrency },
      'SQS wager consumer started',
    );
    // The loop handles its own failures; this guard only keeps a programming error
    // from surfacing as an unhandled rejection.
    this.loop = this.pollLoop().catch((error: unknown) => {
      this.logger.error({ error: describeError(error) }, 'SQS wager consumer loop terminated unexpectedly');
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  /** Long-poll wait, within the SQS maximum. */
  private get waitTimeSeconds(): number {
    return Math.min(Math.max(this.options.waitTimeSeconds, 0), MAX_WAIT_TIME_SECONDS);
  }

  // ---- receiving --------------------------------------------------------

  private async pollLoop(): Promise<void> {
    const signal = this.abort.signal;
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      await this.waitUntilReceiving(signal);
      if (signal.aborted) break;
      let received: ReceivedSqsMessage[];
      try {
        received = await this.receive(signal);
      } catch (error) {
        if (signal.aborted) break;
        consecutiveFailures += 1;
        await this.backOffAfterReceiveFailure(error, consecutiveFailures);
        continue;
      }
      consecutiveFailures = 0;
      await this.dispatch(received, signal);
    }
  }

  /**
   * Waits for a free group slot (received messages spend their visibility timeout
   * while they wait for one) and for the end of an outage pause.
   */
  private async waitUntilReceiving(signal: AbortSignal): Promise<void> {
    await Promise.race([this.executor.whenCapacityAvailable(), this.aborted]);
    let pausedForMs = this.receivePausedUntil - performance.now();
    while (pausedForMs > 0 && !signal.aborted) {
      await this.delay.wait(pausedForMs);
      pausedForMs = this.receivePausedUntil - performance.now();
    }
  }

  private async dispatch(received: readonly ReceivedSqsMessage[], signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      // Received while stopping. The broker answered this poll, so no abandoned
      // request can take them again: hand them back untouched right away.
      await this.release(received, 'shutdown');
      return;
    }
    for (const message of received) this.executor.enqueue(message.groupId, message);
    if (received.length === 0 && this.waitTimeSeconds === 0) {
      await this.delay.wait(SHORT_POLL_IDLE_MS);
    }
  }

  private async backOffAfterReceiveFailure(error: unknown, consecutiveFailures: number): Promise<void> {
    const retryInMs = Math.min(
      RECEIVE_RETRY_BASE_MS * 2 ** Math.min(consecutiveFailures - 1, 16),
      RECEIVE_RETRY_MAX_MS,
    );
    this.metrics.retry({ component: 'consumer', reason: 'RECEIVE_FAILED' });
    this.logger.warn(
      { queue: this.options.queueName, error: describeError(error), consecutiveFailures, retryInMs },
      'receiving from SQS failed',
    );
    await this.delay.wait(retryInMs);
  }

  private async receive(signal: AbortSignal): Promise<ReceivedSqsMessage[]> {
    const queueUrl = await this.queues.resolve(this.options.queueName, signal);
    this.pollStartedAt = performance.now();
    let response: ReceiveMessageCommandOutput;
    try {
      response = await this.clients.consumer.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: Math.min(this.options.maxMessages, MAX_RECEIVE_BATCH),
          WaitTimeSeconds: this.waitTimeSeconds,
          VisibilityTimeout: this.options.visibilityTimeoutSeconds,
          MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
        }),
        { abortSignal: signal },
      );
    } finally {
      this.pollStartedAt = undefined;
    }
    const received: ReceivedSqsMessage[] = [];
    for (const raw of response.Messages ?? []) {
      const message = toReceivedSqsMessage(raw);
      if (message === undefined) {
        this.logger.warn({ queue: this.options.queueName }, 'ignoring an SQS message without id or receipt handle');
      } else {
        received.push(message);
      }
    }
    return received;
  }

  // ---- handling one message ---------------------------------------------

  /** `continue`: the message left the queue; `halt`: it stays and blocks its group. */
  private async handle(message: ReceivedSqsMessage): Promise<ItemResult> {
    const parsed = parseWagerMessage(message.body);
    if (!parsed.valid) {
      return runWithLogContext({ messageId: message.sqsMessageId }, () =>
        this.deadLetter(message, {
          failureReason: parsed.reason,
          failureCode: parsed.code,
          failureDetail: parsed.detail,
        }),
      );
    }
    const { envelope, command } = parsed;
    return runWithLogContext(
      {
        messageId: envelope.messageId,
        correlationId: command.correlationId,
        providerId: command.providerId,
        walletId: command.walletId,
      },
      () => this.submit(message, command),
    );
  }

  private async submit(message: ReceivedSqsMessage, command: SubmitWagerTransactionCommand): Promise<ItemResult> {
    let result: SubmitWagerTransactionResult;
    try {
      result = await this.submitter.execute(command);
    } catch (error) {
      return this.handleFailure(message, classifyConsumerError(error));
    }
    // Committed: from here on a crash only causes a redelivery, which the inbox
    // recognizes as a duplicate.
    this.faults.hit('consumer:crash-after-commit');
    await this.acknowledge(message);
    const outcome: SqsResult = result.type === 'duplicate-message' ? 'duplicate' : 'ack';
    this.metrics.sqsMessage({ result: outcome });
    this.logger.debug(
      {
        sqsMessageId: message.sqsMessageId,
        receiveCount: message.receiveCount,
        result: outcome,
        transactionId: result.transaction?.id,
        status: result.transaction?.status,
      },
      'SQS message acknowledged',
    );
    return 'continue';
  }

  private handleFailure(message: ReceivedSqsMessage, failure: ConsumerFailure): Promise<ItemResult> {
    if (failure.kind === 'permanent') {
      return this.deadLetter(message, {
        failureReason: failure.reason,
        failureCode: failure.code,
        failureDetail: failure.detail,
      });
    }
    if (OUTAGE_REASONS.has(failure.code)) this.pauseReceiving(message, failure.code);
    if (message.receiveCount >= this.options.maxReceiveCount) {
      return this.deadLetter(message, {
        failureReason: 'RETRIES_EXHAUSTED',
        failureCode: failure.code,
        failureDetail: failure.detail,
      });
    }
    return this.retryLater(message, failure.code, failure.detail);
  }

  private pauseReceiving(message: ReceivedSqsMessage, reason: string): void {
    const pauseMs =
      retryDelaySeconds(message.receiveCount, this.options.retryBaseSeconds, this.options.retryMaxSeconds) * 1_000;
    const until = performance.now() + pauseMs;
    if (until <= this.receivePausedUntil) return;
    this.receivePausedUntil = until;
    this.logger.warn({ reason, pauseMs }, 'dependency unavailable; receiving paused');
  }

  private async retryLater(message: ReceivedSqsMessage, reason: string, detail: string): Promise<ItemResult> {
    const retryInSeconds = retryDelaySeconds(
      message.receiveCount,
      this.options.retryBaseSeconds,
      this.options.retryMaxSeconds,
    );
    const fields = {
      sqsMessageId: message.sqsMessageId,
      receiveCount: message.receiveCount,
      maxReceiveCount: this.options.maxReceiveCount,
      reason,
      error: detail,
      retryInSeconds,
    };
    this.metrics.retry({ component: 'consumer', reason });
    this.metrics.sqsMessage({ result: 'retry' });
    try {
      await this.actions.changeVisibility(message, retryInSeconds);
      this.logger.warn(fields, 'transient failure; message will be retried');
    } catch (error) {
      this.logger.warn(
        { ...fields, visibilityError: describeError(error) },
        'transient failure; the retry delay could not be set, the message returns after its visibility timeout',
      );
    }
    return 'halt';
  }

  private async deadLetter(
    message: ReceivedSqsMessage,
    failure: Omit<DeadLetterRecord, 'failedAt'>,
  ): Promise<ItemResult> {
    const fields = {
      sqsMessageId: message.sqsMessageId,
      receiveCount: message.receiveCount,
      failureReason: failure.failureReason,
      failureCode: failure.failureCode,
    };
    try {
      await this.actions.sendToDeadLetterQueue(message, { ...failure, failedAt: this.clock.now() });
    } catch (error) {
      const description = describeError(error);
      this.logger.error({ ...fields, error: description }, 'could not move the message to the dead-letter queue');
      return this.retryLater(message, 'DEAD_LETTER_QUEUE_UNAVAILABLE', description);
    }
    await this.acknowledge(message);
    this.metrics.sqsMessage({ result: 'dlq' });
    this.logger.error({ ...fields, failureDetail: failure.failureDetail }, 'message moved to the dead-letter queue');
    return 'continue';
  }

  private async acknowledge(message: ReceivedSqsMessage): Promise<void> {
    try {
      if ((await this.actions.delete(message)) === 'already-gone') {
        this.logger.warn(
          { sqsMessageId: message.sqsMessageId },
          'receipt handle is stale (message deleted or redelivered meanwhile); the inbox absorbs the redelivery',
        );
      }
    } catch (error) {
      this.logger.error(
        { sqsMessageId: message.sqsMessageId, error: describeError(error) },
        'could not delete a settled message; its redelivery is absorbed by the inbox or the DLQ deduplication',
      );
    }
  }

  // ---- handing messages back --------------------------------------------

  /**
   * Shutdown hand-back, not before `notBefore` (`performance.now()` time): an
   * aborted poll still served by the broker would take every released message
   * whose group is free, and nobody would process it until its visibility timeout.
   * Messages of a group whose in-flight message is still running stay blocked
   * behind it, so handing them back early buys nothing either.
   */
  private async handBackUnstarted(messages: readonly ReceivedSqsMessage[], notBefore: number): Promise<void> {
    if (messages.length === 0) return;
    await sleep(notBefore - performance.now());
    await this.release(messages, 'shutdown');
  }

  private async release(messages: readonly ReceivedSqsMessage[], reason: ReleaseReason): Promise<void> {
    if (messages.length === 0) return;
    const failures = await this.actions.release(messages);
    const released = messages.length - failures.length;
    for (let index = 0; index < released; index += 1) this.metrics.sqsMessage({ result: 'released' });
    this.logger.info({ reason, released }, 'messages handed back to the queue');
    if (failures.length > 0) {
      this.logger.warn(
        { reason, failed: failures.length, error: failures[0]?.error },
        'some messages could not be handed back; they return after their visibility timeout',
      );
    }
  }

  // ---- shutdown -----------------------------------------------------------

  private async shutdown(): Promise<void> {
    if (this.loop === undefined) return;
    const deadline = performance.now() + this.options.shutdownGraceMs;
    const remainingGraceMs = (): number => Math.max(deadline - performance.now(), 0);
    // A poll aborted mid-flight may still be served by the broker until its wait ends.
    const abandonedPollEndsAt =
      this.pollStartedAt === undefined
        ? undefined
        : this.pollStartedAt + this.waitTimeSeconds * 1_000 + ABANDONED_POLL_MARGIN_MS;

    this.abort.abort();
    this.delay.interrupt();
    // Running messages finish; the ones queued behind them never start.
    const unstarted = this.executor.takePending();
    const [drained] = await Promise.all([
      settlesWithin(this.executor.whenIdle(), remainingGraceMs()),
      this.handBackUnstarted(unstarted, Math.min(abandonedPollEndsAt ?? 0, deadline)),
    ]);
    await settlesWithin(this.loop, remainingGraceMs());

    if (drained) {
      this.logger.info({ queue: this.options.queueName }, 'SQS wager consumer stopped');
    } else {
      this.logger.warn(
        { queue: this.options.queueName, shutdownGraceMs: this.options.shutdownGraceMs },
        'SQS wager consumer stopped with messages still in flight; they return after their visibility timeout',
      );
    }
  }
}
