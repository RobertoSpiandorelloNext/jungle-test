import { type EntityManager } from '@mikro-orm/postgresql';
import { TransientInfrastructureError } from '../../../application/errors';
import { type InboxRepository } from '../../../application/ports/repositories';
import { InboxMessage } from '../../../domain/messaging/inbox-message';
import { toInboxMessage } from '../mappers/inbox-message-mapper';
import { InboxMessageRecord } from '../records/inbox-message-record';

/**
 * A concurrent transaction inserting the same key makes this statement wait
 * until it commits (conflict: nothing is inserted) or rolls back (the row is
 * inserted here), so exactly one consumer owns a message id.
 */
const TRY_INSERT_SQL = `
  INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
  VALUES (?, ?, ?, ?::timestamptz, ?::timestamptz)
  ON CONFLICT (consumer_name, message_id) DO NOTHING
  RETURNING message_id`;

/** Persistent de-duplication of consumed messages, written in the same SQL transaction as their effects. */
export class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async tryInsert(message: InboxMessage): Promise<InboxMessage | null> {
    const inserted = await this.em.execute<{ message_id: string }[]>(TRY_INSERT_SQL, [
      message.consumerName,
      message.messageId,
      message.payloadHash,
      message.receivedAt,
      message.processedAt ?? null,
    ]);
    if (inserted.length > 0) return null;

    // READ COMMITTED: this statement sees the row committed by the transaction we waited for.
    const stored = await this.find(message.consumerName, message.messageId);
    if (stored === null) {
      throw new TransientInfrastructureError(
        'SERIALIZATION_FAILURE',
        `Inbox message ${message.messageId} conflicted with a row that is not visible yet`,
      );
    }
    return stored;
  }

  async find(consumerName: string, messageId: string): Promise<InboxMessage | null> {
    const record = await this.em.findOne(InboxMessageRecord, { consumerName, messageId }, { disableIdentityMap: true });
    return record === null ? null : toInboxMessage(record);
  }
}
