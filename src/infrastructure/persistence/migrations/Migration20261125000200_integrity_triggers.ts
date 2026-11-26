import { Migration } from '@mikro-orm/migrations';

/**
 * Invariants that plain constraints cannot express, enforced by triggers.
 *
 * Every trigger raises with an explicit SQLSTATE and constraint name, so the
 * application reports them like any other constraint:
 * - `ledger_append_only` (23001): ledger rows are never updated, deleted or truncated;
 * - `wager_tx_state_guard` (23001): terminal transactions and business columns are
 *   immutable, PENDING_REFERENCE never goes back to PENDING, nothing is deleted;
 * - `wallets_identity_guard` / `wallets_no_delete` (23001): a wallet keeps its
 *   owner, currency and history;
 * - `ledger_chain_integrity` (23514, deferred to COMMIT): every entry belongs to a
 *   PROCESSED transaction, continues the balance of the previous version and
 *   matches the wallet row;
 * - `wallet_ledger_consistency` (23514, deferred to COMMIT): every change of a
 *   wallet row is backed by the ledger entry of its current version.
 *
 * The two consistency checks are DEFERRABLE INITIALLY DEFERRED constraint
 * triggers: within a transaction the wallet update and its ledger entry may be
 * written in any order, but the transaction cannot commit unless both agree.
 */
export class Migration20261125000200_integrity_triggers extends Migration {
  override name = 'Migration20261125000200_integrity_triggers';

