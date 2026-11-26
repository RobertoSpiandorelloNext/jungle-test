import { Migration20261125000100_core_schema } from './migrations/Migration20261125000100_core_schema';
import { Migration20261125000200_integrity_triggers } from './migrations/Migration20261125000200_integrity_triggers';
import { Migration20261125000300_messaging } from './migrations/Migration20261125000300_messaging';
import { Migration20261125000400_reconciliation } from './migrations/Migration20261125000400_reconciliation';
import { Migration20261125000500_ledger_direction } from './migrations/Migration20261125000500_ledger_direction';
import { Migration20261126000600_outbox_sequence } from './migrations/Migration20261126000600_outbox_sequence';

/**
 * Every schema migration, in execution order. The list is explicit (no
 * filesystem scan), so discovery is deterministic and survives bundling; a file
 * created with `bun run migration:create` must be registered here.
 */
export const SCHEMA_MIGRATIONS = [
  Migration20261125000100_core_schema,
  Migration20261125000200_integrity_triggers,
  Migration20261125000300_messaging,
  Migration20261125000400_reconciliation,
  Migration20261125000500_ledger_direction,
  Migration20261126000600_outbox_sequence,
] as const;
