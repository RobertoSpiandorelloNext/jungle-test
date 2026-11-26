import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { WagerTransactionProcessed } from '../../../src/domain/events/wagering-events';
import { OutboxMessage } from '../../../src/domain/messaging/outbox-message';
import { Money } from '../../../src/domain/money/money';
import { WagerTransaction, WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction';
import { QueueUrlResolver } from '../../../src/infrastructure/messaging/queue-url-resolver';
import { SqsClients } from '../../../src/infrastructure/messaging/sqs-clients';
import { SqsEventPublisher } from '../../../src/infrastructure/messaging/sqs-event-publisher';
import {
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  type TestQueues,
} from '../../support/sqs';

/** Outbox message of a real WagerTransactionProcessed event for `walletId`. */
function processedEvent(walletId: string, externalTransactionId: string): OutboxMessage {
  const now = new Date();
  const transaction = WagerTransaction.create({
    id: randomUUID(),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: 'b'.repeat(64),
    walletId,
    playerId: randomUUID(),
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '5.00', currency: 'BRL' }),
    createdAt: now,
  });
  transaction.markProcessed(undefined, now, Money.from({ amount: '95.00', currency: 'BRL' }));
  const event = WagerTransactionProcessed.from(transaction, {
    eventId: randomUUID(),
    correlationId: `corr-${externalTransactionId}`,
    causationId: transaction.id,
    occurredAt: now,
  });
  return OutboxMessage.enqueue(event);
}

/** Same message with another partition key or payload (e.g. to provoke broker-side failures). */
function variant(
  message: OutboxMessage,
  changes: { partitionKey?: string; payload?: Readonly<Record<string, unknown>> },
): OutboxMessage {
  return OutboxMessage.rehydrate({ ...message.toState(), ...changes });
}

function sendBatchCalls(spy: ReturnType<typeof spyOn>): number[] {
  return spy.mock.calls
    .map(([command]: unknown[]) => command)
    .filter((command: unknown): command is SendMessageBatchCommand => command instanceof SendMessageBatchCommand)
    .map((command: SendMessageBatchCommand) => command.input.Entries?.length ?? 0);
}

