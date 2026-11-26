import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/**
 * Row of `wallet_reconciliations` (audit trail, append-only).
 * `calculatedBalance` and `difference` may be negative when the ledger and the
 * materialized balance diverge.
 */
export class WalletReconciliationRecord {
  declare id: string;
  declare walletId: string;
  declare currency: string;
  declare storedBalance: string;
  declare calculatedBalance: string;
  declare difference: string;
  declare consistent: boolean;
  declare checkedEntries: number;
  declare walletVersion: number;
  declare issues: string[];
  declare checkedAt: Date;

  static of(data: RecordData<WalletReconciliationRecord>): WalletReconciliationRecord {
    return Object.assign(new WalletReconciliationRecord(), data);
  }
}

export const WalletReconciliationSchema = new EntitySchema<WalletReconciliationRecord>({
  class: WalletReconciliationRecord,
  tableName: 'wallet_reconciliations',
  properties: {
    id: { type: 'uuid', primary: true },
    walletId: { type: 'uuid', fieldName: 'wallet_id' },
    currency: { type: 'character', length: 3 },
    storedBalance: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string', fieldName: 'stored_balance' },
    calculatedBalance: {
      type: 'decimal',
      precision: 21,
      scale: 2,
      runtimeType: 'string',
      fieldName: 'calculated_balance',
    },
    difference: { type: 'decimal', precision: 21, scale: 2, runtimeType: 'string' },
    consistent: { type: 'boolean' },
    checkedEntries: { type: 'integer', fieldName: 'checked_entries' },
    walletVersion: { type: 'integer', fieldName: 'wallet_version' },
    issues: { type: 'json' },
    checkedAt: { type: 'datetime', fieldName: 'checked_at' },
  },
});
