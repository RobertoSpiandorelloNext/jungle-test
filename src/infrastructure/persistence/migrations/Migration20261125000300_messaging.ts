import { Migration } from '@mikro-orm/migrations';

/**
 * Persistent inbox (consumer de-duplication) and transactional outbox.
 *
 * Both are written in the same SQL transaction as the financial change they
 * belong to. An outbox row keeps its event immutable (`outbox_immutable`,
 * 23001): only the delivery state changes, a published message cannot be
 * unpublished, and an unpublished one cannot be deleted (no lost events).
 */
export class Migration20261125000300_messaging extends Migration {
  override name = 'Migration20261125000300_messaging';

  override up(): void {
    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name varchar(64) NOT NULL,
        message_id varchar(128) NOT NULL,
        payload_hash char(64) NOT NULL,
        received_at timestamptz NOT NULL,
        processed_at timestamptz,
        CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id)
      )`);
    this.addSql(`COMMENT ON TABLE inbox_messages IS 'Messages already consumed, per consumer; written with their effects'`);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id uuid PRIMARY KEY,
        aggregate_id varchar(64) NOT NULL,
        partition_key varchar(128) NOT NULL,
        event_type varchar(64) NOT NULL,
        event_version integer NOT NULL,
        payload jsonb NOT NULL,
        occurred_at timestamptz NOT NULL,
        attempts integer NOT NULL DEFAULT 0 CONSTRAINT ck_outbox_attempts CHECK (attempts >= 0),
        next_attempt_at timestamptz,
        published_at timestamptz,
        last_error varchar(1000),
        CONSTRAINT ck_outbox_schedule CHECK (published_at IS NOT NULL OR next_attempt_at IS NOT NULL)
      )`);
    this.addSql(`COMMENT ON TABLE outbox_messages IS 'Integration events waiting to be published (id = event id)'`);
    this.addSql(`
      CREATE INDEX ix_outbox_due ON outbox_messages (next_attempt_at, occurred_at)
        WHERE published_at IS NULL`);

    this.addSql(`
      CREATE FUNCTION outbox_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.published_at IS NULL THEN
            RAISE EXCEPTION 'outbox message % is not published yet and cannot be deleted', OLD.id
              USING ERRCODE = 'restrict_violation', CONSTRAINT = 'outbox_immutable', TABLE = TG_TABLE_NAME;
          END IF;
          RETURN OLD;
        END IF;
        IF (NEW.id, NEW.aggregate_id, NEW.partition_key, NEW.event_type, NEW.event_version, NEW.payload, NEW.occurred_at)
           IS DISTINCT FROM
           (OLD.id, OLD.aggregate_id, OLD.partition_key, OLD.event_type, OLD.event_version, OLD.payload, OLD.occurred_at) THEN
          RAISE EXCEPTION 'event of outbox message % is immutable', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'outbox_immutable', TABLE = TG_TABLE_NAME;
        END IF;
        IF OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
          RAISE EXCEPTION 'outbox message % is already published', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'outbox_immutable', TABLE = TG_TABLE_NAME;
        END IF;
        IF NEW.attempts < OLD.attempts THEN
          RAISE EXCEPTION 'attempts of outbox message % cannot decrease', OLD.id
            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'outbox_immutable', TABLE = TG_TABLE_NAME;
        END IF;
        RETURN NEW;
      END;
      $$`);
    this.addSql(`
      CREATE TRIGGER trg_outbox_guard
        BEFORE UPDATE OR DELETE ON outbox_messages
        FOR EACH ROW EXECUTE FUNCTION outbox_guard()`);
    this.addSql(`
      CREATE TRIGGER trg_outbox_no_truncate
        BEFORE TRUNCATE ON outbox_messages
        FOR EACH STATEMENT EXECUTE FUNCTION reject_destructive_change('outbox_immutable')`);
  }

  override down(): void {
    this.addSql('DROP TRIGGER trg_outbox_no_truncate ON outbox_messages');
    this.addSql('DROP TRIGGER trg_outbox_guard ON outbox_messages');
    this.addSql('DROP FUNCTION outbox_guard()');
    this.addSql('DROP TABLE outbox_messages');
    this.addSql('DROP TABLE inbox_messages');
  }
}
