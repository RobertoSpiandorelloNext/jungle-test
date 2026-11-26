import { PermanentInfrastructureError } from '../../../../src/application/errors';
import { type OutboxRepository, type OutboxStats } from '../../../../src/application/ports/repositories';
import { OutboxMessage } from '../../../../src/domain/messaging/outbox-message';
import { requirePositiveInteger } from './arguments';
import { assertOutboxRow, assertOutboxUpdate } from './constraints';
import { type InMemoryTransaction } from './in-memory-transaction';
import { type OutboxRow, outboxFromRow, outboxToRow } from './rows';

export class InMemoryOutboxRepository implements OutboxRepository {
  constructor(private readonly transaction: InMemoryTransaction) {}

  async add(messages: readonly OutboxMessage[]): Promise<void> {
    await this.transaction.enter('outbox.add');
    for (const message of messages) {
      const row = outboxToRow(message);
      assertOutboxRow(row);
      this.transaction.tables.outbox.insert(row);
    }
  }

  async lockDueBatch(now: Date, limit: number): Promise<OutboxMessage[]> {
    await this.transaction.enter('outbox.lockDueBatch', true);
    return this.pendingRows()
      .filter((row) => row.nextAttemptAt !== undefined && row.nextAttemptAt.getTime() <= now.getTime())
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, requirePositiveInteger(limit, 'limit'))
      .map(outboxFromRow);
  }

  /**
   * Like the real `UPDATE ... SET attempts, next_attempt_at, published_at, last_error`,
   * only the delivery state is written; the outbox guard trigger checks the result.
   */
  async saveDeliveryState(messages: readonly OutboxMessage[]): Promise<void> {
    await this.transaction.enter('outbox.saveDeliveryState');
    for (const message of messages) {
      const current = this.transaction.tables.outbox.get(message.id);
      if (current === undefined) {
        throw new PermanentInfrastructureError(`Outbox message ${message.id} does not exist`);
      }
      const delivery = outboxToRow(message);
      const row: OutboxRow = {
        ...current,
        attempts: delivery.attempts,
        nextAttemptAt: delivery.nextAttemptAt,
        publishedAt: delivery.publishedAt,
        lastError: delivery.lastError,
      };
      assertOutboxUpdate(current, row);
      assertOutboxRow(row);
      this.transaction.tables.outbox.update(row);
    }
  }

  async stats(now: Date): Promise<OutboxStats> {
    await this.transaction.enter('outbox.stats');
    const pending = this.pendingRows();
    const oldest = pending.reduce((min, row) => Math.min(min, row.occurredAt.getTime()), Number.POSITIVE_INFINITY);
    return {
      pending: pending.length,
      oldestPendingAgeSeconds: pending.length === 0 ? 0 : Math.max(now.getTime() - oldest, 0) / 1000,
    };
  }

  private pendingRows(): OutboxRow[] {
    return this.transaction.tables.outbox.rows().filter((row) => row.publishedAt === undefined);
  }
}
