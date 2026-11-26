import {
  ChangeMessageVisibilityBatchCommand,
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  type MessageAttributeValue,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { type QueueUrlResolver } from './queue-url-resolver';
import { describeError, isStaleReceiptError } from './sqs-errors';
import { numberAttribute, stringAttribute } from './sqs-message-content';

/** SQS caps visibility timeouts at 12 hours. */
export const MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200;
/** ChangeMessageVisibilityBatch accepts at most 10 entries. */
const MAX_BATCH_ENTRIES = 10;
const MAX_FAILURE_DETAIL_LENGTH = 1_024;

/** The parts of a received SQS message the consumer works with. */
export interface ReceivedSqsMessage {
  readonly sqsMessageId: string;
  readonly receiptHandle: string;
  /** FIFO MessageGroupId (the wallet id for wager messages). */
  readonly groupId: string;
  /** ApproximateReceiveCount: 1 on the first delivery. */
  readonly receiveCount: number;
  readonly body: string;
}

/** Returns `undefined` for entries without id or receipt handle (they cannot be acknowledged). */
export function toReceivedSqsMessage(message: Message): ReceivedSqsMessage | undefined {
  if (message.MessageId === undefined || message.ReceiptHandle === undefined) return undefined;
  const receiveCount = Number.parseInt(message.Attributes?.ApproximateReceiveCount ?? '', 10);
  return {
    sqsMessageId: message.MessageId,
    receiptHandle: message.ReceiptHandle,
    groupId: message.Attributes?.MessageGroupId ?? message.MessageId,
    receiveCount: Number.isSafeInteger(receiveCount) && receiveCount > 0 ? receiveCount : 1,
    body: message.Body ?? '',
  };
}

/** Why a message is moved to the dead-letter queue; stored as message attributes. */
export interface DeadLetterRecord {
  /** Coarse category, e.g. INVALID_MESSAGE, CONFLICT, RETRIES_EXHAUSTED. */
  readonly failureReason: string;
  /** Stable machine-readable code, e.g. IDEMPOTENCY_KEY_CONFLICT or LOCK_TIMEOUT. */
  readonly failureCode: string;
  /** Short explanation for operators; never contains payload values. */
  readonly failureDetail?: string | undefined;
  readonly failedAt: Date;
}

/** `already-gone`: the receipt handle is stale (the message was deleted or redelivered meanwhile). */
export type DeleteResult = 'deleted' | 'already-gone';

export interface ReleaseFailure {
  readonly sqsMessageId: string;
  readonly error: string;
}

/**
 * Settlement operations on messages received from one queue: acknowledge
 * (DeleteMessage), postpone (ChangeMessageVisibility), hand back (visibility 0)
 * and dead-letter (copy to the DLQ with the failure as attributes).
 */
export class SqsMessageActions {
  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly queueName: string,
    private readonly deadLetterQueueName: string,
  ) {}

  async delete(message: ReceivedSqsMessage): Promise<DeleteResult> {
    const queueUrl = await this.queues.resolve(this.queueName);
    try {
      await this.client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.receiptHandle }));
      return 'deleted';
    } catch (error) {
      if (isStaleReceiptError(error)) return 'already-gone';
      throw error;
    }
  }

  /** The message becomes visible again `timeoutSeconds` from now. */
  async changeVisibility(message: ReceivedSqsMessage, timeoutSeconds: number): Promise<void> {
    const queueUrl = await this.queues.resolve(this.queueName);
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.receiptHandle,
        VisibilityTimeout: clampVisibilityTimeout(timeoutSeconds),
      }),
    );
  }

  /** Makes the messages visible again right away. Returns the ones that could not be released. */
  async release(messages: readonly ReceivedSqsMessage[]): Promise<ReleaseFailure[]> {
    if (messages.length === 0) return [];
    let queueUrl: string;
    try {
      queueUrl = await this.queues.resolve(this.queueName);
    } catch (error) {
      return failAll(messages, describeError(error));
    }
    const batches: Array<readonly ReceivedSqsMessage[]> = [];
    for (let start = 0; start < messages.length; start += MAX_BATCH_ENTRIES) {
      batches.push(messages.slice(start, start + MAX_BATCH_ENTRIES));
    }
    const failures = await Promise.all(batches.map((batch) => this.releaseBatch(queueUrl, batch)));
    return failures.flat();
  }

  private async releaseBatch(queueUrl: string, batch: readonly ReceivedSqsMessage[]): Promise<ReleaseFailure[]> {
    try {
      const response = await this.client.send(
        new ChangeMessageVisibilityBatchCommand({
          QueueUrl: queueUrl,
          Entries: batch.map((message, index) => ({
            Id: `r${index}`,
            ReceiptHandle: message.receiptHandle,
            VisibilityTimeout: 0,
          })),
        }),
      );
      return (response.Failed ?? []).flatMap((failed) => {
        const message = batch[Number(failed.Id?.slice(1))];
        return message === undefined
          ? []
          : [{ sqsMessageId: message.sqsMessageId, error: `${failed.Code ?? 'Error'}: ${failed.Message ?? ''}` }];
      });
    } catch (error) {
      return failAll(batch, describeError(error));
    }
  }

  /**
   * Copies the message (same body and group) to the dead-letter queue. The copy is
   * deduplicated by the original SQS message id, so a retry after a crash between
   * this call and the delete of the original does not create a second copy within
   * the FIFO deduplication window. The caller deletes the original afterwards.
   */
  async sendToDeadLetterQueue(message: ReceivedSqsMessage, record: DeadLetterRecord): Promise<void> {
    const queueUrl = await this.queues.resolve(this.deadLetterQueueName);
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: message.body,
        MessageGroupId: message.groupId,
        MessageDeduplicationId: message.sqsMessageId,
        MessageAttributes: this.deadLetterAttributes(message, record),
      }),
    );
  }

  private deadLetterAttributes(
    message: ReceivedSqsMessage,
    record: DeadLetterRecord,
  ): Record<string, MessageAttributeValue> {
    const attributes: Record<string, MessageAttributeValue> = {
      failureReason: stringAttribute(record.failureReason),
      failureCode: stringAttribute(record.failureCode),
      originalMessageId: stringAttribute(message.sqsMessageId),
      receiveCount: numberAttribute(message.receiveCount),
      failedAt: stringAttribute(record.failedAt.toISOString()),
      sourceQueue: stringAttribute(this.queueName),
    };
    const detail = record.failureDetail?.trim();
    if (detail !== undefined && detail.length > 0) {
      attributes['failureDetail'] = stringAttribute(detail.slice(0, MAX_FAILURE_DETAIL_LENGTH));
    }
    return attributes;
  }
}

function failAll(messages: readonly ReceivedSqsMessage[], error: string): ReleaseFailure[] {
  return messages.map((message) => ({ sqsMessageId: message.sqsMessageId, error }));
}

export function clampVisibilityTimeout(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.ceil(seconds), MAX_VISIBILITY_TIMEOUT_SECONDS);
}
