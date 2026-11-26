import { Migration } from '@mikro-orm/migrations';

/**
 * Publication order of the outbox, independent of instance clocks.
 *
 * `seq` is assigned by PostgreSQL at INSERT (identity, never set or updated by the
 * application). Every event of a wallet is inserted while that wallet's row is
 * locked, so within a wallet `seq` follows the commit order of its changes; the
 * relay orders by it instead of `occurred_at`, which is a reading of the wall
 * clock of whichever instance processed the operation.
 *
 * `ix_outbox_due_seq` keeps the relay's claim a bounded index range scan: due
 * rows are a prefix of (next_attempt_at, seq).
 */
export class Migration20261126000600_outbox_sequence extends Migration {
  override name = 'Migration20261126000600_outbox_sequence';

  override up(): void {
    this.addSql('ALTER TABLE outbox_messages ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY');
    this.addSql('ALTER TABLE outbox_messages ADD CONSTRAINT uq_outbox_seq UNIQUE (seq)');
    this.addSql(`
      CREATE INDEX ix_outbox_due_seq ON outbox_messages (next_attempt_at, seq)
       WHERE published_at IS NULL`);
  }

  override down(): void {
    this.addSql('DROP INDEX ix_outbox_due_seq');
    this.addSql('ALTER TABLE outbox_messages DROP CONSTRAINT uq_outbox_seq');
    this.addSql('ALTER TABLE outbox_messages DROP COLUMN seq');
  }
}