  override up(): void {
    this.addSql(`
      CREATE FUNCTION reject_destructive_change() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% on % is not allowed', TG_OP, TG_TABLE_NAME
          USING ERRCODE = 'restrict_violation', CONSTRAINT = TG_ARGV[0], TABLE = TG_TABLE_NAME;
      END;
      $$`);

    // Ledger: append-only.
    this.addSql(`
      CREATE TRIGGER trg_ledger_append_only
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION reject_destructive_change('ledger_append_only')`);
    this.addSql(`
      CREATE TRIGGER trg_ledger_append_only_truncate
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION reject_destructive_change('ledger_append_only')`);

    // Wager transactions: state machine guard.
    this.addSql(`
      CREATE FUNCTION wager_tx_state_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
          RAISE EXCEPTION 'wager transaction % is % (terminal) and cannot change', OLD.id, OLD.status
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wager_tx_state_guard', TABLE = TG_TABLE_NAME;
        END IF;
        IF (NEW.id, NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key, NEW.payload_hash,
            NEW.wallet_id, NEW.player_id, NEW.round_id, NEW.game_id, NEW.kind, NEW.amount, NEW.currency,
            NEW.reference_external_transaction_id, NEW.created_at, NEW.correlation_id)
           IS DISTINCT FROM
           (OLD.id, OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key, OLD.payload_hash,
            OLD.wallet_id, OLD.player_id, OLD.round_id, OLD.game_id, OLD.kind, OLD.amount, OLD.currency,
            OLD.reference_external_transaction_id, OLD.created_at, OLD.correlation_id) THEN
          RAISE EXCEPTION 'business columns of wager transaction % are immutable', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wager_tx_state_guard', TABLE = TG_TABLE_NAME;
        END IF;
        IF OLD.status = 'PENDING_REFERENCE' AND NEW.status = 'PENDING' THEN
          RAISE EXCEPTION 'wager transaction % cannot go back from PENDING_REFERENCE to PENDING', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wager_tx_state_guard', TABLE = TG_TABLE_NAME;
        END IF;
        IF NEW.reference_attempts < OLD.reference_attempts THEN
          RAISE EXCEPTION 'reference attempts of wager transaction % cannot decrease', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wager_tx_state_guard', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NEW;
      END;
      $$`);
    this.addSql(`
      CREATE TRIGGER trg_wager_tx_guard
        BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wager_tx_state_guard()`);
    this.addSql(`
      CREATE TRIGGER trg_wager_tx_no_delete
        BEFORE DELETE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION reject_destructive_change('wager_tx_state_guard')`);
    this.addSql(`
      CREATE TRIGGER trg_wager_tx_no_truncate
        BEFORE TRUNCATE ON wager_transactions
        FOR EACH STATEMENT EXECUTE FUNCTION reject_destructive_change('wager_tx_state_guard')`);

    // Wallets: fixed identity, never deleted.
    this.addSql(`
      CREATE FUNCTION wallets_identity_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF (NEW.id, NEW.player_id, NEW.currency, NEW.created_at)
           IS DISTINCT FROM (OLD.id, OLD.player_id, OLD.currency, OLD.created_at) THEN
          RAISE EXCEPTION 'identity columns of wallet % are immutable', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wallets_identity_guard', TABLE = TG_TABLE_NAME;
        END IF;
        IF NEW.version < OLD.version THEN
          RAISE EXCEPTION 'version of wallet % cannot decrease', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'wallets_identity_guard', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NEW;
      END;
      $$`);
    this.addSql(`
      CREATE TRIGGER trg_wallets_identity_guard
        BEFORE UPDATE ON wallets
        FOR EACH ROW EXECUTE FUNCTION wallets_identity_guard()`);
    this.addSql(`
      CREATE TRIGGER trg_wallets_no_delete
        BEFORE DELETE ON wallets
        FOR EACH ROW EXECUTE FUNCTION reject_destructive_change('wallets_no_delete')`);
    this.addSql(`
      CREATE TRIGGER trg_wallets_no_truncate
        BEFORE TRUNCATE ON wallets
        FOR EACH STATEMENT EXECUTE FUNCTION reject_destructive_change('wallets_no_delete')`);

    // Ledger entry ↔ transaction ↔ previous entry ↔ wallet, checked at COMMIT.
    this.addSql(`
      CREATE FUNCTION ledger_entry_integrity_check() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_transaction_status text;
        v_previous_balance_after numeric;
        v_next_balance_before numeric;
        v_wallet_balance numeric;
        v_wallet_version integer;
      BEGIN
        SELECT status INTO v_transaction_status FROM wager_transactions WHERE id = NEW.transaction_id;
        IF v_transaction_status IS DISTINCT FROM 'PROCESSED' THEN
          RAISE EXCEPTION 'ledger entry % belongs to transaction % in status %; only PROCESSED transactions move balances',
              NEW.id, NEW.transaction_id, coalesce(v_transaction_status, 'MISSING')
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
        END IF;

        IF NEW.wallet_version = 1 THEN
          IF NEW.balance_before <> 0 THEN
            RAISE EXCEPTION 'first ledger entry % of wallet % must start from a zero balance', NEW.id, NEW.wallet_id
              USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
          END IF;
        ELSE
          SELECT balance_after INTO v_previous_balance_after
            FROM wallet_ledger_entries
           WHERE wallet_id = NEW.wallet_id AND wallet_version = NEW.wallet_version - 1;
          IF FOUND THEN
            IF v_previous_balance_after <> NEW.balance_before THEN
              RAISE EXCEPTION 'ledger entry % of wallet % does not continue the balance of version %',
                  NEW.id, NEW.wallet_id, NEW.wallet_version - 1
                USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
            END IF;
          ELSIF NEW.wallet_version <> 2 OR NEW.balance_before <> 0 THEN
            -- Only a wallet opened with a zero balance has no entry for version 1.
            RAISE EXCEPTION 'ledger of wallet % has no entry for version %', NEW.wallet_id, NEW.wallet_version - 1
              USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
          END IF;
        END IF;

        SELECT balance_before INTO v_next_balance_before
          FROM wallet_ledger_entries
         WHERE wallet_id = NEW.wallet_id AND wallet_version = NEW.wallet_version + 1;
        IF FOUND AND v_next_balance_before <> NEW.balance_after THEN
          RAISE EXCEPTION 'ledger entry % of wallet % does not match the balance version % starts from',
              NEW.id, NEW.wallet_id, NEW.wallet_version + 1
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
        END IF;

        SELECT balance, version INTO v_wallet_balance, v_wallet_version FROM wallets WHERE id = NEW.wallet_id;
        IF v_wallet_version < NEW.wallet_version THEN
          RAISE EXCEPTION 'ledger entry % is ahead of wallet % (wallet version %, entry version %)',
              NEW.id, NEW.wallet_id, v_wallet_version, NEW.wallet_version
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
        ELSIF v_wallet_version = NEW.wallet_version AND v_wallet_balance <> NEW.balance_after THEN
          RAISE EXCEPTION 'balance of wallet % differs from its ledger entry % at version %',
              NEW.wallet_id, NEW.id, NEW.wallet_version
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ledger_chain_integrity', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NULL;
      END;
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_ledger_entry_integrity
        AFTER INSERT ON wallet_ledger_entries
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION ledger_entry_integrity_check()`);

    // Wallet row ↔ ledger entry of its current version, checked at COMMIT.
    this.addSql(`
      CREATE FUNCTION wallet_ledger_consistency_check() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_balance numeric;
        v_version integer;
        v_entry_balance_after numeric;
      BEGIN
        -- Deferred: re-read the row so the check sees the state being committed.
        SELECT balance, version INTO v_balance, v_version FROM wallets WHERE id = NEW.id;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
        SELECT balance_after INTO v_entry_balance_after
          FROM wallet_ledger_entries
         WHERE wallet_id = NEW.id AND wallet_version = v_version;
        IF FOUND THEN
          IF v_entry_balance_after <> v_balance THEN
            RAISE EXCEPTION 'balance of wallet % does not match its ledger entry for version %', NEW.id, v_version
              USING ERRCODE = 'check_violation', CONSTRAINT = 'wallet_ledger_consistency', TABLE = TG_TABLE_NAME;
          END IF;
        ELSIF v_version <> 1 OR v_balance <> 0 THEN
          RAISE EXCEPTION 'wallet % reached version % without a ledger entry', NEW.id, v_version
            USING ERRCODE = 'check_violation', CONSTRAINT = 'wallet_ledger_consistency', TABLE = TG_TABLE_NAME;
        END IF;
        IF EXISTS (SELECT 1 FROM wallet_ledger_entries WHERE wallet_id = NEW.id AND wallet_version > v_version) THEN
          RAISE EXCEPTION 'wallet % (version %) is behind its ledger', NEW.id, v_version
            USING ERRCODE = 'check_violation', CONSTRAINT = 'wallet_ledger_consistency', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NULL;
      END;
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wallet_ledger_consistency
        AFTER INSERT OR UPDATE ON wallets
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION wallet_ledger_consistency_check()`);
  }