describe('SqsEventPublisher', () => {
  let queues: TestQueues;
  let clients: SqsClients;
  let resolver: QueueUrlResolver;

  beforeAll(async () => {
    queues = await createTestQueues('publisher');
    clients = SqsClients.create(queues.sqs);
    resolver = new QueueUrlResolver(clients.publisher);
  }, 30_000);

  afterAll(async () => {
    clients.destroy();
    await deleteTestQueues(queues);
  }, 30_000);

  test('publishes in batches of ten with group = partition key and deduplication id = event id', async () => {
    const publisher = new SqsEventPublisher(clients.publisher, resolver, { queueName: queues.eventsQueue.name });
    const wallets = [randomUUID(), randomUUID(), randomUUID()];
    const messages = Array.from({ length: 25 }, (_, index) =>
      processedEvent(wallets[index % wallets.length] ?? '', `tx-${index}`),
    );
    const spy = spyOn(clients.publisher, 'send');

    const outcomes = await publisher.publish(messages);
    const batchSizes = sendBatchCalls(spy);
    spy.mockRestore();

    expect(outcomes).toEqual(messages.map((message) => ({ id: message.id, published: true })));
    expect(batchSizes).toEqual([10, 10, 5]);

    const received = await drainQueue(queues.eventsQueue.url, { expected: 25, waitMs: 3_000 });
    expect(received).toHaveLength(25);
    const byId = new Map(messages.map((message) => [message.id, message]));
    for (const delivered of received) {
      const original = byId.get(delivered.Attributes?.MessageDeduplicationId ?? '');
      if (original === undefined) throw new Error('received an event that was not published by this test');
      expect(delivered.Attributes?.MessageGroupId).toBe(original.partitionKey);
      expect(JSON.parse(delivered.Body ?? 'null')).toEqual(original.payload);
      expect(messageAttribute(delivered, 'eventType')).toBe('WagerTransactionProcessed');
      expect(messageAttribute(delivered, 'eventVersion')).toBe('1');
      expect(messageAttribute(delivered, 'correlationId')).toBe(original.payload['correlationId'] as string);
    }
    // FIFO order per wallet: the order in which the outbox handed them over.
    for (const walletId of wallets) {
      const expected = messages.filter((message) => message.partitionKey === walletId).map((message) => message.id);
      const delivered = received
        .filter((message) => message.Attributes?.MessageGroupId === walletId)
        .map((message) => message.Attributes?.MessageDeduplicationId);
      expect(delivered).toEqual(expected);
    }
  }, 30_000);

  test('reports per-entry failures and publishes the rest of the batch', async () => {
    const publisher = new SqsEventPublisher(clients.publisher, resolver, { queueName: queues.eventsQueue.name });
    const walletId = randomUUID();
    const messages = Array.from({ length: 12 }, (_, index) => processedEvent(walletId, `tx-partial-${index}`));
    // Rejected by SQS itself (FIFO entries need a MessageGroupId)...
    messages[3] = variant(messages[3] ?? processedEvent(walletId, 'x'), { partitionKey: '' });
    // ...and refused before sending: over the 256 KiB message limit.
    messages[8] = variant(messages[8] ?? processedEvent(walletId, 'y'), {
      payload: { ...(messages[8]?.payload ?? {}), padding: 'x'.repeat(300 * 1024) },
    });

    const outcomes = await publisher.publish(messages);

    expect(outcomes.map((outcome) => outcome.id)).toEqual(messages.map((message) => message.id));
    expect(outcomes.filter((outcome) => outcome.published)).toHaveLength(10);
    expect(outcomes[3]).toMatchObject({ published: false });
    expect(outcomes[3]?.error).toContain('MissingParameter');
    expect(outcomes[8]).toMatchObject({ published: false });
    expect(outcomes[8]?.error).toContain('SQS limit');
    const received = await drainQueue(queues.eventsQueue.url, { expected: 10, waitMs: 3_000 });
    expect(received.map((message) => message.Attributes?.MessageDeduplicationId).sort()).toEqual(
      outcomes
        .filter((outcome) => outcome.published)
        .map((outcome) => outcome.id)
        .sort(),
    );
  }, 30_000);

  test('only sends characters SQS accepts, keeping the payload exact', async () => {
    // SQS refuses attribute values and bodies outside the XML 1.0 character range
    // (emulators do not check); a correlation id that arrived through the queue may
    // carry such characters, and the event would then never leave the outbox.
    const publisher = new SqsEventPublisher(clients.publisher, resolver, { queueName: queues.eventsQueue.name });
    const original = processedEvent(randomUUID(), 'tx-characters');
    const message = variant(original, {
      payload: { ...original.payload, correlationId: 'corr-\u0001-\uFFFE-\uD800-end' },
    });

    const outcomes = await publisher.publish([message]);

    expect(outcomes).toEqual([{ id: message.id, published: true }]);
    const [delivered] = await drainQueue(queues.eventsQueue.url, { expected: 1, waitMs: 3_000 });
    expect(delivered === undefined ? undefined : messageAttribute(delivered, 'correlationId')).toBe('corr-?-?-?-end');
    const body = delivered?.Body ?? '';
    expect(body).not.toMatch(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u);
    expect(JSON.parse(body)).toEqual(message.payload);
  }, 30_000);

  test('returns every message as unpublished when the queue cannot be resolved', async () => {
    const publisher = new SqsEventPublisher(clients.publisher, resolver, { queueName: `missing-${randomUUID()}.fifo` });
    const messages = [processedEvent(randomUUID(), 'tx-missing-1'), processedEvent(randomUUID(), 'tx-missing-2')];

    const outcomes = await publisher.publish(messages);

    expect(outcomes.map((outcome) => [outcome.id, outcome.published])).toEqual(
      messages.map((message) => [message.id, false]),
    );
    expect(outcomes[0]?.error).toContain('QueueDoesNotExist');
    expect(await publisher.publish([])).toEqual([]);
  }, 30_000);

  test('stops after a failed batch request instead of trying the remaining batches', async () => {
    // URL resolution works, but the client sending the batches cannot connect.
    const unreachable = new SQSClient({
      endpoint: 'http://127.0.0.1:1',
      region: queues.sqs.region,
      credentials: queues.sqs.credentials,
      maxAttempts: 1,
    });
    const publisher = new SqsEventPublisher(unreachable, resolver, { queueName: queues.eventsQueue.name });
    const walletId = randomUUID();
    const messages = Array.from({ length: 15 }, (_, index) => processedEvent(walletId, `tx-down-${index}`));
    const spy = spyOn(unreachable, 'send');

    const outcomes = await publisher.publish(messages);
    const attempts = sendBatchCalls(spy);
    unreachable.destroy();

    expect(attempts).toEqual([10]);
    expect(outcomes.every((outcome) => !outcome.published)).toBe(true);
    expect(outcomes.slice(0, 10).every((outcome) => outcome.error?.startsWith('SendMessageBatch failed'))).toBe(true);
    expect(outcomes.slice(10).every((outcome) => outcome.error?.startsWith('not attempted'))).toBe(true);
  }, 30_000);
});
