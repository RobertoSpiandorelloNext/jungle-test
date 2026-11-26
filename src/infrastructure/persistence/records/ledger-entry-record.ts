import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/** Row of `wallet_ledger_entries` (append-only: written once, never updated). */
export class LedgerEntryRecord {
  declare id: string;
  declare walletId: string;
  declare transactionId: string;
  declare direction: string;
  declare amount: string;
  declare currency: string;
  declare balanceBefore: string;
  declare balanceAfter: string;
  declare walletVersion: number;
  declare createdAt: Date;

  static of(data: RecordData<LedgerEntryRecord>): LedgerEntryRecord {
    return Object.assign(new LedgerEntryRecord(), data);
  }
}

export const LedgerEntrySchema = new EntitySchema<LedgerEntryRecord>({
  class: LedgerEntryRecord,
  tableName: 'wallet_ledger_entries',
  properties: {
    id: { type: 'uuid', primary: true },
    walletId: { type: 'uuid', fieldName: 'wallet_id' },
    transactionId: { type: 'uuid', fieldName: 'transaction_id' },
    direction: { type: 'string', length: 6 },
    amount: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string' },
    currency: { type: 'character', length: 3 },
    balanceBefore: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string', fieldName: 'balance_before' },
    balanceAfter: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string', fieldName: 'balance_after' },
    walletVersion: { type: 'integer', fieldName: 'wallet_version' },
    createdAt: { type: 'datetime', fieldName: 'created_at' },
  },
});