  override down(): void {
    this.addSql('DROP TRIGGER trg_wallet_ledger_consistency ON wallets');
    this.addSql('DROP FUNCTION wallet_ledger_consistency_check()');
    this.addSql('DROP TRIGGER trg_ledger_entry_integrity ON wallet_ledger_entries');
    this.addSql('DROP FUNCTION ledger_entry_integrity_check()');
    this.addSql('DROP TRIGGER trg_wallets_no_truncate ON wallets');
    this.addSql('DROP TRIGGER trg_wallets_no_delete ON wallets');
    this.addSql('DROP TRIGGER trg_wallets_identity_guard ON wallets');
    this.addSql('DROP FUNCTION wallets_identity_guard()');
    this.addSql('DROP TRIGGER trg_wager_tx_no_truncate ON wager_transactions');
    this.addSql('DROP TRIGGER trg_wager_tx_no_delete ON wager_transactions');
    this.addSql('DROP TRIGGER trg_wager_tx_guard ON wager_transactions');
    this.addSql('DROP FUNCTION wager_tx_state_guard()');
    this.addSql('DROP TRIGGER trg_ledger_append_only_truncate ON wallet_ledger_entries');
    this.addSql('DROP TRIGGER trg_ledger_append_only ON wallet_ledger_entries');
    this.addSql('DROP FUNCTION reject_destructive_change()');
  }
}
