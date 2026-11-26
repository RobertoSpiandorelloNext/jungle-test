import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/** Row of `inbox_messages`, keyed by (consumer_name, message_id). */
export class InboxMessageRecord {
  declare consumerName: string;
  declare messageId: string;
  declare payloadHash: string;
  declare receivedAt: Date;
  declare processedAt: Date | null;

  static of(data: RecordData<InboxMessageRecord>): InboxMessageRecord {
    return Object.assign(new InboxMessageRecord(), data);
  }
}

export const InboxMessageSchema = new EntitySchema<InboxMessageRecord>({
  class: InboxMessageRecord,
  tableName: 'inbox_messages',
  properties: {
    consumerName: { type: 'string', length: 64, primary: true, fieldName: 'consumer_name' },
    messageId: { type: 'string', length: 128, primary: true, fieldName: 'message_id' },
    payloadHash: { type: 'character', length: 64, fieldName: 'payload_hash' },
    receivedAt: { type: 'datetime', fieldName: 'received_at' },
    processedAt: { type: 'datetime', nullable: true, fieldName: 'processed_at' },
  },
});
