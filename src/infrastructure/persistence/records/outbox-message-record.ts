import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/** Row of `outbox_messages`. The id is the integration event id. */
export class OutboxMessageRecord {
  declare id: string;
  declare aggregateId: string;
  declare partitionKey: string;
  declare eventType: string;
  declare eventVersion: number;
  /** Serialized event envelope (jsonb). */
  declare payload: Record<string, unknown>;
  declare occurredAt: Date;
  declare attempts: number;
  /** NULL once the message is published. */
  declare nextAttemptAt: Date | null;
  declare publishedAt: Date | null;
  declare lastError: string | null;

  static of(data: RecordData<OutboxMessageRecord>): OutboxMessageRecord {
    return Object.assign(new OutboxMessageRecord(), data);
  }
}

export const OutboxMessageSchema = new EntitySchema<OutboxMessageRecord>({
  class: OutboxMessageRecord,
  tableName: 'outbox_messages',
  properties: {
    id: { type: 'uuid', primary: true },
    aggregateId: { type: 'string', length: 64, fieldName: 'aggregate_id' },
    partitionKey: { type: 'string', length: 128, fieldName: 'partition_key' },
    eventType: { type: 'string', length: 64, fieldName: 'event_type' },
    eventVersion: { type: 'integer', fieldName: 'event_version' },
    payload: { type: 'json' },
    occurredAt: { type: 'datetime', fieldName: 'occurred_at' },
    attempts: { type: 'integer' },
    nextAttemptAt: { type: 'datetime', nullable: true, fieldName: 'next_attempt_at' },
    publishedAt: { type: 'datetime', nullable: true, fieldName: 'published_at' },
    lastError: { type: 'string', length: 1000, nullable: true, fieldName: 'last_error' },
  },
});
