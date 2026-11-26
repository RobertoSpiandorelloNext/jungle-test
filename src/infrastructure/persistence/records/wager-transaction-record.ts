import { EntitySchema } from '@mikro-orm/core';
import { type RecordData } from './record-data';

/** Row of `wager_transactions`. Nullable columns are `null`, never `undefined`. */
export class WagerTransactionRecord {
  declare id: string;
  declare providerId: string;
  declare externalTransactionId: string;
  declare idempotencyKey: string;
  declare payloadHash: string;
  declare walletId: string;
  declare playerId: string;
  declare roundId: string;
  declare gameId: string;
  declare kind: string;
  /** numeric(20,2), hydrated as an exact decimal string. */
  declare amount: string;
  declare currency: string;
  declare referenceExternalTransactionId: string | null;
  declare referenceTransactionId: string | null;
  declare status: string;
  declare failureCode: string | null;
  declare resultBalanceAmount: string | null;
  declare resultBalanceCurrency: string | null;
  declare referenceAttempts: number;
  declare nextReferenceAttemptAt: Date | null;
  declare correlationId: string | null;
  declare createdAt: Date;
  declare updatedAt: Date;
  declare processedAt: Date | null;

  static of(data: RecordData<WagerTransactionRecord>): WagerTransactionRecord {
    return Object.assign(new WagerTransactionRecord(), data);
  }
}

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRecord>({
  class: WagerTransactionRecord,
  tableName: 'wager_transactions',
  properties: {
    id: { type: 'uuid', primary: true },
    providerId: { type: 'string', length: 64, fieldName: 'provider_id' },
    externalTransactionId: { type: 'string', length: 128, fieldName: 'external_transaction_id' },
    idempotencyKey: { type: 'string', length: 255, fieldName: 'idempotency_key' },
    payloadHash: { type: 'character', length: 64, fieldName: 'payload_hash' },
    walletId: { type: 'uuid', fieldName: 'wallet_id' },
    playerId: { type: 'uuid', fieldName: 'player_id' },
    roundId: { type: 'string', length: 128, fieldName: 'round_id' },
    gameId: { type: 'string', length: 128, fieldName: 'game_id' },
    kind: { type: 'string', length: 16 },
    amount: { type: 'decimal', precision: 20, scale: 2, runtimeType: 'string' },
    currency: { type: 'character', length: 3 },
    referenceExternalTransactionId: {
      type: 'string',
      length: 128,
      nullable: true,
      fieldName: 'reference_external_transaction_id',
    },
    referenceTransactionId: { type: 'uuid', nullable: true, fieldName: 'reference_transaction_id' },
    status: { type: 'string', length: 24 },
    failureCode: { type: 'string', length: 64, nullable: true, fieldName: 'failure_code' },
    resultBalanceAmount: {
      type: 'decimal',
      precision: 20,
      scale: 2,
      runtimeType: 'string',
      nullable: true,
      fieldName: 'result_balance_amount',
    },
    resultBalanceCurrency: { type: 'character', length: 3, nullable: true, fieldName: 'result_balance_currency' },
    referenceAttempts: { type: 'integer', fieldName: 'reference_attempts' },
    nextReferenceAttemptAt: { type: 'datetime', nullable: true, fieldName: 'next_reference_attempt_at' },
    correlationId: { type: 'string', length: 128, nullable: true, fieldName: 'correlation_id' },
    createdAt: { type: 'datetime', fieldName: 'created_at' },
    updatedAt: { type: 'datetime', fieldName: 'updated_at' },
    processedAt: { type: 'datetime', nullable: true, fieldName: 'processed_at' },
  },
});
