import {
  type MessageAttributeValue,
  type SendMessageBatchRequestEntry,
  SendMessageBatchCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { type EventPublisher, type PublishOutcome } from '../../application/ports/event-publisher';
import { type OutboxMessage } from '../../domain/messaging/outbox-message';
import { type QueueUrlResolver } from './queue-url-resolver';
import { describeError } from './sqs-errors';
import { jsonMessageBody, numberAttribute, stringAttribute } from './sqs-message-content';

/** SendMessageBatch accepts at most 10 entries. */
const MAX_BATCH_ENTRIES = 10;
/** SQS limit for one message and for a whole batch request (bodies plus attributes). */
export const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024;

export interface SqsEventPublisherOptions {
  /** FIFO queue receiving the integration events. */
  readonly queueName: string;
  readonly maxPayloadBytes?: number;
}

interface BatchEntry {
  readonly message: OutboxMessage;
  readonly request: SendMessageBatchRequestEntry;
  readonly bytes: number;
}

/**
 * Publishes outbox messages to a FIFO queue with SendMessageBatch.
 *
 * - MessageGroupId = partition key (wallet id): events of one wallet stay ordered.
 * - MessageDeduplicationId = event id: a re-publication after a crash inside the
 *   deduplication window is dropped by SQS; consumers dedupe by eventId after it.
 * - Body = the serialized event envelope; attributes eventType, eventVersion and
 *   correlationId let consumers route without parsing the body.
 *
 * Batches are sent one after another to keep the order of each partition. Every
 * input message gets exactly one outcome: per-entry failures reported by SQS,
 * request failures and payloads over the size limit are returned as unpublished
 * (the relay reschedules them) instead of being thrown. After a request-level
 * failure the remaining batches are not attempted, which bounds how long the relay
 * holds its row locks while the broker is unavailable.
 */
export class SqsEventPublisher implements EventPublisher {
  private readonly maxPayloadBytes: number;

  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly options: SqsEventPublisherOptions,
  ) {
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  }

  async publish(messages: readonly OutboxMessage[]): Promise<PublishOutcome[]> {
    if (messages.length === 0) return [];

    let queueUrl: string;
    try {
      queueUrl = await this.queues.resolve(this.options.queueName);
    } catch (error) {
      const reason = `queue ${this.options.queueName} is unavailable: ${describeError(error)}`;
      return messages.map((message) => unpublished(message.id, reason));
    }

    const outcomes = new Map<string, PublishOutcome>();
    const sendable: BatchEntry[] = [];
    messages.forEach((message, index) => {
      const entry = toBatchEntry(message, index);
      if (entry.bytes > this.maxPayloadBytes) {
        outcomes.set(
          message.id,
          unpublished(message.id, `message has ${entry.bytes} bytes; the SQS limit is ${this.maxPayloadBytes}`),
        );
      } else {
        sendable.push(entry);
      }
    });

    let requestFailure: string | undefined;
    for (const batch of splitIntoBatches(sendable, this.maxPayloadBytes)) {
      if (requestFailure !== undefined) {
        for (const entry of batch) {
          outcomes.set(entry.message.id, unpublished(entry.message.id, `not attempted: ${requestFailure}`));
        }
        continue;
      }
      try {
        for (const outcome of await this.sendBatch(queueUrl, batch)) outcomes.set(outcome.id, outcome);
      } catch (error) {
        requestFailure = `SendMessageBatch failed: ${describeError(error)}`;
        for (const entry of batch) outcomes.set(entry.message.id, unpublished(entry.message.id, requestFailure));
      }
    }

    return messages.map(
      (message) => outcomes.get(message.id) ?? unpublished(message.id, 'SQS reported no result for this message'),
    );
  }

  private async sendBatch(queueUrl: string, batch: readonly BatchEntry[]): Promise<PublishOutcome[]> {
    const response = await this.client.send(
      new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: batch.map((entry) => entry.request) }),
    );
    const messageIdByEntryId = new Map(batch.map((entry) => [entry.request.Id, entry.message.id]));
    const outcomes: PublishOutcome[] = [];
    for (const success of response.Successful ?? []) {
      const id = messageIdByEntryId.get(success.Id);
      if (id !== undefined) outcomes.push({ id, published: true });
    }
    for (const failure of response.Failed ?? []) {
      const id = messageIdByEntryId.get(failure.Id);
      if (id === undefined) continue;
      const detail = [failure.Code, failure.Message].filter(
        (part): part is string => part !== undefined && part.length > 0,
      );
      outcomes.push(unpublished(id, `SQS rejected the message: ${detail.join(': ') || 'unknown reason'}`));
    }
    return outcomes;
  }
}

function toBatchEntry(message: OutboxMessage, index: number): BatchEntry {
  // Body and attributes only carry characters SQS accepts; the body still parses
  // back to exactly the stored payload (see sqs-message-content.ts).
  const body = jsonMessageBody(message.payload);
  const attributes: Record<string, MessageAttributeValue> = {
    eventType: stringAttribute(message.eventType),
    eventVersion: numberAttribute(message.eventVersion),
  };
  const correlationId = message.payload['correlationId'];
  if (typeof correlationId === 'string' && correlationId.length > 0) {
    attributes['correlationId'] = stringAttribute(correlationId);
  }
  return {
    message,
    request: {
      // Entry ids only need to be unique within the request; the index avoids any
      // assumption about the format of the outbox id.
      Id: `m${index}`,
      MessageBody: body,
      MessageGroupId: message.partitionKey,
      MessageDeduplicationId: message.id,
      MessageAttributes: attributes,
    },
    bytes: utf8Length(body) + attributesLength(attributes),
  };
}

/** Consecutive batches of at most 10 entries whose combined size stays within the limit. */
function splitIntoBatches(entries: readonly BatchEntry[], maxBytes: number): BatchEntry[][] {
  const batches: BatchEntry[][] = [];
  let current: BatchEntry[] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    if (current.length > 0 && (current.length === MAX_BATCH_ENTRIES || currentBytes + entry.bytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entry.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** SQS counts attribute names, data types and values towards the message size. */
function attributesLength(attributes: Record<string, MessageAttributeValue>): number {
  let bytes = 0;
  for (const [name, value] of Object.entries(attributes)) {
    bytes += utf8Length(name) + utf8Length(value.DataType ?? '') + utf8Length(value.StringValue ?? '');
  }
  return bytes;
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function unpublished(id: string, error: string): PublishOutcome {
  return { id, published: false, error };
}
