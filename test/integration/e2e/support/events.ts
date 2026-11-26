import { DeleteMessageBatchCommand, type Message, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { z } from 'zod';
import { testSqsClient } from '../../../support/sqs';

/*
 * Reads the integration events the outbox relay published to the events queue.
 *
 * The test database is shared with the other suites, so a relay also publishes
 * whatever other suites left unpublished: callers always filter by their own
 * wallets (every event of a wallet uses the wallet id as MessageGroupId).
 */

export interface IntegrationEventBody {
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: string;
  readonly version: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface PublishedEvent {
  readonly sqsMessageId: string;
  readonly groupId: string | undefined;
  readonly deduplicationId: string | undefined;
  /** String values of the message attributes (eventType, eventVersion, correlationId). */
  readonly attributes: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  readonly event: IntegrationEventBody;
}

function toPublishedEvent(message: Message): PublishedEvent {
  const body = message.Body ?? '';
  const attributes: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(message.MessageAttributes ?? {})) attributes[name] = value.StringValue;
  return {
    sqsMessageId: message.MessageId ?? '',
    groupId: message.Attributes?.MessageGroupId,
    deduplicationId: message.Attributes?.MessageDeduplicationId,
    attributes,
    body,
    event: JSON.parse(body) as IntegrationEventBody,
  };
}

/** Accumulates (receives and deletes) the messages of an events queue. */
export class EventCollector {
  private readonly received: PublishedEvent[] = [];

  constructor(private readonly queueUrl: string) {}

  /** Everything received so far, in receive order. */
  get all(): readonly PublishedEvent[] {
    return this.received;
  }

  /** Events of these wallets, in receive order (per wallet this is the FIFO group order). */
  ofWallets(walletIds: readonly string[]): PublishedEvent[] {
    const wanted = new Set(walletIds);
    return this.received.filter((event) => event.groupId !== undefined && wanted.has(event.groupId));
  }

  /** Receives until `done` holds for the events collected so far. */
  async waitFor(
    done: (collector: EventCollector) => boolean,
    description: string,
    timeoutMs = 30_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done(this)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${description} (${this.received.length} events received)`);
      }
      await this.receiveOnce();
    }
  }

  /** Receives until every id of `eventIds` was seen at least once. */
  async waitForEventIds(eventIds: Iterable<string>, timeoutMs = 30_000): Promise<void> {
    const wanted = [...eventIds];
    await this.waitFor(
      (collector) => {
        const seen = new Set(collector.all.map((published) => published.event.eventId));
        return wanted.every((id) => seen.has(id));
      },
      `${wanted.length} events`,
      timeoutMs,
    );
  }

  /** Receives whatever arrives within `quietMs` after the last message (to observe late duplicates). */
  async drainFor(quietMs: number): Promise<void> {
    let quietUntil = Date.now() + quietMs;
    while (Date.now() < quietUntil) {
      if ((await this.receiveOnce()) > 0) quietUntil = Date.now() + quietMs;
    }
  }

  private async receiveOnce(): Promise<number> {
    const response = await testSqsClient().send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 30,
        MessageSystemAttributeNames: ['All'],
        MessageAttributeNames: ['All'],
      }),
    );
    const messages = response.Messages ?? [];
    if (messages.length === 0) return 0;
    this.received.push(...messages.map(toPublishedEvent));
    const entries = messages
      .filter((message) => message.ReceiptHandle !== undefined)
      .map((message, index) => ({ Id: `d${index}`, ReceiptHandle: message.ReceiptHandle }));
    const deleted = await testSqsClient().send(
      new DeleteMessageBatchCommand({ QueueUrl: this.queueUrl, Entries: entries }),
    );
    if ((deleted.Failed ?? []).length > 0) {
      throw new Error(`DeleteMessageBatch failed: ${JSON.stringify(deleted.Failed)}`);
    }
    return messages.length;
  }
}

// ---- envelope contract ------------------------------------------------------------

const decimalAmount = z.string().regex(/^(0|[1-9][0-9]{0,17})\.[0-9]{2}$/, 'decimal string with exactly 2 places');
const currencyCode = z.string().regex(/^[A-Z]{3}$/);
const moneyProps = z.strictObject({ amount: decimalAmount, currency: currencyCode });
const isoInstant = z.iso
  .datetime()
  .refine((value) => new Date(value).toISOString() === value, 'canonical ISO-8601 instant (toISOString)');
const identifier = z.string().min(1);
const failureCode = z.string().regex(/^[A-Z][A-Z_]+$/);
const walletVersion = z.number().int().min(1);

const transactionRef = {
  transactionId: z.uuid(),
  providerId: identifier,
  externalTransactionId: identifier,
  walletId: z.uuid(),
  playerId: z.uuid(),
  roundId: identifier,
  gameId: identifier,
  kind: z.enum(['OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK']),
  money: moneyProps,
  referenceExternalTransactionId: identifier.nullable(),
};

function envelope<const T extends string, D extends z.ZodType>(eventType: T, data: D) {
  return z.strictObject({
    eventId: z.uuid(),
    eventType: z.literal(eventType),
    aggregateId: identifier,
    correlationId: identifier,
    causationId: identifier.optional(),
    occurredAt: isoInstant,
    version: z.literal(1),
    data,
  });
}

/**
 * The published envelope (IntegrationEvent.toJSON) of every event type, strict:
 * unknown fields, Money instances serialized as anything but MoneyProps,
 * numeric amounts or non-ISO dates all fail.
 */
export const integrationEventSchema = z.discriminatedUnion('eventType', [
  envelope(
    'WalletOpened',
    z.strictObject({
      walletId: z.uuid(),
      playerId: z.uuid(),
      currency: currencyCode,
      initialBalance: moneyProps,
      walletVersion,
      openedAt: isoInstant,
    }),
  ),
  envelope(
    'WalletBalanceChanged',
    z.strictObject({
      walletId: z.uuid(),
      transactionId: z.uuid(),
      direction: z.enum(['DEBIT', 'CREDIT']),
      money: moneyProps,
      balanceBefore: moneyProps,
      balanceAfter: moneyProps,
      walletVersion,
    }),
  ),
  envelope(
    'WagerTransactionProcessed',
    z.strictObject({
      ...transactionRef,
      referenceTransactionId: z.uuid().nullable(),
      balance: moneyProps.nullable(),
      processedAt: isoInstant,
    }),
  ),
  envelope(
    'WagerTransactionRejected',
    z.strictObject({ ...transactionRef, failureCode, balance: moneyProps.nullable(), rejectedAt: isoInstant }),
  ),
  envelope('WagerTransactionPendingReference', z.strictObject({ ...transactionRef, nextAttemptAt: isoInstant })),
  envelope('WagerTransactionFailed', z.strictObject({ ...transactionRef, failureCode, failedAt: isoInstant })),
]);

export type IntegrationEventEnvelope = z.infer<typeof integrationEventSchema>;
