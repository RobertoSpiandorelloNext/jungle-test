import { Migration } from '@mikro-orm/migrations';

/**
 * Wallets, wager transactions and the ledger.
 *
 * Money is numeric(20,2) everywhere. Uniqueness (one wallet per player and
 * currency, idempotency key and external id per provider, one OPENING per
 * wallet, one entry per transaction, one processed reversal per reference),
 * non-negativity and the cross-table agreement of every ledger entry with its
 * wallet (currency) and transaction (wallet, amount, currency) are enforced
 * here, so no code path can bypass them. Constraint names are part of the
 * contract: the application translates errors by name.
 */
export class Migration20261125000100_core_schema extends Migration {
  override name = 'Migration20261125000100_core_schema';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallets (
        id uuid PRIMARY KEY,
        player_id uuid NOT NULL,
        currency char(3) NOT NULL CONSTRAINT ck_wallets_currency CHECK (currency ~ '^[A-Z]{3}$'),
        balance numeric(20, 2) NOT NULL CONSTRAINT ck_wallets_balance_non_negative CHECK (balance >= 0),
        version integer NOT NULL DEFAULT 1 CONSTRAINT ck_wallets_version CHECK (version >= 1),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT uq_wallets_player_currency UNIQUE (player_id, currency),
        CONSTRAINT uq_wallets_id_currency UNIQUE (id, currency)
      )`);
    this.addSql(`COMMENT ON TABLE wallets IS 'Materialized balance per player and currency; version grows by one per ledger entry'`);

    this.addSql(`
      CREATE TABLE wager_transactions (
        id uuid PRIMARY KEY,
        provider_id varchar(64) NOT NULL,
        external_transaction_id varchar(128) NOT NULL,
        idempotency_key varchar(255) NOT NULL,
        payload_hash char(64) NOT NULL CONSTRAINT ck_wager_tx_payload_hash CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        wallet_id uuid NOT NULL CONSTRAINT fk_wager_tx_wallet REFERENCES wallets (id),
        player_id uuid NOT NULL,
        round_id varchar(128) NOT NULL,
        game_id varchar(128) NOT NULL,
        kind varchar(16) NOT NULL
          CONSTRAINT ck_wager_tx_kind CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount numeric(20, 2) NOT NULL,
        currency char(3) NOT NULL CONSTRAINT ck_wager_tx_currency CHECK (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id varchar(128),
        reference_transaction_id uuid CONSTRAINT fk_wager_tx_reference REFERENCES wager_transactions (id),
        status varchar(24) NOT NULL
          CONSTRAINT ck_wager_tx_status CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code varchar(64),
        result_balance_amount numeric(20, 2),
        result_balance_currency char(3),
        reference_attempts integer NOT NULL DEFAULT 0
          CONSTRAINT ck_wager_tx_reference_attempts CHECK (reference_attempts >= 0),
        next_reference_attempt_at timestamptz,
        correlation_id varchar(128),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        processed_at timestamptz,
        CONSTRAINT uq_wager_tx_provider_external UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT uq_wager_tx_provider_idempotency UNIQUE (provider_id, idempotency_key),
        CONSTRAINT uq_wager_tx_ledger_target UNIQUE (id, wallet_id, amount, currency),
        CONSTRAINT ck_wager_tx_amount CHECK ((kind = 'LOSS' AND amount >= 0) OR (kind <> 'LOSS' AND amount > 0)),
        CONSTRAINT ck_wager_tx_reference_required
          CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_tx_reference_forbidden
          CHECK (kind NOT IN ('BET', 'OPENING') OR (reference_external_transaction_id IS NULL AND reference_transaction_id IS NULL)),
        CONSTRAINT ck_wager_tx_processed_reversal_resolved
          CHECK (status <> 'PROCESSED' OR kind NOT IN ('REFUND', 'ROLLBACK') OR reference_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_tx_failure_code CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT ck_wager_tx_processed_at CHECK ((status = 'PROCESSED') = (processed_at IS NOT NULL)),
        CONSTRAINT ck_wager_tx_pending_schedule
          CHECK ((status = 'PENDING_REFERENCE') = (next_reference_attempt_at IS NOT NULL)),
        CONSTRAINT ck_wager_tx_no_self_reference CHECK (reference_transaction_id IS DISTINCT FROM id),
        CONSTRAINT ck_wager_tx_result_balance CHECK (
          (result_balance_amount IS NULL) = (result_balance_currency IS NULL)
          AND (result_balance_amount IS NULL OR result_balance_amount >= 0)
        )
      )`);
    this.addSql(`COMMENT ON TABLE wager_transactions IS 'Provider operations (and internal OPENING credits) with their processing outcome'`);
    this.addSql(`CREATE UNIQUE INDEX uq_wager_tx_opening_per_wallet ON wager_transactions (wallet_id) WHERE kind = 'OPENING'`);
    this.addSql(`
      CREATE UNIQUE INDEX uq_wager_tx_single_reversal ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED'`);
    this.addSql(`
      CREATE INDEX ix_wager_tx_pending_due ON wager_transactions (next_reference_attempt_at)
        WHERE status = 'PENDING_REFERENCE'`);
    this.addSql(`
      CREATE INDEX ix_wager_tx_pending_by_reference ON wager_transactions (provider_id, reference_external_transaction_id)
        WHERE status = 'PENDING_REFERENCE'`);
    this.addSql(`
      CREATE INDEX ix_wager_tx_reference ON wager_transactions (reference_transaction_id)
        WHERE reference_transaction_id IS NOT NULL`);
    this.addSql(`CREATE INDEX ix_wager_tx_wallet_created ON wager_transactions (wallet_id, created_at)`);

    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id uuid PRIMARY KEY,
        wallet_id uuid NOT NULL,
        transaction_id uuid NOT NULL,
        direction varchar(6) NOT NULL CONSTRAINT ck_ledger_direction CHECK (direction IN ('DEBIT', 'CREDIT')),
        amount numeric(20, 2) NOT NULL CONSTRAINT ck_ledger_amount_positive CHECK (amount > 0),
        currency char(3) NOT NULL,
        balance_before numeric(20, 2) NOT NULL
          CONSTRAINT ck_ledger_balance_before_non_negative CHECK (balance_before >= 0),
        balance_after numeric(20, 2) NOT NULL
          CONSTRAINT ck_ledger_balance_after_non_negative CHECK (balance_after >= 0),
        wallet_version integer NOT NULL CONSTRAINT ck_ledger_wallet_version CHECK (wallet_version >= 1),
        created_at timestamptz NOT NULL,
        CONSTRAINT ck_ledger_balanced CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
          OR (direction = 'DEBIT' AND balance_after = balance_before - amount)
        ),
        CONSTRAINT uq_ledger_transaction UNIQUE (transaction_id),
        CONSTRAINT uq_ledger_wallet_version UNIQUE (wallet_id, wallet_version),
        CONSTRAINT fk_ledger_wallet_currency FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency),
        CONSTRAINT fk_ledger_transaction FOREIGN KEY (transaction_id, wallet_id, amount, currency)
          REFERENCES wager_transactions (id, wallet_id, amount, currency)
      )`);
    this.addSql(`COMMENT ON TABLE wallet_ledger_entries IS 'Append-only ledger: one entry per balance change, gapless wallet_version per wallet'`);
  }

  override down(): void {
    this.addSql('DROP TABLE wallet_ledger_entries');
    this.addSql('DROP TABLE wager_transactions');
    this.addSql('DROP TABLE wallets');
  }
}
