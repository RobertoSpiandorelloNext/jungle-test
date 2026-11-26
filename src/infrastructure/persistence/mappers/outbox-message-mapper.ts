import { OutboxMessage } from '../../../domain/messaging/outbox-message';
import { OutboxMessageRecord } from '../records/outbox-message-record';
import { nullable, optional } from './column-values';

export function toOutboxMessageRecord(message: OutboxMessage): OutboxMessageRecord {
  const state = message.toState();
  return OutboxMessageRecord.of({
    id: state.id,
    aggregateId: state.aggregateId,
    partitionKey: state.partitionKey,
    eventType: state.eventType,
    eventVersion: state.eventVersion,
    payload: state.payload,
    occurredAt: state.occurredAt,
    attempts: state.attempts,
    nextAttemptAt: nullable(state.nextAttemptAt),
    publishedAt: nullable(state.publishedAt),
    lastError: nullable(state.lastError),
  });
}

export function toOutboxMessage(record: OutboxMessageRecord): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: record.id,
    aggregateId: record.aggregateId,
    partitionKey: record.partitionKey,
    eventType: record.eventType,
    eventVersion: record.eventVersion,
    payload: Object.freeze(record.payload),
    occurredAt: record.occurredAt,
    attempts: record.attempts,
    nextAttemptAt: optional(record.nextAttemptAt),
    publishedAt: optional(record.publishedAt),
    lastError: optional(record.lastError),
  });
}
