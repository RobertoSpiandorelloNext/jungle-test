import { type InboxRepository } from '../../../../src/application/ports/repositories';
import { InboxMessage } from '../../../../src/domain/messaging/inbox-message';
import { assertInboxRow } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { inboxFromRow, inboxKey, inboxToRow } from './rows';

export class InMemoryInboxRepository implements InboxRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  /** `INSERT ... ON CONFLICT DO NOTHING`: `null` when inserted, the stored message otherwise. */
  async tryInsert(message: InboxMessage): Promise<InboxMessage | null> {
    await this.transaction.enter('inbox.tryInsert', true);
    const row = inboxToRow(message);
    assertInboxRow(row);
    const existing = this.transaction.tables.inbox.get(inboxKey(row.consumerName, row.messageId));
    if (existing !== undefined) return inboxFromRow(existing);
    this.transaction.tables.inbox.insert(row);
    return null;
  }

  async find(consumerName: string, messageId: string): Promise<InboxMessage | null> {
    await this.transaction.enter('inbox.find');
    const row = this.transaction.tables.inbox.get(inboxKey(consumerName, messageId));
    return row === undefined ? null : inboxFromRow(row);
  }
}
