import { InboxMessage } from '../../../domain/messaging/inbox-message';
import { InboxMessageRecord } from '../records/inbox-message-record';
import { nullable, optional } from './column-values';

export function toInboxMessageRecord(message: InboxMessage): InboxMessageRecord {
  return InboxMessageRecord.of({
    consumerName: message.consumerName,
    messageId: message.messageId,
    payloadHash: message.payloadHash,
    receivedAt: message.receivedAt,
    processedAt: nullable(message.processedAt),
  });
}

export function toInboxMessage(record: InboxMessageRecord): InboxMessage {
  return InboxMessage.rehydrate({
    consumerName: record.consumerName,
    messageId: record.messageId,
    payloadHash: record.payloadHash,
    receivedAt: record.receivedAt,
    processedAt: optional(record.processedAt),
  });
}
