import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/**
 * Row of `wallets`.
 *
 * Persistence records are plain data holders mapped with EntitySchema; domain
 * aggregates are never handed to the ORM. Repositories translate between the
 * two with the mappers, so the domain model stays free of ORM concerns.
 */
export class WalletRecord {
  declare id: string;
  declare playerId: string;
  declare currency: string;
  /** numeric(20,2), hydrated as an exact decimal string. */
  declare balance: string;
  declare version: number;
  declare createdAt: Date;
  declare updatedAt: Date;

  static of(data: RecordData<WalletRecord>): WalletRecord {
    return Object.assign(new WalletRecord(), data);
  }
}

export const WalletSchema = new EntitySchema<WalletRecord>({
  class: WalletRecord,
  tableName: 'wallets',
  properties: {
    id: { type: 'uuid', primary: true },
    playerId: { type: 'uuid', fieldName: 'player_id' },
    currency: { type: 'character', length: 3 },
    balance: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string' },
    version: { type: 'integer' },
    createdAt: { type: 'datetime', fieldName: 'created_at' },
    updatedAt: { type: 'datetime', fieldName: 'updated_at' },
  },
});
