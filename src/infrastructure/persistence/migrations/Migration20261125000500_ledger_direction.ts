import { Migration } from '@mikro-orm/migrations';

/**
 * Every ledger entry moves the balance in the direction its transaction calls for
 * (`ledger_direction_integrity`, 23514, deferred to COMMIT like the other
 * cross-table checks):
 * - BET debits; WIN, REFUND and OPENING credit;
 * - ROLLBACK moves the opposite way of the entry of the transaction it reverses;
 * - LOSS never moves the balance, so it can have no entry at all.
 *
 * Without it a defect that credited a BET, or booked a LOSS, would still satisfy
 * every arithmetic and chain check: the money would be wrong but consistent.
 */
export class Migration20261125000500_ledger_direction extends Migration {
  override name = 'Migration20261125000500_ledger_direction';

  override up(): void {
    this.addSql(`
      CREATE FUNCTION ledger_entry_direction_check() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_kind text;
        v_reference_transaction_id uuid;
        v_reversed_direction text;
        v_expected_direction text;
      BEGIN
        SELECT kind, reference_transaction_id INTO v_kind, v_reference_transaction_id
          FROM wager_transactions
         WHERE id = NEW.transaction_id;
        IF v_kind = 'LOSS' THEN
          RAISE EXCEPTION 'ledger entry % belongs to LOSS transaction %, which never moves the balance',
              NEW.id, NEW.transaction_id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_direction_integrity', TABLE = TG_TABLE_NAME;
        END IF;

        IF v_kind = 'BET' THEN
          v_expected_direction := 'DEBIT';
        ELSIF v_kind IN ('WIN', 'REFUND', 'OPENING') THEN
          v_expected_direction := 'CREDIT';
        ELSIF v_kind = 'ROLLBACK' THEN
          SELECT direction INTO v_reversed_direction
            FROM wallet_ledger_entries
           WHERE transaction_id = v_reference_transaction_id;
          v_expected_direction := CASE v_reversed_direction WHEN 'DEBIT' THEN 'CREDIT' WHEN 'CREDIT' THEN 'DEBIT' END;
        END IF;

        IF v_expected_direction IS DISTINCT FROM NEW.direction THEN
          RAISE EXCEPTION 'ledger entry % is a % but transaction % (%) requires %',
              NEW.id, NEW.direction, NEW.transaction_id, coalesce(v_kind, 'MISSING'),
              coalesce(v_expected_direction, 'a reversed movement')
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_direction_integrity', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NULL;
      END;
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_ledger_entry_direction
        AFTER INSERT ON wallet_ledger_entries
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION ledger_entry_direction_check()`);
  }

  override down(): void {
    this.addSql('DROP TRIGGER trg_ledger_entry_direction ON wallet_ledger_entries');
    this.addSql('DROP FUNCTION ledger_entry_direction_check()');
  }
}
