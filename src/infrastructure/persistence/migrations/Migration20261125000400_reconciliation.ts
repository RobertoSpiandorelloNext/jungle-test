import { Migration } from '@mikro-orm/migrations';

/**
 * Audit trail of reconciliation runs. Rows are append-only
 * (`reconciliation_append_only`, 23001): a divergence, once recorded, stays recorded.
 */
export class Migration20261125000400_reconciliation extends Migration {
  override name = 'Migration20261125000400_reconciliation';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallet_reconciliations (
        id uuid PRIMARY KEY,
        wallet_id uuid NOT NULL CONSTRAINT fk_reconciliation_wallet REFERENCES wallets (id),
        currency char(3) NOT NULL,
        stored_balance numeric(20, 2) NOT NULL,
        calculated_balance numeric(21, 2) NOT NULL,
        difference numeric(21, 2) NOT NULL,
        consistent boolean NOT NULL,
        checked_entries integer NOT NULL,
        wallet_version integer NOT NULL,
        issues jsonb NOT NULL DEFAULT '[]',
        checked_at timestamptz NOT NULL,
        CONSTRAINT ck_reconciliation_difference CHECK (difference = stored_balance - calculated_balance)
      )`);
    this.addSql(`COMMENT ON TABLE wallet_reconciliations IS 'Result of every reconciliation run; divergences are recorded, never corrected'`);
    this.addSql(`CREATE INDEX ix_reconciliation_wallet_checked ON wallet_reconciliations (wallet_id, checked_at)`);
    this.addSql(`
      CREATE TRIGGER trg_reconciliation_append_only
        BEFORE UPDATE OR DELETE ON wallet_reconciliations
        FOR EACH ROW EXECUTE FUNCTION reject_destructive_change('reconciliation_append_only')`);
    this.addSql(`
      CREATE TRIGGER trg_reconciliation_append_only_truncate
        BEFORE TRUNCATE ON wallet_reconciliations
        FOR EACH STATEMENT EXECUTE FUNCTION reject_destructive_change('reconciliation_append_only')`);
  }

  override down(): void {
    this.addSql('DROP TRIGGER trg_reconciliation_append_only_truncate ON wallet_reconciliations');
    this.addSql('DROP TRIGGER trg_reconciliation_append_only ON wallet_reconciliations');
    this.addSql('DROP TABLE wallet_reconciliations');
  }
}
