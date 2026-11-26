import { type MoneyProps } from '../../domain/money/money';
import { canonicalHash } from '../../shared/canonical-json';

/** Business fields that identify what a provider asked for. */
export interface WagerPayloadFields {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: string;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId?: string;
}

/**
 * payloadHash = SHA-256 (hex) of the canonical JSON of the business fields only.
 *
 * Transport metadata (Idempotency-Key header, SQS messageId, occurredAt, type,
 * correlation headers) is deliberately excluded, so the same operation submitted
 * through HTTP and SQS hashes identically. `money.amount` is the canonical
 * 2-decimal string produced by Money, and an absent reference is omitted.
 */
export function wagerPayloadHash(fields: WagerPayloadFields): string {
  return canonicalHash({
    providerId: fields.providerId,
    externalTransactionId: fields.externalTransactionId,
    playerId: fields.playerId,
    walletId: fields.walletId,
    roundId: fields.roundId,
    gameId: fields.gameId,
    kind: fields.kind,
    money: { amount: fields.money.amount, currency: fields.money.currency },
    referenceExternalTransactionId: fields.referenceExternalTransactionId,
  });
}

/** Hash of the internal OPENING transaction of a wallet. */
export function openingPayloadHash(walletId: string, playerId: string, money: MoneyProps): string {
  return canonicalHash({ kind: 'OPENING', walletId, playerId, money });
}
